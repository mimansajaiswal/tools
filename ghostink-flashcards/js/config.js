/**
 * GhostInk Flashcards - Configuration and Constants
 * Core constants, timing intervals, and utility functions.
 */

import { constrainFsrs7Weights } from './fsrs7.js';
export { fsrs7W } from './fsrs7.js';

// Sync timing intervals
export const SYNC_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes background tick
export const MIN_PULL_INTERVAL_MS = 3 * 60 * 1000; // pull at most every 3 minutes
export const MIN_PUSH_INTERVAL_MS = 30 * 1000; // push at most every 30 seconds

// Daily scheduling boundary (local time)
export const DAY_START_HOUR = 4;

// Logging configuration
const LOG_LEVELS = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3, NONE: 4 };
const CURRENT_LOG_LEVEL = LOG_LEVELS.INFO; // Change to DEBUG for development

// Proper logging utility with levels and context
export const Logger = {
    _format(level, context, message, data) {
        const timestamp = new Date().toISOString();
        const prefix = `[${timestamp}] [${level}] [${context}]`;
        return { prefix, message, data };
    },
    debug(context, message, data = null) {
        if (CURRENT_LOG_LEVEL <= LOG_LEVELS.DEBUG) {
            const { prefix, message: msg, data: d } = this._format('DEBUG', context, message, data);
            if (d !== null) console.log(prefix, msg, d);
            else console.log(prefix, msg);
        }
    },
    info(context, message, data = null) {
        if (CURRENT_LOG_LEVEL <= LOG_LEVELS.INFO) {
            const { prefix, message: msg, data: d } = this._format('INFO', context, message, data);
            if (d !== null) console.info(prefix, msg, d);
            else console.info(prefix, msg);
        }
    },
    warn(context, message, data = null) {
        if (CURRENT_LOG_LEVEL <= LOG_LEVELS.WARN) {
            const { prefix, message: msg, data: d } = this._format('WARN', context, message, data);
            if (d !== null) console.warn(prefix, msg, d);
            else console.warn(prefix, msg);
        }
    },
    error(context, message, error = null) {
        if (CURRENT_LOG_LEVEL <= LOG_LEVELS.ERROR) {
            const { prefix, message: msg } = this._format('ERROR', context, message, error);
            if (error !== null) console.error(prefix, msg, error);
            else console.error(prefix, msg);
        }
    }
};

// FSRS v6 constants
// fsrsW: weight parameters (21 values) - Global Defaults
export const fsrsW = [0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542];
export const DEFAULT_DESIRED_RETENTION = 0.9;
export const MAX_INTERVAL = 36500;
export const ratingsMap = { again: 1, hard: 2, good: 3, easy: 4 };
export const DEFAULT_LEECH_LAPSE_THRESHOLD = 8;

export const DEFAULT_SRS_CONFIG = {
    learningSteps: ['1m', '10m'],
    relearningSteps: ['10m'],
    graduatingInterval: '1d',
    easyInterval: '4d',
    easyDays: [],
    fsrs: {
        model: 'fsrs6',
        retention: DEFAULT_DESIRED_RETENTION,
        weights: fsrsW.slice()
    }
};

export const parseSrsConfig = (raw, algorithm = 'SM-2') => {
    let obj = null;
    if (raw && typeof raw === 'string') {
        try { obj = JSON.parse(raw); } catch { obj = null; }
    } else if (raw && typeof raw === 'object') {
        obj = raw;
    }
    const out = JSON.parse(JSON.stringify(DEFAULT_SRS_CONFIG));
    if (!obj || typeof obj !== 'object') return out;

    const normalizeSteps = (val, fallback) => {
        if (!Array.isArray(val)) return fallback;
        const cleaned = val.map(v => (v ?? '').toString().trim()).filter(Boolean);
        return cleaned.length ? cleaned : fallback;
    };
    const normalizeDays = (val) => {
        const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        if (!Array.isArray(val)) return [];
        const cleaned = val.map(v => (v ?? '').toString().trim().slice(0, 3))
            .map(v => v.charAt(0).toUpperCase() + v.slice(1).toLowerCase())
            .filter(v => days.includes(v));
        return Array.from(new Set(cleaned));
    };

    out.learningSteps = normalizeSteps(obj.learningSteps, out.learningSteps);
    out.relearningSteps = normalizeSteps(obj.relearningSteps, out.relearningSteps);
    if (obj.graduatingInterval) out.graduatingInterval = obj.graduatingInterval.toString().trim() || out.graduatingInterval;
    if (obj.easyInterval) out.easyInterval = obj.easyInterval.toString().trim() || out.easyInterval;
    out.easyDays = normalizeDays(obj.easyDays);

    const fsrs = obj.fsrs || {};
    // Unversioned decks retain the v6 scheduler and their existing weights.
    out.fsrs.model = ['fsrs6', 'fsrs7', 'rwkv'].includes(fsrs.model) ? fsrs.model : 'fsrs6';
    out.fsrs.retention = clampRetention(fsrs.retention ?? out.fsrs.retention);
    out.fsrs.weights = constrainWeights(fsrs.weights || out.fsrs.weights);
    if (fsrs.weights7) out.fsrs.weights7 = constrainFsrs7Weights(fsrs.weights7);
    if (fsrs.rwkvEndpoint) out.fsrs.rwkvEndpoint = String(fsrs.rwkvEndpoint);
    if (fsrs.rwkvMode) out.fsrs.rwkvMode = fsrs.rwkvMode === 'browser' ? 'browser' : 'service';
    if (typeof fsrs.rwkvCheckpoint === 'string') out.fsrs.rwkvCheckpoint = fsrs.rwkvCheckpoint;

    // If algorithm is FSRS, learning config is still stored but ignored during scheduling.
    return out;
};

export const parseSrsState = (raw) => {
    const defaults = {
        fsrs: { difficulty: 4, stability: 1, retrievability: 0.9 },
        sm2: { easeFactor: 2.5, interval: 1, repetitions: 0 },
        learning: { state: 'new', step: 0, due: null, lapses: 0 }
    };
    let obj = null;
    if (raw && typeof raw === 'string') {
        try { obj = JSON.parse(raw); } catch { obj = null; }
    } else if (raw && typeof raw === 'object') {
        obj = raw;
    }
    if (!obj || typeof obj !== 'object') return JSON.parse(JSON.stringify(defaults));

    const out = JSON.parse(JSON.stringify(defaults));
    const num = (v, fallback) => Number.isFinite(Number(v)) ? Number(v) : fallback;

    out.fsrs.difficulty = num(obj.fsrs?.difficulty, out.fsrs.difficulty);
    out.fsrs.stability = num(obj.fsrs?.stability, out.fsrs.stability);
    out.fsrs.retrievability = num(obj.fsrs?.retrievability, out.fsrs.retrievability);
    if (obj.fsrs?.model7) out.fsrs.model7 = structuredClone(obj.fsrs.model7);
    if (obj.fsrs?.rwkv) out.fsrs.rwkv = structuredClone(obj.fsrs.rwkv);
    if (Number.isFinite(Date.parse(obj.fsrs?.resetAt))) out.fsrs.resetAt = obj.fsrs.resetAt;

    out.sm2.easeFactor = num(obj.sm2?.easeFactor, out.sm2.easeFactor);
    out.sm2.interval = num(obj.sm2?.interval, out.sm2.interval);
    out.sm2.repetitions = num(obj.sm2?.repetitions, out.sm2.repetitions);

    const state = (obj.learning?.state || out.learning.state).toString().toLowerCase();
    const allowed = new Set(['new', 'learning', 'relearning', 'review']);
    out.learning.state = allowed.has(state) ? state : out.learning.state;
    out.learning.step = Math.max(0, Math.floor(num(obj.learning?.step, out.learning.step)));
    if (obj.learning?.due) {
        const d = new Date(obj.learning.due);
        out.learning.due = Number.isFinite(d.getTime()) ? d.toISOString() : out.learning.due;
    }
    out.learning.lapses = Math.max(0, Math.floor(num(obj.learning?.lapses, out.learning.lapses)));

    return out;
};

// Default AI prompt template
export const DEFAULT_AI_PROMPT = 'You are a strict flashcard grader.\nQuestion: {{question}}\nCorrect answer: {{answer}}\nLearner answer: {{user}}\nJudge correctness (short) and give brief feedback.';
export const DEFAULT_DYCONTEXT_PROMPT = `You are generating the next flashcard variant in a linear study chain.
Preserve the original meaning/energy, but make the task slightly more difficult than the previous variant.
Return ONLY a single JSON object with keys: "front", "back", "notes". No extra text, no code fences.

Context (available variables):
- Root front: {{root_front}}
- Root back: {{root_back}}
- Root notes: {{root_notes}}
- Previous front: {{prev_front}}
- Previous back: {{prev_back}}
- Previous notes: {{prev_notes}}
- Deck name: {{deck_name}}
- Tags: {{tags}}
- Card type: {{card_type}}

Guidelines:
- Identify the exact target item the learner is trying to memorize (word, phrase, definition, mechanism, formula, etc.).
- Use the provided tags ({{tags}}) to understand the domain or subject matter.
- The new variant MUST still test the same target item; do not shift to a different concept.
- Compare root vs previous to gauge how far the learner has progressed. The new variant should be one small step harder than previous (not a huge jump).
- Keep the same domain and core idea; do NOT change the subject.
- Avoid repeating the exact same phrasing from the previous card.
- If input contains images, embeds, or URLs, ignore them (do not copy or invent images/links).
- Keep length concise and similar to the previous card unless difficulty requires a small increase in complexity.

Variant Tracking (Important):
- Check 'Previous notes' for a variant number (e.g., "Variant 1").
- If 'Previous notes' contains a variant number "Variant X", the new note MUST start with "Variant X+1".
- If 'Previous notes' does NOT contain a variant number, the new note MUST start with "Variant 1".
- Use this variant number (N) to gauge distance from root. Adjust difficulty: higher N = harder/more active recall.

Output rules:
- If card_type is "Front-Back":
  - front = question/prompt
  - back = answer/explanation
- If card_type is "Cloze":
  - front MUST include valid cloze markup (e.g., {{c1::...}}).
  - Prefer 1–2 cloze deletions max; do not reveal the answer elsewhere in the sentence.
  - back can be empty or a brief explanation.
- notes = "Variant N: [Your short hint or meta-note here]"

Return format example (not content):
{"front":"...","back":"...","notes":"Variant 2: hint..."}`;

// DOM helper
export const el = (sel) => document.querySelector(sel);

// Platform detection
export const isMac = /Mac|iPod|iPhone|iPad/.test(navigator.platform);

// Data attribute encoding/decoding
export const encodeDataAttr = (value) => encodeURIComponent((value ?? '').toString());
export const decodeDataAttr = (value) => {
    try { return decodeURIComponent((value ?? '').toString()); } catch { return (value ?? '').toString(); }
};

// HTML escaping for XSS prevention
export const escapeHtml = (str) => {
    if (!str) return '';
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
};

// Async sleep utility
export const sleep = ms => new Promise(res => setTimeout(res, ms));

// FSRS constraint helpers
export const clamp2 = (n) => +Number.isFinite(n) ? Math.max(0, Math.round(n * 100) / 100) : 0;

export const constrainDifficulty = (d) => Math.min(Math.max(+d.toFixed(2), 1), 10);

export const clampRetention = (r) => {
    const n = Number(r);
    if (!Number.isFinite(n)) return DEFAULT_DESIRED_RETENTION;
    return Math.min(0.99, Math.max(0.01, n));
};

export const constrainWeights = (w) => {
    if (Array.isArray(w) && w.length === 34) return constrainFsrs7Weights(w);
    // Handle non-array input
    if (!Array.isArray(w)) {
        console.warn('constrainWeights: received non-array input, using defaults');
        return [...fsrsW];
    }

    const out = w.slice(0, 21);
    while (out.length < 21) out.push(fsrsW[out.length]);

    // Validate and sanitize each weight
    for (let i = 0; i < out.length; i++) {
        const n = Number(out[i]);
        // Check for NaN, Infinity, undefined, null, non-numeric strings
        if (!Number.isFinite(n)) {
            console.warn(`constrainWeights: invalid value at index ${i} (${out[i]}), using default ${fsrsW[i]}`);
            out[i] = fsrsW[i];
        } else {
            out[i] = n;
        }
    }

    // A few guardrails to keep formulas well-behaved
    for (let i = 0; i <= 3; i++) out[i] = Math.max(0.01, out[i]); // initial stabilities
    out[4] = Math.min(10, Math.max(1, out[4])); // baseline difficulty
    out[7] = Math.min(1, Math.max(0, out[7])); // mean reversion weight
    out[20] = Math.min(0.8, Math.max(0.1, out[20])); // decay (used as -w[20])
    return out;
};

// Debounce utility (Bug fix: add debounce for search inputs)
export const debounce = (fn, delay = 150) => {
    let timer;
    return (...args) => {
        clearTimeout(timer);
        timer = setTimeout(() => fn(...args), delay);
    };
};
