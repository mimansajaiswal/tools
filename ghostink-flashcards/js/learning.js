/** Pure learning policies. Diagnostics never change a card's SRS state. */
export const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const studyDate = (date = new Date()) => {
    const d = new Date(date);
    if (d.getHours() < 4) d.setDate(d.getDate() - 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const validDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)
    && studyDate(new Date(`${s}T12:00:00`)) === s;

export function normalizeLearning(raw = {}) {
    const value = raw && typeof raw === 'object' ? raw : {};
    const offDays = [...new Set((Array.isArray(value.offDays) ? value.offDays : []).filter(d => DAY_NAMES.includes(d)))];
    if (offDays.length === 7) throw new Error('Keep at least one study day each week.');
    const vacations = (Array.isArray(value.vacations) ? value.vacations : []).map(v => {
        if (!validDate(v?.start) || !validDate(v?.end) || v.end < v.start) throw new Error('Enter a valid vacation date range.');
        return { start: v.start, end: v.end };
    });
    const recoveryLimit = Number(value.recoveryLimit ?? 30);
    if (!Number.isInteger(recoveryLimit) || recoveryLimit < 1 || recoveryLimit > 500) throw new Error('Recovery limit must be between 1 and 500.');
    const prerequisites = {};
    for (const [key, ids] of Object.entries(value.prerequisites || {})) {
        if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) throw new Error('Invalid prerequisite list.');
        prerequisites[key] = [...new Set(ids)];
    }
    const visiting = new Set(), done = new Set();
    const visit = key => {
        if (visiting.has(key)) throw new Error('Prerequisites cannot form a cycle.');
        if (done.has(key)) return;
        visiting.add(key);
        for (const id of prerequisites[key] || []) visit(id);
        visiting.delete(key); done.add(key);
    };
    Object.keys(prerequisites).forEach(visit);
    const diagnostics = {};
    for (const [key, result] of Object.entries(value.diagnostics || {})) {
        if (!result || !Number.isFinite(Date.parse(result.at)) || !Array.isArray(result.passedIds)) continue;
        diagnostics[key] = { at: result.at, passedIds: [...new Set(result.passedIds.filter(id => typeof id === 'string'))],
            tested: Math.max(0, Number(result.tested) || 0), passed: result.passed === true };
    }
    return { offDays, vacations, recoveryLimit, prerequisites, diagnostics, skipFluent: value.skipFluent === true };
}

export function isDayOff(learning, date = new Date(), extraDays = []) {
    const key = studyDate(date);
    const day = DAY_NAMES[new Date(`${key}T12:00:00`).getDay()];
    return learning.offDays.includes(day) || extraDays.includes(day)
        || learning.vacations.some(v => key >= v.start && key <= v.end);
}

export function nextStudyDate(due, learning, extraDays = []) {
    const d = new Date(due);
    if (!Number.isFinite(d.getTime())) return due;
    if (new Set([...learning.offDays, ...extraDays]).size === 7) throw new Error('Keep at least one study day for this deck.');
    while (isDayOff(learning, d, extraDays)) {
        const key = studyDate(d);
        const vacation = learning.vacations.find(v => key >= v.start && key <= v.end);
        if (vacation) {
            const end = new Date(`${vacation.end}T12:00:00`);
            // Calendar arithmetic preserves the local review time through DST.
            d.setDate(d.getDate() + Math.round((end - new Date(`${key}T12:00:00`)) / 86400000) + 1);
        } else d.setDate(d.getDate() + 1);
    }
    return d.toISOString();
}

export function inRecovery(learning, date = new Date()) {
    const key = studyDate(date);
    return learning.vacations.some(v => {
        const end = new Date(`${v.end}T12:00:00`);
        end.setDate(end.getDate() + 7);
        return key > v.end && key <= studyDate(end);
    });
}

export const conceptKey = (deckId, tag) => JSON.stringify([deckId, tag]);
export function buildKnowledgeGraph(cards, decks, learning, now = Date.now()) {
    const nodes = new Map();
    const active = new Map(decks.filter(d => !d.archived).map(d => [d.id, d]));
    for (const card of cards) {
        if (!active.has(card.deckId) || card.suspended || card.leech || card.type === 'Cloze' && !card.parentCard) continue;
        for (const tag of card.tags || []) {
            const name = typeof tag === 'string' ? tag : tag.name;
            if (!name) continue;
            const key = conceptKey(card.deckId, name);
            if (!nodes.has(key)) nodes.set(key, { key, name, deckId: card.deckId, deckName: active.get(card.deckId).name, cards: [], prerequisites: learning.prerequisites[key] || [] });
            nodes.get(key).cards.push(card);
        }
    }
    for (const node of nodes.values()) {
        const result = learning.diagnostics[node.key];
        const valid = result?.passed && result.tested >= 3 && result.passedIds.length >= 3
            && now >= Date.parse(result.at) && now - Date.parse(result.at) < 30 * 86400000
            && result.passedIds.every(id => node.cards.some(c => c.id === id));
        const laterMiss = result && node.cards.some(c => (c.reviewHistory || []).some(h => Date.parse(h.at) > Date.parse(result.at) && ['again', 'hard'].includes(h.rating)));
        node.fluent = !!valid && !laterMiss;
        const history = node.cards.flatMap(c => c.reviewHistory || []);
        node.reviews = history.length;
        node.misses = history.filter(h => ['again', 'hard'].includes(h.rating)).length;
    }
    for (const node of nodes.values()) node.blocked = node.prerequisites.some(key => !nodes.get(key)?.fluent);
    return nodes;
}

export function skipNewCard(card, graph, learning) {
    const concepts = (card.tags || []).map(t => graph.get(conceptKey(card.deckId, typeof t === 'string' ? t : t.name))).filter(Boolean);
    if (!concepts.length) return false;
    return concepts.some(n => n.blocked) || learning.skipFluent && concepts.every(n => n.fluent);
}

export function summarizeLearning(cards) {
    const history = cards.flatMap(c => c.reviewHistory || []).filter(h => Number.isFinite(Date.parse(h.at)));
    const recent = history.filter(h => Date.parse(h.at) >= Date.now() - 30 * 86400000);
    return { cards: cards.length, reviews: recent.length, recall: recent.length ? recent.filter(h => ['good', 'easy'].includes(h.rating)).length / recent.length : null,
        averageSeconds: recent.length ? recent.reduce((sum, h) => sum + (Number(h.ms) || 0), 0) / recent.length / 1000 : null,
        repeatedMistakes: cards.filter(c => (c.reviewHistory || []).slice(-8).filter(h => ['again', 'hard'].includes(h.rating)).length >= 2).length };
}

export function validateCoachProposal(raw) {
    const out = {};
    for (const [key, min, max] of [['reviewLimit', 1, 500], ['newLimit', 0, 100], ['retention', 0.8, 0.99]]) {
        if (raw[key] === undefined) continue;
        const n = raw[key];
        if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max || key !== 'retention' && !Number.isInteger(n)) throw new Error(`Invalid suggested ${key}.`);
        out[key] = n;
    }
    if (!Object.keys(out).length) throw new Error('The AI did not suggest a supported setting.');
    return out;
}
