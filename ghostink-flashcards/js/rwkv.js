/** RWKV-Curve scheduling in a browser worker or an explicitly selected service. */
import { ratingsMap } from './config.js';
import { schedulingHistory } from './fsrs7.js';

const studyDay = at => {
    const date = new Date(at);
    date.setHours(date.getHours() - 4);
    return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000);
};

export function rwkvServiceUrl(endpoint) {
    const url = new URL(endpoint || 'http://127.0.0.1:8766');
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) {
        throw new Error('Use HTTPS or a local RWKV service');
    }
    if (url.username || url.password || url.search || url.hash) throw new Error('Invalid RWKV service URL');
    return url.href.replace(/\/$/, '');
}

export async function checkRwkvService(endpoint) {
    const response = await fetch(`${rwkvServiceUrl(endpoint)}/health`, { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error('RWKV service is unavailable');
    const result = await response.json();
    if (result.model !== 'RWKV-Curve' || result.protocol !== 1 || typeof result.checkpoint !== 'string') throw new Error('Incompatible RWKV service');
    return result;
}

export function rwkvReviewEvents(cards) {
    return cards.flatMap(card => schedulingHistory(card).map(event => ({
        cardId: card.id,
        noteId: card.parentCard || card.id,
        deckId: card.deckId,
        at: event.at,
        dayOffset: studyDay(event.at),
        rating: typeof event.rating === 'number' ? event.rating : ratingsMap[String(event.rating).toLowerCase()],
        ms: Math.max(0, Math.min(600000, Number(event.ms) || 0))
    }))).filter(event => Number.isFinite(Date.parse(event.at)) && Number.isInteger(event.rating) && event.rating >= 1 && event.rating <= 4)
        .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

export async function scheduleRwkv(cards, card, rating, config, durationMs, now = new Date()) {
    const events = rwkvReviewEvents(cards);
    if ((card.fsrs?.lastReview || card.sm2?.lastReview) && !events.some(event => event.cardId === card.id)) {
        throw new Error('RWKV needs review history for this card. Restore its history or keep FSRS 6.');
    }
    const review = { cardId: card.id, noteId: card.parentCard || card.id, deckId: card.deckId,
        at: now.toISOString(), dayOffset: studyDay(now), rating: ratingsMap[rating], ms: durationMs };
    const payload = { protocol: 1, events, review, retention: config.retention };
    let result;
    if (config.rwkvMode === 'browser') {
        const { scheduleBrowserRwkv } = await import('./rwkv-browser.js');
        result = await scheduleBrowserRwkv(payload, config.rwkvCheckpoint);
    } else {
        const response = await fetch(`${rwkvServiceUrl(config.rwkvEndpoint)}/schedule`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload), signal: AbortSignal.timeout(120000)
        });
        if (!response.ok) throw new Error('RWKV scheduling failed. Check the local service.');
        result = await response.json();
    }
    if (!Number.isFinite(result.intervalDays) || result.intervalDays < 0 || result.intervalDays > 36500 ||
        !Number.isFinite(result.retrievability) || result.retrievability < 0 || result.retrievability > 1 ||
        result.model !== 'RWKV-Curve' || typeof result.checkpoint !== 'string') {
        throw new Error('Invalid RWKV schedule response');
    }
    return { ...card.fsrs, rwkv: { checkpoint: result.checkpoint, retrievability: result.retrievability },
        lastReview: now.toISOString(), lastRating: rating, intervalDays: result.intervalDays };
}
