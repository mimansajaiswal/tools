import { API } from './api.js';
import { Storage } from './storage.js';
import { normalizeLearning, nextStudyDate } from './learning.js';

// Explicit allowlist: tokens, keys, URLs, verification flags and device state stay local.
export function sharedSettings(settings) {
    const text = key => typeof settings[key] === 'string' ? settings[key].slice(0, 4000) : '';
    return { themeMode: ['system', 'light', 'dark'].includes(settings.themeMode) ? settings.themeMode : 'system',
        aiProvider: text('aiProvider'), aiModel: text('aiModel'), dyUseJudgeAi: settings.dyUseJudgeAi === true,
        dyProvider: text('dyProvider'), dyModel: text('dyModel'), sttProvider: text('sttProvider'), sttModel: text('sttModel'), sttPrompt: text('sttPrompt'),
        fontMode: settings.fontMode === 'serif' ? 'serif' : 'mono', learning: normalizeLearning(settings.learning) };
}
export function parseSettingsDocument(raw) {
    if (!raw || raw.version !== 1 || !raw.preferences || typeof raw.preferences !== 'object') throw new Error('Unsupported settings document.');
    return sharedSettings(raw.preferences);
}
export function mergePreferences(base, local, remote) {
    if (!base) return remote;
    const merged = {}, conflicts = [];
    // Merge nested preferences individually so diagnostics on different concepts can sync.
    const merge = (b, l, r, path) => {
        const equal = (a, z) => JSON.stringify(a) === JSON.stringify(z);
        if (equal(l, b)) return r;
        if (equal(r, b) || equal(l, r)) return l;
        if (l && r && typeof l === 'object' && typeof r === 'object' && !Array.isArray(l) && !Array.isArray(r)) {
            const result = {};
            for (const key of new Set([...Object.keys(b || {}), ...Object.keys(l), ...Object.keys(r)])) {
                const value = merge(b?.[key], l[key], r[key], `${path}.${key}`);
                if (value !== undefined) result[key] = value;
            }
            return result;
        }
        conflicts.push(path); return l;
    };
    Object.assign(merged, merge(base, local, remote, 'preferences'));
    if (conflicts.length) throw new Error(`Settings conflict at ${conflicts.join(', ')}. Use Read from Notion or Publish local settings to choose a version.`);
    return sharedSettings(merged);
}
const richText = text => {
    const chunks = [];
    for (let i = 0; i < text.length; i += 1800) chunks.push({ type: 'text', text: { content: text.slice(i, i + 1800) } });
    if (chunks.length > 100) throw new Error('Settings are too large for a Notion row.');
    return chunks;
};

export const SettingsSync = {
    async connect(sourceId) {
        const source = await API.getDatabase(sourceId);
        if (source.properties?.Name?.type !== 'title' || source.properties?.Value?.type !== 'rich_text') throw new Error('Settings source needs Name (title) and Value (text) properties.');
        return source;
    },
    async sync(app, mode = 'merge') {
        const execute = async () => {
            const source = app.state.settings.settingsSource;
            if (!source || !navigator.onLine) return;
            const local = sharedSettings(app.state.settings);
            const metaKey = `settings-sync:${source}`;
            const base = await Storage.getMeta(metaKey);
            const rows = await API.queryDatabase(source, { property: 'Name', title: { equals: 'Preferences' } });
            if (rows.length > 1) throw new Error('More than one Preferences row exists. Keep one settings row before syncing.');
            const row = rows[0];
            const raw = row?.properties?.Value?.rich_text?.map(t => t.plain_text ?? t.text?.content ?? '').join('');
            const remote = row ? parseSettingsDocument(JSON.parse(raw)) : null;
            if (mode === 'read' && !remote) throw new Error('Publish your local settings first.');
            const merged = mode === 'publish' || !remote ? local : mode === 'read' ? remote : mergePreferences(base, local, remote);
            for (const deck of app.state.decks || []) nextStudyDate(new Date().toISOString(), merged.learning, deck.srsConfig?.easyDays || []);
            if (mode !== 'read' && JSON.stringify(merged) !== JSON.stringify(remote)) {
                const properties = { Name: { title: richText('Preferences') }, Value: { rich_text: richText(JSON.stringify({ version: 1, preferences: merged })) } };
                if (row) await API.updatePage(row.id, properties);
                else await API.createPage(source, properties);
            }
            // Preserve preferences changed while the request was in flight.
            if (app.state.settings.settingsSource !== source) throw new Error('Settings source changed. Sync again to load the selected source.');
            const current = sharedSettings(app.state.settings);
            const applied = mergePreferences(local, current, merged);
            for (const prefix of ['ai', 'dy', 'stt']) {
                if (current[`${prefix}Provider`] !== applied[`${prefix}Provider`] || current[`${prefix}Model`] !== applied[`${prefix}Model`]) app.state.settings[`${prefix}Verified`] = false;
            }
            Object.assign(app.state.settings, applied);
            Storage.setSettings(app.state.settings);
            await Storage.put('meta', { key: metaKey, value: merged });
            app.applyTheme(); app.applyFontMode(); app.loadAISettings?.();
            return applied;
        };
        const prior = this.pending;
        const task = (async () => {
            if (prior) await prior.catch(() => {});
            return navigator.locks ? navigator.locks.request('ghostink-settings-sync', execute) : execute();
        })();
        this.pending = task;
        try { return await task; } finally { if (this.pending === task) this.pending = null; }
    }
};
