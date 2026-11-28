import { Storage } from './storage.js';
import { el, escapeHtml, parseSrsConfig } from './config.js';
import { compactReviewHistory } from './notion-mapper.js';
import { REVIEW_UNDO_KEY, FocusClock, createReviewPlan, forecast, stepsStats, recommendSteps,
    adjustedReviewDue, dateKey, addDays, siblingKey, remapReviewUndo } from './review-tools.js';

const labels = { disperse: 'Disperse siblings', break: 'Schedule a break', flatten: 'Flatten future reviews', remedy: 'Remedy Hard misuse' };
const prefDefaults = { focusEnabled: false, remindSeconds: 20, autoReveal: false, revealSeconds: 40,
    burySiblings: false, disperseSiblings: false, gapDays: 1 };
const number = (value, min, max, label) => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${label} must be between ${min} and ${max}.`);
    return n;
};
const show = (selector, visible) => el(selector)?.classList.toggle('hidden', !visible);
const dateLabel = value => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleDateString(undefined,
    { month: 'short', day: 'numeric', year: 'numeric' }) : 'Unscheduled';

function forecastHtml(before, after = null) {
    const count = row => row.reviews + row.learning;
    const maximum = Math.max(1, ...before.rows.map(count), ...(after?.rows || []).map(count));
    const rows = before.rows.slice(0, 14);
    const total = before.rows.reduce((sum, row) => sum + count(row), 0);
    return `<p class="rt-summary">${total} scheduled cards in 30 days · ${before.rows[0].overdue} overdue · ${before.newCards} new cards available</p>
        <p class="rt-help">Next due dates only. Future repeat reviews and new-card study are not simulated. Overdue cards appear today. Includes learning cards.</p>
        <div class="rt-legend"><span><i class="rt-swatch rt-before"></i>${after ? 'Before' : 'Scheduled'}</span>${after ? '<span><i class="rt-swatch rt-after"></i>After</span>' : ''}</div>
        <div class="rt-chart" role="img" aria-label="Scheduled cards for the next fourteen days. Exact counts are in the table below.">
        ${rows.map((row, index) => `<div class="rt-chart-day"><div class="rt-chart-bars"><span class="rt-before" style="height:${count(row) / maximum * 100}%"></span>
            ${after ? `<span class="rt-after" style="height:${count(after.rows[index]) / maximum * 100}%"></span>` : ''}</div>
            <span>${index === 0 ? 'Today' : row.date.slice(5).replace('-', '/')}</span></div>`).join('')}</div>
        <details class="rt-details"><summary>View exact counts for 30 days</summary><div class="rt-table-wrap"><table class="rt-table">
        <thead><tr><th>Date</th><th>Reviews${after ? ' before' : ''}</th><th>Learning</th>${after ? '<th>Reviews after</th>' : ''}</tr></thead><tbody>
        ${before.rows.map((row, index) => `<tr><td>${row.date}</td><td>${row.reviews}</td><td>${row.learning}</td>${after ? `<td>${after.rows[index].reviews}</td>` : ''}</tr>`).join('')}
        </tbody></table></div></details>${after ? `<p class="rt-help">Scheduled beyond 30 days: ${before.beyond} before → ${after.beyond} after.</p>` : ''}`;
}

export const ReviewToolsUI = {
    reviewPreferences() { return { ...prefDefaults, ...this.state.settings.reviewTools }; },
    async initReviewTools() {
        this.state.reviewToolUndo = await Storage.getMeta(REVIEW_UNDO_KEY);
        const modal = document.createElement('div');
        modal.id = 'reviewToolsModal'; modal.className = 'hidden rt-modal'; modal.setAttribute('aria-labelledby', 'reviewToolsTitle');
        modal.innerHTML = `<section class="rt-dialog">
            <header class="rt-header"><div><h2 id="reviewToolsTitle">Review tools</h2><p class="rt-help">Plan your workload and tune your study sessions.</p></div>
                <button id="closeReviewTools" class="rt-button" aria-label="Close review tools">Close</button></header>
            <div class="rt-body">
                <label class="rt-field">Deck scope<select id="reviewToolDeck" aria-label="Deck scope"><option value="all">All active decks</option></select></label>
                <section class="rt-section"><h3>Review workload forecast</h3><div id="reviewToolForecast"></div></section>
                <section class="rt-section"><label class="rt-field">Tool<select id="reviewToolAction" aria-label="Tool">
                    <option value="disperse">Disperse siblings</option><option value="break">Schedule a break</option>
                    <option value="flatten">Flatten future reviews</option><option value="steps">Steps statistics</option>
                    <option value="remedy">Remedy Hard misuse</option></select></label><div id="reviewToolFields"></div></section>
                <div id="reviewToolStatus" class="rt-status" role="status" aria-live="polite"></div>
                <section id="reviewToolPreview" class="rt-section hidden" aria-labelledby="reviewToolPreviewTitle"></section>
                <section class="rt-section rt-undo"><div><h3>Undo last operation</h3><p id="reviewToolUndoLabel" class="rt-help"></p></div>
                    <button id="undoReviewTool" class="rt-button" disabled>Undo last operation</button></section>
                <details class="rt-section" open><summary>Study preferences on this device</summary>
                    <div class="rt-preferences"><h3>Speed Focus</h3>
                        <label class="rt-check"><input id="focusEnabled" type="checkbox">Enable Speed Focus</label>
                        <div class="rt-grid"><label class="rt-field">Reminder after (seconds)<input id="focusRemindSeconds" type="number" min="1" max="600"></label>
                        <label class="rt-field">Reveal after (seconds)<input id="focusRevealSeconds" type="number" min="1" max="1200"></label></div>
                        <label class="rt-check"><input id="focusAutoReveal" type="checkbox">Automatically reveal the answer</label>
                        <p class="rt-help">Focus pauses when the app is hidden, another tab or dialog is open, the microphone is recording, or AI is judging. Automatic reveal is available in Manual mode. Ratings always stay manual.</p>
                        <h3>Related cards</h3><label class="rt-check"><input id="burySiblings" type="checkbox">Hide related cards after studying one in the same session</label>
                        <label class="rt-check"><input id="autoDisperseSiblings" type="checkbox">Space future sibling reviews after each rating</label>
                        <label class="rt-field">Preferred gap (days)<input id="siblingGapDays" type="number" min="1" max="7"></label>
                        <p class="rt-help">Session hiding keeps due dates unchanged. Future spacing moves dates within a small scheduling window.</p>
                        <button id="saveReviewPreferences" class="rt-button rt-primary">Save preferences</button>
                    </div></details>
            </div></section>`;
        document.body.appendChild(modal);
        for (const id of ['openReviewTools', 'openReviewToolsAnalytics']) el('#' + id)?.addEventListener('click', () => this.openReviewTools());
        el('#closeReviewTools').onclick = () => this.closeModal('reviewToolsModal');
        modal.addEventListener('click', event => { if (event.target === modal) this.closeModal('reviewToolsModal'); });
        el('#reviewToolDeck').onchange = () => this.renderReviewToolFields();
        el('#reviewToolAction').onchange = () => this.renderReviewToolFields();
        el('#reviewToolFields').addEventListener('input', () => this.invalidateReviewPreview());
        el('#saveReviewPreferences').onclick = () => this.saveReviewPreferences();
        el('#undoReviewTool').onclick = () => this.commitReviewTool(true);
        el('#focusPause').onclick = () => {
            this.state.focusUserPaused = !this.state.focusUserPaused;
            this.tickFocus();
        };
        this.focusClock = new FocusClock({
            isCurrent: id => this.state.selectedCard?.id === id && !!this.state.session && !this.state.answerRevealed,
            remind: () => { el('#focusStatus').textContent = 'Take a moment, then reveal or skip.'; el('#focusBar').classList.add('rt-focus-reminder'); },
            reveal: id => {
                if (this.state.selectedCard?.id === id && !this.state.answerRevealed && !this.state.aiLocked
                    && (this.state.session?.settings?.revisionMode || 'manual') === 'manual') this.reveal();
            }
        });
        this.focusInterval = setInterval(() => this.tickFocus(), 250);
        // Pause synchronously, so time spent outside the page cannot trigger an action on return.
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) this.focusClock.pause();
            else this.tickFocus();
        });
    },
    openReviewTools() {
        const select = el('#reviewToolDeck'), previous = select.value;
        select.innerHTML = '<option value="all">All active decks</option>' + this.state.decks.filter(deck => !deck.archived)
            .map(deck => `<option value="${escapeHtml(deck.id)}">${escapeHtml(deck.name)}</option>`).join('');
        if ([...select.options].some(option => option.value === previous)) select.value = previous;
        const prefs = this.reviewPreferences();
        el('#focusEnabled').checked = prefs.focusEnabled; el('#focusRemindSeconds').value = prefs.remindSeconds;
        el('#focusAutoReveal').checked = prefs.autoReveal; el('#focusRevealSeconds').value = prefs.revealSeconds;
        el('#burySiblings').checked = prefs.burySiblings; el('#autoDisperseSiblings').checked = prefs.disperseSiblings;
        el('#siblingGapDays').value = prefs.gapDays;
        this.renderReviewToolFields(); this.updateReviewUndo(); this.openModal('reviewToolsModal');
    },
    reviewToolScope() {
        const id = el('#reviewToolDeck').value;
        const decks = this.state.decks.filter(deck => !deck.archived && (id === 'all' || deck.id === id));
        const ids = new Set(decks.map(deck => deck.id));
        return { decks, cards: [...this.state.cards.values()].filter(card => ids.has(card.deckId)) };
    },
    invalidateReviewPreview() {
        this.state.reviewToolPlan = null; show('#reviewToolPreview', false); el('#reviewToolStatus').textContent = '';
    },
    renderReviewToolFields() {
        this.invalidateReviewPreview();
        const { cards, decks } = this.reviewToolScope();
        el('#reviewToolForecast').innerHTML = forecastHtml(forecast(cards, decks));
        const kind = el('#reviewToolAction').value, today = dateKey(new Date());
        let content = '';
        if (kind === 'steps') { this.renderStepsStats(cards, decks); return; }
        if (kind === 'break' || kind === 'remedy') {
            const start = kind === 'break' ? today : dateKey(addDays(new Date(), -30));
            content += `<div class="rt-grid"><label class="rt-field">${kind === 'break' ? 'First day away' : 'First study date'}<input id="reviewToolStart" type="date" value="${start}" ${kind === 'break' ? `min="${today}"` : ''}></label>
                <label class="rt-field">${kind === 'break' ? 'Last day away' : 'Last study date'}<input id="reviewToolEnd" type="date" value="${kind === 'break' ? dateKey(addDays(new Date(), 6)) : today}" ${kind === 'break' ? `min="${today}"` : ''}></label></div>`;
        }
        if (kind === 'break') content += '<label class="rt-field">Recovery period (days after the break)<input id="reviewToolRecovery" type="number" min="1" max="365" value="7"></label><p class="rt-help">Balance affected reviews across recovery days, respecting Easy Days. New reviews will also avoid the saved break. Short-term learning continues.</p>';
        if (kind === 'flatten') content += '<label class="rt-field">Daily target across selected decks<input id="reviewToolTarget" type="number" min="1" max="10000" value="50"></label><p class="rt-help">Postpone excess scheduled reviews. Learning cards and future repeated reviews are outside this target.</p>';
        if (kind === 'disperse') content += `<label class="rt-field">Preferred sibling gap (days)<input id="reviewToolGap" type="number" min="1" max="7" value="${this.reviewPreferences().gapDays}"></label><p class="rt-help">Space cloze cards and cards with a shared Anki note ID. Dates move forward within a small window; the preferred gap is not guaranteed.</p>`;
        if (kind === 'remedy') content += '<p class="rt-help">FSRS decks only. Correct known Hard-as-forgotten ratings and rebuild memory states from the stored history with the current parameters. Study dates start at 4 AM. Original ratings are retained.</p>';
        content += `<button id="previewReviewTool" class="rt-button rt-primary">Preview ${labels[kind].toLowerCase()}</button>`;
        el('#reviewToolFields').innerHTML = content;
        el('#previewReviewTool').onclick = () => this.previewReviewTool();
        const periods = decks.flatMap(deck => (parseSrsConfig(deck.srsConfig, deck.algorithm).reviewTools?.breaks || [])
            .filter(period => period.end >= today).map(period => `${deck.name}: ${period.start} to ${period.end}`));
        if (periods.length) {
            const note = document.createElement('p'); note.className = 'rt-help'; note.textContent = `Saved breaks: ${periods.join('; ')}`;
            el('#reviewToolFields').appendChild(note);
        }
    },
    previewReviewTool() {
        try {
            if (this.state.reviewToolBusy || this.state.syncing || this.state.optimizing?.active) throw new Error('Wait for the current save or sync to finish.');
            const { decks } = this.reviewToolScope();
            const kind = el('#reviewToolAction').value;
            const plan = createReviewPlan([...this.state.cards.values()], this.state.decks, { kind, deckIds: decks.map(deck => deck.id),
                start: el('#reviewToolStart')?.value, end: el('#reviewToolEnd')?.value, spreadDays: el('#reviewToolRecovery')?.value,
                dailyTarget: el('#reviewToolTarget')?.value, gapDays: el('#reviewToolGap')?.value });
            if (kind === 'remedy' && plan.changes.some(row => compactReviewHistory(row.after.reviewHistory).length > 200000)) {
                throw new Error('The corrected history exceeds Notion’s Review History limit. Choose a smaller date range.');
            }
            this.state.reviewToolPlan = plan;
            el('#reviewToolStatus').textContent = '';
            const preview = el('#reviewToolPreview');
            preview.innerHTML = `<h3 id="reviewToolPreviewTitle">${labels[kind]}: preview</h3>
                <p class="rt-summary">${plan.changes.length} cards change${plan.correctedReviews ? ` · ${plan.correctedReviews} ratings corrected` : ''} · maximum delay ${plan.maxDelay} days</p>
                ${plan.warnings.map(warning => `<p class="rt-help">${escapeHtml(warning)}</p>`).join('')}
                ${forecastHtml(plan.before, plan.after)}
                <details class="rt-details"><summary>View all ${plan.changes.length} affected cards</summary><div class="rt-table-wrap"><table class="rt-table"><thead><tr><th>Card</th><th>Due before</th><th>Due after</th>${kind === 'remedy' ? '<th>Ratings corrected</th>' : ''}</tr></thead><tbody>
                ${plan.changes.map(row => `<tr><td>${escapeHtml(row.name)}</td><td>${dateLabel(row.oldDue)}</td><td>${dateLabel(row.newDue)}</td>${kind === 'remedy' ? `<td>${row.after.reviewHistory.filter(entry => entry.correctionId === plan.id).length} Hard → Again</td>` : ''}</tr>`).join('')}
                </tbody></table></div></details>
                ${kind === 'remedy' ? '<label class="rt-check"><input id="confirmHardMisuse" type="checkbox">I used Hard to mean forgotten during these dates.</label>' : ''}
                ${this.state.session ? '<p class="rt-help">Stop the current study session before applying schedule or history changes.</p>' : ''}
                <button id="applyReviewTool" class="rt-button rt-primary" ${this.state.session || (!plan.changes.length && !plan.deckChanges.length) || kind === 'remedy' ? 'disabled' : ''}>Apply ${labels[kind].toLowerCase()}</button>`;
            show('#reviewToolPreview', true);
            el('#applyReviewTool').onclick = () => this.commitReviewTool(false);
            if (kind === 'remedy') el('#confirmHardMisuse').onchange = event => {
                el('#applyReviewTool').disabled = !event.target.checked || !!this.state.session || !plan.changes.length;
            };
        } catch (error) { this.invalidateReviewPreview(); el('#reviewToolStatus').textContent = error.message; }
    },
    async commitReviewTool(undo) {
        if (this.state.reviewToolBusy) return;
        this.state.reviewToolBusy = true;
        const plan = undo ? this.state.reviewToolUndo : this.state.reviewToolPlan;
        try {
            if (!plan) throw new Error('Generate a preview first.');
            if (this.state.session || this.state.ratingPending || this.state.syncing || this.state.optimizing?.active) throw new Error('Stop studying and wait for saves or sync to finish first.');
            if (!undo && plan.kind === 'remedy' && !el('#confirmHardMisuse')?.checked) throw new Error('Confirm that Hard meant forgotten for these dates.');
            el('#applyReviewTool')?.setAttribute('disabled', ''); el('#undoReviewTool').disabled = true;
            const commit = () => Storage.commitReviewPlan(plan, { undo });
            const result = navigator.locks
                ? await navigator.locks.request('ghostink-sync', () => navigator.locks.request('ghostink-queue-write', commit)) : await commit();
            // Update indexes only after the transaction has committed.
            for (const deck of result.decks) {
                const index = this.state.decks.findIndex(current => current.id === deck.id);
                if (index !== -1) this.state.decks[index] = deck;
            }
            for (const card of result.cards) this.setCard(card);
            this.state.fsrsTrainingCache.clear();
            this.state.queue = new Map((await Storage.getSyncQueue()).map(op => [this.queueKey(op), op]));
            this.state.reviewToolUndo = result.undo; this.state.lastRating = null;
            this.state.queueLastChangedAt = new Date().toISOString();
            this.renderAll(); this.renderReviewToolFields(); this.updateReviewUndo();
            el('#reviewToolStatus').textContent = undo ? 'Last operation undone. Changes are queued for Notion.' : 'Operation applied. Changes are queued for Notion. You can undo the last operation here, including after reopening the app.';
            this.requestAutoSyncSoon(200, 'review-tool');
        } catch (error) {
            this.state.reviewToolPlan = null; show('#reviewToolPreview', false);
            el('#reviewToolStatus').textContent = error.message;
        } finally { this.state.reviewToolBusy = false; this.updateReviewUndo(); }
    },
    updateReviewUndo() {
        const record = this.state.reviewToolUndo;
        el('#reviewToolUndoLabel').textContent = record ? `${labels[record.kind]} · ${record.changes.length} cards · ${new Date(record.createdAt).toLocaleString()}. Undo is available until a later operation replaces it, unless affected review data changes.` : 'No saved operation to undo.';
        el('#undoReviewTool').disabled = !record || !!this.state.reviewToolBusy || !!this.state.session;
    },
    renderStepsStats(cards, decks) {
        const stats = stepsStats(cards);
        el('#reviewToolFields').innerHTML = `<h3>Short-term recall</h3><p class="rt-help">${stats.total} consecutive review pairs within 24 hours. Recall means Hard, Good, or Easy. Results describe observed behavior and do not establish the best interval.</p>
            <div class="rt-table-wrap"><table class="rt-table"><thead><tr><th>Elapsed minutes</th><th>Samples</th><th>Recalled</th><th>Recall rate</th></tr></thead><tbody>
            ${stats.buckets.map(row => `<tr><td>${row.min}–${row.max}</td><td>${row.total}</td><td>${row.passed}</td><td>${row.total ? `${Math.round(row.passed / row.total * 100)}%` : 'No data'}</td></tr>`).join('')}
            </tbody></table></div><details class="rt-details"><summary>Rating sequences and elapsed time</summary><div class="rt-table-wrap"><table class="rt-table"><thead><tr><th>Sequence</th><th>Samples</th><th>Median minutes</th></tr></thead><tbody>
            ${stats.sequences.map(row => `<tr><td>${row.sequence}</td><td>${row.count}</td><td>${Math.round(row.medianMinutes * 10) / 10}</td></tr>`).join('') || '<tr><td colspan="3">No short-term review pairs yet.</td></tr>'}</tbody></table></div></details>
            <div id="stepsRecommendations"></div>`;
        el('#stepsRecommendations').innerHTML = decks.map(deck => {
            const config = parseSrsConfig(deck.srsConfig, deck.algorithm);
            if (deck.algorithm === 'FSRS') return `<p class="rt-help">${escapeHtml(deck.name)}: FSRS schedules reviews directly. Fixed learning steps are not used, so no step change is recommended.</p>`;
            const result = recommendSteps(stepsStats(cards.filter(card => card.deckId === deck.id)));
            return `<p class="rt-help">${escapeHtml(deck.name)}: current learning steps ${escapeHtml(config.learningSteps.join(', '))}; relearning ${escapeHtml(config.relearningSteps.join(', '))}.
                ${result ? `A candidate interval is ${result.step}: ${Math.round(result.recall * 100)}% recall from ${result.samples} pairs. This is the longest observed bin with at least 20 samples and 90% recall. Review the evidence before changing steps in deck settings.` : 'No recommendation yet. A bin needs at least 20 pairs and 90% recall.'}</p>`;
        }).join('');
    },
    async remapReviewToolIds(deckIdMap, cardIdMap) {
        const record = await Storage.getMeta(REVIEW_UNDO_KEY);
        if (record) {
            const updated = remapReviewUndo(record, deckIdMap, cardIdMap);
            await Storage.setMeta(REVIEW_UNDO_KEY, updated);
            this.state.reviewToolUndo = updated;
        }
        if (this.state.session?.siblingGroups) this.state.session.siblingGroups = this.state.session.siblingGroups.map(key => cardIdMap[key] || key);
        if (this.state.lastRating?.siblingGroups) this.state.lastRating.siblingGroups = this.state.lastRating.siblingGroups.map(key => cardIdMap[key] || key);
    },
    saveReviewPreferences() {
        try {
            const remindSeconds = number(el('#focusRemindSeconds').value, 1, 600, 'Reminder seconds');
            const revealSeconds = number(el('#focusRevealSeconds').value, 1, 1200, 'Reveal seconds');
            if (el('#focusAutoReveal').checked && revealSeconds < remindSeconds) throw new Error('Automatic reveal must be at or after the reminder.');
            const reviewTools = { focusEnabled: el('#focusEnabled').checked, remindSeconds, autoReveal: el('#focusAutoReveal').checked,
                revealSeconds, burySiblings: el('#burySiblings').checked, disperseSiblings: el('#autoDisperseSiblings').checked,
                gapDays: number(el('#siblingGapDays').value, 1, 7, 'Sibling gap') };
            const settings = { ...this.state.settings, reviewTools };
            Storage.setSettings(settings); this.state.settings = settings;
            this.startFocusForCard(); el('#reviewToolStatus').textContent = 'Study preferences saved on this device.';
        } catch (error) { el('#reviewToolStatus').textContent = error.message; }
    },
    adjustReviewToolsDue(card, deck) {
        const prefs = this.reviewPreferences();
        return adjustedReviewDue(card, deck, [...this.state.cards.values()], { disperse: prefs.disperseSiblings, gapDays: prefs.gapDays, decks: this.state.decks });
    },
    isSessionSiblingHidden(card) {
        const session = this.state.session;
        if (!session || !this.reviewPreferences().burySiblings || session.siblingDay !== dateKey(new Date())) return false;
        const key = siblingKey(card);
        return key && (session.siblingGroups || []).includes(key);
    },
    noteSessionSibling(card) {
        const session = this.state.session;
        const key = siblingKey(card);
        if (!session || !key || !this.reviewPreferences().burySiblings) return;
        const day = dateKey(new Date());
        if (session.siblingDay !== day) { session.siblingGroups = []; session.siblingDay = day; }
        session.siblingGroups = [...new Set([...(session.siblingGroups || []), key])];
    },
    startFocusForCard() {
        this.focusClock?.stop(); this.state.focusUserPaused = false;
        el('#focusBar')?.classList.remove('rt-focus-reminder');
        const card = this.state.selectedCard, prefs = this.reviewPreferences();
        const active = prefs.focusEnabled && !!card && !!this.state.session && !this.state.answerRevealed;
        show('#focusBar', active);
        if (!active) return;
        el('#focusStatus').textContent = 'Focus';
        this.focusClock.start(card.id, prefs); this.tickFocus();
    },
    tickFocus() {
        if (!this.focusClock?.cardId) return;
        const blocked = document.hidden || this.state.activeTab !== 'study' || this.state.focusUserPaused
            || this.state.aiLocked || this.state.ratingPending || this.state._advancingSession || this.isMicActive()
            || [...document.querySelectorAll('[aria-modal="true"]')].some(modal => modal.getClientRects().length > 0);
        if (blocked) this.focusClock.pause(); else this.focusClock.resume();
        const elapsed = this.focusClock.tick();
        const seconds = elapsed ?? this.focusClock.elapsed / 1000;
        el('#focusElapsed').textContent = `${Math.floor(seconds)}s`;
        el('#focusPause').textContent = this.state.focusUserPaused ? 'Resume' : 'Pause';
        el('#focusPause').setAttribute('aria-pressed', String(!!this.state.focusUserPaused));
        if (blocked) el('#focusStatus').textContent = 'Focus paused';
        else el('#focusStatus').textContent = this.focusClock.reminded ? 'Take a moment, then reveal or skip.' : 'Focus';
    }
};
