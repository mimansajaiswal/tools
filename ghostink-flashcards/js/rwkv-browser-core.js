/** Feature and curve contract for the pinned SRS RWKV recurrent model. */
export const RWKV_GROUP_SIZES = [13056, 17408, 8704, 13056, 17408];
export const RWKV_STATE_SIZE = 69632;

// PyTorch's CPU randint(0, 4) consumes the low two bits of each MT19937 output.
class Mt19937 {
    constructor(seed = 2025) {
        this.values = new Uint32Array(624);
        this.values[0] = seed;
        for (let i = 1; i < 624; i++) this.values[i] = (Math.imul(1812433253, this.values[i - 1] ^ this.values[i - 1] >>> 30) + i) >>> 0;
        this.index = 624;
    }
    next() {
        if (this.index === 624) {
            for (let i = 0; i < 624; i++) {
                const y = (this.values[i] & 0x80000000) | (this.values[(i + 1) % 624] & 0x7fffffff);
                this.values[i] = this.values[(i + 397) % 624] ^ y >>> 1 ^ ((y & 1) ? 0x9908b0df : 0);
            }
            this.index = 0;
        }
        let y = this.values[this.index++];
        y ^= y >>> 11; y ^= y << 7 & 0x9d2c5680; y ^= y << 15 & 0xefc60000; y ^= y >>> 18;
        return y >>> 0;
    }
}

const modulo = (n, d) => (n % d + d) % d;
const elapsedScale = (n, mean, deviation) => ((n === -1 ? 0 : Math.log(1 + 1e-5 + n)) - mean) / deviation;
const countScale = (n, mean, deviation) => (Math.log(3 + n) - mean) / deviation;

export class RwkvFeatures {
    constructor() {
        this.cards = new Map(); this.embeddings = new Map(); this.rng = new Mt19937();
        this.index = 0; this.firstDay = null; this.previousDay = 0;
        this.today = -1; this.todayReviews = 0; this.todayNew = 0;
    }
    next(event) {
        const ts = Date.parse(event.at) / 1000;
        if (!Number.isFinite(ts) || !Number.isInteger(event.dayOffset) || !Number.isInteger(event.rating) || event.rating < 1 || event.rating > 4) throw new Error('Invalid RWKV review event');
        if (this.firstDay === null) this.firstDay = event.dayOffset;
        const day = event.dayOffset - this.firstDay;
        const prior = this.cards.get(event.cardId);
        const elapsed = prior ? Math.max(0, ts - prior.ts) : -1;
        const days = prior ? Math.max(0, day - prior.day) : -1;
        const cumulativeDays = (prior?.cumulativeDays || 0) + days;
        const cumulativeSeconds = (prior?.cumulativeSeconds || 0) + elapsed;
        let todayReviews = day === this.today ? this.todayReviews : -1;
        let todayNew = day === this.today ? this.todayNew : 0;
        todayReviews++;
        if (!prior) todayNew++;
        const angle = seconds => modulo(seconds, 86400) * 2 * Math.PI / 86400;
        const values = [
            elapsedScale(days, 1.51, 1.62), elapsedScale(cumulativeDays, 2.14, 2.25),
            elapsedScale(elapsed, 9.96, 5.21), Math.sin(angle(elapsed)), Math.cos(angle(elapsed)),
            elapsedScale(cumulativeSeconds, 10.86, 5.8), Math.sin(angle(cumulativeSeconds)), Math.cos(angle(cumulativeSeconds)),
            (Math.log(10 + event.ms) - 8.9) / 1.07,
            ...[1, 2, 3, 4].map(grade => +(grade === event.rating)),
            0, 0, 0,
            Math.log(Math.log(Math.E + day - this.previousDay)),
            (modulo(day, 7) - 3) / 3,
            countScale(prior ? this.cards.size - prior.newCards : 0, 2.945, 2.011),
            countScale(prior ? Math.max(0, this.index - prior.index - 1) : 0, 4.64, 2.59),
            countScale(todayNew, 2.55, 1.41), countScale(todayReviews, 4.59, 1.30),
            (prior ? (prior.rating === 1 ? 3 : 2) : 1) - 2,
            0
        ];
        for (const [kind, id, count] of [['card', event.cardId, 12], ['note', event.noteId, 12], ['deck', event.deckId, 8], ['preset', event.deckId, 8]]) {
            const key = JSON.stringify([kind, id]);
            if (!this.embeddings.has(key)) this.embeddings.set(key, Array.from({ length: count }, () => (this.rng.next() & 3) - 1.5));
            values.push(...this.embeddings.get(key));
        }
        for (const period of [3, 7, 30, 100, 365, 3650, 36500]) {
            for (const offset of [day, prior?.firstDay ?? day]) {
                const a = Math.fround(Math.fround(2 * Math.PI / period) * modulo(offset, period));
                values.push(Math.sin(a), Math.cos(a));
            }
        }
        this.cards.set(event.cardId, { ts, day, cumulativeDays, cumulativeSeconds, rating: event.rating,
            index: this.index++, newCards: this.cards.size + (prior ? 0 : 1), firstDay: prior?.firstDay ?? day });
        this.previousDay = day; this.today = day; this.todayReviews = todayReviews; this.todayNew = todayNew;
        const result = Float32Array.from(values);
        if (result.length !== 92 || !result.every(Number.isFinite)) throw new Error('Invalid RWKV features. Check review timestamps and durations.');
        return result;
    }
}

/** Read only the exporter metadata from an ONNX protobuf; no model code executes here. */
export function browserModelMetadata(bytes) {
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const decoder = new TextDecoder();
    function fields(start, end) {
        const result = [];
        let offset = start;
        const variable = () => {
            let n = 0, power = 1;
            for (let i = 0; i < 10 && offset < end; i++) {
                const b = data[offset++]; n += (b & 127) * power;
                if (!(b & 128)) return n;
                power *= 128;
            }
            throw new Error('Invalid ONNX metadata');
        };
        while (offset < end) {
            const tag = variable(), wire = tag & 7, field = Math.floor(tag / 8);
            if (wire === 2) {
                const length = variable(), from = offset;
                offset += length;
                if (offset > end) throw new Error('Truncated ONNX model');
                result.push({ field, from, to: offset });
            } else if (wire === 0) variable();
            else if (wire === 1) offset += 8;
            else if (wire === 5) offset += 4;
            else throw new Error('Invalid ONNX model');
            if (offset > end) throw new Error('Truncated ONNX model');
        }
        return result;
    }
    let metadata;
    for (const entry of fields(0, data.length).filter(value => value.field === 14)) {
        const pair = fields(entry.from, entry.to);
        const key = pair.find(value => value.field === 1), value = pair.find(value => value.field === 2);
        if (key && value && decoder.decode(data.subarray(key.from, key.to)) === 'ghostink.rwkv') {
            metadata = JSON.parse(decoder.decode(data.subarray(value.from, value.to)));
        }
    }
    if (metadata?.format !== 'ghostink-rwkv-curve-v1' || !/^[a-f0-9]{64}$/.test(metadata.checkpoint) ||
        JSON.stringify(metadata.groupSizes) !== JSON.stringify(RWKV_GROUP_SIZES)) throw new Error('Use a model from the Ghostink browser exporter');
    for (const key of ['pointSpace', 'stabilitySpace']) {
        const points = metadata[key];
        if (!Array.isArray(points) || points.length !== 128 || !points.every((v, i) => Number.isFinite(v) && v > 0 && (!i || v > points[i - 1]))) throw new Error('Invalid RWKV curve metadata');
    }
    return metadata;
}

export function rwkvRecall(curve, elapsedSeconds, metadata) {
    const seconds = Math.max(1, Math.min(elapsedSeconds, metadata.pointSpace.at(-1) * (1 - 1e-7)));
    let recall = 0;
    for (let i = 0; i < 128; i++) recall += curve.weights[i] * 0.9 ** (seconds / metadata.stabilitySpace[i]);
    recall = 1e-5 + (1 - 2e-5) * recall;
    let right = 1;
    while (right < 127 && metadata.pointSpace[right] < seconds) right++;
    const left = right - 1;
    const residual = curve.ahead[left] + (curve.ahead[right] - curve.ahead[left])
        * (seconds - metadata.pointSpace[left]) / (metadata.pointSpace[right] - metadata.pointSpace[left]);
    return 1 / (1 + Math.exp(-(Math.log(recall / (1 - recall)) + 1e-5 + (1 - 2e-5) * residual)));
}

export function rwkvInterval(curve, retention, metadata) {
    if (!Number.isFinite(retention) || retention < 0.01 || retention > 0.99) throw new Error('Invalid RWKV desired retention');
    const maximum = Math.min(36500 * 86400, metadata.pointSpace.at(-1) * (1 - 1e-7));
    let low = 1, high = maximum;
    if (rwkvRecall(curve, low, metadata) <= retention) high = low;
    else for (let i = 0; i < 256; i++) {
        const candidate = Math.exp(Math.log(maximum) * i / 255);
        if (rwkvRecall(curve, candidate, metadata) <= retention) { high = candidate; break; }
        low = candidate;
    }
    for (let i = 0; i < 40; i++) {
        const mid = (low + high) / 2;
        if (rwkvRecall(curve, mid, metadata) > retention) low = mid;
        else high = mid;
    }
    return (low + high) / 2 / 86400;
}
