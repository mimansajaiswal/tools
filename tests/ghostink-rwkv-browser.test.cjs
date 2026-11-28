'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const reference = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/ghostink-rwkv-reference.json'), 'utf8'));
const core = () => import(path.join(root, 'ghostink-flashcards/js/rwkv-browser-core.js'));

test('Browser RWKV features match PyTorch across cards, shared notes, decks, and elapsed days', async () => {
    const { RwkvFeatures } = await core();
    const builder = new RwkvFeatures();
    for (const [i, event] of reference.events.entries()) {
        const actual = builder.next(event);
        assert.equal(actual.length, 92);
        actual.forEach((value, j) => assert.ok(Math.abs(value - reference.features[i][j]) < 1e-6, `event ${i}, feature ${j}`));
    }
    const replay = new RwkvFeatures();
    assert.deepEqual(replay.next(reference.events[0]), new RwkvFeatures().next(reference.events[0]));
});

test('Browser model parser rejects unrelated and truncated ONNX data', async () => {
    const { browserModelMetadata } = await core();
    assert.throws(() => browserModelMetadata(new Uint8Array([0x72, 0xff])), /metadata|Truncated|Invalid/);
    assert.throws(() => browserModelMetadata(new Uint8Array()), /exporter/);
});

const modelPath = process.env.GHOSTINK_RWKV_ONNX;
test('Exported browser model metadata and recall curves match the pretrained CPU model', { skip: !modelPath }, async () => {
    const { browserModelMetadata, rwkvRecall, rwkvInterval } = await core();
    const metadata = browserModelMetadata(fs.readFileSync(modelPath));
    assert.equal(metadata.checkpoint, reference.checkpoint);
    for (const curve of reference.curves) {
        [1, 60, 86400, 864000].forEach((seconds, i) => assert.ok(Math.abs(rwkvRecall(curve, seconds, metadata) - curve.recalls[i]) < 1e-6));
        const interval = rwkvInterval(curve, .9, metadata);
        assert.ok(Number.isFinite(interval) && interval > 0 && interval <= 36500);
        if (interval > 1 / 86400 && interval < metadata.pointSpace.at(-1) / 86400 * .999) assert.ok(Math.abs(rwkvRecall(curve, interval * 86400, metadata) - .9) < 1e-8);
    }
});

test('WebAssembly RWKV worker matches the CPU checkpoint and rebuilds after undo or failed saves', {
    skip: !modelPath || !process.env.GHOSTINK_ORT_DIST, timeout: 60000
}, async () => {
    const { pathToFileURL } = require('node:url');
    const { browserModelMetadata, rwkvRecall, rwkvInterval } = await core();
    const bytes = fs.readFileSync(modelPath), metadata = browserModelMetadata(bytes);
    const previousSelf = global.self, pending = new Map();
    let sequence = 0;
    global.self = { postMessage(data) {
        const request = pending.get(data.id); pending.delete(data.id);
        if (data.error) request.reject(new Error(data.error)); else request.resolve(data.result);
    } };
    try {
        await import(pathToFileURL(path.join(root, 'ghostink-flashcards/js/rwkv-browser-worker.js')));
        const call = (type, payload) => new Promise((resolve, reject) => {
            const id = ++sequence; pending.set(id, { resolve, reject });
            self.onmessage({ data: { id, type, payload } });
        });
        await call('init', { bytes, runtimeBase: pathToFileURL(path.resolve(process.env.GHOSTINK_ORT_DIST) + path.sep).href });
        const results = [];
        for (let i = 0; i < reference.events.length; i++) {
            const review = reference.events[i], history = reference.events.slice(0, i);
            const actual = await call('schedule', { events: history, review, retention: .9 });
            assert.ok(Math.abs(actual.intervalDays - rwkvInterval(reference.curves[i], .9, metadata)) < 1e-6);
            const priorIndex = history.findLastIndex(event => event.cardId === review.cardId);
            const recall = priorIndex < 0 ? 1 : rwkvRecall(reference.curves[priorIndex],
                (Date.parse(review.at) - Date.parse(history[priorIndex].at)) / 1000, metadata);
            assert.ok(Math.abs(actual.retrievability - recall) < 1e-6);
            results.push(actual);
        }
        const payload = index => ({ events: reference.events.slice(0, index), review: reference.events[index], retention: .9 });
        assert.deepEqual(await call('schedule', payload(4)), results[4]);
        assert.deepEqual(await call('schedule', payload(2)), results[2]);
        await assert.rejects(call('schedule', { ...payload(3), retention: -1 }), /retention/);
        assert.deepEqual(await call('schedule', payload(3)), results[3]);
    } finally { global.self = previousSelf; }
});
