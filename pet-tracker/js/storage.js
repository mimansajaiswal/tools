/**
 * Pet Tracker - Storage Layer
 * Handles IndexedDB for data/media and LocalStorage for settings
 * All keys prefixed with pettracker_ / PetTracker_ for isolation
 */

const DB_NAME = 'PetTracker_DB';
const DB_VERSION = 4;
const LS_PREFIX = 'pettracker_';

// IndexedDB Store Names
const STORES = {
    PETS: 'pets',
    EVENTS: 'events',
    EVENT_TYPES: 'eventTypes',
    SCALES: 'scales',
    SCALE_LEVELS: 'scaleLevels',
    CONTACTS: 'contacts',
    SYNC_QUEUE: 'syncQueue',
    MEDIA: 'media',
    MEDIA_META: 'mediaMeta',
    AI_QUEUE: 'aiQueue'
};

// Media cache limit (~200MB)
const MEDIA_CACHE_LIMIT = 200 * 1024 * 1024;
const AI_QUEUE_PROCESSING_STALE_MS = 5 * 60 * 1000;

/**
 * IndexedDB Database Manager
 */
const DB = {
    _db: null,

    open: () => {
        if (DB._db) return Promise.resolve(DB._db);

        return new Promise((resolve, reject) => {
            const request = indexedDB.open(DB_NAME, DB_VERSION);

            request.onerror = () => reject(request.error);

            request.onsuccess = () => {
                DB._db = request.result;
                resolve(DB._db);
            };

            request.onupgradeneeded = (event) => {
                const db = event.target.result;

                // Data stores with notionId index
                // Note: CARE_ITEMS and CARE_PLANS have been removed - scheduling now handled via event types with isRecurring=true
                const dataStores = [
                    STORES.PETS, STORES.EVENTS, STORES.EVENT_TYPES,
                    STORES.SCALES, STORES.SCALE_LEVELS, STORES.CONTACTS
                ];

                dataStores.forEach(storeName => {
                    let store;
                    if (!db.objectStoreNames.contains(storeName)) {
                        store = db.createObjectStore(storeName, { keyPath: 'id' });
                    } else {
                        store = event.target.transaction.objectStore(storeName);
                    }
                    if (!store.indexNames.contains('notionId')) {
                        store.createIndex('notionId', 'notionId', { unique: false });
                    }
                    if (!store.indexNames.contains('updatedAt')) {
                        store.createIndex('updatedAt', 'updatedAt', { unique: false });
                    }
                    if (storeName === STORES.EVENTS && !store.indexNames.contains('startDate')) {
                        store.createIndex('startDate', 'startDate', { unique: false });
                    }
                });

                // Sync queue store - uses explicit UUID keys (id provided by SyncQueue.add)
                if (!db.objectStoreNames.contains(STORES.SYNC_QUEUE)) {
                    const syncStore = db.createObjectStore(STORES.SYNC_QUEUE, { keyPath: 'id' });
                    syncStore.createIndex('status', 'status', { unique: false });
                    syncStore.createIndex('createdAt', 'createdAt', { unique: false });
                }

                // Media blob store
                if (!db.objectStoreNames.contains(STORES.MEDIA)) {
                    db.createObjectStore(STORES.MEDIA);
                }

                // Media metadata store (for LRU eviction)
                if (!db.objectStoreNames.contains(STORES.MEDIA_META)) {
                    const metaStore = db.createObjectStore(STORES.MEDIA_META, { keyPath: 'id' });
                    metaStore.createIndex('lastAccessed', 'lastAccessed', { unique: false });
                    metaStore.createIndex('size', 'size', { unique: false });
                }

                // AI Queue store (for offline/later processing)
                if (!db.objectStoreNames.contains(STORES.AI_QUEUE)) {
                    const aiStore = db.createObjectStore(STORES.AI_QUEUE, { keyPath: 'id' });
                    aiStore.createIndex('status', 'status', { unique: false });
                    aiStore.createIndex('createdAt', 'createdAt', { unique: false });
                }
            };
        });
    },

    get: async (storeName, id) => {
        const db = await DB.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readonly');
            const store = tx.objectStore(storeName);
            const request = store.get(id);
            request.onsuccess = () => resolve(request.result || null);
            request.onerror = () => reject(request.error);
        });
    },

    getByNotionId: async (storeName, notionId) => {
        const db = await DB.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readonly');
            const store = tx.objectStore(storeName);
            const index = store.index('notionId');
            const request = index.get(notionId);
            request.onsuccess = () => resolve(request.result || null);
            request.onerror = () => reject(request.error);
        });
    },

    getAll: async (storeName) => {
        const db = await DB.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readonly');
            const store = tx.objectStore(storeName);
            const request = store.getAll();
            request.onsuccess = () => resolve(request.result || []);
            request.onerror = () => reject(request.error);
        });
    },

    put: async (storeName, record) => {
        const db = await DB.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readwrite');
            const store = tx.objectStore(storeName);
            record.updatedAt = record.updatedAt || new Date().toISOString();
            const request = store.put(record);
            tx.oncomplete = () => resolve(record);
            tx.onerror = () => reject(tx.error || request.error);
            tx.onabort = () => reject(tx.error || new Error('Write transaction aborted'));
        });
    },

    // Read and change a record under the same write transaction. The callback is synchronous.
    modify: async (storeName, id, change) => {
        const db = await DB.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readwrite');
            const store = tx.objectStore(storeName);
            const request = store.get(id);
            let result = null;
            let failure;
            tx.oncomplete = () => resolve(result);
            tx.onerror = () => reject(failure || tx.error);
            tx.onabort = () => reject(failure || tx.error || new Error('Record change aborted'));
            request.onsuccess = () => {
                if (!request.result) return;
                try {
                    result = change(request.result);
                    if (result) store.put(result);
                } catch (error) {
                    failure = error;
                    tx.abort();
                }
            };
        });
    },

    delete: async (storeName, id) => {
        const db = await DB.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readwrite');
            const store = tx.objectStore(storeName);
            const request = store.delete(id);
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => reject(tx.error || request.error);
            tx.onabort = () => reject(tx.error || new Error('Write transaction aborted'));
        });
    },

    clear: async (storeName) => {
        const db = await DB.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readwrite');
            const store = tx.objectStore(storeName);
            const request = store.clear();
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => reject(tx.error || request.error);
            tx.onabort = () => reject(tx.error || new Error('Write transaction aborted'));
        });
    },

    query: async (storeName, filterFn) => {
        const all = await DB.getAll(storeName);
        return all.filter(filterFn);
    },

    getByIndexRange: async (storeName, indexName, range) => {
        const db = await DB.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readonly');
            const store = tx.objectStore(storeName);
            if (!store.indexNames.contains(indexName)) {
                resolve(null);
                return;
            }
            const index = store.index(indexName);
            const request = index.getAll(range);
            request.onsuccess = () => resolve(request.result || []);
            request.onerror = () => reject(request.error);
        });
    },

    getRecentByIndex: async (storeName, indexName, limit = 10) => {
        const db = await DB.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readonly');
            const store = tx.objectStore(storeName);
            if (!store.indexNames.contains(indexName)) {
                resolve(null);
                return;
            }
            const index = store.index(indexName);
            const results = [];
            const request = index.openCursor(null, 'prev');
            request.onsuccess = () => {
                const cursor = request.result;
                if (!cursor || results.length >= limit) {
                    resolve(results);
                    return;
                }
                results.push(cursor.value);
                cursor.continue();
            };
            request.onerror = () => reject(request.error);
        });
    },

    // Delete entire database (for reset)
    deleteDatabase: () => {
        return new Promise((resolve, reject) => {
            DB._db?.close();
            DB._db = null;
            const request = indexedDB.deleteDatabase(DB_NAME);
            request.onsuccess = () => resolve(true);
            request.onerror = () => reject(request.error);
            request.onblocked = () => {
                console.warn('[DB] Database deletion blocked');
                resolve(true);
            };
        });
    }
};

/**
 * Sync Queue Manager
 */
const SyncQueue = {
    _addLock: Promise.resolve(),

    _withAddLock: async (fn) => {
        const previous = SyncQueue._addLock;
        let release;
        SyncQueue._addLock = new Promise((resolve) => {
            release = resolve;
        });
        await previous;
        try {
            if (typeof navigator !== 'undefined' && navigator.locks) {
                return await navigator.locks.request('pettracker-queue-write', fn);
            }
            return await fn();
        } finally {
            release();
        }
    },

    getActiveForRecord: async (store, recordId) => {
        return DB.query(
            STORES.SYNC_QUEUE,
            item => item.store === store &&
                item.recordId === recordId &&
                (item.status === 'pending' || item.status === 'failed')
        );
    },

    removeMany: async (items = []) => {
        for (const item of items) {
            await DB.delete(STORES.SYNC_QUEUE, item.id);
        }
    },

    _compact: (operation, existing) => {
        const removeIds = new Set();
        const write = item => ({ item, removeIds });
        const now = new Date().toISOString();

        const existingCreate = existing.find(item => item.type === 'create');
        const existingUpdate = existing.find(item => item.type === 'update');
        const existingDelete = existing.find(item => item.type === 'delete');

        // Queue compaction: collapse conflicting operations for same record.
        if (operation.type === 'update') {
            if (existingDelete) {
                return write(existingDelete);
            }

            if (existingCreate) {
                existingCreate.data = { ...(existingCreate.data || {}), ...(operation.data || {}) };
                existingCreate.revision = (existingCreate.revision || 0) + 1;
                existingCreate.status = existingCreate.uncertainCreate ? 'failed' : 'pending';
                if (!existingCreate.uncertainCreate) existingCreate.error = null;
                existingCreate.retryCount = existingCreate.retryCount || 0;
                existingCreate.lastAttempt = now;
                return write(existingCreate);
            }

            if (existingUpdate) {
                existingUpdate.data = { ...(existingUpdate.data || {}), ...(operation.data || {}) };
                existingUpdate.revision = (existingUpdate.revision || 0) + 1;
                existingUpdate.status = 'pending';
                existingUpdate.error = null;
                existingUpdate.lastAttempt = now;
                return write(existingUpdate);
            }
        }

        if (operation.type === 'create') {
            if (existingDelete) {
                removeIds.add(existingDelete.id);
            }

            if (existingCreate) {
                existingCreate.data = { ...(existingCreate.data || {}), ...(operation.data || {}) };
                existingCreate.revision = (existingCreate.revision || 0) + 1;
                existingCreate.status = existingCreate.uncertainCreate ? 'failed' : 'pending';
                if (!existingCreate.uncertainCreate) existingCreate.error = null;
                existingCreate.lastAttempt = now;
                return write(existingCreate);
            }
        }

        if (operation.type === 'delete') {
            const hasPendingCreateOrUpdate = existing.some(
                item => item.type === 'create' || item.type === 'update'
            );
            existing.filter(item => (item.type === 'create' || item.type === 'update') && !item.inFlight && !item.uncertainCreate)
                .forEach(item => removeIds.add(item.id));

            // Created-and-deleted before first sync: remove queue noise and skip remote delete.
            if (hasPendingCreateOrUpdate && !existing.some(item => item.inFlight || item.uncertainCreate) && !operation.data?.notionId) {
                if (existingDelete) {
                    removeIds.add(existingDelete.id);
                }
                return write(null);
            }

            if (existingDelete) {
                existingDelete.data = {
                    ...(existingDelete.data || {}),
                    ...(operation.data || {}),
                    notionId: operation.data?.notionId || existingDelete.data?.notionId || null
                };
                existingDelete.revision = (existingDelete.revision || 0) + 1;
                existingDelete.status = 'pending';
                existingDelete.error = null;
                existingDelete.lastAttempt = now;
                return write(existingDelete);
            }

            // No known remote ID and no pending create/update to cancel -> skip.
            if (!operation.data?.notionId && !existing.some(item => item.inFlight || item.uncertainCreate)) {
                return write(null);
            }
        }

        const queueItem = {
            ...operation,
            id: generateId(),
            status: 'pending',
            revision: 1,
            createdAt: now,
            retryCount: 0
        };
        return write(queueItem);
    },

    add: async (operation) => SyncQueue._commit(operation, false),

    // Save the local mutation and its outbox change in one durable transaction.
    save: async (operation) => SyncQueue._commit(operation, true),

    _commit: async (operation, saveRecord) => SyncQueue._withAddLock(async () => {
        const db = await DB.open();
        const storeNames = saveRecord ? [STORES.SYNC_QUEUE, operation.store] : [STORES.SYNC_QUEUE];
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeNames, 'readwrite');
            const queue = tx.objectStore(STORES.SYNC_QUEUE);
            const records = saveRecord ? tx.objectStore(operation.store) : null;
            let result = null;
            let record = null;
            let failure;
            tx.oncomplete = () => resolve(saveRecord ? record : result);
            tx.onerror = () => reject(failure || tx.error);
            tx.onabort = () => reject(failure || tx.error || new Error('Save transaction aborted'));

            const write = current => {
                const request = queue.getAll();
                request.onsuccess = () => {
                    try {
                        let op = { ...operation };
                        const existing = request.result.filter(item => item.store === op.store && item.recordId === op.recordId
                            && (item.status === 'pending' || item.status === 'failed'));
                        if (saveRecord) {
                            if (op.type !== 'delete' && existing.some(item => item.type === 'delete')) throw new Error('Record was deleted before save');
                            if (op.type === 'create' && current) {
                                // A restored draft keeps the identity and current contents of its earlier save.
                                record = current;
                                if (current.synced) return;
                                op = { ...op, type: current.notionId ? 'update' : 'create', data: current };
                            } else if (op.type === 'update') {
                                if (!current) throw new Error('Record was deleted before save');
                                record = { ...op.data, notionId: current.notionId || op.data.notionId };
                                op.data = record;
                            } else if (op.type === 'delete') {
                                op.data = { ...op.data, notionId: current?.notionId || op.data?.notionId };
                            } else {
                                record = op.data;
                            }
                        }
                        const compacted = SyncQueue._compact(op, existing);
                        for (const id of compacted.removeIds) queue.delete(id);
                        if (compacted.item) queue.put(compacted.item);
                        result = compacted.item;
                        if (records) {
                            if (op.type === 'delete') records.delete(op.recordId);
                            else records.put(record);
                        }
                    } catch (error) {
                        failure = error;
                        tx.abort();
                    }
                };
            };
            if (records) {
                const request = records.get(operation.recordId);
                request.onsuccess = () => write(request.result);
            } else {
                write(null);
            }
        });
    }),

    getPending: async () => {
        return DB.query(STORES.SYNC_QUEUE, item => item.status === 'pending');
    },

    claim: async (op) => SyncQueue._withAddLock(async () => {
        const current = await DB.get(STORES.SYNC_QUEUE, op.id);
        if (!current || current.status !== 'pending' || current.uncertainCreate
            || (current.revision || 0) !== (op.revision || 0)) return null;
        if (current.type === 'create' && current.createAttempt) {
            const record = await DB.get(current.store, current.recordId);
            if (!record?.notionId) {
                current.inFlight = false;
                current.status = 'failed';
                current.uncertainCreate = true;
                current.error = 'Create was interrupted. Review its Notion outcome before retrying.';
                await DB.put(STORES.SYNC_QUEUE, current);
                throw new Error(current.error);
            }
        }
        current.inFlight = true;
        await DB.put(STORES.SYNC_QUEUE, current);
        return current;
    }),

    markCreateAttempt: async (op) => SyncQueue._withAddLock(async () => {
        const current = await DB.modify(STORES.SYNC_QUEUE, op.id, item => {
            if (item.type !== 'create' || item.status !== 'pending' || item.uncertainCreate
                || (item.revision || 0) !== (op.revision || 0)) throw new Error('Create changed before it could be sent');
            item.createAttempt = { revision: op.revision || 0, startedAt: new Date().toISOString() };
            return item;
        });
        if (!current) throw new Error('Create was cancelled before it could be sent');
    }),

    resolveCreate: async (id, { notionId = null, confirmedAbsent = false } = {}) => SyncQueue._withAddLock(async () => {
        if (!!notionId === !!confirmedAbsent) throw new Error('Choose an existing page or confirm that no page was created');
        const item = await DB.get(STORES.SYNC_QUEUE, id);
        if (!item?.uncertainCreate) throw new Error('This create no longer needs review');
        const db = await DB.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction([item.store, STORES.SYNC_QUEUE], 'readwrite');
            const records = tx.objectStore(item.store);
            const queue = tx.objectStore(STORES.SYNC_QUEUE);
            const recordRequest = records.get(item.recordId);
            const queueRequest = queue.getAll();
            let failure;
            tx.oncomplete = resolve;
            tx.onerror = () => reject(failure || tx.error);
            tx.onabort = () => reject(failure || tx.error || new Error('Create resolution aborted'));
            queueRequest.onsuccess = () => {
                try {
                    const current = queueRequest.result.find(op => op.id === id);
                    if (!current?.uncertainCreate) throw new Error('This create no longer needs review');
                    const record = recordRequest.result;
                    const deletes = queueRequest.result.filter(op => op.store === item.store && op.recordId === item.recordId && op.type === 'delete');
                    if (confirmedAbsent && (record?.notionId || current.createdNotionId || deletes.some(op => op.data?.notionId))) {
                        throw new Error('A Notion page ID is already known. Use the existing-page action.');
                    }
                    const pending = op => {
                        op.status = 'pending';
                        op.inFlight = false;
                        op.uncertainCreate = false;
                        op.retryCount = 0;
                        op.error = null;
                        op.revision = (op.revision || 0) + 1;
                        delete op.createAttempt;
                        delete op.createdNotionId;
                        queue.put(op);
                    };
                    if (!record || deletes.length) {
                        records.delete(item.recordId);
                        if (notionId) {
                            const targets = deletes.length ? deletes : [current];
                            for (const op of targets) {
                                op.type = 'delete';
                                op.data = { ...op.data, notionId };
                                pending(op);
                            }
                            if (deletes.length) queue.delete(id);
                        } else {
                            queue.delete(id);
                            for (const op of deletes) queue.delete(op.id);
                        }
                        return;
                    }
                    if (notionId) record.notionId = notionId;
                    record.synced = false;
                    records.put(record);
                    current.type = notionId ? 'update' : 'create';
                    current.data = { ...record };
                    pending(current);
                } catch (error) {
                    failure = error;
                    tx.abort();
                }
            };
        });
    }),

    acknowledgeCreate: async (op, notionId, sentRecord, sentData) => SyncQueue._withAddLock(async () => {
        const db = await DB.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction([op.store, STORES.SYNC_QUEUE], 'readwrite');
            const records = tx.objectStore(op.store);
            const queue = tx.objectStore(STORES.SYNC_QUEUE);
            const recordRequest = records.get(op.recordId);
            const queueRequest = queue.getAll();
            let acknowledged = null;
            let failure;
            tx.oncomplete = () => resolve(acknowledged);
            tx.onerror = () => reject(failure || tx.error);
            tx.onabort = () => reject(failure || tx.error || new Error('Create acknowledgment aborted'));
            queueRequest.onsuccess = () => {
                try {
                    const current = recordRequest.result;
                    const items = queueRequest.result;
                    const queued = items.find(item => item.id === op.id);
                    const deletes = items.filter(item => item.store === op.store && item.recordId === op.recordId
                        && item.type === 'delete' && (item.status === 'pending' || item.status === 'failed'));
                    for (const item of deletes) {
                        item.data = { ...item.data, notionId };
                        queue.put(item);
                    }
                    if (deletes.length || !current) {
                        if (deletes.length) records.delete(op.recordId);
                        if (queued) queue.delete(queued.id);
                        return;
                    }
                    const newer = queued && (queued.revision || 0) !== (op.revision || 0);
                    const unchanged = JSON.stringify(current) === JSON.stringify(sentRecord);
                    current.notionId = notionId;
                    current.synced = unchanged && !newer;
                    if (unchanged && Array.isArray(sentData?.media)) current.media = sentData.media;
                    if (unchanged && Array.isArray(sentData?.photo)) current.photo = sentData.photo;
                    records.put(current);
                    acknowledged = current;
                    if (queued && (newer || !unchanged)) {
                        queued.type = 'update';
                        queued.data = { ...(newer ? queued.data : current), notionId };
                        queued.revision = newer ? queued.revision : (queued.revision || 0) + 1;
                        queued.status = 'pending';
                        queued.inFlight = false;
                        queued.uncertainCreate = false;
                        queued.retryCount = 0;
                        queued.error = null;
                        delete queued.createAttempt;
                        queue.put(queued);
                    } else if (queued) {
                        queue.delete(queued.id);
                    }
                } catch (error) {
                    failure = error;
                    tx.abort();
                }
            };
        });
    }),

    complete: async (id, revision) => {
        return SyncQueue._withAddLock(async () => {
            const current = await DB.get(STORES.SYNC_QUEUE, id);
            if (!current) return false;
            if (revision !== undefined && (current.revision || 0) !== revision) {
                // A newer edit was compacted into this operation while its older version was sent.
                current.inFlight = false;
                if (current.type === 'create') current.type = 'update';
                await DB.put(STORES.SYNC_QUEUE, current);
                return false;
            }
            await DB.delete(STORES.SYNC_QUEUE, id);
            return true;
        });
    },

    fail: async (id, error) => {
        const item = await DB.get(STORES.SYNC_QUEUE, id);
        if (item) {
            item.status = 'failed';
            item.error = error;
            item.retryCount = (item.retryCount || 0) + 1;
            item.lastAttempt = new Date().toISOString();
            return DB.put(STORES.SYNC_QUEUE, item);
        }
    },

    resetFailed: async () => {
        const failed = await DB.query(STORES.SYNC_QUEUE, item => item.status === 'failed');
        for (const item of failed) {
            if (item.uncertainCreate) continue;
            item.status = 'pending';
            await DB.put(STORES.SYNC_QUEUE, item);
        }
    }
};

/**
 * AI Queue Manager (for offline/later processing)
 */
const AIQueue = {
    add: async (text) => {
        var normalized = text.trim().toLowerCase();
        var pending = await AIQueue.getPending();
        var isDupe = pending.some(function (item) {
            return item.text.trim().toLowerCase() === normalized;
        });
        if (isDupe) return null;

        const queueItem = {
            id: generateId(),
            text: text.trim(),
            status: 'pending',
            createdAt: new Date().toISOString(),
            error: null
        };
        return DB.put(STORES.AI_QUEUE, queueItem);
    },

    getPending: async () => {
        var items = await DB.query(STORES.AI_QUEUE, item => item.status === 'pending');
        items.sort(function (a, b) {
            return (a.createdAt || '').localeCompare(b.createdAt || '');
        });
        return items;
    },

    getAll: async () => {
        return DB.getAll(STORES.AI_QUEUE);
    },

    get: async (id) => {
        return DB.get(STORES.AI_QUEUE, id);
    },

    updateStatus: async (id, status, error = null) => {
        const item = await DB.get(STORES.AI_QUEUE, id);
        if (item) {
            const now = new Date().toISOString();
            item.status = status;
            item.error = error;
            if (status === 'processing') {
                item.processingAt = now;
                item.processedAt = null;
            } else if (status === 'pending') {
                item.processingAt = null;
                item.processedAt = null;
            } else {
                item.processingAt = null;
                item.processedAt = now;
            }
            return DB.put(STORES.AI_QUEUE, item);
        }
    },

    delete: async (id) => {
        return DB.delete(STORES.AI_QUEUE, id);
    },

    clearCompleted: async () => {
        const completed = await DB.query(STORES.AI_QUEUE, item => item.status === 'completed');
        for (const item of completed) {
            await DB.delete(STORES.AI_QUEUE, item.id);
        }
    },

    getPendingCount: async () => {
        const pending = await AIQueue.getPending();
        return pending.length;
    },

    resetStaleProcessing: async () => {
        var cutoff = Date.now() - AI_QUEUE_PROCESSING_STALE_MS;
        var stale = await DB.query(STORES.AI_QUEUE, function (item) {
            if (item.status !== 'processing') return false;
            var startedAt = item.processingAt || item.createdAt;
            if (!startedAt) return true;
            var startedMs = Date.parse(startedAt);
            if (isNaN(startedMs)) return true;
            return startedMs <= cutoff;
        });
        for (var i = 0; i < stale.length; i++) {
            stale[i].status = 'pending';
            stale[i].error = null;
            stale[i].processingAt = null;
            stale[i].processedAt = null;
            await DB.put(STORES.AI_QUEUE, stale[i]);
        }
        return stale.length;
    }
};

/**
 * Media Storage Manager with LRU Eviction
 */
const MediaStore = {
    isEvictableMeta: (meta) => {
        if (!meta) return true;
        if (typeof meta.id === 'string' && meta.id.endsWith('_upload')) return false;
        if (meta.evictable === false) return false;
        if (meta.role === 'upload') return false;
        return true;
    },

    set: async (id, blob, metadata = {}) => {
        const db = await DB.open();
        await MediaStore.evictIfNeeded(blob.size, metadata);

        return new Promise((resolve, reject) => {
            const tx = db.transaction([STORES.MEDIA, STORES.MEDIA_META], 'readwrite');
            const mediaStore = tx.objectStore(STORES.MEDIA);
            const metaStore = tx.objectStore(STORES.MEDIA_META);
            const role = metadata.role || 'preview';
            const evictable = metadata.evictable !== false && role !== 'upload';

            mediaStore.put(blob, id);
            metaStore.put({
                id,
                size: blob.size,
                type: blob.type,
                role,
                evictable,
                purpose: metadata.purpose || '',
                lastAccessed: Date.now(),
                createdAt: Date.now()
            });

            tx.oncomplete = () => resolve(true);
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => {
                const err = tx.error;
                if (err?.name === 'QuotaExceededError') err.isQuotaExceeded = true;
                reject(err);
            };
        });
    },

    get: async (id) => {
        const db = await DB.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction([STORES.MEDIA, STORES.MEDIA_META], 'readwrite');
            const mediaStore = tx.objectStore(STORES.MEDIA);
            const metaStore = tx.objectStore(STORES.MEDIA_META);

            const blobReq = mediaStore.get(id);
            blobReq.onsuccess = () => {
                const blob = blobReq.result;
                if (blob) {
                    const metaReq = metaStore.get(id);
                    metaReq.onsuccess = () => {
                        if (metaReq.result) {
                            metaReq.result.lastAccessed = Date.now();
                            metaStore.put(metaReq.result);
                        }
                    };
                }
                resolve(blob || null);
            };
            blobReq.onerror = () => reject(blobReq.error);
        });
    },

    delete: async (id) => {
        const db = await DB.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction([STORES.MEDIA, STORES.MEDIA_META], 'readwrite');
            tx.objectStore(STORES.MEDIA).delete(id);
            tx.objectStore(STORES.MEDIA_META).delete(id);
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => reject(tx.error);
        });
    },

    getTotalSize: async (filterFn = null) => {
        const allMeta = await DB.getAll(STORES.MEDIA_META);
        const rows = typeof filterFn === 'function' ? allMeta.filter(filterFn) : allMeta;
        return rows.reduce((sum, item) => sum + (item.size || 0), 0);
    },

    evictIfNeeded: async (incomingSize, incomingMetadata = {}) => {
        const currentSize = await MediaStore.getTotalSize();
        let targetSize = currentSize + incomingSize;

        if (targetSize <= MEDIA_CACHE_LIMIT) return;

        const allMeta = await DB.getAll(STORES.MEDIA_META);
        const evictableMeta = allMeta
            .filter(meta => MediaStore.isEvictableMeta(meta))
            .sort((a, b) => a.lastAccessed - b.lastAccessed);

        for (const meta of evictableMeta) {
            if (targetSize <= MEDIA_CACHE_LIMIT * 0.8) break;
            await MediaStore.delete(meta.id);
            targetSize -= meta.size;
            console.log(`[MediaStore] Evicted ${meta.id} (${Math.round(meta.size / 1024)}KB)`);
        }

        if (targetSize > MEDIA_CACHE_LIMIT * 0.8 && incomingMetadata?.evictable === false) {
            console.warn('[MediaStore] Cache above target but only non-evictable upload blobs remain');
        }
    }
};

/**
 * LocalStorage Settings Manager (all keys prefixed with pettracker_)
 */
const Settings = {
    REQUIRED_DATA_SOURCE_KEYS: ['pets', 'events', 'eventTypes', 'scales', 'scaleLevels', 'contacts'],

    KEYS: {
        SETTINGS: LS_PREFIX + 'settings',
        LAST_SYNC: LS_PREFIX + 'last_sync',
        ACTIVE_PET: LS_PREFIX + 'active_pet',
        ONBOARDING_DONE: LS_PREFIX + 'onboarding_done',
        UI_STATE: LS_PREFIX + 'ui_state'
    },

    normalizeWorkerUrl: (value) => {
        const raw = String(value || '').trim();
        if (!raw) return '';

        const withProtocol = /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//.test(raw)
            ? raw
            : `https://${raw}`;

        try {
            return new URL(withProtocol).toString().replace(/\/$/, '');
        } catch (_) {
            return withProtocol;
        }
    },

    defaults: {
        workerUrl: '',
        useProxy: false,
        proxyToken: '',
        authMode: 'token',
        notionToken: '',
        notionOAuthData: null,
        dataSources: {
            pets: '', events: '', eventTypes: '', scales: '',
            scaleLevels: '', contacts: ''
        },
        dataSourceNames: {
            pets: '', events: '', eventTypes: '', scales: '',
            scaleLevels: '', contacts: ''
        },
        aiProvider: 'openai',
        aiModel: 'gpt-4o-mini',
        aiApiKey: '',
        aiEndpoint: '',
        todoistEnabled: false,
        todoistAuthMode: 'token',
        todoistToken: '',
        todoistOAuthData: null,
        todoistLastCompletedSyncAt: '',
        gcalEnabled: false,
        gcalAccessToken: '',
        gcalCalendarId: '',
        gcalUserEmail: '',
        syncCursors: {},
        onboardingHasExistingData: false,
        uploadCapMb: 5,
        defaultTimezone: '',
        defaultPetId: null,
        calendarView: 'month',
        theme: 'light',
        quickAddPrefixes: {
            pet: ['pet:'],
            type: ['type:'],
            date: ['on:'],
            time: ['at:'],
            status: ['status:'],
            severity: ['sev:'],
            value: ['val:'],
            unit: ['unit:'],
            tags: ['#'],
            notes: ['notes:'],
            endDate: ['end:'],
            duration: ['dur:'],
            provider: ['provider:'],
            cost: ['$'],
            costCategory: ['costCat:'],
            costCurrency: ['currency:'],
            todoistTaskId: ['todoist:'],
            attachments: ['attach:']
        }
    },

    get: () => {
        try {
            const raw = localStorage.getItem(Settings.KEYS.SETTINGS);
            if (!raw) return { ...Settings.defaults };
            const parsed = JSON.parse(raw);
            const merged = {
                ...Settings.defaults,
                ...parsed,
                quickAddPrefixes: { ...(Settings.defaults.quickAddPrefixes || {}), ...(parsed.quickAddPrefixes || {}) }
            };
            merged.workerUrl = Settings.normalizeWorkerUrl(merged.workerUrl);
            merged.uploadCapMb = Number(merged.uploadCapMb) >= 20 ? 20 : 5;
            merged.defaultTimezone = String(merged.defaultTimezone || '').trim();
            return merged;
        } catch (e) {
            console.error('[Settings] Error reading:', e);
            return { ...Settings.defaults };
        }
    },

    set: (updates) => {
        const current = Settings.get();
        const hasDataSources = Object.prototype.hasOwnProperty.call(updates, 'dataSources');
        const hasDataSourceNames = Object.prototype.hasOwnProperty.call(updates, 'dataSourceNames');
        const hasSyncCursors = Object.prototype.hasOwnProperty.call(updates, 'syncCursors');
        const hasQaPrefixes = Object.prototype.hasOwnProperty.call(updates, 'quickAddPrefixes');
        const hasWorkerUrl = Object.prototype.hasOwnProperty.call(updates, 'workerUrl');

        const merged = {
            ...current,
            ...updates,
            workerUrl: Settings.normalizeWorkerUrl(hasWorkerUrl ? updates.workerUrl : current.workerUrl),
            dataSources: hasDataSources
                ? { ...(Settings.defaults.dataSources || {}), ...(updates.dataSources || {}) }
                : { ...(current.dataSources || {}) },
            dataSourceNames: hasDataSourceNames
                ? { ...(Settings.defaults.dataSourceNames || {}), ...(updates.dataSourceNames || {}) }
                : { ...(current.dataSourceNames || {}) },
            syncCursors: hasSyncCursors
                ? { ...(current.syncCursors || {}), ...(updates.syncCursors || {}) }
                : { ...(current.syncCursors || {}) },
            quickAddPrefixes: hasQaPrefixes
                ? { ...(Settings.defaults.quickAddPrefixes || {}), ...(updates.quickAddPrefixes || {}) }
                : { ...(current.quickAddPrefixes || Settings.defaults.quickAddPrefixes || {}) }
        };
        merged.uploadCapMb = Number(merged.uploadCapMb) >= 20 ? 20 : 5;
        merged.defaultTimezone = String(merged.defaultTimezone || '').trim();
        localStorage.setItem(Settings.KEYS.SETTINGS, JSON.stringify(merged));
        return merged;
    },

    isConnected: () => {
        const s = Settings.get();
        const hasDataSources = Settings.REQUIRED_DATA_SOURCE_KEYS.every(
            key => !!s.dataSources?.[key]
        );
        const hasToken = !!(s.notionToken || s.notionOAuthData?.access_token);
        return !!((s.useProxy !== true || s.workerUrl) && hasToken && hasDataSources);
    },

    isOnboardingDone: () => localStorage.getItem(Settings.KEYS.ONBOARDING_DONE) === 'true',
    setOnboardingDone: (done) => done ? localStorage.setItem(Settings.KEYS.ONBOARDING_DONE, 'true') : localStorage.removeItem(Settings.KEYS.ONBOARDING_DONE),
    completeOnboarding: () => localStorage.setItem(Settings.KEYS.ONBOARDING_DONE, 'true'),
    getLastSync: () => localStorage.getItem(Settings.KEYS.LAST_SYNC),
    setLastSync: (ts = new Date().toISOString()) => localStorage.setItem(Settings.KEYS.LAST_SYNC, ts),
    getActivePet: () => localStorage.getItem(Settings.KEYS.ACTIVE_PET),
    setActivePet: (id) => id ? localStorage.setItem(Settings.KEYS.ACTIVE_PET, id) : localStorage.removeItem(Settings.KEYS.ACTIVE_PET),

    // UI State persistence
    getUIState: () => {
        try {
            const raw = localStorage.getItem(Settings.KEYS.UI_STATE);
            return raw ? JSON.parse(raw) : {};
        } catch (e) {
            return {};
        }
    },
    setUIState: (updates) => {
        const current = Settings.getUIState();
        const merged = { ...current, ...updates };
        localStorage.setItem(Settings.KEYS.UI_STATE, JSON.stringify(merged));
        return merged;
    },
    clearUIState: () => {
        localStorage.removeItem(Settings.KEYS.UI_STATE);
    },

    // Clear only pettracker_ prefixed keys
    clear: () => {
        const keysToRemove = [];
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key && key.startsWith(LS_PREFIX)) {
                keysToRemove.push(key);
            }
        }
        keysToRemove.forEach(key => localStorage.removeItem(key));
    }
};

/**
 * Full app reset - clears all pettracker data
 */
async function resetApp() {
    console.log('[Reset] Clearing all Pet Tracker data...');
    Settings.clear();
    await DB.deleteDatabase();
    console.log('[Reset] Complete. Reloading...');
    window.location.reload();
}

/**
 * Generate UUID v4 using crypto.randomUUID() for better randomness
 */
function generateId() {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
        return crypto.randomUUID();
    }
    // Fallback for older browsers
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
        const r = Math.random() * 16 | 0;
        const v = c === 'x' ? r : (r & 0x3 | 0x8);
        return v.toString(16);
    });
}

// Export
window.PetTracker = window.PetTracker || {};
Object.assign(window.PetTracker, {
    DB, STORES, SyncQueue, AIQueue, MediaStore, Settings, generateId, resetApp,
    DB_NAME, LS_PREFIX
});
