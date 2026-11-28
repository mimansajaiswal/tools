'use strict';
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { read, part, silent, deferred, settleUntil, element, memoryDB, petContext } = require('./helpers/state-machines.cjs');
const stripModules = source => source.replace(/^import\s[\s\S]*?;\s*$/gm, '').replace(/\bexport (?=(const|function|class)\b)/g, '');

function petAPI(ctx, settings, fetch) {
  Object.assign(ctx, { URL, FormData, fetch });
  ctx.PetTracker.Settings.get = () => settings;
  vm.runInContext(read('pet-tracker/js/api.js'), ctx);
  return ctx.PetTracker.API;
}
function response(status, data = {}) {
  return { status, ok: status >= 200 && status < 300, headers: { get: () => null }, text: async () => JSON.stringify(data), json: async () => data };
}
async function queuedPet() {
  const fixture = petContext();
  const { db, q } = fixture;
  await q.save({ type: 'create', store: 'events', recordId: 'event', data: { id: 'event', title: 'first', synced: false } });
  fixture.op = (await q.getPending())[0];
  return fixture;
}

for (const app of ['Pet Tracker', 'GhostInk']) {
  for (const outcome of ['preflight', 'rejected', 'rate limit', 'server', 'network', 'invalid success body', 'missing identity', 'null success']) {
    test(`${app}: create outcome classification for ${outcome}`, async () => {
      let attempts = 0, marked = 0;
      const settings = { notionToken: 'test-token', authToken: 'test-token', useProxy: outcome === 'preflight', workerUrl: 'invalid URL' };
      const fetch = async () => {
        attempts++;
        if (outcome === 'network') throw new TypeError('Network response lost');
        if (outcome === 'missing identity') return response(200, {});
        if (outcome === 'null success') return response(200, null);
        if (outcome === 'invalid success body') return { ...response(200), json: async () => { throw new SyntaxError('Invalid response'); } };
        return response({ rejected: 400, 'rate limit': 429, server: 503 }[outcome] || 200, { id: randomUUID() });
      };
      let api;
      if (app === 'Pet Tracker') {
        const { ctx } = petContext(); api = petAPI(ctx, settings, fetch);
      } else {
        const ctx = { Storage: { getSettings: () => settings }, URL, FormData, fetch, console: silent,
          setTimeout: callback => { queueMicrotask(callback); } };
        vm.createContext(ctx); vm.runInContext(stripModules(read('ghostink-flashcards/js/api.js')) + ';this.api=API', ctx); api = ctx.api;
      }
      const beforeSend = () => { marked++; };
      const request = () => app === 'Pet Tracker' ? api.request('POST', '/pages', {}, beforeSend) : api.request('POST', '/pages', {}, null, beforeSend);
      await assert.rejects(request, error => {
        assert.equal(!!error.createOutcomeUnknown, ['server', 'network', 'invalid success body', 'missing identity', 'null success'].includes(outcome)); return true;
      });
      assert.equal(attempts, outcome === 'preflight' ? 0 : 1);
      assert.equal(marked, attempts);
      if (outcome === 'preflight') {
        settings.useProxy = false;
        await request();
        assert.equal(attempts, 1);
      }
    });
  }
}

test('Pet Tracker: an interrupted request is retained without another create', async () => {
  const { db, q, sy, ctx, op } = await queuedPet();
  await q.claim(op); await q.markCreateAttempt(op);
  let sends = 0; ctx.PetTracker.API = { createPage: async () => { sends++; } };
  await sy.pushLocalChanges();
  const blocked = await db.get('syncQueue', op.id);
  assert.equal(sends, 0); assert.equal(blocked.uncertainCreate, true);
  assert.equal(blocked.status, 'failed'); assert.equal((await db.get('events', 'event')).title, 'first');
});

test('Pet Tracker: existing-page recovery verifies source and preserves latest edit', async () => {
  const { db, q, sy, ctx, op } = await queuedPet();
  const source = randomUUID(), pageId = randomUUID();
  await db.put('syncQueue', { ...op, status: 'failed', uncertainCreate: true });
  await q.save({ type: 'update', store: 'events', recordId: 'event', data: { id: 'event', title: 'latest', synced: false } });
  const settings = { dataSources: { events: source }, notionToken: 'test-token' };
  const api = petAPI(ctx, settings, async () => response(200, { object: 'page', id: pageId, parent: { data_source_id: randomUUID() } }));
  await assert.rejects(sy.resolveCreate(op.id, { pageInput: pageId }), /configured Notion data source/);
  api.getPage = async () => ({ object: 'page', id: pageId, archived: true, parent: { data_source_id: source } });
  await assert.rejects(sy.resolveCreate(op.id, { pageInput: pageId }), /active page/);
  api.getPage = async () => ({ object: 'page', id: pageId, parent: { data_source_id: source } });
  await sy.resolveCreate(op.id, { pageInput: `https://notes.example.test/Event-${pageId.replace(/-/g, '')}` });
  const pending = (await q.getPending())[0];
  assert.equal(pending.type, 'update'); assert.equal(pending.data.title, 'latest'); assert.equal(pending.data.notionId, pageId);
  assert.equal((await db.get('events', 'event')).notionId, pageId);
});

for (const found of [true, false]) {
  test(`Pet Tracker: recovery after local deletion ${found ? 'archives existing page' : 'removes absent create'}`, async () => {
    const { db, q, op } = await queuedPet(); const notionId = randomUUID();
    await db.put('syncQueue', { ...op, status: 'failed', uncertainCreate: true });
    await q.save({ type: 'delete', store: 'events', recordId: 'event', data: {} });
    await q.resolveCreate(op.id, found ? { notionId } : { confirmedAbsent: true });
    assert.equal(await db.get('events', 'event'), undefined);
    const queued = await db.getAll('syncQueue');
    assert.equal(queued.length, found ? 1 : 0);
    if (found) { assert.equal(queued[0].type, 'delete'); assert.equal(queued[0].data.notionId, notionId); }
  });
}

test('Pet Tracker: confirmed absence permits one fresh create with latest content', async () => {
  const { db, q, sy, ctx, op } = await queuedPet(); const notionId = randomUUID(); let sends = 0;
  await db.put('syncQueue', { ...op, status: 'failed', uncertainCreate: true, createAttempt: {} });
  await q.save({ type: 'update', store: 'events', recordId: 'event', data: { id: 'event', title: 'latest', synced: false } });
  await q.resolveCreate(op.id, { confirmedAbsent: true });
  ctx.PetTracker.API = { createPage: async (_source, properties, _children, options) => {
    assert.equal(properties.title, 'latest'); await options.beforeSend(); sends++; return { id: notionId };
  } };
  await sy.pushLocalChanges(); await sy.pushLocalChanges();
  assert.equal(sends, 1); assert.equal((await db.get('events', 'event')).notionId, notionId);
  assert.equal((await db.getAll('syncQueue')).length, 0);
});

test('Pet Tracker: atomic create acknowledgment rolls back identity and queue conversion together', async () => {
  const { db, q, op } = await queuedPet(); const notionId = randomUUID();
  await q.claim(op); const sent = await db.get('events', 'event');
  await q.save({ type: 'update', store: 'events', recordId: 'event', data: { id: 'event', title: 'latest', synced: false } });
  db.failNextCommit = true;
  await assert.rejects(q.acknowledgeCreate(op, notionId, sent, sent));
  assert.equal((await db.get('events', 'event')).notionId, undefined);
  assert.equal((await db.get('syncQueue', op.id)).type, 'create');
  await q.acknowledgeCreate(op, notionId, sent, sent);
  const pending = await db.get('syncQueue', op.id);
  assert.equal(pending.type, 'update'); assert.equal(pending.data.title, 'latest'); assert.equal(pending.data.notionId, notionId);
  assert.equal((await db.get('events', 'event')).synced, false);
});

test('Pet Tracker: legacy linked create sends pending content as update', async () => {
  const { db, q, sy, ctx, op } = await queuedPet(); const notionId = randomUUID(); let updates = 0;
  await db.put('events', { id: 'event', notionId, title: 'latest', synced: false });
  ctx.PetTracker.API = { createPage: async () => { assert.fail('must not recreate'); }, updatePage: async id => { assert.equal(id, notionId); updates++; } };
  await sy.pushLocalChanges();
  assert.equal(updates, 1); assert.equal((await db.getAll('syncQueue')).length, 0);
});

function aiFixture() {
  const { ctx, db } = petContext();
  ctx.PetTracker.UI = { toast() { } }; ctx.PetTracker.generateId = randomUUID;
  vm.runInContext(read('pet-tracker/js/ai.js') + ';this.ai=AI', ctx);
  const ai = ctx.ai; ai.renderEntries = () => {}; ai.state.inputText = 'two walks';
  const parse = async entries => { ai.callProvider = async () => ({ entries: JSON.parse(JSON.stringify(entries)), warnings: [], missing: [] }); await ai.parse(); };
  return { ai, parse, db };
}
const walk = { petName: 'Test pet', eventType: 'Walk', date: '2026-11-14', time: '08:00', title: 'Morning walk', notes: 'Park' };
for (const protectedState of ['edited', 'deleted']) {
  test(`AI: ${protectedState} morning entry does not suppress evening entry after reload`, async () => {
    const { ai, parse } = aiFixture();
    await parse([walk]); const entry = ai.state.entries[0];
    if (protectedState === 'edited') { entry.title = 'My title'; ai.markEdited(entry._id); } else ai.markDeleted(entry._id);
    await ai.persistReview(); ai.state.entries = []; ai.state.editedEntries.clear(); ai.state.deletedEntries.clear(); await ai.restoreReview();
    await parse([walk, { ...walk, time: '18:00', title: 'Evening walk' }]);
    assert.equal(ai.state.entries.length, 2);
    assert.equal(ai.state.entries[0]._id, entry._id);
    assert.equal(ai.state.entries[0].title, protectedState === 'edited' ? 'My title' : walk.title);
    assert.equal(ai.state.entries[1].time, '18:00');
  });
}

test('AI: same-day events and identical candidate multiplicity survive repeated parse', async () => {
  const { ai, parse } = aiFixture();
  const entries = [walk, { ...walk, time: '18:00' }, { ...walk, time: null, notes: 'Garden', value: 1 }, { ...walk, time: null, notes: 'Garden', value: 2 }, walk];
  await parse(entries); const ids = ai.state.entries.map(entry => entry._id);
  assert.equal(ai.state.entries.length, 5); assert.equal(new Set(ids).size, 5);
  ai.state.entries[0]._eventId = 'saved-event';
  await parse(entries.map(entry => ({ ...entry, confidence: 0.9 })));
  assert.deepEqual(ai.state.entries.map(entry => entry._id), ids);
  assert.equal(ai.state.entries[0]._eventId, 'saved-event');
});

test('AI: legacy protected entry only matches its exact current content', async () => {
  const { ai, parse } = aiFixture();
  ai.state.entries = [{ ...walk, _id: 'legacy' }]; ai.state.editedEntries.add('legacy');
  await parse([walk, { ...walk, time: '18:00' }]);
  assert.equal(ai.state.entries.length, 2); assert.equal(ai.state.entries[0]._id, 'legacy');
});

function ghostFixture(operations, decks = [], cards = []) {
  const db = memoryDB();
  for (const [store, values] of Object.entries({ syncQueue: operations, decks, cards })) db.stores.set(store, new Map(values.map(value => [value.id, structuredClone(value)])));
  const facade = store => ({
    get size() { return db.stores.get(store).size; },
    get: key => db.stores.get(store).get(key), set: (key, value) => db.stores.get(store).set(key, value),
    delete: key => db.stores.get(store).delete(key), clear: () => db.stores.get(store).clear(),
    values: () => db.stores.get(store).values()
  });
  const disk = facade('syncQueue'), records = { decks: facade('decks'), cards: facade('cards') };
  const app = { state: { settings: { deckSource: randomUUID(), cardSource: randomUUID() }, queue: new Map(), decks: structuredClone(decks), cards: new Map(cards.map(c => [c.id, structuredClone(c)])), cardDeckIndex: new Map(), filters: {} },
    deckById(id) { return this.state.decks.find(d => d.id === id); }, isTempId: id => id?.startsWith('tmp_'),
    removeCard(id) { this.state.cards.delete(id); }, setCard(card) { this.state.cards.set(card.id, card); },
    cardByNotionId(id) { return [...this.state.cards.values()].find(c => c.notionId === id); }, renderConnection() {}, updateCardIndices() {} };
  const Storage = {
    ensureReady: async () => { Storage.db = await db.open(); },
    getSyncQueue: () => db.getAll('syncQueue'), getAll: db.getAll, put: db.put,
    removeFromSyncQueue: id => db.delete('syncQueue', id), setMeta: async () => {}
  };
  const ctx = { Map, app, Storage, console: silent, sleep: async () => {}, toast() {}, el: () => element(), normalizeFilterState: x => x, isClozeParent: () => false, navigator: { onLine: true },
    parseSrsState: () => ({ fsrs: {}, sm2: {} }), parseSrsConfig: () => ({}), displayRating: x => x, fsrsW: [], DEFAULT_DESIRED_RETENTION: 0.9, DEFAULT_AI_PROMPT: '', DEFAULT_DYCONTEXT_PROMPT: '', URL, API: {} };
  vm.createContext(ctx);
  vm.runInContext(stripModules(read('ghostink-flashcards/js/notion-mapper.js')), ctx);
  vm.runInContext('Object.assign(Storage,{' + part('ghostink-flashcards/js/storage.js', '    async remapIds(', '    async put(store, value) {') + '});', ctx);
  vm.runInContext('Object.assign(app,{' + part('ghostink-flashcards/js/app.js', '    async applyIdMappings(', '    bind() {') + part('ghostink-flashcards/js/app.js', '    queueEntityId(', '    async queueOp(') + part('ghostink-flashcards/js/app.js', '    async resolveQueuedCreate(', '    renderConnection() {') + '});', ctx);
  return { app, disk, records, ctx, db };
}

test('GhostInk: one push maps deck, cloze, DyContext and block dependencies using the actual mapper', async () => {
  const deck = { id: 'tmp_deck', name: 'Deck' }, root = { tags: [], id: 'tmp_root', deckId: deck.id, name: 'Root' }, child = { tags: [], id: 'tmp_child', deckId: deck.id, name: 'Child', parentCard: root.id, dyRootCard: root.id, dyPrevCard: root.id };
  const ops = [{ id: 1, type: 'deck-upsert', payload: deck }, { id: 2, type: 'card-upsert', payload: root }, { id: 3, type: 'card-upsert', payload: child }, { id: 4, type: 'block-append', payload: { pageId: child.id, blocks: [] } }];
  const { app, ctx, disk } = ghostFixture(ops, [deck], [root, child]);
  const ids = [randomUUID(), randomUUID(), randomUUID()], sent = []; let index = 0, blockTarget;
  ctx.API.createPage = async (_source, props, options) => { await options.beforeSend(); sent.push(structuredClone(props)); return { id: ids[index++] }; };
  ctx.API.appendBlocks = async id => { blockTarget = id; };
  assert.equal((await app.pushQueue()).success, true, JSON.stringify([...disk.values()])); assert.equal(disk.size, 0);
  assert.equal(sent[2]['Deck'].relation[0].id, ids[0]);
  for (const field of ['Cloze Parent Card', 'DyContext Root Card', 'DyContext Previous Card']) assert.equal(sent[2][field].relation[0].id, ids[1]);
  assert.equal(blockTarget, ids[2]);
});

for (const deleted of [true, false]) {
  for (const found of [true, false]) {
    test(`GhostInk: recovery ${found ? 'links existing' : 'confirms absent'} page with local record ${deleted ? 'deleted' : 'edited'}`, async () => {
      const card = { id: 'tmp_card', name: 'Latest edit' }, pageId = randomUUID();
      const op = { id: 1, type: deleted ? 'card-delete' : 'card-upsert', payload: { id: card.id, name: 'Old content' }, uncertainCreate: true, status: 'failed', createAttempt: {} };
      const { app, ctx, disk, records } = ghostFixture([op], [], deleted ? [] : [card]);
      ctx.API.pageIdFromInput = value => value;
      ctx.API.getPage = async () => ({ object: 'page', id: pageId, parent: { data_source_id: app.state.settings.cardSource } });
      await app.resolveQueuedCreate(1, { pageInput: pageId, confirmedAbsent: !found });
      assert.equal(records.cards.size, deleted ? 0 : 1);
      if (deleted && !found) { assert.equal(disk.size, 0); return; }
      const queued = [...disk.values()][0];
      assert.equal(queued.status, 'pending'); assert.equal(queued.uncertainCreate, false);
      assert.equal(queued.type, deleted ? 'card-delete' : 'card-upsert');
      if (!deleted) assert.equal(queued.payload.name, 'Latest edit');
      assert.equal(queued.payload.notionId, found ? pageId : undefined);
    });
  }
}

test('GhostInk: disk work that postpones pull does not advance lastPull or lastSync', async () => {
  const old = '2026-11-01T00:00:00.000Z', writes = [];
  const app = { state: { lastPull: old, lastSync: old, queue: new Map(), settings: {} }, isReady: () => true, updateSyncButtonState() {}, renderConnection() {} };
  const ctx = { app, console: silent, navigator: { onLine: true }, MIN_PULL_INTERVAL_MS: 1, MIN_PUSH_INTERVAL_MS: 1, Storage: { getSyncQueue: async () => [{ id: 1, type: 'card-upsert' }], put: async (_store, value) => writes.push(value) } };
  vm.createContext(ctx); vm.runInContext('Object.assign(app,{' + part('ghostink-flashcards/js/app.js', '    async autoSyncTick() {', '    handleOnline() {') + part('ghostink-flashcards/js/app.js', '    async pullFromNotion(opts = {}) {', '    async reconcileClozeSubItems(') + '});', ctx);
  await app.autoSyncTick();
  assert.equal(app.state.lastPull, old); assert.equal(app.state.lastSync, old); assert.equal(writes.length, 0);
});

test('GhostInk: Escape leaves an active tooltip open; focusout still closes it', () => {
  const listeners = new Map(), classes = new Set(['hidden']);
  const tooltip = { ...element(), id: 'tooltip', offsetWidth: 100, offsetHeight: 20, classList: { add: c => classes.add(c), remove: c => classes.delete(c) } };
  const target = { dataset: { tip: 'Existing behavior' }, getAttribute: () => null, setAttribute() {}, removeAttribute() {}, getBoundingClientRect: () => ({ left: 100, width: 30, top: 100 }) };
  const ctx = { document: { querySelector: () => tooltip, addEventListener: (name, fn) => listeners.set(name, fn) }, window: { innerWidth: 1000, innerHeight: 800 }, setTimeout, clearTimeout };
  vm.createContext(ctx); vm.runInContext(stripModules(read('ghostink-flashcards/js/ui/tooltip.js')) + ';this.tooltip=Tooltip', ctx);
  ctx.tooltip.bind(); ctx.tooltip.show(target);
  listeners.get('keydown')?.({ key: 'Escape' });
  assert.equal(classes.has('hidden'), false);
  listeners.get('focusout')(); assert.equal(classes.has('hidden'), true);
});


test('GhostInk: late acknowledgment cannot restore a card deleted by another tab', async () => {
  const card = { id: randomUUID(), notionId: randomUUID(), name: 'Old content', tags: [] };
  const op = { id: 1, type: 'card-upsert', payload: card };
  const { app, ctx, disk, records } = ghostFixture([op], [], [card]);
  const wait = deferred(); let started = false, archived = 0;
  ctx.API.updatePage = async () => { started = true; await wait.promise; };
  ctx.API.archivePage = async () => { archived++; };
  const push = app.pushQueue(); await settleUntil(() => started);
  records.cards.delete(card.id); disk.delete(op.id);
  disk.set(2, { id: 2, type: 'card-delete', payload: { id: card.id, notionId: card.notionId } });
  wait.resolve(); await push;
  assert.equal(records.cards.size, 0); assert.equal(app.state.cards.size, 0);
  await app.pushQueue(); assert.equal(archived, 1); assert.equal(disk.size, 0); assert.equal(records.cards.size, 0);
});

test('GhostInk: recovery maps a durable card absent from this tab memory without duplication', async () => {
  const card = { id: 'tmp_card', name: 'Latest content', tags: [] }, remoteId = randomUUID();
  const op = { id: 1, type: 'card-upsert', payload: card, uncertainCreate: true, status: 'failed' };
  const { app, ctx, disk, records } = ghostFixture([op], [], [card]);
  app.state.cards.clear();
  ctx.API.pageIdFromInput = value => value;
  ctx.API.getPage = async () => ({ object: 'page', id: remoteId, parent: { data_source_id: app.state.settings.cardSource } });
  ctx.API.updatePage = async id => assert.equal(id, remoteId);
  await app.resolveQueuedCreate(op.id, { pageInput: remoteId }); await app.pushQueue();
  assert.equal(disk.size, 0); assert.equal(records.cards.size, 1);
  assert.equal(records.cards.get(remoteId).name, 'Latest content'); assert.equal(records.cards.get(card.id), undefined);
});

test('GhostInk: ID mapping rolls back records, references and outbox together', async () => {
  const card = { id: 'tmp_root', name: 'Root', tags: [] }, child = { id: 'tmp_child', parentCard: card.id, tags: [] };
  const op = { id: 1, type: 'card-upsert', payload: child };
  const { app, db, disk, records } = ghostFixture([op], [], [card, child]);
  db.failNextCommit = true;
  await assert.rejects(app.applyIdMappings({ cardIdMap: { [card.id]: randomUUID() } }));
  assert.ok(records.cards.get(card.id)); assert.equal(records.cards.get(child.id).parentCard, card.id);
  assert.equal(disk.get(1).payload.parentCard, card.id);
});


test('GhostInk: durable ID mapping preserves active card object ownership', async () => {
  const card = { id: 'tmp_card', name: 'Active', tags: [] }, other = { id: 'tmp_other', name: 'Other', tags: [] };
  const { app } = ghostFixture([], [], [card, other]);
  const active = app.state.cards.get(card.id), remoteId = randomUUID();
  app.state.selectedCard = active;
  await app.applyIdMappings({ cardIdMap: { [other.id]: remoteId } });
  assert.equal(app.state.cards.get(card.id), active); assert.equal(app.state.selectedCard, active);
  await app.applyIdMappings({ cardIdMap: { [card.id]: randomUUID() } });
  assert.equal(app.state.cards.get(active.id), active); assert.equal(app.state.selectedCard, active);
});

for (const outcome of ['success', 'rejected', 'unknown']) {
  test(`GhostInk: delete replacing an in-flight create retains correct ${outcome} outcome`, async () => {
    const card = { id: 'tmp_card', name: 'Delete during create', tags: [] };
    const op = { id: 1, type: 'card-upsert', payload: card };
    const { app, ctx, disk, records } = ghostFixture([op], [], [card]);
    const wait = deferred(), remoteId = randomUUID(); let started = false, archived = 0;
    Object.assign(app, { updateSyncButtonState() {}, renderConnectionDebounced() {}, requestAutoSyncSoon() {} });
    ctx.Storage.addToSyncQueue = async (operation, replaceIds) => {
      const id = Math.max(0, ...[...disk.values()].map(item => item.id)) + 1;
      await ctx.Storage.put('syncQueue', { ...operation, id });
      for (const old of replaceIds) disk.delete(old);
      return id;
    };
    vm.runInContext('Object.assign(app,{' + part('ghostink-flashcards/js/app.js', '    async queueOpLocked(', '    updateSyncButtonState() {') + '});', ctx);
    ctx.API.createPage = async (_source, _properties, options) => {
      await options.beforeSend(); started = true; await wait.promise;
      if (outcome !== 'success') throw Object.assign(Error('Simulated create failure'), { status: outcome === 'rejected' ? 400 : 503, createOutcomeUnknown: outcome === 'unknown' });
      return { id: remoteId };
    };
    ctx.API.archivePage = async id => { assert.equal(id, remoteId); archived++; };
    const push = app.pushQueue(); await settleUntil(() => started);
    records.cards.delete(card.id); app.state.cards.delete(card.id);
    await app.queueOpLocked({ type: 'card-delete', payload: { id: card.id } });
    assert.ok([...disk.values()][0].createAttempt);
    wait.resolve(); await push;
    const replacement = [...disk.values()][0];
    if (outcome === 'unknown') {
      assert.equal(replacement.uncertainCreate, true); assert.equal(replacement.status, 'failed');
    } else if (outcome === 'rejected') {
      assert.equal(replacement.createAttempt, undefined); assert.equal(replacement.status, 'pending');
      await app.pushQueue(); assert.equal(disk.size, 0);
    } else {
      assert.equal(replacement.payload.notionId, remoteId);
      await app.pushQueue(); assert.equal(archived, 1); assert.equal(disk.size, 0);
    }
    assert.equal(records.cards.size, 0);
  });
}
