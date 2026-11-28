'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('node:crypto').webcrypto;
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const html = read('photo-chronicles/index.html');
function section(start, end) {
  const a = html.indexOf(start), b = html.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a);
  return html.slice(a, b);
}
function load(file, name, globals = {}) {
  const ctx = vm.createContext({ crypto, Blob, console, ...globals });
  vm.runInContext(read(file) + `\nglobalThis.subject = ${name};`, ctx);
  return ctx.subject;
}
function duplicates(data = [{ id: 'diary', entries: [] }]) {
  const Storage = { dataRevision: 0, getData: () => structuredClone(data), setData(value) { data = structuredClone(value); this.dataRevision++; } };
  const subject = load('photo-chronicles/photo-duplicates.js', 'PhotoDuplicates', { Storage });
  return { subject, Storage };
}

test('duplicate identity uses original bytes, including renamed files', async () => {
  const { subject } = duplicates();
  const hash = await subject.fingerprint(new Blob(['original photo']));
  assert.equal(hash.originalHash, require('node:crypto').createHash('sha256').update('original photo').digest('hex'));
  assert.equal(subject.match(hash, await subject.fingerprint(new Blob(['original photo']))), 'exact');
  assert.equal(subject.match(hash, await subject.fingerprint(new Blob(['edited photo']))), null);
});

test('legacy original hashes match, but cached copies and identical previews do not', async () => {
  const { subject } = duplicates();
  const hash = await subject.fingerprint(new Blob(['original']));
  const legacy = { version: 1, fileHash: hash.originalHash, previewHash: 'small-preview' };
  assert.equal(subject.match(hash, legacy), 'exact');
  assert.equal(subject.match(legacy, hash), 'exact');
  assert.equal(subject.match(hash, { version: 1, fileHash: hash.originalHash, previewHash: null }), null);
  assert.equal(subject.match(legacy, { version: 1, fileHash: 'different-original', previewHash: 'small-preview' }), null);
  assert.equal(subject.match(hash, { version: 2, originalHash: 'small-preview' }), null);
  assert.equal(subject.match(hash, { version: 3, originalHash: hash.originalHash }), null);
});

test('original hashes remain indexed after previews change and cached entries are pruned', async () => {
  const { subject, Storage } = duplicates();
  const hash = await subject.fingerprint(new Blob(['original']));
  Storage.setData([{ id: 'diary', entries: [{ id: 'entry', title: 'Edited collage', photoFingerprints: [hash], photoDataURL: 'changed-preview' }] }]);
  const indexed = Storage.getData();
  subject.remember(indexed[0]);
  Storage.setData(indexed);
  const data = Storage.getData();
  data[0].entries = [];
  Storage.setData(data);
  assert.equal(subject.find(hash, 'diary').title, 'Edited collage');
  assert.equal(subject.find(hash, 'other-diary'), null);
  assert.equal(subject.find(hash, 'other-diary', [{ fingerprint: hash, name: 'renamed.jpg' }]).location, 'this selection');
  data[0].entries = [{ id: 'entry', deletedLocally: true }];
  subject.remember(data[0]);
  Storage.setData(data);
  assert.equal(subject.find(hash, 'diary'), null);
});

function batchHarness({ badDraw = false, badEncode = false } = {}) {
  const events = [], canvases = [], urls = new Map();
  let active = 0, sequence = 0;
  class Image {
    naturalWidth = 6000;
    naturalHeight = 4000;
    set src(value) {
      if (this.url) active--;
      this.url = value;
      if (!value) { events.push('release'); return; }
      assert.equal(active, 0, 'previous full-size image must be released');
      active++;
      queueMicrotask(async () => (await urls.get(value).text()) === 'broken' ? this.onerror(new Error('decode')) : this.onload());
    }
  }
  const { subject: PhotoDuplicates, Storage } = duplicates();
  const nodes = new Map();
  const document = { createElement() {
    const canvas = { width: 0, height: 0, getContext: () => ({ drawImage(image) {
      events.push('draw');
      assert.ok(urls.has(image.url), 'file URL must remain valid until drawn');
      if (badDraw) throw new Error('draw failed');
    } }) };
    canvases.push(canvas);
    return canvas;
  }, getElementById(id) {
    if (!nodes.has(id)) nodes.set(id, { classList: { toggle() {} }, remove() {} });
    return nodes.get(id);
  } };
  const UTILS = {
    id: () => String(++sequence), toLocalISO: date => date.toISOString(), localToUTC: value => value,
    canvasToBlob: async () => { assert.equal(active, 0); if (badEncode) throw new Error('encode failed'); return new Blob(['preview'], { type: 'image/webp' }); },
    compressToLimit: async () => { assert.equal(active, 0); return new Blob(['compressed upload'], { type: 'image/webp' }); }
  };
  const assets = new Map();
  const App = { state: {}, getMaxUploadPixels: () => 24000000, getUploadCapBytes: () => 5000000, renderSidebar() {}, renderDiaryView() {}, showToast() {} };
  Storage.saveEntry = (_id, entry) => { const data = Storage.getData(); data[0].entries.push(entry); PhotoDuplicates.remember(data[0]); Storage.setData(data); return true; };
  const subject = load('photo-chronicles/batch-entries.js', 'BatchEntries', {
    Image, document, UTILS, PhotoDuplicates, Storage, App,
    PhotoMetadata: { createdAt: async () => null },
    ImageStore: { isAvailable: () => true, set: async (key, blob) => assets.set(key, blob), del: async key => assets.delete(key) },
    SyncManager: { syncCurrentDiary() {} },
    URL: { createObjectURL(file) { const url = `blob:${++sequence}`; urls.set(url, file); return url; }, revokeObjectURL(url) { events.push('revoke'); urls.delete(url); } }
  });
  subject.render = function () { this.refreshMatches(); };
  subject.updateRow = () => {};
  subject.session = { diaryId: 'diary', items: [], reading: false, saving: false };
  return { subject, events, canvases, urls, Storage, PhotoDuplicates, active: () => active };
}

test('batch draws before revoking URLs and releases decoded images between photos', async () => {
  const h = batchHarness();
  for (let i = 0; i < 3; i++) await h.subject.encode(new Blob(['photo']), { maxPixels: 350 * 350, maxSide: 350, quality: 0.65 });
  assert.equal(h.active(), 0);
  assert.equal(h.urls.size, 0);
  assert.ok(h.canvases.every(canvas => canvas.width === 1 && canvas.height === 1));
  assert.deepEqual(h.events, Array(3).fill(['draw', 'release', 'revoke']).flat());
});

test('batch failures release image URLs and encoding canvases', async () => {
  for (const options of [{ badDraw: true }, { badEncode: true }]) {
    const h = batchHarness(options);
    await assert.rejects(h.subject.encode(new Blob(['photo']), { maxPixels: 350 * 350, quality: 0.65 }));
    assert.equal(h.active(), 0);
    assert.equal(h.urls.size, 0);
    assert.equal(h.canvases[0].width, 1);
  }
});

test('batch import continues after a bad photo and saves original hashes with compressed assets', async () => {
  const h = batchHarness();
  const good = new Blob(['original'], { type: 'image/jpeg' }); good.name = 'original.jpg';
  const bad = new Blob(['broken']); bad.name = 'broken.jpg';
  const renamed = new Blob(['original'], { type: 'image/jpeg' }); renamed.name = 'renamed.jpg';
  await h.subject.select({ target: { files: [bad, good, renamed], value: 'selected' } });
  const [failed, first, duplicate] = h.subject.session.items;
  assert.match(failed.error, /Could not read/);
  assert.equal(first.ready, true);
  assert.equal(duplicate.duplicate.kind, 'exact');
  assert.equal(h.active(), 0);
  await h.subject.save();
  const entry = h.Storage.getData()[0].entries[0];
  assert.equal(entry.photoFingerprints[0].originalHash, (await h.PhotoDuplicates.fingerprint(good)).originalHash);
  assert.equal(h.PhotoDuplicates.find(await h.PhotoDuplicates.fingerprint(good), 'diary').kind, 'exact');
  assert.equal(h.PhotoDuplicates.find(await h.PhotoDuplicates.fingerprint(new Blob(['compressed upload'])), 'diary'), null);
  assert.equal(h.subject.session.items.length, 1);
  assert.equal(h.subject.session.items[0], failed);
});

function uploadHarness(type, fail = false) {
  const calls = [];
  const ctx = vm.createContext({ Blob, FormData, URL, URLSearchParams, console,
    NOTE_RICH_TEXT_CHUNK_SIZE: 1900, NOTE_RICH_TEXT_MAX_CHUNKS: 100,
    PHOTO_INDEX_FULL_SYNC_INTERVAL_MS: 24 * 60 * 60 * 1000,
    LOCAL_SYNCED_ENTRY_LIMIT: 25,
    PhotoDuplicates: duplicates().subject,
    Storage: { getSettings: () => ({ authToken: 'test-token' }) },
    App: { state: {}, getUploadBlob: async () => new Blob(['encoded'], { type }) },
    fetch: async (url, options) => { calls.push({ url, options }); return { ok: !fail, status: 400, json: async () => fail ? { message: 'Invalid image data' } : {} }; }
  });
  vm.runInContext(section('        const UTILS = {', '        const ImageStore = {') + section('        const API = {', '        const SyncManager = {') + 'globalThis.API = API;', ctx);
  vm.runInContext(section('        const SyncManager = {', '        const App = {') + 'globalThis.SyncManager = SyncManager;', ctx);
  ctx.SyncManager.ensureClientEntryIdProperty = async () => false;
  ctx.API.request = async (method, endpoint, body) => {
    calls.push({ endpoint, body });
    return endpoint === '/file_uploads' ? { id: 'file-id', upload_url: 'https://example.test/upload' } : { id: 'page-id' };
  };
  return { ctx, calls };
}

for (const [type, extension] of [['image/webp', 'webp'], ['image/png', 'png'], ['image/jpeg', 'jpg']]) {
  test(`Notion upload uses the actual ${type} format and one filename for both requests`, async () => {
    const { ctx, calls } = uploadHarness(type);
    await ctx.SyncManager.pushEntryToNotion('db', { id: 'e', title: 'Photo', date: '2026-11-14T12:00:00Z' });
    const created = calls.find(call => call.endpoint === '/file_uploads');
    const sent = calls.find(call => call.url);
    const file = sent.options.body.get('file');
    assert.equal(created.body.content_type, type);
    assert.ok(created.body.filename.endsWith('.' + extension));
    assert.equal(file.name, created.body.filename);
    assert.equal(file.type, type);
    assert.equal(calls.find(call => call.endpoint === '/pages').body.properties.Files.files[0].file_upload.id, 'file-id');
  });
}

test('an image upload error rejects sync without creating a text-only page', async () => {
  const { ctx, calls } = uploadHarness('image/webp', true);
  await assert.rejects(ctx.SyncManager.pushEntryToNotion('db', { id: 'e', title: 'Photo' }), /Invalid image data/);
  assert.equal(calls.some(call => call.endpoint === '/pages'), false);
});

test('the 25-preview limit retains hashes for every uploaded entry', () => {
  const { subject: PhotoDuplicates } = duplicates();
  const evicted = [];
  const ctx = vm.createContext({ PhotoDuplicates, LOCAL_SYNCED_ENTRY_LIMIT: 25, Storage: { cleanupEntryAssets: entry => evicted.push(entry) } });
  vm.runInContext('Object.assign(Storage, {' + section('            pruneDiaryEntries:', '            saveDiary:') + '});', ctx);
  const diary = { id: 'diary', entries: Array.from({ length: 250 }, (_, i) => ({
    id: `entry-${i}`, notionId: `page-${i}`, synced: true, title: `Photo ${i}`, date: new Date(2026, 0, i + 1).toISOString(),
    photoFingerprints: [{ version: 2, originalHash: i.toString(16).padStart(64, '0') }]
  })) };
  const oldestHash = diary.entries[0].photoFingerprints[0];
  ctx.Storage.pruneDiaryEntries(diary);
  assert.equal(diary.entries.length, 25);
  assert.equal(evicted.length, 225);
  assert.equal(Object.keys(diary.photoIndex).length, 250);
  const { subject } = duplicates([diary]);
  assert.equal(subject.find(oldestHash, 'diary').title, 'Photo 0');
  PhotoDuplicates.remember(diary);
  assert.equal(Object.keys(diary.photoIndex).length, 250);
});

test('uploaded hashes are stored in Notion independently of image optimization', async () => {
  const { ctx, calls } = uploadHarness('image/webp');
  const fingerprint = await ctx.PhotoDuplicates.fingerprint(new Blob(['original jpeg bytes']));
  await ctx.SyncManager.pushEntryToNotion('db', { id: 'e', title: 'Photo', photoFingerprints: [fingerprint] });
  const setup = calls.find(call => call.endpoint === '/data_sources/db' && call.body?.properties);
  assert.ok(setup.body.properties['Original Photo Hashes'].rich_text);
  const props = calls.find(call => call.endpoint === '/pages').body.properties;
  assert.equal(props['Original Photo Hashes'].rich_text[0].text.content, fingerprint.originalHash);
  const restored = ctx.PhotoDuplicates.deserialize(props['Original Photo Hashes'].rich_text[0].text.content);
  assert.equal(ctx.PhotoDuplicates.match(fingerprint, restored[0]), 'exact');
});

test('hash metadata failures keep photo uploads pending instead of silently losing their original hashes', async () => {
  const { ctx, calls } = uploadHarness('image/webp');
  ctx.API.request = async () => { throw new Error('Schema permission denied'); };
  await assert.rejects(ctx.SyncManager.pushEntryToNotion('db', {
    id: 'e', photoFingerprints: [{ version: 2, originalHash: 'a'.repeat(64) }]
  }), /Schema permission denied/);
  assert.equal(calls.length, 0, 'image content must not upload before schema validation');
});

function remotePage(i) {
  return { id: `page-${i}`, last_edited_time: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(), properties: {
    Name: { title: [{ plain_text: `Photo ${i}` }] }, Date: { date: { start: '2026-11-14T12:00:00Z' } },
    'Original Photo Hashes': { rich_text: [{ plain_text: i.toString(16).padStart(64, '0') }] }
  } };
}

function indexHarness(initial = [{ id: 'diary', dataSourceId: 'db', entries: [] }]) {
  const { ctx } = uploadHarness('image/webp');
  const calls = [], cleaned = [];
  let data = structuredClone(initial), writes = 0;
  ctx.Storage.dataRevision = 0;
  ctx.Storage.getData = () => structuredClone(data);
  ctx.Storage.setData = value => { value.forEach(diary => ctx.PhotoDuplicates.remember(diary)); data = structuredClone(value); writes++; ctx.Storage.dataRevision++; };
  ctx.Storage.cleanupEntryAssets = entry => cleaned.push(entry.id);
  const schema = { properties: {
    Name: { id: 'title', type: 'title' }, Date: { id: 'date-id', type: 'date' },
    'Original Photo Hashes': { id: 'hash-id', type: 'rich_text' }
  } };
  ctx.API.request = async (method, endpoint, body) => {
    calls.push({ method, endpoint, body });
    if (method === 'GET') return schema;
    let pages = Array.from({ length: 250 }, (_, i) => remotePage(i));
    const since = body.filter?.last_edited_time?.on_or_after;
    if (since) pages = pages.filter(page => page.last_edited_time >= since);
    if (body.sorts?.[0]?.direction === 'descending') pages.sort((a, b) => b.last_edited_time.localeCompare(a.last_edited_time));
    const offset = Number(body.start_cursor || 0);
    const hasMore = offset + 100 < pages.length;
    return { results: pages.slice(offset, offset + 100), has_more: hasMore, next_cursor: hasMore ? String(offset + 100) : null };
  };
  return { ctx, calls, cleaned, writes: () => writes };
}

test('a fresh device restores all 250 hashes through paginated metadata queries without caching images', async () => {
  const { ctx, calls } = indexHarness();
  await ctx.SyncManager.syncPhotoIndex('diary');
  const diary = ctx.Storage.getData()[0];
  assert.equal(diary.entries.length, 0);
  assert.equal(Object.keys(diary.photoIndex).length, 250);
  assert.equal(diary.photoIndex['page-0'].fingerprints[0].originalHash, '0'.repeat(64));
  assert.ok(diary.photoIndexSyncedAt);
  const queries = calls.filter(call => call.method === 'POST');
  assert.equal(queries.length, 3);
  assert.deepEqual(queries.map(call => call.body.start_cursor), [undefined, '100', '200']);
  const params = new URL('https://example.test' + queries[0].endpoint).searchParams;
  assert.deepEqual(params.getAll('filter_properties'), ['title', 'date-id', 'hash-id']);
});

test('a partial or capped remote scan leaves the previous index intact', async () => {
  for (const failure of ['network', 'cap', 'cursor']) {
    const { ctx } = indexHarness([{ id: 'diary', dataSourceId: 'db', entries: [], photoIndex: { old: { fingerprints: [{ version: 2, originalHash: 'f'.repeat(64) }], notionId: 'old' } } }]);
    const request = ctx.API.request;
    ctx.API.request = async (method, endpoint, body) => {
      const response = await request(method, endpoint, body);
      if (body?.start_cursor) {
        if (failure === 'network') throw new Error('Network failed');
        if (failure === 'cap') response.request_status = { type: 'incomplete' };
        if (failure === 'cursor') response.next_cursor = body.start_cursor;
      }
      return response;
    };
    await assert.rejects(ctx.SyncManager.syncPhotoIndex('diary'));
    assert.deepEqual(Object.keys(ctx.Storage.getData()[0].photoIndex), ['old']);
    assert.equal(ctx.Storage.getData()[0].photoIndexSyncedAt, undefined);
  }
});

test('index refresh preserves concurrent local saves and pending deletions', async () => {
  const { ctx } = indexHarness();
  const request = ctx.API.request;
  const local = { id: 'local', synced: false, title: 'New save', photoFingerprints: [{ version: 2, originalHash: 'b'.repeat(64) }] };
  ctx.API.request = async (method, endpoint, body) => {
    if (body?.start_cursor === '200') {
      ctx.Storage.setData([{ id: 'diary', dataSourceId: 'db', entries: [local], pendingEntries: ['local'], pendingDeleteOps: [{ notionId: 'page-0' }] }]);
    }
    return request(method, endpoint, body);
  };
  await ctx.SyncManager.syncPhotoIndex('diary');
  const diary = ctx.Storage.getData()[0];
  assert.equal(diary.entries[0].id, 'local');
  assert.equal(diary.photoIndex.local.fingerprints[0].originalHash, 'b'.repeat(64));
  assert.equal(diary.photoIndex['page-0'], undefined);
  assert.equal(Object.keys(diary.photoIndex).length, 250);
});

test('remote reconciliation retains legacy originals and local edits, without duplicate page aliases', () => {
  const { subject } = duplicates();
  const legacy = { version: 1, fileHash: 'a'.repeat(64), previewHash: 'old-preview' };
  const edited = { version: 2, originalHash: 'b'.repeat(64) };
  const diary = { entries: [
    { id: 'local-1', notionId: 'page-1', synced: true, title: 'Legacy', photoFingerprints: [legacy] },
    { id: 'local-2', notionId: 'page-2', synced: false, title: 'Local edit', photoFingerprints: [edited] }
  ], photoIndex: { alias: { notionId: 'page-1', fingerprints: [legacy] } } };
  subject.reconcile(diary, {
    'page-1': { notionId: 'page-1', title: 'Remote title', fingerprints: [] },
    'page-2': { notionId: 'page-2', title: 'Remote title', fingerprints: [{ version: 2, originalHash: 'c'.repeat(64) }] }
  });
  assert.deepEqual(Object.keys(diary.photoIndex).sort(), ['page-1', 'page-2']);
  assert.equal(subject.originalHash(diary.photoIndex['page-1'].fingerprints[0]), 'a'.repeat(64));
  assert.equal(subject.originalHash(diary.photoIndex['page-2'].fingerprints[0]), 'b'.repeat(64));
  subject.remember(diary);
  assert.equal(Object.keys(diary.photoIndex).length, 2);
});

test('only a completed remote scan removes deleted pages from the index and synced cache', async () => {
  const hash = { version: 2, originalHash: 'e'.repeat(64) };
  const { ctx, cleaned } = indexHarness([{ id: 'diary', dataSourceId: 'db', entries: [
    { id: 'deleted-local', notionId: 'deleted-remote', synced: true, photoFingerprints: [hash] }
  ] }]);
  await ctx.SyncManager.syncPhotoIndex('diary');
  assert.equal(ctx.Storage.getData()[0].entries.length, 0);
  assert.equal(ctx.Storage.getData()[0].photoIndex['deleted-remote'], undefined);
  assert.deepEqual(cleaned, ['deleted-local']);
});

test('remote hash metadata is validated and never converted from preview-only fingerprints', () => {
  const { subject } = duplicates();
  assert.equal(subject.serialize([{ version: 1, fileHash: 'a'.repeat(64), previewHash: null }]), '');
  assert.equal(subject.deserialize('a'.repeat(64) + ' corrupted').length, 0);
  assert.equal(subject.deserialize('').length, 0);
  assert.equal(subject.deserialize('a'.repeat(64) + '\n' + 'a'.repeat(64)).length, 1);
});

test('batch duplicate review reads the diary once for the whole selection', () => {
  const h = batchHarness();
  let reads = 0;
  const getData = h.Storage.getData;
  h.Storage.getData = () => { reads++; return getData(); };
  h.subject.session.items = Array.from({ length: 100 }, (_, i) => ({
    ready: true, file: { name: `photo-${i}.jpg` }, fingerprint: { version: 2, originalHash: (i % 10).toString(16).padStart(64, '0') }
  }));
  h.subject.refreshMatches();
  assert.equal(reads, 1);
  assert.equal(h.subject.session.items.filter(item => item.duplicate).length, 90);
  assert.equal(h.subject.session.items[10].duplicate.title, 'photo-0.jpg');
  h.subject.refreshMatches();
  h.subject.refreshMatches();
  assert.equal(reads, 1, 'unchanged reviews reuse the saved hash lookup');
  h.Storage.setData([{ id: 'diary', entries: [{ id: 'saved', notionId: 'page', title: 'Saved elsewhere', synced: true, photoFingerprints: [{ version: 2, originalHash: '0'.repeat(64) }] }] }]);
  h.subject.refreshMatches();
  assert.equal(reads, 2, 'a storage change invalidates the lookup');
  assert.equal(h.subject.session.items[0].duplicate.title, 'Saved elsewhere');
  assert.equal(h.subject.session.items[0].duplicate.location, 'this diary');
});

test('batch preview preparation reads each original file once without writing diary storage', async () => {
  const h = batchHarness();
  const file = new Blob(['original'], { type: 'image/jpeg' });
  file.name = 'photo.jpg';
  const arrayBuffer = file.arrayBuffer.bind(file);
  let reads = 0, writes = 0;
  file.arrayBuffer = async () => { reads++; return arrayBuffer(); };
  h.Storage.setData = () => { writes++; };
  await h.subject.select({ target: { files: [file], value: 'selected' } });
  assert.equal(reads, 1);
  assert.equal(writes, 0);
  assert.equal(h.subject.session.items[0].ready, true);
  assert.equal(h.subject.session.items[0].fingerprint.originalHash, require('node:crypto').createHash('sha256').update('original').digest('hex'));
});

test('unchanged history uses one incremental query and does not rewrite the index', async () => {
  const { ctx, calls, writes } = indexHarness();
  await ctx.SyncManager.syncPhotoIndex('diary');
  const before = ctx.Storage.getData()[0];
  assert.equal(before.photoIndexWatermark, remotePage(249).last_edited_time, 'cursor comes from Notion, not the device clock');
  calls.length = 0;
  const writesBefore = writes();
  await ctx.SyncManager.syncPhotoIndex('diary');
  const queries = calls.filter(call => call.method === 'POST');
  assert.equal(queries.length, 1);
  assert.equal(queries[0].body.filter.timestamp, 'last_edited_time');
  assert.equal(queries[0].body.filter.last_edited_time.on_or_after, before.photoIndexWatermark);
  assert.equal(writes(), writesBefore);
  assert.equal(Object.keys(ctx.Storage.getData()[0].photoIndex).length, 250);
  assert.equal(ctx.Storage.getData()[0].photoIndexFullSyncedAt, before.photoIndexFullSyncedAt);
});

test('incremental changes merge into the full history without dropping unchanged entries', async () => {
  const { ctx } = indexHarness([{ id: 'diary', dataSourceId: 'db', entries: [{
    id: 'cached', notionId: 'page-20', title: 'Cached', synced: true,
    photoFingerprints: [{ version: 2, originalHash: 'a'.repeat(64) }]
  }] }]);
  await ctx.SyncManager.syncPhotoIndex('diary');
  const previous = ctx.Storage.getData()[0];
  const request = ctx.API.request;
  ctx.API.request = async (method, endpoint, body) => {
    if (method === 'GET') return request(method, endpoint, body);
    const changed = remotePage(0);
    changed.last_edited_time = remotePage(251).last_edited_time;
    changed.properties.Name.title[0].plain_text = 'Updated old photo';
    return { results: [remotePage(250), changed], has_more: false };
  };
  await ctx.SyncManager.syncPhotoIndex('diary');
  const diary = ctx.Storage.getData()[0];
  assert.equal(Object.keys(diary.photoIndex).length, 251);
  assert.equal(diary.photoIndex['page-0'].title, 'Updated old photo');
  assert.equal(diary.photoIndex['page-20'].title, previous.photoIndex['page-20'].title);
  assert.equal(diary.entries[0].id, 'cached');
  assert.equal(diary.photoIndexWatermark, remotePage(251).last_edited_time);
});

test('manual refresh and an expired daily reconciliation both request the full history', async () => {
  for (const mode of ['manual', 'expired']) {
    const { ctx, calls } = indexHarness();
    await ctx.SyncManager.syncPhotoIndex('diary');
    if (mode === 'expired') {
      const data = ctx.Storage.getData();
      data[0].photoIndexFullSyncedAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
      ctx.Storage.setData(data);
    }
    calls.length = 0;
    await ctx.SyncManager.syncPhotoIndex('diary', mode === 'manual' ? { full: true } : {});
    const queries = calls.filter(call => call.method === 'POST');
    assert.equal(queries.length, 3);
    assert.ok(queries.every(call => !call.body.filter));
  }
});

test('failed incremental pagination preserves both the old history and the server cursor', async () => {
  const { ctx, writes } = indexHarness();
  await ctx.SyncManager.syncPhotoIndex('diary');
  const previous = ctx.Storage.getData();
  const writesBefore = writes();
  const request = ctx.API.request;
  ctx.API.request = async (method, endpoint, body) => {
    if (method === 'GET') return request(method, endpoint, body);
    if (body.start_cursor) throw new Error('Network failed');
    return { results: [remotePage(250)], has_more: true, next_cursor: 'next' };
  };
  await assert.rejects(ctx.SyncManager.syncPhotoIndex('diary'), /Network failed/);
  assert.deepEqual(ctx.Storage.getData(), previous);
  assert.equal(writes(), writesBefore);
});

test('an explicit remote deletion can be applied incrementally without removing other history', async () => {
  const { ctx } = indexHarness();
  await ctx.SyncManager.syncPhotoIndex('diary');
  const request = ctx.API.request;
  ctx.API.request = async (method, endpoint, body) => method === 'GET' ? request(method, endpoint, body) : ({
    results: [{ ...remotePage(0), in_trash: true, last_edited_time: remotePage(250).last_edited_time }], has_more: false
  });
  await ctx.SyncManager.syncPhotoIndex('diary');
  const diary = ctx.Storage.getData()[0];
  assert.equal(diary.photoIndex['page-0'], undefined);
  assert.equal(Object.keys(diary.photoIndex).length, 249);
});

test('tag refresh reuses the index schema and stays scoped to the requested diary', async () => {
  const { ctx, calls } = indexHarness();
  const schema = await ctx.SyncManager.syncPhotoIndex('diary');
  schema.properties.Tags = { multi_select: { options: [{ name: 'Travel' }] } };
  const updates = [];
  ctx.Storage.replaceDiaryTags = (diaryId, tags) => updates.push({ diaryId, tags: Array.from(tags) });
  ctx.App.state.activeDiaryId = 'other-diary';
  const requestsBefore = calls.length;
  await ctx.SyncManager.fetchTags(true, schema, 'diary');
  assert.equal(calls.length, requestsBefore);
  assert.deepEqual(updates, [{ diaryId: 'diary', tags: ['Travel'] }]);
});

test('changes from another tab invalidate duplicate lookups', () => {
  const { ctx } = indexHarness();
  const listeners = new Map();
  ctx.window = { addEventListener: (name, handler) => listeners.set(name, handler) };
  ctx.document = { getElementById: () => null };
  ctx.SyncManager.syncAllDiaries = () => {};
  ctx.SyncManager.init();
  listeners.get('storage')({ key: 'unrelated' });
  assert.equal(ctx.Storage.dataRevision, 0);
  listeners.get('storage')({ key: 'chronicles_data' });
  assert.equal(ctx.Storage.dataRevision, 1);
  listeners.get('storage')({ key: null });
  assert.equal(ctx.Storage.dataRevision, 2);
});

test('batch reading updates completed rows instead of rebuilding the whole list for every photo', async () => {
  const h = batchHarness();
  let fullRenders = 0, rowUpdates = 0;
  const render = h.subject.render.bind(h.subject);
  h.subject.render = () => { fullRenders++; render(); };
  h.subject.updateRow = () => { rowUpdates++; };
  const files = Array.from({ length: 100 }, (_, i) => {
    const file = new Blob([`photo-${i}`], { type: 'image/jpeg' });
    file.name = `photo-${i}.jpg`;
    return file;
  });
  await h.subject.select({ target: { files, value: 'selected' } });
  assert.equal(h.subject.session.items.filter(item => item.ready).length, 100);
  assert.equal(fullRenders, 2, 'initial placeholders and final enabled controls');
  assert.equal(rowUpdates, 100);
});

test('pagination does not advance the cursor past edits made after the first response', async () => {
  const { ctx } = indexHarness();
  await ctx.SyncManager.syncPhotoIndex('diary');
  const request = ctx.API.request;
  ctx.API.request = async (method, endpoint, body) => {
    if (method === 'GET') return request(method, endpoint, body);
    assert.equal(body.sorts[0].timestamp, 'last_edited_time');
    assert.equal(body.sorts[0].direction, 'descending');
    return body.start_cursor
      ? { results: [remotePage(350)], has_more: false }
      : { results: Array.from({ length: 100 }, (_, i) => remotePage(349 - i)), has_more: true, next_cursor: 'next' };
  };
  await ctx.SyncManager.syncPhotoIndex('diary');
  const diary = ctx.Storage.getData()[0];
  assert.equal(diary.photoIndexWatermark, remotePage(349).last_edited_time);
  assert.ok(diary.photoIndex['page-350']);
});

test('a manual full refresh requested during an incremental scan remains queued', async () => {
  const { ctx } = indexHarness();
  ctx.navigator = { onLine: true };
  ctx.Storage.getPendingEntries = () => [];
  ctx.Storage.pruneDiaryEntries = () => [];
  ctx.SyncManager.syncPendingDeletes = async () => {};
  ctx.SyncManager.syncPendingTags = async () => {};
  ctx.SyncManager.fetchTags = async () => {};
  ctx.SyncManager.scheduleRetry = () => assert.fail('Unexpected sync failure');
  ctx.API.request = async () => ({ results: [] });
  let fullScan = false;
  ctx.SyncManager.syncPhotoIndex = async (_id, options) => {
    fullScan = options.full;
    if (!fullScan) ctx.SyncManager.fullIndexRequests.add('diary');
  };
  await ctx.SyncManager.syncDiary('diary', { includePull: true });
  assert.equal(fullScan, false);
  assert.equal(ctx.SyncManager.fullIndexRequests.has('diary'), true);
  await ctx.SyncManager.syncDiary('diary', { includePull: true });
  assert.equal(fullScan, true);
  assert.equal(ctx.SyncManager.fullIndexRequests.has('diary'), false);
});
