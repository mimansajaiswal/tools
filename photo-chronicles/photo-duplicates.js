/* Local content fingerprints. No Notion requests are made by duplicate checks. */
const PhotoDuplicates = {
    async fingerprint(file) {
        return this.fingerprintBytes(await file.arrayBuffer());
    },
    async fingerprintBytes(bytes) {
        return {
            version: 2,
            originalHash: Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('')
        };
    },
    originalHash(fingerprint) {
        if (fingerprint?.version === 2) return fingerprint.originalHash;
        // Version 1 imports hashed both the original and a preview. Cache-only
        // fingerprints have no previewHash and cannot identify an original file.
        if (fingerprint?.version === 1 && fingerprint.previewHash) return fingerprint.fileHash;
        return null;
    },
    match(a, b) {
        const hash = this.originalHash(a);
        return hash && hash === this.originalHash(b) ? 'exact' : null;
    },
    serialize(fingerprints = []) {
        return [...new Set(fingerprints.map(item => this.originalHash(item)).filter(hash => /^[a-f0-9]{64}$/.test(hash || '')))].join('\n');
    },
    deserialize(value) {
        if (!value?.trim()) return [];
        const hashes = value.trim().split(/\s+/);
        if (!hashes.every(hash => /^[a-f0-9]{64}$/.test(hash))) return [];
        return [...new Set(hashes)].map(originalHash => ({ version: 2, originalHash }));
    },
    remember(diary) {
        diary.photoIndex ||= {};
        // Use the Notion page ID after upload so recaching a page cannot create aliases.
        if (diary.photoIndexKeyVersion !== 1) {
            for (const [key, indexed] of Object.entries(diary.photoIndex)) {
                if (indexed.notionId && key !== indexed.notionId) {
                    diary.photoIndex[indexed.notionId] ||= indexed;
                    delete diary.photoIndex[key];
                }
            }
            diary.photoIndexKeyVersion = 1;
        }
        for (const entry of diary.entries || []) {
            const key = entry.notionId || entry.id;
            if (entry.notionId && entry.id !== key) delete diary.photoIndex[entry.id];
            if (entry.deletedLocally) delete diary.photoIndex[key];
            else if (entry.photoFingerprints?.length) diary.photoIndex[key] = {
                fingerprints: entry.photoFingerprints, title: entry.title, date: entry.date, notionId: entry.notionId
            };
        }
    },
    reconcile(diary, remoteIndex, { full = true } = {}) {
        this.remember(diary);
        const pendingIds = new Set(diary.pendingEntries || []);
        const protectedPages = new Set((diary.entries || []).filter(entry => !entry.synced || pendingIds.has(entry.id)).map(entry => entry.notionId));
        const deletedPages = new Set((diary.pendingDeleteOps || []).map(op => op.notionId));
        for (const entry of diary.entries || []) {
            if (entry.deletedLocally && entry.notionId) deletedPages.add(entry.notionId);
        }
        for (const [pageId, remote] of Object.entries(remoteIndex)) {
            if (remote.deleted && !protectedPages.has(pageId)) deletedPages.add(pageId);
        }
        const index = full ? {} : { ...diary.photoIndex };
        for (const [key, indexed] of Object.entries(diary.photoIndex)) {
            if (!indexed.notionId || protectedPages.has(indexed.notionId)) index[key] = indexed;
        }
        for (const [pageId, remote] of Object.entries(remoteIndex)) {
            if (deletedPages.has(pageId) || protectedPages.has(pageId)) continue;
            const fingerprints = remote.fingerprints.length ? remote.fingerprints : diary.photoIndex[pageId]?.fingerprints;
            if (fingerprints?.length) index[pageId] = { ...remote, fingerprints };
        }
        for (const pageId of deletedPages) delete index[pageId];
        diary.photoIndex = index;
        const removed = [];
        diary.entries = (diary.entries || []).filter(entry => {
            if (entry.synced && entry.notionId && (deletedPages.has(entry.notionId) || (full && !remoteIndex[entry.notionId])) && !protectedPages.has(entry.notionId) && !entry.deletedLocally) {
                removed.push(entry);
                return false;
            }
            if (entry.synced && !protectedPages.has(entry.notionId) && index[entry.notionId]) entry.photoFingerprints = index[entry.notionId].fingerprints;
            return true;
        });
        return removed;
    },
    lookup(diaryId, pending = []) {
        const diary = Storage.getData().find(diary => diary.id === diaryId);
        if (diary) this.remember(diary);
        const lookup = new Map();
        const candidates = [
            ...Object.values(diary?.photoIndex || {}).map(entry => ({ ...entry, location: 'this diary' })),
            ...pending.filter(item => item.fingerprint).map(item => ({ fingerprints: [item.fingerprint], title: item.name, location: 'this selection' }))
        ];
        for (const entry of candidates) {
            for (const other of entry.fingerprints) {
                const hash = this.originalHash(other);
                if (hash && !lookup.has(hash)) lookup.set(hash, { kind: 'exact', title: entry.title || 'Untitled entry', location: entry.location });
            }
        }
        return lookup;
    },
    find(fingerprint, diaryId, pending = []) {
        return this.lookup(diaryId, pending).get(this.originalHash(fingerprint)) || null;
    },
    describe(match) {
        return `Duplicate of “${match.title}” in ${match.location}.`;
    }
};
