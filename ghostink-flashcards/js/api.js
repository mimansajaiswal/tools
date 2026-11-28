/**
 * GhostInk Flashcards - API Module
 * Direct Notion API calls with an optional Cloudflare Worker proxy.
 */

import { Storage } from './storage.js';

const requestQueue = [];
let processingQueue = false;

const processQueue = async () => {
    if (processingQueue) return;
    processingQueue = true;
    while (requestQueue.length > 0) {
        const { fn, resolve, reject } = requestQueue.shift();
        try {
            const res = await fn();
            resolve(res);
        } catch (e) {
            reject(e);
        }
        await new Promise(r => setTimeout(r, 333)); // Rate limit: ~3 requests/sec
    }
    processingQueue = false;
};

const queueRequest = (fn) => {
    return new Promise((resolve, reject) => {
        requestQueue.push({ fn, resolve, reject });
        processQueue();
    });
};

export const API = {
    pageIdFromInput(value) {
        let candidate = String(value || '').trim();
        if (/^https?:/i.test(candidate)) {
            const url = new URL(candidate);
            candidate = decodeURIComponent(url.pathname.split('/').filter(Boolean).at(-1) || '');
        }
        const match = candidate.match(/(?:^|-)([a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i);
        if (!match) throw new Error('Enter a valid Notion page link or page ID');
        const id = match[1].replace(/-/g, '').toLowerCase();
        return [id.slice(0, 8), id.slice(8, 12), id.slice(12, 16), id.slice(16, 20), id.slice(20)].join('-');
    },


    transportReady(settings) {
        return settings.useProxy !== true || !!settings.workerUrl;
    },
    requestUrl(target, settings) {
        if (settings.useProxy !== true) return new URL(target);
        if (!settings.workerUrl?.trim()) throw new Error('Enter a proxy Worker URL or turn off the API proxy');
        const url = new URL(settings.workerUrl.trim().replace(/\/$/, ''));
        url.searchParams.set('url', target);
        return url;
    },
    async request(method, endpoint, body = null, override = null, beforeSend = null) {
        return queueRequest(async () => {
            const settings = override || Storage.getSettings();
            const { authToken, proxyToken } = settings;
            if (!authToken) throw new Error('Missing Notion token');
            const fetchUrl = API.requestUrl(`https://api.notion.com/v1${endpoint}`, settings);
            const headers = { 'Authorization': `Bearer ${authToken.trim()}`, 'Notion-Version': '2025-09-03' };
            if (settings.useProxy === true && proxyToken) headers['X-Proxy-Token'] = proxyToken.trim();
            let payload = body;
            if (body && !(body instanceof FormData)) {
                headers['Content-Type'] = 'application/json';
                payload = JSON.stringify(body);
            }
            if (beforeSend) await beforeSend();
            let res;
            try {
                res = await fetch(fetchUrl.toString(), { method, headers, body: payload });
                if (!res.ok) {
                    let txt = await res.text();
                    try {
                        const j = JSON.parse(txt);
                        txt = j.message || txt;
                    } catch (_) { }
                    const error = new Error(`[${method} ${endpoint}] ${txt || `Request failed ${res.status}`}`);
                    error.status = res.status;
                    error.endpoint = endpoint;
                    error.method = method;
                    const retryAfter = res.headers.get('Retry-After');
                    if (retryAfter) {
                        const secs = Number(retryAfter);
                        if (Number.isFinite(secs) && secs > 0) {
                            error.retryAfterMs = Math.ceil(secs * 1000);
                        } else {
                            const at = Date.parse(retryAfter);
                            if (Number.isFinite(at)) {
                                const waitMs = Math.max(0, at - Date.now());
                                if (waitMs > 0) error.retryAfterMs = waitMs;
                            }
                        }
                    }
                    throw error;
                }
                const result = await res.json();
                if (method === 'POST' && endpoint === '/pages' && (typeof result?.id !== 'string' || !result.id.trim())) {
                    throw new Error('Notion returned no page ID. Check whether the page was created.');
                }
                return result;
            } catch (error) {
                if (method === 'POST' && endpoint === '/pages') {
                    error.createOutcomeUnknown = !res || res.ok || res.status >= 500;
                }
                throw error;
            }
        });
    },

    async requestWithRetry(method, endpoint, body = null, override = null, maxRetries = 3, beforeSend = null) {
        let lastError;
        for (let i = 0; i < maxRetries; i++) {
            try {
                return await this.request(method, endpoint, body, override, beforeSend);
            } catch (e) {
                lastError = e;
                if (method === 'POST' && endpoint === '/pages' && e.status !== 429) throw e;
                // Retry on rate limit (429) or server errors (5xx)
                if (e.status === 429 || (e.status >= 500 && e.status < 600)) {
                    const delay = e.status === 429 && Number.isFinite(e.retryAfterMs)
                        ? e.retryAfterMs
                        : Math.pow(2, i) * 1000;  // 1s, 2s, 4s
                    console.warn(`API request failed (${e.status}), retrying in ${delay}ms...`, e.message);
                    await new Promise(r => setTimeout(r, delay));
                } else {
                    throw e;  // Don't retry client errors (4xx except 429)
                }
            }
        }
        throw lastError;
    },

    async listDatabases() {
        const results = [];
        let cursor = null;
        let hasMore = true;
        while (hasMore) {
            const body = { filter: { value: 'data_source', property: 'object' } };
            if (cursor) body.start_cursor = cursor;
            const res = await API.requestWithRetry('POST', '/search', body);
            results.push(...res.results);
            hasMore = res.has_more;
            cursor = res.next_cursor;
        }
        return results;
    },

    async queryDatabase(dbId, filter = null, onPage = null) {
        const rows = onPage ? null : [];
        let cursor = null;
        let hasMore = true;
        while (hasMore) {
            const body = { page_size: 100 }; // Notion max page size
            if (cursor) body.start_cursor = cursor;
            if (filter) {
                body.filter = filter;
            }
            const res = await API.requestWithRetry('POST', `/data_sources/${dbId}/query`, body);

            // Streaming mode: process page immediately and don't buffer if callback provided
            if (typeof onPage === 'function') {
                await onPage(res.results);
            } else {
                rows.push(...res.results);
            }

            hasMore = res.has_more;
            cursor = res.next_cursor;
        }
        return rows || [];
    },

    async getDatabase(dbId) {
        return API.request('GET', `/data_sources/${dbId}`);
    },

    async createPage(dbId, properties, { beforeSend = null } = {}) {
        return API.requestWithRetry('POST', '/pages', { parent: { type: 'data_source_id', data_source_id: dbId }, properties }, null, 3, beforeSend);
    },

    async getPage(pageId) {
        return API.request('GET', `/pages/${pageId}`);
    },

    async updatePage(pageId, properties) {
        return API.requestWithRetry('PATCH', `/pages/${pageId}`, { properties });
    },

    async archivePage(pageId) {
        return API.requestWithRetry('PATCH', `/pages/${pageId}`, { archived: true });
    },

    async appendBlocks(pageId, children) {
        return API.requestWithRetry('PATCH', `/blocks/${pageId}/children`, { children });
    }
};
