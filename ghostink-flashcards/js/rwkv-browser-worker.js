import { browserModelMetadata, RwkvFeatures, RWKV_GROUP_SIZES, RWKV_STATE_SIZE, rwkvRecall, rwkvInterval } from './rwkv-browser-core.js';

let session, ort, metadata;
let timeline = [], features, groups, curves;
function reset() {
    timeline = []; features = new RwkvFeatures();
    groups = RWKV_GROUP_SIZES.map(() => new Map()); curves = new Map();
}
const identity = event => [event.cardId, event.deckId, event.noteId, event.deckId, 'user'];
const eventKey = event => JSON.stringify([event.cardId, event.noteId, event.deckId, event.at, event.dayOffset, event.rating, event.ms]);

async function review(event) {
    const input = features.next(event);
    const keys = identity(event);
    const state = new Float32Array(RWKV_STATE_SIZE), fresh = new Float32Array(5);
    let offset = 0;
    for (let i = 0; i < 5; i++) {
        const prior = groups[i].get(keys[i]);
        if (prior) state.set(prior, offset); else fresh[i] = 1;
        offset += RWKV_GROUP_SIZES[i];
    }
    const feeds = { features: new ort.Tensor('float32', input, [1, 92]),
        state: new ort.Tensor('float32', state, [1, RWKV_STATE_SIZE]), fresh: new ort.Tensor('float32', fresh, [5]) };
    let result;
    try {
        result = await session.run(feeds);
        if (result.ahead.data.length !== 128 || result.weights.data.length !== 128 || result.next_state.data.length !== RWKV_STATE_SIZE) throw new Error('Incompatible RWKV output dimensions');
        offset = 0;
        for (let i = 0; i < 5; i++) {
            groups[i].set(keys[i], result.next_state.data.slice(offset, offset + RWKV_GROUP_SIZES[i]));
            offset += RWKV_GROUP_SIZES[i];
        }
        const curve = { ahead: result.ahead.data.slice(), weights: result.weights.data.slice(), at: event.at };
        if (!curve.ahead.every(Number.isFinite) || !curve.weights.every(Number.isFinite)) throw new Error('RWKV returned a non-finite memory state');
        curves.set(event.cardId, curve); timeline.push(eventKey(event));
        return curve;
    } finally {
        for (const tensor of Object.values(feeds)) tensor.dispose();
        if (result) for (const tensor of Object.values(result)) tensor.dispose();
    }
}

async function handle(type, payload) {
    if (type === 'init') {
        metadata = browserModelMetadata(payload.bytes);
        ort = await import(payload.runtimeBase + 'ort.wasm.min.mjs');
        ort.env.wasm.numThreads = 1;
        ort.env.wasm.proxy = false;
        ort.env.wasm.wasmPaths = payload.runtimeBase;
        session = await ort.InferenceSession.create(payload.bytes, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
        if (session.inputNames.join(',') !== 'features,state,fresh' || session.outputNames.join(',') !== 'ahead,weights,next_state') throw new Error('Incompatible RWKV browser model');
        reset();
        await review({ cardId: 'warmup', noteId: 'warmup', deckId: 'warmup', at: '2026-01-01T12:00:00Z', dayOffset: 0, rating: 3, ms: 1000 });
        reset();
        return { checkpoint: metadata.checkpoint };
    }
    if (type !== 'schedule' || !session) throw new Error('Initialize the RWKV browser model first');
    const { events, review: current, retention } = payload;
    if (!Array.isArray(events) || events.some(event => Date.parse(event.at) > Date.parse(current.at))) throw new Error('RWKV history contains a future review');
    // Extend a committed timeline; edits, undo, ID remaps, or a failed save rebuild it.
    if (timeline.length > events.length || timeline.some((key, i) => key !== eventKey(events[i]))) reset();
    for (let i = timeline.length; i < events.length; i++) await review(events[i]);
    const prior = curves.get(current.cardId);
    const retrievability = prior ? rwkvRecall(prior, (Date.parse(current.at) - Date.parse(prior.at)) / 1000, metadata) : 1;
    const curve = await review(current);
    const intervalDays = rwkvInterval(curve, retention, metadata);
    return { model: 'RWKV-Curve', checkpoint: metadata.checkpoint, intervalDays, retrievability };
}

// Serialize inference so model replacement and reviews cannot share recurrent state.
let pending = Promise.resolve();
self.onmessage = ({ data }) => {
    pending = pending.then(async () => {
        try { self.postMessage({ id: data.id, result: await handle(data.type, data.payload) }); }
        catch (error) { reset(); self.postMessage({ id: data.id, error: error.message || String(error) }); }
    });
};
