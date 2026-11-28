'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const load = file => import(path.join(root, 'ghostink-flashcards/js', file));

test('FSRS 7 matches upstream reference states, including zero elapsed time', async () => {
    const { fsrs7W, fsrs7NextState, fsrs7Curve, fsrs7Interval } = await load('fsrs7.js');
    const expected = [
        [0.1104, 0.0883, 6.1686], [0.1104, 0.0883, 6.1092],
        [0.9169, 44.4442, 6.0504], [3.5338, 193.5973, 5.9922],
        [10.1860, 407.6265, 5.9346], [25.9857, 700.5589, 5.8775]
    ];
    let state = null;
    for (const [i, elapsed] of [0, 0, 1, 3, 8, 21].entries()) {
        state = fsrs7NextState(fsrs7W, state, elapsed, i ? 3 : 1);
        assert.deepEqual([state.stability, state.stabilityFast, state.difficulty].map(v => +v.toFixed(4)), expected[i]);
    }
    for (const retention of [.01, .5, .87, .9, .99]) {
        const interval = fsrs7Interval(fsrs7W, state, retention);
        assert.ok(interval > 0 && interval <= 36500);
        if (interval < 36499) assert.ok(Math.abs(fsrs7Curve(fsrs7W, interval, state).retrievability - retention) < 1e-8);
    }
    assert.deepEqual(fsrs7NextState(fsrs7W, state, -1, 3), fsrs7NextState(fsrs7W, state, 0, 3));
    const lapse = fsrs7NextState(fsrs7W, state, 21, 1);
    assert.ok(lapse.stabilityFast <= .8 * lapse.stability + 1e-8);
});

test('Legacy configuration survives new model selection and JSON round trips', async () => {
    const { parseSrsConfig, fsrsW, fsrs7W, parseSrsState } = await load('config.js');
    const legacy = { fsrs: { weights: [...fsrsW], retention: .87 }, learningSteps: ['3m'], easyDays: ['Sun'] };
    legacy.fsrs.weights[8] = 2.123456789;
    const original = structuredClone(legacy);
    const parsed = parseSrsConfig(legacy, 'FSRS');
    assert.equal(parsed.fsrs.model, 'fsrs6');
    assert.deepEqual(parsed.fsrs.weights, original.fsrs.weights);
    parsed.fsrs.model = 'fsrs7'; parsed.fsrs.weights7 = [...fsrs7W];
    const restored = parseSrsConfig(JSON.stringify(parsed), 'FSRS');
    assert.deepEqual(restored, parsed);
    assert.deepEqual(legacy, original);
    assert.equal(restored.fsrs.retention, .87);
    const state = { fsrs: { difficulty: 5, stability: 9, retrievability: .8,
        model7: { stability: 3, stabilityFast: 2, difficulty: 4, lastReviewTs: 123 },
        rwkv: { checkpoint: 'test', retrievability: .8 } } };
    assert.deepEqual(parseSrsState(JSON.stringify(state)).fsrs, state.fsrs);
});

test('FSRS 7 migration replays history, preserves legacy state, and keeps sub-day intervals', async () => {
    const { SRS } = await load('srs.js');
    const { fsrs7W } = await load('fsrs7.js');
    const now = new Date('2026-11-14T20:00:00Z');
    const card = { fsrs: { stability: 40, difficulty: 6, retrievability: .7, lastReview: '2026-11-13T20:00:00Z', dueDate: '2026-12-01T12:00:00Z' },
        reviewHistory: [{ rating: 'again', at: '2026-11-13T20:00:00Z' }] };
    const original = structuredClone(card);
    const result = SRS.fsrs7(card, 'good', fsrs7W, .9, now);
    assert.deepEqual(card, original);
    assert.equal(result.stability, 40);
    assert.ok(result.model7.stability > 0);
    assert.equal(result.model7.lastReviewTs, now.getTime());
    const fresh = SRS.fsrs7({ reviewHistory: [] }, 'again', fsrs7W, .99, now);
    assert.ok(Date.parse(fresh.dueDate) > now.getTime());
    assert.ok(Date.parse(fresh.dueDate) < now.getTime() + 86400000);
    assert.throws(() => SRS.fsrs7({ fsrs: original.fsrs, reviewHistory: [] }, 'good', fsrs7W), /needs review history/);
});

test('FSRS 7 training loss uses both traces and matches the unprocessed history path', async () => {
    const { fsrs7W } = await load('fsrs7.js');
    const { buildFsrsTrainingPayload, buildFsrsTrainingSet, fsrsLogLossPreprocessed, fsrsLogLoss } = await load('srs.js');
    const cards = [{ reviewHistory: ['again', 'good', 'hard', 'easy', 'again'].map((rating, i) => ({ rating, at: new Date(Date.UTC(2026, 0, 1 + i * i)).toISOString() })) }];
    const payload = buildFsrsTrainingPayload(cards);
    const score = fsrsLogLossPreprocessed(payload, fsrs7W);
    assert.equal(score.n, 4);
    assert.ok(Number.isFinite(score.loss));
    assert.ok(Math.abs(score.loss / score.n - fsrsLogLoss(buildFsrsTrainingSet(cards), fsrs7W)) < 1e-12);
    const { runFsrsOptimization } = await load('fsrs-optimizer.js');
    const result = await runFsrsOptimization({ payload, startWeights: fsrs7W, options: { iters: 2, workerCount: 1, seedKey: 'regression' } });
    assert.equal(result.bestWeights.length, 34);
    assert.ok(result.bestLoss <= score.loss / score.n);
});

function modalApp(config, deck) {
    const source = fs.readFileSync(path.join(root, 'ghostink-flashcards/js/app.js'), 'utf8');
    const a = source.indexOf('    readFsrsWeightsFromModal(model) {');
    const b = source.indexOf('    async archiveDeckFromModal()', a);
    const fields = new Map();
    const values = { deckNameInput: deck.name, deckAlgoInput: 'FSRS', deckReviewLimit: '50', deckNewLimit: '20', deckOrderMode: 'none',
        deckMemoryModel: 'fsrs7', deckFsrsParams: config.fsrs7W.join(', '), deckFsrsDesiredRetention: '.87' };
    const el = selector => {
        if (!fields.has(selector)) fields.set(selector, { value: values[selector.slice(1)] || '', checked: false, innerText: '' });
        return fields.get(selector);
    };
    const writes = [], notices = [];
    const app = { state: { editingDeck: structuredClone(deck), decks: [deck], selectedDeck: deck, cards: new Map() }, queueOp() {}, closeDeckModal() {}, renderDecks() {}, renderStudy() {}, reindexDeckDue() {} };
    const ctx = { ...config, app, structuredClone, el, Number, JSON, Storage: { put: async (...args) => writes.push(structuredClone(args)) }, toast: message => notices.push(message) };
    vm.createContext(ctx); vm.runInContext('Object.assign(app, {' + source.slice(a, b) + '});', ctx);
    return { app, el, writes, notices };
}

test('Saving FSRS 7 preserves legacy parameters; invalid input and cancelled drafts do not edit the deck', async () => {
    const config = await load('config.js');
    const deck = { id: 'deck', name: 'Legacy', algorithm: 'FSRS', srsConfig: { fsrs: { weights: [...config.fsrsW], retention: .87 } } };
    const original = structuredClone(deck);
    const { app, el, writes, notices } = modalApp(config, deck);
    el('#deckFsrsParams').value = '1,2,3';
    await app.saveDeckFromModal();
    assert.equal(writes.length, 0);
    assert.match(notices.at(-1), /exactly 34/);
    assert.deepEqual(deck, original);
    el('#deckFsrsParams').value = config.fsrs7W.join(', ');
    await app.saveDeckFromModal();
    assert.equal(writes.length, 1);
    assert.equal(app.state.decks[0].srsConfig.fsrs.model, 'fsrs7');
    assert.deepEqual(Array.from(app.state.decks[0].srsConfig.fsrs.weights), original.srsConfig.fsrs.weights);
    assert.deepEqual(deck, original);
    assert.equal(app.state.selectedDeck, app.state.decks[0]);
});

test('RWKV sends review metadata only and rejects invalid service results', async () => {
    const { rwkvReviewEvents, scheduleRwkv, rwkvServiceUrl } = await load('rwkv.js');
    const card = { id: 'card', deckId: 'deck', name: 'private question', back: 'private answer', notes: 'private note',
        reviewHistory: [{ rating: 'good', at: '2026-11-13T12:00:00Z', ms: 500 }] };
    const events = rwkvReviewEvents([card]);
    assert.equal(events.length, 1);
    assert.ok(Number.isInteger(events[0].dayOffset));
    assert.ok(!JSON.stringify(events).includes('private'));
    assert.throws(() => rwkvServiceUrl('http://example.org'), /HTTPS/);
    assert.throws(() => rwkvServiceUrl('https://user:secret@example.org'), /Invalid/);
    const originalFetch = global.fetch;
    try {
        global.fetch = async () => ({ ok: true, json: async () => ({ model: 'RWKV-Curve', checkpoint: 'real', intervalDays: -1, retrievability: .8 }) });
        await assert.rejects(scheduleRwkv([card], card, 'good', { retention: .9 }, 1000), /Invalid RWKV/);
        global.fetch = async () => { throw Error('Service stopped'); };
        await assert.rejects(scheduleRwkv([card], card, 'good', { retention: .9 }, 1000), /Service stopped/);
        assert.equal(card.reviewHistory.length, 1);
    } finally { global.fetch = originalFetch; }
});

test('Notion SRS Config keeps both parameter sets while SM-2 is selected', async () => {
    const config = await load('config.js');
    const source = fs.readFileSync(path.join(root, 'ghostink-flashcards/js/notion-mapper.js'), 'utf8');
    const a = source.indexOf('    deckProps(deck) {');
    const b = source.indexOf('\n    /**', a);
    const ctx = { ...config, JSON, mapper: {}, markdownToNotionRichText: text => [{ text: { content: text || '' } }], toRichTextChunks: text => [{ text: { content: text || '' } }] };
    vm.createContext(ctx); vm.runInContext('Object.assign(mapper, {' + source.slice(a, b) + '});', ctx);
    const settings = config.parseSrsConfig({ fsrs: { model: 'fsrs7', weights: [...config.fsrsW], weights7: [...config.fsrs7W], retention: .87 } });
    const props = ctx.mapper.deckProps({ name: 'Legacy', algorithm: 'SM-2', srsConfig: settings });
    const restored = config.parseSrsConfig(props['SRS Config'].rich_text[0].text.content, 'SM-2');
    assert.deepEqual(restored, settings);
    assert.equal(props['SRS Algorithm'].select.name, 'SM-2');
});

test('An RWKV service failure restores the card and allows another rating', async () => {
    const config = await load('config.js');
    const srs = await load('srs.js');
    const source = fs.readFileSync(path.join(root, 'ghostink-flashcards/js/app.js'), 'utf8');
    const a = source.indexOf('    async rate(rating) {'), b = source.indexOf('    nextCard() {', a);
    const card = { id: 'card', deckId: 'deck', fsrs: { dueDate: '2026-11-14T12:00:00Z', stability: 3 },
        sm2: {}, srsState: {}, reviewHistory: [], leech: false, suspended: 0 };
    const original = structuredClone(card), enabled = [], notices = [];
    const app = { state: { selectedCard: card, cards: new Map([[card.id, card]]), answerRevealed: true, settings: {} },
        isAiModeSelected: () => false, setRatingEnabled: value => enabled.push(value),
        deckById: () => ({ algorithm: 'FSRS', srsConfig: { fsrs: { model: 'rwkv', retention: .9 } } }) };
    const ctx = { ...config, ...srs, app, Date, JSON, navigator: { onLine: true }, console: { error() {} },
        toast: message => notices.push(message), scheduleRwkv: async () => { throw Error('Service unavailable'); },
        Storage: { put() { throw Error('Must not persist a failed rating'); } } };
    vm.createContext(ctx); vm.runInContext('Object.assign(app, {' + source.slice(a, b) + '});', ctx);
    await app.rate('good');
    assert.deepEqual(JSON.parse(JSON.stringify(card)), original);
    assert.equal(app.state.ratingPending, false);
    assert.deepEqual(enabled, [false, true]);
    assert.equal(notices.at(-1), 'Service unavailable');
});

test('An explicit scheduler reset retains history but starts a fresh FSRS 7 state', async () => {
    const { fsrs7W, schedulingHistory } = await load('fsrs7.js');
    const { SRS } = await load('srs.js');
    const card = { fsrs: { resetAt: '2026-11-14T12:00:00Z' }, reviewHistory: [{ at: '2026-11-13T12:00:00Z', rating: 'easy' }] };
    const now = new Date('2026-11-14T13:00:00Z');
    assert.equal(schedulingHistory(card).length, 0);
    const result = SRS.fsrs7(card, 'good', fsrs7W, .9, now);
    assert.equal(result.model7.stability, fsrs7W[2]);
    assert.equal(result.resetAt, card.fsrs.resetAt);
    assert.equal(card.reviewHistory.length, 1);
});


test('A restored completed session shows its summary without selecting another card', () => {
    const source = fs.readFileSync(path.join(root, 'ghostink-flashcards/js/app.js'), 'utf8');
    const a = source.indexOf('    renderStudy() {'), b = source.indexOf('    renderNotes() {', a);
    let summaries = 0;
    const app = { state: { session: { currentIndex: 1, cardQueue: [{ cardId: 'card' }] } },
        isMicActive: () => false, renderSessionComplete: () => summaries++,
        pickCard: () => { throw Error('A completed session must not select a card'); } };
    const ctx = { app, el: () => ({ classList: { add() {}, remove() {}, toggle() {} } }), createIconsInScope() {}, document: {} };
    vm.createContext(ctx); vm.runInContext('Object.assign(app, {' + source.slice(a, b) + '});', ctx);
    app.renderStudy();
    assert.equal(summaries, 1);
});

test('Completed sessions hide phone rating controls even when the last answer was revealed', () => {
    const source = fs.readFileSync(path.join(root, 'ghostink-flashcards/js/app.js'), 'utf8');
    const a = source.indexOf('    updateMobileFab() {'), b = source.indexOf('    renderMath(', a);
    const hidden = new Set();
    const app = { state: { settings: {}, selectedCard: {}, answerRevealed: true,
        session: { currentIndex: 1, cardQueue: [{}] } }, initJoystick() {} };
    const ctx = { app, window: { matchMedia: () => ({ matches: true }) }, el: selector => ({ classList: { add: () => hidden.add(selector) } }) };
    vm.createContext(ctx); vm.runInContext('Object.assign(app, {' + source.slice(a, b) + '});', ctx);
    app.updateMobileFab();
    assert.deepEqual([...hidden].sort(), ['#fabPreRevealActions', '#joystickContainer', '#mobileFabCluster']);
});
