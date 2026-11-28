import { DAY_START_HOUR, fsrsW, parseSrsConfig, parseSrsState, ratingsMap } from './config.js';
import { forgettingCurve, nextInterval, simulateFsrsReviewAtTs } from './srs.js';

const DAY = 86400000;
const clone = value => JSON.parse(JSON.stringify(value));
export const REVIEW_UNDO_KEY = 'review-tools-undo';
export const reviewEntryMeta = entry => Object.fromEntries(
    ['phase', 'originalRating', 'correctedAt', 'correctionId'].filter(key => entry?.[key] !== undefined).map(key => [key, entry[key]])
);

export function studyDate(value = new Date()) {
    const date = new Date(value);
    if (date.getHours() < DAY_START_HOUR) date.setDate(date.getDate() - 1);
    date.setHours(DAY_START_HOUR, 0, 0, 0);
    return date;
}
export function dateKey(value) {
    const date = studyDate(value);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
export function inputDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) throw new Error('Choose a valid date.');
    const [year, month, day] = value.split('-').map(Number);
    const date = new Date(year, month - 1, day, DAY_START_HOUR);
    if (dateKey(date) !== value) throw new Error('Choose a valid date.');
    return date;
}
export function addDays(value, days) {
    const date = studyDate(value);
    date.setDate(date.getDate() + days);
    return date;
}
const dayNumber = value => {
    const date = studyDate(value);
    return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY;
};
const dayDistance = (a, b) => Math.abs(dayNumber(a) - dayNumber(b));
const positiveInt = (value, min, max, label) => {
    const number = Number(value);
    if (!Number.isInteger(number) || number < min || number > max) throw new Error(`${label} must be between ${min} and ${max}.`);
    return number;
};
export const siblingKey = card => card?.parentCard || (card?.ankiGuid ? `anki:${card.ankiGuid}` : null);
export const isReviewCard = card => !['new', 'learning', 'relearning'].includes(parseSrsState(card.srsState).learning.state)
    || (parseSrsState(card.srsState).learning.state === 'new' && (card.reviewHistory?.length || card.fsrs?.lastReview || card.sm2?.lastReview));
export const isActiveCard = card => !card.suspended && !card.leech && !((card.type || '').toLowerCase() === 'cloze' && !card.parentCard);
export function cardDue(card, deck) {
    const learning = parseSrsState(card.srsState).learning;
    if (['learning', 'relearning'].includes(learning.state) && learning.due) return learning.due;
    return (deck?.algorithm === 'FSRS' ? card.fsrs?.dueDate : card.sm2?.dueDate)
        || card.fsrs?.dueDate || card.sm2?.dueDate || null;
}

// Ignore derived timestamp caches and card content, so undo can preserve independent text edits.
export function schedulingSnapshot(card) {
    const base = parseSrsState(card.srsState);
    return clone({ deckId: card.deckId, parentCard: card.parentCard || null, ankiGuid: card.ankiGuid || null,
        suspended: !!card.suspended, leech: !!card.leech,
        fsrs: { difficulty: card.fsrs?.difficulty ?? base.fsrs.difficulty, stability: card.fsrs?.stability ?? base.fsrs.stability,
            retrievability: card.fsrs?.retrievability ?? base.fsrs.retrievability, lastRating: card.fsrs?.lastRating ?? card.lastRating ?? null,
            lastReview: card.fsrs?.lastReview ?? card.lastReview ?? null, dueDate: card.fsrs?.dueDate ?? card.dueDate ?? null },
        sm2: { interval: card.sm2?.interval ?? base.sm2.interval, easeFactor: card.sm2?.easeFactor ?? base.sm2.easeFactor,
            repetitions: card.sm2?.repetitions ?? base.sm2.repetitions, lastRating: card.sm2?.lastRating ?? card.lastRating ?? null,
            lastReview: card.sm2?.lastReview ?? card.lastReview ?? null, dueDate: card.sm2?.dueDate ?? card.dueDate ?? null },
        srsState: base, reviewHistory: (card.reviewHistory || []).map(entry => ({
            rating: entry.rating, at: entry.at, ms: entry.ms || 0, ...reviewEntryMeta(entry)
        })) });
}
export const deckSnapshot = deck => ({ algorithm: deck.algorithm || 'SM-2', archived: !!deck.archived,
    srsConfig: parseSrsConfig(deck.srsConfig, deck.algorithm) });
export function schedulingSignature(card) {
    const snapshot = schedulingSnapshot(card);
    // Notion stores history to the second and copies memory state into SRS State.
    // Compare that wire representation without reducing the precision of undo backups.
    for (const entry of snapshot.reviewHistory) entry.at = new Date(Math.floor(Date.parse(entry.at) / 1000) * 1000).toISOString();
    Object.assign(snapshot.srsState.fsrs, { difficulty: snapshot.fsrs.difficulty, stability: snapshot.fsrs.stability,
        retrievability: snapshot.fsrs.retrievability });
    Object.assign(snapshot.srsState.sm2, { interval: snapshot.sm2.interval, easeFactor: snapshot.sm2.easeFactor,
        repetitions: snapshot.sm2.repetitions });
    return JSON.stringify(snapshot);
}
export function remapReviewUndo(record, deckIdMap = {}, cardIdMap = {}) {
    if (!record) return null;
    const updated = clone(record);
    updated.deckIds = updated.deckIds.map(id => deckIdMap[id] || id);
    for (const row of updated.changes) {
        row.id = cardIdMap[row.id] || row.id;
        for (const snapshot of [row.before, row.after]) {
            snapshot.deckId = deckIdMap[snapshot.deckId] || snapshot.deckId;
            snapshot.parentCard = cardIdMap[snapshot.parentCard] || snapshot.parentCard;
        }
    }
    for (const row of updated.deckChanges) row.id = deckIdMap[row.id] || row.id;
    return updated;
}
export function reviewContext(cards, decks, deckIds) {
    const ids = new Set(deckIds);
    return JSON.stringify({ cards: cards.filter(card => ids.has(card.deckId)).sort((a, b) => a.id.localeCompare(b.id))
        .map(card => [card.id, schedulingSignature(card)]),
    decks: decks.filter(deck => ids.has(deck.id)).sort((a, b) => a.id.localeCompare(b.id)).map(deck => [deck.id, deckSnapshot(deck)]) });
}

export function forecast(cards, decks, { now = new Date(), days = 30 } = {}) {
    const today = studyDate(now);
    const map = new Map(decks.map(deck => [deck.id, deck]));
    const rows = Array.from({ length: days }, (_, index) => ({ date: dateKey(addDays(today, index)), reviews: 0, learning: 0, overdue: 0 }));
    let newCards = 0, beyond = 0;
    for (const card of cards) {
        const deck = map.get(card.deckId);
        if (!deck || deck.archived || !isActiveCard(card)) continue;
        const learning = parseSrsState(card.srsState).learning;
        const due = cardDue(card, deck);
        if (learning.state === 'new' && !isReviewCard(card)) { newCards++; continue; }
        const timestamp = due ? Date.parse(due) : Number(now);
        if (!Number.isFinite(timestamp)) continue;
        const offset = Math.max(0, dayNumber(timestamp) - dayNumber(today));
        if (offset >= days) { beyond++; continue; }
        if (['learning', 'relearning'].includes(learning.state)) rows[offset].learning++;
        else rows[offset].reviews++;
        if (timestamp < +today) rows[offset].overdue++;
    }
    return { rows, newCards, beyond };
}

const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const allowedDate = (date, deck) => {
    const config = parseSrsConfig(deck?.srsConfig, deck?.algorithm);
    const key = dateKey(date);
    return !config.easyDays.includes(dayNames[date.getDay()])
        && !(config.reviewTools?.breaks || []).some(period => key >= period.start && key <= period.end);
};
const dueLoads = (cards, decks, today) => {
    const map = new Map(decks.map(deck => [deck.id, deck]));
    const counts = new Map();
    for (const card of cards) {
        if (!isActiveCard(card) || !isReviewCard(card)) continue;
        const due = cardDue(card, map.get(card.deckId));
        if (!due || !Number.isFinite(Date.parse(due))) continue;
        const key = dateKey(Math.max(+today, Date.parse(due)));
        counts.set(key, (counts.get(key) || 0) + 1);
    }
    return counts;
};
const duePatch = (card, deck, due) => deck.algorithm === 'FSRS'
    ? { fsrs: { ...card.fsrs, dueDate: due } }
    : { sm2: { ...card.sm2, dueDate: due } };

/** Move a newly scheduled review out of a saved break, then optionally space siblings.
 * Existing dates are adjusted only within a small forward window for sibling spacing.
 */
export function adjustedReviewDue(card, deck, cards, { disperse = false, gapDays = 1, decks = [deck] } = {}) {
    const raw = cardDue(card, deck);
    if (!raw || !Number.isFinite(Date.parse(raw)) || !isReviewCard(card)) return raw;
    let due = studyDate(raw);
    const periods = parseSrsConfig(deck.srsConfig, deck.algorithm).reviewTools?.breaks || [];
    for (const period of periods) {
        if (dateKey(due) < period.start || dateKey(due) > period.end) continue;
        const loads = dueLoads(cards.filter(other => other.id !== card.id && other.deckId === deck.id), [deck], studyDate());
        const recovery = Array.from({ length: period.spreadDays }, (_, i) => addDays(inputDate(period.end), i + 1))
            .filter(date => allowedDate(date, deck));
        if (!recovery.length) throw new Error('The recovery period has no available study days. Edit the break or Easy Days.');
        recovery.sort((a, b) => (loads.get(dateKey(a)) || 0) - (loads.get(dateKey(b)) || 0) || a - b);
        due = recovery[0];
    }
    const group = siblingKey(card);
    const result = date => dateKey(date) === dateKey(raw) ? raw : date.toISOString();
    if (!disperse || !group) return result(due);
    const siblingDecks = new Map(decks.map(item => [item.id, item]));
    const siblings = cards.filter(other => other.id !== card.id && siblingKey(other) === group && isActiveCard(other) && isReviewCard(other))
        .map(other => cardDue(other, siblingDecks.get(other.deckId))).filter(value => value && Number.isFinite(Date.parse(value)));
    if (!siblings.length) return result(due);
    const lastReview = deck.algorithm === 'FSRS' ? card.fsrs?.lastReview : card.sm2?.lastReview;
    const interval = lastReview ? Math.max(1, dayDistance(due, lastReview)) : 1;
    const windowDays = Math.min(7, Math.max(1, Math.ceil(interval * 0.05)));
    const candidates = Array.from({ length: windowDays + 1 }, (_, i) => addDays(due, i)).filter(date => allowedDate(date, deck));
    const distance = date => Math.min(gapDays, ...siblings.map(value => dayDistance(date, value)));
    candidates.sort((a, b) => distance(b) - distance(a) || a - b);
    return result(candidates[0] || due);
}

export function createReviewPlan(cards, decks, options, now = new Date()) {
    const { kind, deckIds } = options;
    if (!Array.isArray(deckIds) || !deckIds.length) throw new Error('Choose at least one active deck.');
    const selected = decks.filter(deck => deckIds.includes(deck.id) && !deck.archived);
    if (selected.length !== deckIds.length) throw new Error('The selected decks changed. Choose them again.');
    const deckMap = new Map(selected.map(deck => [deck.id, clone(deck)]));
    const scoped = cards.filter(card => deckMap.has(card.deckId));
    const working = scoped.map(clone);
    const today = studyDate(now);
    const plan = { id: crypto.randomUUID(), kind, createdAt: new Date(now).toISOString(), day: dateKey(now), deckIds: [...deckIds],
        context: reviewContext(cards, decks, deckIds), changes: [], deckChanges: [], correctedReviews: 0,
        skipped: 0, warnings: [], before: forecast(scoped, selected, { now }), after: null };
    const candidates = working.filter(card => {
        const eligible = isActiveCard(card) && isReviewCard(card) && Number.isFinite(Date.parse(cardDue(card, deckMap.get(card.deckId))));
        if (!eligible) plan.skipped++;
        return eligible;
    }).sort((a, b) => Date.parse(cardDue(a, deckMap.get(a.deckId))) - Date.parse(cardDue(b, deckMap.get(b.deckId))) || a.id.localeCompare(b.id));
    const record = (card, patch) => {
        const before = schedulingSnapshot(card);
        Object.assign(card, clone(patch));
        const after = schedulingSnapshot(card);
        if (JSON.stringify(before) !== JSON.stringify(after)) plan.changes.push({ id: card.id, name: card.name,
            before, after, fields: Object.keys(patch), oldDue: cardDue(before, deckMap.get(card.deckId)), newDue: cardDue(card, deckMap.get(card.deckId)) });
    };

    if (kind === 'break') {
        const start = inputDate(options.start), end = inputDate(options.end);
        const spreadDays = positiveInt(options.spreadDays, 1, 365, 'Recovery days');
        if (+start < +today || +end < +start) throw new Error('The break must start today or later and end on or after its start.');
        if (dayDistance(start, end) > 365) throw new Error('Choose a break of at most 366 days.');
        for (const deck of deckMap.values()) {
            const config = parseSrsConfig(deck.srsConfig, deck.algorithm);
            const periods = config.reviewTools?.breaks || [];
            if (periods.some(period => options.start <= period.end && options.end >= period.start)) throw new Error('This break overlaps an existing break. Undo it or choose other dates.');
            const updated = clone(deck);
            updated.srsConfig = { ...config, reviewTools: { ...config.reviewTools, breaks: [...periods.filter(period => period.end >= dateKey(today)),
                { start: options.start, end: options.end, spreadDays }].sort((a, b) => a.start.localeCompare(b.start)) } };
            const recovery = Array.from({ length: spreadDays }, (_, i) => addDays(end, i + 1)).filter(date => allowedDate(date, updated));
            if (!recovery.length) throw new Error('The recovery period has no available study days. Increase recovery days or edit Easy Days.');
            plan.deckChanges.push({ id: deck.id, before: deckSnapshot(deck), after: deckSnapshot(updated) });
            deckMap.set(deck.id, updated);
        }
        const loads = dueLoads(working, [...deckMap.values()], today);
        for (const card of candidates) {
            const deck = deckMap.get(card.deckId);
            const original = studyDate(cardDue(card, deck));
            const effective = new Date(Math.max(+original, +today));
            if (+effective < +start || +effective > +end) continue;
            loads.set(dateKey(effective), (loads.get(dateKey(effective)) || 1) - 1);
            const recovery = Array.from({ length: spreadDays }, (_, i) => addDays(end, i + 1)).filter(date => allowedDate(date, deck));
            recovery.sort((a, b) => (loads.get(dateKey(a)) || 0) - (loads.get(dateKey(b)) || 0) || a - b);
            const due = recovery[0];
            loads.set(dateKey(due), (loads.get(dateKey(due)) || 0) + 1);
            record(card, duePatch(card, deck, due.toISOString()));
        }
        plan.warnings.push('Delayed reviews can reduce recall. Learning and relearning cards are kept on their short-term schedules. Saved breaks also apply to future reviews in these decks.');
    } else if (kind === 'flatten') {
        const target = positiveInt(options.dailyTarget, 1, 10000, 'Daily target');
        const loads = new Map();
        for (const card of candidates) {
            const deck = deckMap.get(card.deckId);
            let due = studyDate(Math.max(+today, Date.parse(cardDue(card, deck))));
            let days = 0;
            while ((loads.get(dateKey(due)) || 0) >= target || !allowedDate(due, deck)) {
                if (++days > 3660) throw new Error('The daily target cannot be met within ten years. Increase the target or edit Easy Days.');
                due = addDays(due, 1);
            }
            loads.set(dateKey(due), (loads.get(dateKey(due)) || 0) + 1);
            if (dateKey(due) !== dateKey(cardDue(card, deck))) record(card, duePatch(card, deck, due.toISOString()));
        }
        plan.warnings.push('The target covers currently scheduled review cards across the selected decks. Learning, new cards, and future repeat reviews can add work. Delays can reduce recall.');
    } else if (kind === 'disperse') {
        const gapDays = positiveInt(options.gapDays, 1, 7, 'Sibling spacing');
        for (const card of candidates) {
            const deck = deckMap.get(card.deckId);
            const oldDue = cardDue(card, deck);
            const due = adjustedReviewDue(card, deck, working, { disperse: true, gapDays, decks: [...deckMap.values()] });
            if (due !== oldDue) record(card, duePatch(card, deck, due));
        }
        plan.warnings.push('Sibling dates move forward by at most 5% of the interval, rounded up, with a maximum of seven days. The requested gap may not fit that window.');
    } else if (kind === 'remedy') {
        const start = inputDate(options.start), end = addDays(inputDate(options.end), 1);
        if (+end <= +start) throw new Error('The end date must be on or after the start date.');
        for (const card of working) {
            const deck = deckMap.get(card.deckId);
            if (deck.algorithm !== 'FSRS' || !isActiveCard(card)) { continue; }
            let corrected = 0;
            const history = (card.reviewHistory || []).map(entry => {
                const timestamp = Date.parse(entry.at);
                if (entry.rating !== 'hard' || timestamp < +start || timestamp >= +end || !Number.isFinite(timestamp)) return entry;
                corrected++;
                return { ...entry, rating: 'again', originalRating: entry.originalRating || 'hard', correctedAt: plan.createdAt, correctionId: plan.id };
            });
            if (!corrected) continue;
            if (history.some(entry => !ratingsMap[entry.rating] || !Number.isFinite(Date.parse(entry.at)))) throw new Error('A card has invalid review history. Repair it before correcting ratings.');
            history.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
            const config = parseSrsConfig(deck.srsConfig, deck.algorithm);
            const weights = config.fsrs.weights || fsrsW;
            let state = { lastReviewTs: null };
            for (const entry of history) state = simulateFsrsReviewAtTs(state, Date.parse(entry.at), ratingsMap[entry.rating], weights).nextState;
            const last = history.at(-1);
            const due = addDays(last.at, Math.max(1, Math.round(nextInterval(weights, state.stability, config.fsrs.retention)))).toISOString();
            const fsrs = { ...card.fsrs, difficulty: state.difficulty, stability: state.stability, retrievability: 1,
                lastReview: last.at, lastRating: last.rating, dueDate: due };
            const srsState = parseSrsState(card.srsState);
            Object.assign(srsState.fsrs, { difficulty: state.difficulty, stability: state.stability, retrievability: 1 });
            // Lapses and suspension are left as recorded; a correction is not a new review.
            record(card, { reviewHistory: history, fsrs, srsState });
            const adjusted = adjustedReviewDue(card, deck, working);
            if (adjusted !== due) { card.fsrs.dueDate = adjusted; plan.changes.at(-1).after = schedulingSnapshot(card); plan.changes.at(-1).newDue = adjusted; }
            plan.correctedReviews += corrected;
        }
        plan.warnings.push('FSRS decks only. Convert Hard to Again only for dates when Hard meant forgotten. Memory states and due dates are rebuilt from stored history using the current weights; weights are not re-optimized. Original ratings remain in the history.');
    } else throw new Error('Choose a supported review tool.');

    plan.after = forecast(working, [...deckMap.values()], { now });
    plan.maxDelay = Math.max(0, ...plan.changes.filter(row => row.oldDue && row.newDue).map(row => dayNumber(row.newDue) - dayNumber(row.oldDue)));
    return plan;
}

export function stepsStats(cards) {
    const buckets = [1, 5, 10, 30, 60, 240, 1440].map((minutes, index, all) => ({
        min: index ? all[index - 1] : 0, max: minutes, total: 0, passed: 0, failed: 0
    }));
    const sequences = new Map();
    for (const card of cards.filter(isActiveCard)) {
        const history = [...(card.reviewHistory || [])].filter(entry => ratingsMap[entry.rating] && Number.isFinite(Date.parse(entry.at)))
            .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
        for (let i = 1; i < history.length; i++) {
            const previous = history[i - 1], current = history[i];
            const minutes = (Date.parse(current.at) - Date.parse(previous.at)) / 60000;
            if (minutes <= 0 || minutes > 1440) continue;
            const bucket = buckets.find(row => minutes <= row.max);
            const passed = current.rating !== 'again';
            bucket.total++; bucket[passed ? 'passed' : 'failed']++;
            const key = `${previous.rating} → ${current.rating}`;
            const row = sequences.get(key) || { sequence: key, count: 0, minutes: [] };
            row.count++; row.minutes.push(minutes); sequences.set(key, row);
        }
    }
    return { buckets, sequences: [...sequences.values()].sort((a, b) => b.count - a.count).map(row => ({ ...row,
        medianMinutes: row.minutes.sort((a, b) => a - b)[Math.floor(row.minutes.length / 2)] })),
    total: buckets.reduce((sum, row) => sum + row.total, 0) };
}

export function recommendSteps(stats, retention = 0.9) {
    const supported = stats.buckets.filter(row => row.total >= 20);
    const successful = supported.filter(row => row.passed / row.total >= retention);
    const best = successful.at(-1);
    return best ? { step: `${best.max}m`, samples: best.total, recall: best.passed / best.total } : null;
}

/** A card-owned clock. Pause time never contributes to elapsed focus time. */
export class FocusClock {
    constructor({ now = () => performance.now(), remind, reveal, isCurrent }) {
        Object.assign(this, { now, remind, reveal, isCurrent });
    }
    start(cardId, options) {
        this.stop(); this.cardId = cardId; this.options = options; this.elapsed = 0;
        this.startedAt = this.now(); this.paused = false; this.reminded = false; this.revealed = false;
    }
    stop() { this.cardId = null; this.elapsed = 0; this.startedAt = null; }
    pause() { if (!this.cardId || this.paused) return; this.elapsed += this.now() - this.startedAt; this.paused = true; }
    resume() { if (!this.cardId || !this.paused) return; this.startedAt = this.now(); this.paused = false; }
    tick() {
        if (!this.cardId || this.paused || !this.isCurrent(this.cardId)) return null;
        const seconds = (this.elapsed + this.now() - this.startedAt) / 1000;
        if (!this.reminded && seconds >= this.options.remindSeconds) { this.reminded = true; this.remind(this.cardId); }
        if (this.options.autoReveal && !this.revealed && seconds >= this.options.revealSeconds) {
            this.revealed = true; this.reveal(this.cardId);
        }
        return seconds;
    }
}
