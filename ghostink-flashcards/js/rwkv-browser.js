/** Device-local model storage and worker lifecycle. Model files never sync to Notion. */
import { Storage } from './storage.js';
import { browserModelMetadata } from './rwkv-browser-core.js';

export const RWKV_MODEL_KEY = 'rwkv-browser-model-v1';
export const RWKV_RUNTIME_CACHE = 'ghostink-rwkv-runtime-v1';
export const RWKV_RUNTIME_BASE = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/';
const RUNTIME_FILES = ['ort.wasm.min.mjs', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm'];
let active = null;
let initialization = null;

export async function cacheRwkvRuntime() {
    if (!('caches' in globalThis)) throw new Error('RWKV needs browser storage and a secure connection');
    const cache = await caches.open(RWKV_RUNTIME_CACHE);
    for (const file of RUNTIME_FILES) {
        const url = RWKV_RUNTIME_BASE + file;
        if (await cache.match(url)) continue;
        const response = await fetch(url, { mode: 'cors' });
        if (!response.ok) throw new Error('Connect to the internet once to install the RWKV runtime');
        await cache.put(url, response);
    }
}

class BrowserModel {
    constructor(digest, metadata) {
        this.digest = digest;
        this.metadata = metadata;
        this.worker = new Worker(new URL('./rwkv-browser-worker.js', import.meta.url), { type: 'module' });
        this.pending = new Map(); this.sequence = 0;
        this.worker.onmessage = ({ data }) => {
            const request = this.pending.get(data.id);
            if (!request) return;
            this.pending.delete(data.id);
            if (data.error) request.reject(new Error(data.error));
            else request.resolve(data.result);
        };
        this.worker.onerror = () => {
            const error = new Error('RWKV worker stopped. Reload the page to initialize it again.');
            for (const request of this.pending.values()) request.reject(error);
            this.pending.clear();
            if (active === this) { active = null; initialization = null; }
            this.worker.terminate();
        };
    }
    request(type, payload) {
        return new Promise((resolve, reject) => {
            const id = ++this.sequence;
            this.pending.set(id, { resolve, reject });
            this.worker.postMessage({ id, type, payload });
        });
    }
    close() {
        this.worker.terminate();
        for (const request of this.pending.values()) request.reject(new Error('RWKV model changed'));
        this.pending.clear();
    }
}

export async function browserRwkvStatus() {
    const record = await Storage.getMeta(RWKV_MODEL_KEY);
    return record ? { checkpoint: record.metadata.checkpoint, bytes: record.bytes.byteLength, installedAt: record.installedAt } : null;
}

export async function installBrowserRwkv(file) {
    if (active?.pending.size || initialization) throw new Error('Wait for RWKV to finish before importing a model');
    if (!file || file.size < 1000 || file.size > 32 * 1024 * 1024) throw new Error('Choose a Ghostink ONNX model smaller than 32 MB');
    const bytes = new Uint8Array(await file.arrayBuffer());
    const metadata = browserModelMetadata(bytes);
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), n => n.toString(16).padStart(2, '0')).join('');
    await cacheRwkvRuntime();
    const candidate = new BrowserModel(digest, metadata);
    try {
        await candidate.request('init', { bytes, runtimeBase: RWKV_RUNTIME_BASE });
        const record = { bytes, metadata, digest, installedAt: new Date().toISOString() };
        await Storage.withTransaction(['meta'], 'readwrite', stores => stores.meta.put({ key: RWKV_MODEL_KEY, value: record }));
        active?.close(); active = candidate;
        return { checkpoint: metadata.checkpoint, bytes: bytes.byteLength };
    } catch (error) { candidate.close(); throw error; }
}

export async function checkBrowserRwkv(checkpoint = null) {
    if (active && (!checkpoint || active.metadata.checkpoint === checkpoint)) return { checkpoint: active.metadata.checkpoint };
    const record = await Storage.getMeta(RWKV_MODEL_KEY);
    if (!record) throw new Error('Import the RWKV browser model on this device first');
    if (checkpoint && record.metadata.checkpoint !== checkpoint) throw new Error('Import the RWKV checkpoint selected for this deck on this device');
    if (active?.digest === record.digest) return { checkpoint: record.metadata.checkpoint };
    if (!initialization) {
        initialization = (async () => {
            await cacheRwkvRuntime();
            const candidate = new BrowserModel(record.digest, record.metadata);
            try {
                await candidate.request('init', { bytes: record.bytes, runtimeBase: RWKV_RUNTIME_BASE });
                active?.close(); active = candidate;
            } catch (error) { candidate.close(); throw error; }
        })();
    }
    try { await initialization; } finally { initialization = null; }
    return { checkpoint: record.metadata.checkpoint };
}

export async function scheduleBrowserRwkv(payload, checkpoint = null) {
    await checkBrowserRwkv(checkpoint);
    return active.request('schedule', payload);
}
