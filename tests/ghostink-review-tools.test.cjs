'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const load = name => import(pathToFileURL(path.join(root, 'ghostink-flashcards/js', name)));
const engine = load('review-tools.js');
const config = load('config.js');
const now = new Date(); now.setHours(12, 0, 0, 0);
const deck = { id: 'd', name: 'Study', algorithm: 'FSRS', srsConfig: {} };
function card(id, due, extra = {}) {
    return { id, deckId: 'd', name: id, type: 'Front-Back', srsState: { learning: { state: 'review' } },
        fsrs: { dueDate: due.toISOString(), lastReview: new Date(+due - 10 * 86400000).toISOString(), stability: 10, difficulty: 5 },
        sm2: {}, reviewHistory: [], ...extra };
}
const options = extra => ({ deckIds: ['d'], ...extra });

test('flatten enforces a combined target, preserves learning and new cards, and never advances reviews', async () => {
    const t = await engine;
    const cards = Array.from({ length: 7 }, (_, i) => card('c' + i, now));
    cards.push(card('learning', now, { srsState: { learning: { state: 'learning', due: now.toISOString() } } }));
    cards.push(card('new', now, { srsState: { learning: { state: 'new' } }, fsrs: {} }));
    cards.push(card('suspended', now, { suspended: 1 }));
    const original = structuredClone(cards);
    const plan = t.createReviewPlan(cards, [deck], options({ kind: 'flatten', dailyTarget: 2 }), now);
    assert.deepEqual(cards, original);
    assert.equal(plan.changes.length, 5);
    assert.deepEqual(plan.after.rows.slice(0, 4).map(row => row.reviews), [2, 2, 2, 1]);
    assert.equal(plan.after.rows[0].learning, 1);
    assert.equal(plan.after.newCards, 1);
    assert.ok(plan.changes.every(row => Date.parse(row.newDue) >= Date.parse(row.oldDue)));
});

test('flatten validates scope, targets, Easy Days and time bounds', async () => {
    const t = await engine;
    assert.throws(() => t.createReviewPlan([], [deck], options({ kind: 'flatten', dailyTarget: 0 }), now), /Daily target/);
    assert.throws(() => t.createReviewPlan([], [deck], { kind: 'flatten', dailyTarget: 2, deckIds: [] }, now), /Choose/);
    const unavailable = { ...deck, srsConfig: { easyDays: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] } };
    assert.throws(() => t.createReviewPlan([card('a', now)], [unavailable], options({ kind: 'flatten', dailyTarget: 2 }), now), /cannot be met/);
});

test('break redistributes existing reviews and persists a policy even with no cards', async () => {
    const t = await engine;
    const end = t.addDays(now, 2);
    const cards = [card('overdue', t.addDays(now, -2)), card('today', now), card('during', end), card('later', t.addDays(end, 1))];
    const plan = t.createReviewPlan(cards, [deck], options({ kind: 'break', start: t.dateKey(now), end: t.dateKey(end), spreadDays: 3 }), now);
    assert.equal(plan.changes.length, 3);
    assert.equal(plan.deckChanges.length, 1);
    assert.ok(plan.changes.every(row => t.dateKey(row.newDue) > t.dateKey(end)));
    assert.deepEqual(plan.after.rows.slice(3, 6).map(row => row.reviews), [2, 1, 1]);
    const empty = t.createReviewPlan([], [deck], options({ kind: 'break', start: t.dateKey(now), end: t.dateKey(end), spreadDays: 3 }), now);
    assert.equal(empty.deckChanges.length, 1);
    const changedDeck = { ...deck, ...empty.deckChanges[0].after };
    const due = t.adjustedReviewDue(card('future', end), changedDeck, []);
    assert.ok(t.dateKey(due) > t.dateKey(end));
    assert.throws(() => t.createReviewPlan([], [deck], options({ kind: 'break', start: t.dateKey(end), end: t.dateKey(now), spreadDays: 3 }), now), /must start/);
});

test('sibling spacing uses cloze parent and Anki note relationships, without moving unrelated or learning cards', async () => {
    const t = await engine;
    const cards = [card('a', now, { parentCard: 'parent' }), card('b', now, { parentCard: 'parent' }), card('c', now),
        card('learning', now, { parentCard: 'parent', srsState: { learning: { state: 'learning', due: now.toISOString() } } })];
    const plan = t.createReviewPlan(cards, [deck], options({ kind: 'disperse', gapDays: 1 }), now);
    assert.equal(plan.changes.length, 1);
    assert.equal(plan.changes[0].id, 'a');
    assert.ok(t.dateKey(plan.changes[0].newDue) > t.dateKey(now));
    assert.equal(t.siblingKey({ ankiGuid: 'same-note' }), 'anki:same-note');
    assert.equal(t.siblingKey({ id: 'unrelated' }), null);
});

test('Hard repair changes only selected study dates, preserves originals, and rebuilds FSRS without fake reviews', async () => {
    const t = await engine;
    const at = day => new Date(+t.addDays(now, day) + 8 * 3600000).toISOString();
    const history = [ { at: at(-3), rating: 'good', ms: 20 }, { at: at(-2), rating: 'hard', ms: 30 }, { at: at(-1), rating: 'good', ms: 40 } ];
    const c = card('a', t.addDays(now, 2), { reviewHistory: history });
    const plan = t.createReviewPlan([c], [deck], options({ kind: 'remedy', start: t.dateKey(t.addDays(now, -2)), end: t.dateKey(t.addDays(now, -2)) }), now);
    assert.equal(plan.correctedReviews, 1);
    assert.equal(plan.changes[0].after.reviewHistory.length, history.length);
    const repaired = plan.changes[0].after.reviewHistory[1];
    assert.equal(repaired.rating, 'again'); assert.equal(repaired.originalRating, 'hard');
    assert.equal(repaired.at, history[1].at); assert.equal(repaired.ms, history[1].ms);
    assert.ok(plan.changes[0].after.fsrs.stability > 0);
    assert.deepEqual(c.reviewHistory, history);
    assert.equal(t.createReviewPlan([c], [{ ...deck, algorithm: 'SM-2' }], options({ kind: 'remedy', start: t.dateKey(t.addDays(now, -2)), end: t.dateKey(now) }), now).changes.length, 0);
});

test('Notion round trip preserves correction audit metadata and legacy compact reviews', async () => {
    const { compactReviewHistory, parseReviewHistory } = await load('notion-mapper.js');
    const history = [{ rating: 'again', at: '2026-11-10T16:00:00.000Z', ms: 1234, phase: 'review', originalRating: 'hard', correctedAt: '2026-11-14T12:00:00.000Z', correctionId: 'audit-1' }];
    assert.deepEqual(parseReviewHistory(compactReviewHistory(history)), history);
    const legacy = [{ rating: 'good', at: '2026-11-10T16:00:00.000Z', ms: 40 }];
    assert.deepEqual(parseReviewHistory(compactReviewHistory(legacy)), legacy);
    const { NotionMapper } = await load('notion-mapper.js');
    const { parseSrsConfig } = await config;
    const srsConfig = parseSrsConfig({ reviewTools: { breaks: [{ start: '2026-11-15', end: '2026-11-20', spreadDays: 7 }] } });
    const props = NotionMapper.deckProps({ ...deck, name: '', srsConfig });
    assert.deepEqual(JSON.parse(props['SRS Config'].rich_text.map(item => item.text.content).join('')).reviewTools, srsConfig.reviewTools);
});

test('short-term statistics count only consecutive valid pairs and require evidence for recommendations', async () => {
    const t = await engine;
    const cards = Array.from({ length: 20 }, (_, i) => card('s' + i, now, { reviewHistory: [
        { rating: 'again', at: '2026-11-10T12:00:00Z' }, { rating: 'good', at: '2026-11-10T12:10:00Z' },
        { rating: 'again', at: '2026-11-12T12:00:00Z' }
    ] }));
    const stats = t.stepsStats(cards);
    assert.equal(stats.total, 20); assert.equal(stats.buckets[2].passed, 20);
    assert.equal(stats.sequences[0].medianMinutes, 10);
    assert.equal(t.recommendSteps(stats).step, '10m');
    assert.equal(t.recommendSteps(t.stepsStats(cards.slice(0, 19))), null);
});

test('focus clock excludes pause time, emits one reminder/reveal, and cannot act on a replacement card', async () => {
    const { FocusClock } = await engine;
    let ms = 0, current = 'a', reminders = 0, reveals = 0;
    const clock = new FocusClock({ now: () => ms, isCurrent: id => id === current, remind: () => reminders++, reveal: () => reveals++ });
    clock.start('a', { remindSeconds: 2, revealSeconds: 4, autoReveal: true });
    ms = 1000; clock.pause(); ms = 100000; assert.equal(clock.tick(), null);
    clock.resume(); ms += 1100; clock.tick(); clock.tick(); assert.equal(reminders, 1);
    ms += 2000; clock.tick(); clock.tick(); assert.equal(reveals, 1);
    clock.start('a', { remindSeconds: 1, revealSeconds: 2, autoReveal: true }); current = 'b'; ms += 10000;
    assert.equal(clock.tick(), null); assert.equal(reveals, 1);
    clock.stop(); assert.equal(clock.cardId, null);
});

test('study dates and day movement handle the 4 AM boundary and daylight saving transitions', async () => {
    const t = await engine;
    assert.equal(t.dateKey(new Date(2026, 10, 14, 3, 59)), '2026-11-13');
    assert.equal(t.dateKey(new Date(2026, 10, 14, 4)), '2026-11-14');
    assert.equal(t.dateKey(t.addDays(new Date(2026, 2, 7, 12), 1)), '2026-03-08');
    assert.equal(t.addDays(new Date(2026, 2, 7, 12), 1).getHours(), 4);
    assert.throws(() => t.inputDate('2026-02-30'), /valid date/);
});

function transactionDB(seed) {
    const stores = new Map(['cards', 'decks', 'syncQueue', 'meta'].map(name => [name, new Map((seed[name] || []).map(item => [item.id ?? item.key, structuredClone(item)]))]));
    let failNext = false;
    return { stores, fail() { failNext = true; }, transaction(names) {
        const staged = new Map(names.map(name => [name, structuredClone(stores.get(name))]));
        const shouldFail = failNext; failNext = false;
        let active = true, pending = 0, scheduled = false;
        const tx = { error: null, abort() { if (!active) return; active = false; setImmediate(() => tx.onabort?.()); },
            objectStore(name) {
                const records = staged.get(name);
                return { getAll: () => request(() => [...records.values()]), get: id => request(() => records.get(id)),
                    put: item => request(() => records.set(item.id ?? item.key, structuredClone(item))),
                    delete: id => request(() => records.delete(id)),
                    add: item => request(() => { const id = Math.max(0, ...[...records.keys()].filter(key => typeof key === 'number')) + 1; records.set(id, { ...structuredClone(item), id }); return id; }) };
            }
        };
        function complete() {
            if (!active || pending || scheduled) return;
            scheduled = true; setImmediate(() => {
                scheduled = false; if (!active || pending) return;
                if (shouldFail) { tx.abort(); return; }
                for (const [name, values] of staged) stores.set(name, values);
                active = false; tx.oncomplete?.();
            });
        }
        function request(fn) {
            const req = {}; pending++; setImmediate(() => {
                if (!active) return;
                try { req.result = structuredClone(fn()); req.onsuccess?.(); }
                catch (error) { tx.error = error; tx.onerror?.(); tx.abort(); }
                pending--; complete();
            }); return req;
        }
        complete(); return tx;
    } };
}
async function storageFixture() {
    const t = await engine;
    const { Storage: prototype } = await load('storage.js');
    const cards = [card('a', now), card('b', now), card('c', now)];
    const db = transactionDB({ cards, decks: [deck], syncQueue: [{ id: 1, type: 'card-upsert', payload: cards[2] }] });
    const storage = { ...prototype, db, ensureReady: async () => {} };
    const plan = t.createReviewPlan(cards, [deck], options({ kind: 'flatten', dailyTarget: 1 }), now);
    return { db, storage, plan, cards, t };
}

test('atomic apply persists cards, outbox and reloadable undo; undo preserves later text edits', async () => {
    const { db, storage, plan, t } = await storageFixture();
    await storage.commitReviewPlan(plan);
    assert.equal(db.stores.get('syncQueue').size, 2);
    const saved = db.stores.get('meta').get(t.REVIEW_UNDO_KEY).value;
    assert.equal(saved.id, plan.id);
    const changed = db.stores.get('cards').get('c'); changed.name = 'Edited in Notion';
    await storage.commitReviewPlan(saved, { undo: true });
    assert.equal(db.stores.get('cards').get('c').name, 'Edited in Notion');
    assert.equal(db.stores.get('cards').get('c').fsrs.dueDate, plan.changes.find(row => row.id === 'c').before.fsrs.dueDate);
    assert.equal(db.stores.get('meta').get(t.REVIEW_UNDO_KEY).value, null);
});

test('an aborted transaction retains the prior cards, queue and undo record', async () => {
    const { db, storage, plan } = await storageFixture();
    const before = structuredClone(db.stores);
    db.fail(); await assert.rejects(storage.commitReviewPlan(plan), /cancelled/);
    assert.deepEqual(db.stores, before);
});

test('stale previews and undo after newer reviews are rejected without partial writes', async () => {
    const fixture = await storageFixture();
    fixture.db.stores.get('cards').get('a').reviewHistory.push({ rating: 'again', at: now.toISOString(), ms: 2 });
    await assert.rejects(fixture.storage.commitReviewPlan(fixture.plan), /schedule changed/);
    assert.equal(fixture.db.stores.get('syncQueue').size, 1);
    const { db, storage, plan } = await storageFixture();
    await storage.commitReviewPlan(plan);
    db.stores.get('cards').get('c').reviewHistory.push({ rating: 'good', at: now.toISOString(), ms: 2 });
    const before = structuredClone(db.stores);
    await assert.rejects(storage.commitReviewPlan(plan, { undo: true }), /newer reviews/);
    assert.deepEqual(db.stores, before);
});

test('preview fingerprints treat hydrated defaults as equivalent to stored cards', async () => {
    const { t, storage, db } = await storageFixture();
    const cards = [...db.stores.get('cards').values()];
    const hydrated = cards.map(c => ({ ...c, fsrs: t.schedulingSnapshot(c).fsrs, sm2: t.schedulingSnapshot(c).sm2 }));
    const plan = t.createReviewPlan(hydrated, [deck], options({ kind: 'flatten', dailyTarget: 1 }), now);
    await storage.commitReviewPlan(plan);
    assert.equal(db.stores.get('meta').get(t.REVIEW_UNDO_KEY).value.id, plan.id);
});

test('pending unknown creates remain blocked when a review operation replaces their payload', async () => {
    const { t, storage, db, plan } = await storageFixture();
    db.stores.get('syncQueue').set(1, { id: 1, type: 'card-upsert', payload: db.stores.get('cards').get('c'), uncertainCreate: true });
    await storage.commitReviewPlan(plan);
    const queued = [...db.stores.get('syncQueue').values()].find(op => op.payload.id === 'c');
    assert.equal(queued.status, 'failed'); assert.equal(queued.uncertainCreate, true);
    assert.ok(db.stores.get('meta').get(t.REVIEW_UNDO_KEY).value);
});

test('same-session hiding respects the preference and study date, without changing sibling due dates', async () => {
    const { ReviewToolsUI: ui } = await load('review-tools-ui.js');
    const t = await engine;
    const app = { ...ui, state: { settings: { reviewTools: { burySiblings: true } }, session: {} } };
    const a = card('a', now, { parentCard: 'parent' }), b = card('b', now, { parentCard: 'parent' });
    const due = b.fsrs.dueDate;
    app.noteSessionSibling(a);
    assert.equal(app.isSessionSiblingHidden(b), true);
    assert.equal(b.fsrs.dueDate, due);
    app.state.session.siblingDay = t.dateKey(t.addDays(new Date(), -1));
    assert.equal(app.isSessionSiblingHidden(b), false);
    app.state.settings.reviewTools.burySiblings = false; app.noteSessionSibling(a);
    assert.equal(app.isSessionSiblingHidden(b), false);
});

test('hidden modal markup does not pause Focus; visible dialogs and recording do', async () => {
    const { ReviewToolsUI: ui } = await load('review-tools-ui.js');
    const { FocusClock } = await engine;
    const previous = global.document;
    let visible = false, ms = 0, recording = false;
    const nodes = new Map(['focusElapsed', 'focusPause', 'focusStatus'].map(id => ['#' + id, { textContent: '', setAttribute() {} }]));
    global.document = { hidden: false, querySelector: selector => nodes.get(selector), querySelectorAll: () => [{ getClientRects: () => visible ? [1] : [] }] };
    try {
        const clock = new FocusClock({ now: () => ms, isCurrent: () => true, remind() {}, reveal() {} });
        clock.start('a', { remindSeconds: 20, autoReveal: false });
        const app = { state: { activeTab: 'study' }, focusClock: clock, isMicActive: () => recording };
        ui.tickFocus.call(app); assert.equal(clock.paused, false);
        ms = 1000; visible = true; ui.tickFocus.call(app); assert.equal(clock.paused, true);
        ms = 10000; visible = false; ui.tickFocus.call(app); assert.equal(clock.elapsed, 1000);
        recording = true; ui.tickFocus.call(app); assert.equal(clock.paused, true);
    } finally { global.document = previous; }
});

test('Notion ID mapping keeps durable undo and cloze relationships usable', async () => {
    const { t, plan } = await storageFixture();
    plan.changes[0].before.parentCard = 'local-parent'; plan.changes[0].after.parentCard = 'local-parent';
    const mapped = t.remapReviewUndo(plan, { d: 'notion-deck' }, { b: 'notion-card', 'local-parent': 'notion-parent' });
    assert.deepEqual(mapped.deckIds, ['notion-deck']);
    assert.equal(mapped.changes[0].id, 'notion-card');
    assert.equal(mapped.changes[0].after.deckId, 'notion-deck');
    assert.equal(mapped.changes[0].after.parentCard, 'notion-parent');
    assert.equal(plan.changes[0].id, 'b');
});

test('undo tolerates Notion history timestamp precision and SRS State normalization', async () => {
    const { db, storage, plan, t } = await storageFixture();
    await storage.commitReviewPlan(plan);
    for (const row of plan.changes) {
        const c = db.stores.get('cards').get(row.id);
        c.srsState = { ...c.srsState, fsrs: { difficulty: c.fsrs.difficulty, stability: c.fsrs.stability, retrievability: c.fsrs.retrievability } };
    }
    await storage.commitReviewPlan(plan, { undo: true });
    const a = card('precision', now, { reviewHistory: [{ rating: 'hard', at: '2026-11-10T12:00:00.123Z', ms: 12 }] });
    const b = structuredClone(a); b.reviewHistory[0].at = '2026-11-10T12:00:00.000Z';
    assert.equal(t.schedulingSignature(a), t.schedulingSignature(b));
    assert.equal(t.schedulingSnapshot(a).reviewHistory[0].at, '2026-11-10T12:00:00.123Z');
});
