/** FSRS-7 dual-trace model. Times and stabilities are fractional days.
 * Reference: https://open-spaced-repetition.github.io/ts-fsrs/guide/model/fsrs-7
 */
export const fsrs7W = Object.freeze([
    0.1104, 2.2395, 3.9221, 11.7841, 6.1686, 0.6457, 3.6807, 1.9795, 0, 1.3826,
    0.7024, 0.5999, 0.8146, 0.6398, 1, 1.3207, 0.6707, 3.8668, 0.4416, 0.0934,
    1.8631, 0.6162, 1.0869, 0.1567, 0.0801, 0.2421, 0.9464, 0.1433, 0.7145, 0,
    0.5667, 0.3734, 0.5333, 0.3048
]);
const bounds = [
    [0.0001, 50], [0.0001, 100], [0.0001, 100], [0.0001, 100], [1, 10], [0.001, 4],
    [0.1, 4], [0, 4], [0, 1.2], [0.3, 3], [0.01, 1.5], [0.1, 1], [0, 3.5], [0, 1],
    [1, 7], [0, 4], [0, 2], [0.5, 6], [0.001, 1.5], [0.001, 1], [0, 5], [0, 1],
    [1, 7], [0.01, 0.25], [0.01, 0.95], [0.2, 0.85], [0.5, 0.99], [0.01, 1],
    [0.1, 1], [0, 0.9], [0.1, 1.1], [0, 1], [0, 0.6], [0, 0.6]
];
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const stability = v => clamp(+v.toFixed(8), 0.0001, 36500);
const difficulty = v => clamp(+v.toFixed(8), 1, 10);

export function constrainFsrs7Weights(weights = fsrs7W) {
    if (!Array.isArray(weights) || weights.length !== 34 || !weights.every(Number.isFinite)) {
        throw new Error('FSRS 7 requires exactly 34 finite weights');
    }
    const w = weights.map((v, i) => clamp(v, ...bounds[i]));
    for (let i = 1; i < 4; i++) w[i] = Math.max(w[i], w[i - 1]);
    w[26] = Math.max(w[26], w[25]);
    return w;
}

export function fsrs7Curve(w, elapsed, state) {
    const t = Math.max(0, elapsed);
    const s = clamp(state.stability, 0.0001, 36500);
    const f = clamp(state.stabilityFast, 0.0001, 36500);
    const d = clamp(state.difficulty, 1, 10);
    const fastDecay = -clamp(w[23] * f ** (w[33] - 0.3), 0.01, 0.95);
    const fastFactor = Math.exp(Math.min(Math.log(w[25]) / fastDecay, 60)) - 1;
    const fast = (1 + fastFactor * t / f) ** fastDecay;
    const slowDecay = -clamp(w[24], 0.01, 0.95);
    const slowFactor = (w[26] ** (1 / slowDecay) - 1) * Math.exp((d - 5) * (w[32] - 0.3));
    const slow = (1 + slowFactor * t / s) ** slowDecay;
    const a = w[27] * f ** -w[29];
    const b = w[28] * s ** w[30] * Math.exp((d - 5) * (w[31] - 0.5));
    return { fast, retrievability: (a * fast + b * slow) / (a + b) * (1 - 2e-5) + 1e-5 };
}

export function fsrs7NextState(w, state, elapsed, grade) {
    if (!Number.isInteger(grade) || grade < 1 || grade > 4) throw new Error('Invalid review rating');
    const initialD = g => w[4] - Math.exp(w[5] * (g - 1)) + 1;
    if (!state) return {
        stability: stability(w[grade - 1]),
        stabilityFast: stability(0.8 * w[grade - 1]),
        difficulty: difficulty(initialD(grade))
    };
    const s = clamp(state.stability, 0.0001, 36500);
    const f = clamp(state.stabilityFast, 0.0001, 36500);
    const d = clamp(state.difficulty, 1, 10);
    const { fast, retrievability: r } = fsrs7Curve(w, elapsed, state);
    const update = (value, recall, k) => {
        const lapse = Math.min(value, w[k + 3] * ((value + 1) ** w[k + 4] - 1) * Math.exp((1 - recall) * w[k + 5]));
        if (grade === 1) return lapse;
        const hard = grade === 2 ? w[k + 6] : 1;
        const easy = grade === 4 ? w[k + 7] : 1;
        return Math.max(lapse, value * (1 + Math.exp(w[k] - 1.5) * (11 - d) * value ** -w[k + 1]
            * (Math.exp((1 - recall) * w[k + 2]) - 1) * hard * easy));
    };
    const nextS = update(s, r, 7);
    const nextF = update(f, fast, 15);
    const delta = -w[6] * (grade - 3) * (grade === 1 ? r + 0.1 : 1);
    return {
        stability: stability(nextS),
        stabilityFast: stability(grade === 1 ? Math.min(nextF, 0.8 * nextS) : nextF),
        difficulty: difficulty(0.01 * initialD(4) + 0.99 * (d + (10 - d) / 9 * delta))
    };
}

/** Solve the monotone mixed curve directly; no single-stability conversion exists. */
export function fsrs7Interval(w, state, retention = 0.9) {
    if (!Number.isFinite(retention) || retention <= 0 || retention >= 1) throw new Error('Invalid desired retention');
    let lo = 0, hi = 36500;
    for (let i = 0; i < 50; i++) {
        const mid = (lo + hi) / 2;
        if (fsrs7Curve(w, mid, state).retrievability > retention) lo = mid;
        else hi = mid;
    }
    return (lo + hi) / 2;
}

export function simulateFsrs7Review(state, ts, grade, w) {
    const isNew = !Number.isFinite(state.lastReviewTs);
    const elapsed = isNew ? 0 : Math.max(0, (ts - state.lastReviewTs) / 86400000);
    const retrievability = isNew ? 1 : fsrs7Curve(w, elapsed, state).retrievability;
    return { isNew, retrievability, nextState: { ...fsrs7NextState(w, isNew ? null : state, elapsed, grade), lastReviewTs: ts } };
}

/** Replay history without modifying the card or its due date. Never reinterpret v6 state as v7. */
export function replayFsrs7(history, weights) {
    let state = { lastReviewTs: null };
    const events = (history || []).map(event => ({ ts: Date.parse(event.at), grade:
        typeof event.rating === 'number' ? event.rating : ({ again: 1, hard: 2, good: 3, easy: 4 })[String(event.rating).toLowerCase()] }))
        .filter(event => Number.isFinite(event.ts) && Number.isInteger(event.grade) && event.grade >= 1 && event.grade <= 4)
        .sort((a, b) => a.ts - b.ts);
    for (const event of events) state = simulateFsrs7Review(state, event.ts, event.grade, weights).nextState;
    return state;
}

export function schedulingHistory(card) {
    const reset = Date.parse(card.fsrs?.resetAt);
    return (card.reviewHistory || []).filter(event => !Number.isFinite(reset) || Date.parse(event.at) > reset);
}
