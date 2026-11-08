# GhostInk Flashcards

GhostInk uses Notion for decks, cards, and shared preferences. Open `index.html` through an HTTP server to use it.

## Settings in Notion

1. Add a **Settings** data source to the same Notion database as Decks and Cards. Its properties must include **Name** (title) and **Value** (rich text).
2. In GhostInk, open Settings → Notion Integration → Scan. A single matching settings source in the selected deck database connects automatically. You can also enter its data source ID and select Connect settings.
3. An empty source receives your current preferences in a **Preferences** row. An existing row supplies preferences to a new device. Later manual and background syncs merge changes against the last synced version.
4. If the same preference changes in both places, sync reports a conflict. **Read from Notion** chooses the remote version. **Publish local settings** chooses this device's version. Local changes made during a request remain pending for the next sync.

The Value property contains a versioned JSON document: `{"version":1,"preferences":{...}}`. Appearance, AI provider/model choices, the learning map, diagnostics, and time off sync. Credentials, proxy URLs, verification flags, and device controls stay local. Each device needs its own keys and connection setup. Changing an AI provider or model through sync requires verification on that device.

Deck limits, FSRS retention and weights, and per-deck prompts continue to sync through the Decks source. Notion does not provide atomic conditional updates for this document, so avoid simultaneous edits from multiple devices while a sync is in progress.

## Learning map

Card tags define concepts within each deck. The Learning map shows these concepts and their prerequisite links. Add links using **Learn this concept** and **Requires this first**. Cycles are rejected. A missing or untested prerequisite holds back new cards; scheduled reviews continue.

**Check knowledge** samples up to five questions. Cloze siblings and dynamic variants from the same root count as one question. Reveal each answer, then assess whether you recalled it. A complete pass with at least three independent questions marks a concept fluent for 30 days. These are lightweight, self-assessed diagnostics. They do not record SRS reviews or alter memory estimates.

Enable **Skip new cards in fluent concepts** to skip introductory cards. All concepts attached to a card must be fluent for this rule to apply. A later Again or Hard review reopens a concept, and diagnostics can be reset manually.

## Days off and vacations

In Learning map, choose weekly days off and vacation date ranges, then select **Save time off**. Scheduled study pauses on those dates. When a review produces a due date on a day off, that due date moves to the next study day. Existing history and elapsed-time calculations remain intact.

During the seven days after a vacation ends, new cards pause. The recovery cap limits scheduled review events across decks and sessions, and overdue cards enter the queue in due-date order. The cap counts reviews from the current study day, which begins at 4am local time. Practice remains available. Remove or adjust the vacation plan to end recovery early.

## AI help

AI answer grading already supports per-deck prompts. Feedback now receives the card's recent ratings and tags, so repeated difficulties can receive a worked example and a retrieval cue.

The scheduling coach uses the last 30 days of review totals, the current deck settings, and your stated goal. It needs at least 20 recent reviews. It suggests review limits, new-card limits, and FSRS retention between 0.80 and 0.99. The app shows the proposal before you select **Apply suggestion**. Stop studying before applying it. These changes affect future scheduling; they do not reschedule existing cards immediately.

FSRS weight fitting remains in Edit deck. The coach uses the existing schedulers and controls rather than generating a new scheduling algorithm.

## Verification

Run `node --test tests/ghostink-learning.test.mjs tests/state-machines.test.cjs` from the repository root. The learning tests cover calendar boundaries, diagnostics, prerequisite cycles, credential exclusion, settings conflicts, in-flight edits, and AI proposal validation.

Responsive QA covers 320×568, 360×800, 390×844, 430×932, 639×800, 640×800, 767×900, 768×1024, 1023×768, 1024×768, 1440×900, 1920×1080, and 844×390. The in-app browser checks Map, Schedule, and Coach in both themes, including form widths, navigation, scrolling, graph reflow, and error alignment. Interaction checks at phone, tablet, and desktop sizes cover diagnostics, prerequisite editing, schedule persistence, settings read-back, AI proposal application, and keyboard navigation. These use isolated cards and simulated Notion/AI responses; viewport checks do not replace tests on physical devices or other browser engines.
