/**
 * Pet Tracker - Notion API Layer
 * Direct browser calls with an optional Cloudflare Worker proxy
 */

const API = {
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


    transportReady: (settings) => settings.useProxy !== true || !!settings.workerUrl,
    requestUrl: (target, settings) => {
        if (settings.useProxy !== true) return new URL(target);
        if (!settings.workerUrl?.trim()) throw new Error('Enter a proxy Worker URL or turn off the API proxy');
        const url = new URL(settings.workerUrl.trim().replace(/\/$/, ''));
        url.searchParams.set('url', target);
        return url;
    },
    /**
     * Make a request to Notion using the selected route
     */
    request: async (method, endpoint, body = null, beforeSend = null) => {
        const settings = PetTracker.Settings.get();
        const { proxyToken, notionToken, notionOAuthData, authMode } = settings;

        // Honor selected auth mode first, then fall back to whichever token exists.
        const token = authMode === 'oauth'
            ? (notionOAuthData?.access_token || notionToken)
            : (notionToken || notionOAuthData?.access_token);

        if (!token) throw new Error('Notion token not configured');

        const target = `https://api.notion.com/v1${endpoint}`;

        const fetchUrl = API.requestUrl(target, settings);

        const headers = {
            'Authorization': `Bearer ${token.trim()}`,
            'Notion-Version': '2025-09-03'
        };
        if (settings.useProxy === true && proxyToken) headers['X-Proxy-Token'] = proxyToken.trim();

        if (!(body instanceof FormData)) {
            headers['Content-Type'] = 'application/json';
            body = body ? JSON.stringify(body) : null;
        }

        if (beforeSend) await beforeSend();
        let res;
        try {
            res = await fetch(fetchUrl.toString(), { method, headers, body });

            if (res.status === 429) {
                const retryAfter = parseInt(res.headers.get('Retry-After') || '1', 10);
                throw { status: 429, isRateLimit: true, retryAfter, message: `Rate limited. Retry after ${retryAfter}s` };
            }

            if (!res.ok) {
                const txt = await res.text();
                let errorMsg = `API Error ${res.status}`;
                const isWorkerAuthError = res.status === 403 && txt.trim() === 'Unauthorized';
                if (isWorkerAuthError) {
                    errorMsg = 'Worker rejected the request. Check the proxy token for this Worker.';
                }
                try {
                    const json = JSON.parse(txt);
                    errorMsg = json.message || json.error?.message || errorMsg;
                } catch (e) {
                    if (!isWorkerAuthError && txt.length < 100) errorMsg += `: ${txt}`;
                }
                const error = new Error(errorMsg);
                error.status = res.status;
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
    },

    /**
     * Verify connection to Notion
     */
    verifyConnection: async () => {
        return API.request('GET', '/users/me');
    },

    /**
     * Get data source info (2025-09-03 API)
     */
    getDataSource: async (dataSourceId) => {
        return API.request('GET', `/data_sources/${dataSourceId}`);
    },

    /**
     * Query a data source (2025-09-03 API)
     */
    queryDatabase: async (dataSourceId, filter = null, sorts = null, startCursor = null) => {
        const body = {};
        if (filter) body.filter = filter;
        if (sorts) body.sorts = sorts;
        if (startCursor) body.start_cursor = startCursor;

        return API.request('POST', `/data_sources/${dataSourceId}/query`, body);
    },

    /**
     * Create a page (record) in a data source (2025-09-03 API)
     */
    createPage: async (dataSourceId, properties, children = [], { beforeSend = null } = {}) => {
        const body = {
            parent: { type: 'data_source_id', data_source_id: dataSourceId },
            properties
        };
        if (children.length > 0) body.children = children;

        return API.request('POST', '/pages', body, beforeSend);
    },

    /**
     * Update a page
     */
    updatePage: async (pageId, properties) => {
        return API.request('PATCH', `/pages/${pageId}`, { properties });
    },

    /**
     * Archive (soft delete) a page
     */
    archivePage: async (pageId) => {
        return API.request('PATCH', `/pages/${pageId}`, { archived: true });
    },

    /**
     * Get a page by ID
     */
    getPage: async (pageId) => {
        return API.request('GET', `/pages/${pageId}`);
    },

    /**
     * Upload file to Notion (get upload URL)
     */
    getFileUploadUrl: async (fileName, contentType) => {
        return API.request('POST', '/file_uploads', {
            object: 'file_upload',
            filename: fileName,
            content_type: contentType
        });
    },

    /**
     * Send file content to a Notion upload URL (multipart/form-data)
     */
    uploadFileContent: async (uploadUrl, fileBlob, fileName = 'upload.bin') => {
        const settings = PetTracker.Settings.get();
        const { proxyToken, notionToken, notionOAuthData, authMode } = settings;

        const token = authMode === 'oauth'
            ? (notionOAuthData?.access_token || notionToken)
            : (notionToken || notionOAuthData?.access_token);

        if (!token) throw new Error('Notion token not configured');
        if (!uploadUrl) throw new Error('Upload URL missing');

        const fetchUrl = API.requestUrl(uploadUrl, settings);

        const headers = {
            'Authorization': `Bearer ${token.trim()}`,
            'Notion-Version': '2025-09-03'
        };
        if (settings.useProxy === true && proxyToken) headers['X-Proxy-Token'] = proxyToken.trim();

        const formData = new FormData();
        formData.append('file', fileBlob, fileName);

        const res = await fetch(fetchUrl.toString(), {
            method: 'POST',
            headers,
            body: formData
        });

        if (!res.ok) {
            const txt = await res.text();
            throw new Error(txt || `Upload failed (${res.status})`);
        }

        try {
            return await res.json();
        } catch (_) {
            return { ok: true };
        }
    },

    /**
     * Rate-limited request with retry
     */
    requestWithRetry: async (method, endpoint, body = null, maxRetries = 3) => {
        let lastError;
        for (let i = 0; i < maxRetries; i++) {
            try {
                return await API.request(method, endpoint, body);
            } catch (e) {
                lastError = e;
                if (e.isRateLimit) {
                    const delay = (e.retryAfter || 1) * 1000 * Math.pow(2, i);
                    console.log(`[API] Rate limited, waiting ${delay}ms before retry ${i + 1}/${maxRetries}`);
                    await new Promise(r => setTimeout(r, delay));
                } else {
                    throw e;
                }
            }
        }
        throw lastError;
    },

    /**
     * Search for pages or databases
     */
    search: async (query = '', filter = null) => {
        const body = {
            query,
            sort: { direction: 'descending', timestamp: 'last_edited_time' }
        };
        if (filter) body.filter = filter;
        return API.request('POST', '/search', body);
    },

    /**
     * List all databases/data sources with pagination (like ghostink)
     */
    listDatabases: async () => {
        const results = [];
        let cursor = null;
        let hasMore = true;
        while (hasMore) {
            const body = { filter: { value: 'data_source', property: 'object' } };
            if (cursor) body.start_cursor = cursor;
            const res = await API.requestWithRetry('POST', '/search', body);
            results.push(...(res.results || []));
            hasMore = res.has_more;
            cursor = res.next_cursor;
        }
        return results;
    },

    /**
     * Build OAuth return URL for centralized handler
     * The centralized OAuth handler at notion-oauth-handler.mimansa-jaiswal.workers.dev
     * uses a 'from' parameter to redirect back to the correct app after auth
     */
    getOAuthReturnUrl: () => {
        return new URL('index.html', window.location.href).toString();
    },

    /**
     * FIX #14: Centralized token resolution helper
     * Returns the effective Notion token regardless of auth mode (direct token or OAuth)
     */
    getEffectiveToken: () => {
        const settings = PetTracker.Settings.get();
        return settings.authMode === 'oauth'
            ? (settings.notionOAuthData?.access_token || settings.notionToken || null)
            : (settings.notionToken || settings.notionOAuthData?.access_token || null);
    }
};

/**
 * Property builders for Notion API
 */
const NotionProps = {
    title: (text) => ({
        title: [{ type: 'text', text: { content: text || '' } }]
    }),

    richText: (text) => ({
        rich_text: [{ type: 'text', text: { content: text || '' } }]
    }),

    number: (num) => ({
        number: num === null || num === undefined ? null : Number(num)
    }),

    select: (name) => ({
        select: name ? { name } : null
    }),

    multiSelect: (names) => ({
        multi_select: (names || []).map(name => ({ name }))
    }),

    date: (start, end = null) => ({
        date: start ? { start, end } : null
    }),

    checkbox: (checked) => ({
        checkbox: !!checked
    }),

    relation: (ids) => ({
        relation: (Array.isArray(ids) ? ids : [ids]).filter(Boolean).map(id => ({ id }))
    }),

    url: (url) => ({
        url: url || null
    }),

    email: (email) => ({
        email: email || null
    }),

    phone: (phone) => ({
        phone_number: phone || null
    }),

    files: (files) => ({
        files: (files || []).map(f => {
            if (f.fileUploadId) {
                return {
                    type: 'file_upload',
                    name: f.name || 'file',
                    file_upload: { id: f.fileUploadId }
                };
            }
            if (f.url) {
                return {
                    type: 'external',
                    name: f.name || 'file',
                    external: { url: f.url }
                };
            }
            return null;
        }).filter(Boolean)
    })
};

/**
 * Property extractors from Notion API response
 */
const NotionExtract = {
    title: (prop) => prop?.title?.[0]?.plain_text || '',
    richText: (prop) => prop?.rich_text?.[0]?.plain_text || '',
    number: (prop) => prop?.number ?? null,
    select: (prop) => prop?.select?.name || null,
    multiSelect: (prop) => (prop?.multi_select || []).map(s => s.name),
    date: (prop) => prop?.date?.start || null,
    dateEnd: (prop) => prop?.date?.end || null,
    checkbox: (prop) => !!prop?.checkbox,
    relation: (prop) => (prop?.relation || []).map(r => r.id),
    url: (prop) => prop?.url || null,
    email: (prop) => prop?.email || null,
    phone: (prop) => prop?.phone_number || null,
    files: (prop) => (prop?.files || []).map(f => ({
        name: f.name,
        url: f.file?.url || f.external?.url || ''
    })),
    // Extract page icon (emoji or external URL)
    icon: (page) => {
        if (!page?.icon) return null;
        if (page.icon.type === 'emoji') {
            return { type: 'emoji', emoji: page.icon.emoji };
        }
        if (page.icon.type === 'external') {
            return { type: 'external', url: page.icon.external?.url };
        }
        if (page.icon.type === 'file') {
            return { type: 'file', url: page.icon.file?.url };
        }
        return null;
    }
};

// Export
window.PetTracker = window.PetTracker || {};
Object.assign(window.PetTracker, { API, NotionProps, NotionExtract });
