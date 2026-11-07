import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeLearning, isDayOff, nextStudyDate, inRecovery, conceptKey, buildKnowledgeGraph, skipNewCard, validateCoachProposal } from '../ghostink-flashcards/js/learning.js';

globalThis.navigator ??= { platform: 'test', onLine: true };
Object.defineProperty(globalThis.navigator, 'onLine', { value: true, configurable: true });
const { sharedSettings, parseSettingsDocument, mergePreferences, SettingsSync } = await import('../ghostink-flashcards/js/settings-sync.js');
const { API } = await import('../ghostink-flashcards/js/api.js');
const { Storage } = await import('../ghostink-flashcards/js/storage.js');

test('time off follows the 4am study boundary and skips full vacations', () => {
    const plan = normalizeLearning({ offDays: ['Sun'], vacations: [{ start: '2026-11-09', end: '2026-11-20' }] });
    assert.equal(isDayOff(plan, new Date('2026-11-09T02:00:00')), true);
    assert.equal(nextStudyDate(new Date('2026-11-09T12:00:00').toISOString(), plan), new Date('2026-11-21T12:00:00').toISOString());
    assert.equal(inRecovery(plan, new Date('2026-11-21T12:00:00')), true);
    assert.equal(inRecovery(plan, new Date('2026-11-28T12:00:00')), false);
    assert.throws(() => normalizeLearning({ offDays: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] }));
    assert.throws(() => normalizeLearning({ vacations: [{ start: '2026-02-30', end: '2026-03-05' }] }));
    assert.throws(() => nextStudyDate(new Date().toISOString(), plan, ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']));
});

test('prerequisites reject cycles; diagnostics expire and later mistakes reopen a concept', () => {
    assert.throws(() => normalizeLearning({ prerequisites: { a: ['b'], b: ['a'] } }), /cycle/);
    const now = Date.now(), key = conceptKey('deck', 'Basics'), advanced = conceptKey('deck', 'Advanced');
    const cards = [1, 2, 3].map(n => ({ id: String(n), deckId: 'deck', tags: [{ name: 'Basics' }], type: 'Front-Back', reviewHistory: [] }));
    cards.push({ id: 'advanced', deckId: 'deck', tags: [{ name: 'Advanced' }], reviewHistory: [] });
    const plan = normalizeLearning({ skipFluent: true, prerequisites: { [advanced]: [key] }, diagnostics: { [key]: { at: new Date(now - 1000).toISOString(), tested: 3, passedIds: ['1', '2', '3'], passed: true } } });
    const before = JSON.stringify(cards);
    let graph = buildKnowledgeGraph(cards, [{ id: 'deck' }], plan, now);
    assert.equal(graph.get(key).fluent, true);
    assert.equal(graph.get(advanced).blocked, false);
    assert.equal(skipNewCard(cards[0], graph, plan), true);
    assert.equal(JSON.stringify(cards), before);
    cards[0].reviewHistory.push({ at: new Date(now).toISOString(), rating: 'hard' });
    graph = buildKnowledgeGraph(cards, [{ id: 'deck' }], plan, now);
    assert.equal(graph.get(key).fluent, false);
    assert.equal(graph.get(advanced).blocked, true);
    assert.equal(skipNewCard(cards[3], graph, plan), true);
    cards[0].reviewHistory = [];
    assert.equal(buildKnowledgeGraph(cards, [{ id: 'deck' }], plan, now + 31 * 86400000).get(key).fluent, false);
});

test('a multi-concept card is skipped as fluent only when all its concepts pass', () => {
    const graph = new Map([[conceptKey('d', 'A'), { fluent: true }], [conceptKey('d', 'B'), { fluent: false }]]);
    assert.equal(skipNewCard({ deckId: 'd', tags: ['A', 'B'] }, graph, normalizeLearning({ skipFluent: true })), false);
});

test('shared settings strip secrets and reject invalid documents', () => {
    const serialized = JSON.stringify(sharedSettings({ authToken: 'NOTION_SECRET', aiKey: 'AI_SECRET', sttKey: 'STT_SECRET', workerUrl: 'PRIVATE_URL', aiModel: 'model', learning: {} }));
    for (const secret of ['NOTION_SECRET', 'AI_SECRET', 'STT_SECRET', 'PRIVATE_URL']) assert.equal(serialized.includes(secret), false);
    assert.equal(JSON.parse(serialized).aiModel, 'model');
    assert.throws(() => parseSettingsDocument({ version: 2, preferences: {} }));
    assert.throws(() => parseSettingsDocument({ version: 1, preferences: { learning: { recoveryLimit: -1 } } }));
});

test('settings merge keeps independent local/remote edits and refuses conflicting edits', () => {
    const base = sharedSettings({}), local = structuredClone(base), remote = structuredClone(base);
    local.learning.offDays = ['Sat']; remote.themeMode = 'dark';
    let merged = mergePreferences(base, local, remote);
    assert.equal(merged.themeMode, 'dark'); assert.deepEqual(merged.learning.offDays, ['Sat']);
    local.learning.diagnostics.a = { at: new Date().toISOString(), tested: 3, passedIds: ['1', '2', '3'], passed: true };
    remote.learning.diagnostics.b = { at: new Date().toISOString(), tested: 3, passedIds: ['4', '5', '6'], passed: true };
    merged = mergePreferences(base, local, remote);
    assert.ok(merged.learning.diagnostics.a); assert.ok(merged.learning.diagnostics.b);
    local.themeMode = 'light'; assert.throws(() => mergePreferences(base, local, remote), /conflict/);
});

test('AI coach accepts zero new cards, rejects unsafe numbers and ignores unsupported controls', () => {
    assert.deepEqual(validateCoachProposal({ newLimit: 0, retention: 0.9, weights: [999] }), { newLimit: 0, retention: 0.9 });
    assert.throws(() => validateCoachProposal({ retention: 1 }));
    assert.throws(() => validateCoachProposal({ reviewLimit: '30' }));
    assert.throws(() => validateCoachProposal({ newLimit: -1 }));
    assert.throws(() => validateCoachProposal({ reviewLimit: NaN }));
});

test('settings sync reads remote preferences without sending credentials and preserves in-flight edits', async () => {
    const original = { query: API.queryDatabase, update: API.updatePage, get: Storage.getMeta, put: Storage.put, settings: Storage.setSettings };
    try {
        const base = sharedSettings({}), remote = sharedSettings({ themeMode: 'dark' });
        let release, writing;
        Storage.getMeta = async () => base;
        Storage.put = async () => {};
        Storage.setSettings = () => {};
        API.queryDatabase = async () => [{ id: 'row', properties: { Value: { rich_text: [{ plain_text: JSON.stringify({ version: 1, preferences: remote }) }] } } }];
        API.updatePage = async (_id, properties) => { writing = properties; await new Promise(resolve => release = resolve); };
        const app = { state: { settings: { ...structuredClone(base), settingsSource: 'source', authToken: 'SECRET' } }, applyTheme() {}, applyFontMode() {} };
        await SettingsSync.sync(app);
        assert.equal(app.state.settings.themeMode, 'dark'); assert.equal(app.state.settings.authToken, 'SECRET');
        app.state.settings.learning.offDays = ['Mon'];
        const pending = SettingsSync.sync(app);
        while (!release) await new Promise(resolve => setImmediate(resolve));
        app.state.settings.fontMode = 'serif';
        release(); await pending;
        assert.equal(JSON.stringify(writing).includes('SECRET'), false);
        assert.equal(app.state.settings.fontMode, 'serif');
        assert.deepEqual(app.state.settings.learning.offDays, ['Mon']);
    } finally {
        API.queryDatabase = original.query; API.updatePage = original.update; Storage.getMeta = original.get; Storage.put = original.put; Storage.setSettings = original.settings;
    }
});
