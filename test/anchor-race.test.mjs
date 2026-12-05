// @ts-check
/**
 * DS Comments — anchor-slot race regression tests.
 *
 * ST's Regenerate deletes the message and writes a NEW one on the same index
 * (new swipe send_date) while a DS request for the old text may still be in
 * flight. That reply must not be stored: it is commentary on text that no
 * longer exists, and stamped under the new slot it makes the queued run for
 * the new text cache-hit on it.
 */
import '../test-helpers/stub-runtime.mjs';
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { state, getCtx } from '../src/core.js';
import { generateFeed, _testGenerateFeed } from '../src/generator.js';
import { _resetFeedFileStore, getFeedSlot } from '../src/feed-file-store.js';
import { _resetEventLog, dumpEventLog } from '../src/event-log.js';

const OLD_KEY = '2026-12-04T22:22:27.000Z';
const NEW_KEY = '2026-12-04T22:44:15.000Z';

const ai = (mes, send_date) => ({
    mes, is_user: false, is_system: false, is_hidden: false, swipe_id: 0,
    swipes: [mes], send_date, swipe_info: [{ send_date }],
});

const validResponse = JSON.stringify([
    { username: 'coder_42', content: 'nice', reactions: [] },
    { username: 'bot', content: 'cool', reactions: [] },
]);

async function flushAsync() {
    for (let i = 0; i < 10; i++) await Promise.resolve();
}

async function settleGeneration() {
    for (let i = 0; i < 300 && state.generationInProgress; i++) {
        await new Promise(r => setTimeout(r, 10));
    }
    assert.equal(state.generationInProgress, false, 'generation settled');
}

/** Start a generation whose API reply is held back until `release()` is called. */
function startGated() {
    let release;
    const gate = new Promise(r => { release = r; });
    const run = _testGenerateFeed('0', 0, false, async () => { await gate; return validResponse; });
    return { run, release };
}

beforeEach(() => {
    Object.assign(state, {
        currentChatId: 'chatA', currentPostId: '0', currentSwipeIdx: 0,
        generationEpoch: 0, generationInProgress: false, generationOwner: null,
        abortController: null, generationTarget: null, generationObservedTarget: null,
        queuedGeneration: null, lastGenerationDiagnostics: null,
    });
    state.settings = {
        enabled: true, autoUpdate: true, noSaveMode: false,
        apiSource: 'custom', customEndpoint: 'http://x', customModel: 'm',
        promptTemplate: 'main', userCount: 3, includeChatHistory: false,
        contextDepth: 4, includePersona: false, includeCharacterDescription: false,
        enableJailbreakBlock: false, jailbreakRole: 'system',
        profileId: '', soundEnabled: false,
        promptTemplates: { main: 'Generate {{count}} comments.' },
    };
    Object.assign(getCtx(), {
        chatId: 'chatA', chat: [ai('the keeper traded the ukulele for a crate of oranges', OLD_KEY)],
        chatMetadata: {}, saveMetadata: () => {},
        name1: 'User', name2: 'Char', substituteParams: text => text,
    });
    globalThis._stFilesReset?.();
    _resetFeedFileStore();
    _resetEventLog();
});

test('regenerate mid-flight: the reply about the old text is not stored on the new slot', async () => {
    const { run, release } = startGated();
    await flushAsync();
    assert.equal(state.generationInProgress, true);

    // ST Regenerate: the message on this index is replaced by a new one.
    getCtx().chat[0] = ai('Глава 2: ночь в маяке', NEW_KEY);
    // Its render arrives while the old request is still in flight → parked.
    await generateFeed('0', 0, false);

    release();
    await run;
    assert.equal(getFeedSlot('0', 0), null, 'nothing stored under the new slot');
    assert.match(dumpEventLog(), /event=generation_stale target=#0\[0\] reason=anchor/);
    assert.equal(state.queuedGeneration, null, 'queue drained');

    // The drained run for the new text must be a real request, not a cache
    // hit on the discarded reply (the fake API is gone by then, so the
    // request errors out — reaching the API stage is what matters here).
    await settleGeneration();
    const log = dumpEventLog();
    assert.doesNotMatch(log, /outcome=cache-hit/);
    assert.match(log, /event=generation_api target=#0\[0\] result=error/);
});

test('delete mid-flight: the reply for the removed post is discarded', async () => {
    const { run, release } = startGated();
    await flushAsync();
    getCtx().chat.length = 0;
    release();
    await run;
    assert.match(dumpEventLog(), /event=generation_stale target=#0\[0\] reason=anchor/);
    assert.doesNotMatch(dumpEventLog(), /outcome=stored-and-rendered/);
});

test('no race: the reply is stored on the slot it was requested for', async () => {
    await _testGenerateFeed('0', 0, false, async () => validResponse);
    assert.match(dumpEventLog(), /outcome=stored-and-rendered/);
    assert.match(getFeedSlot('0', 0)?.html ?? '', /coder_42/);
});

test('edit mid-flight keeps the same slot: the reply is still stored', async () => {
    // Same send_date, changed text — an edited post keeps its comments until
    // an explicit regeneration.
    const { run, release } = startGated();
    await flushAsync();
    getCtx().chat[0] = ai('the edited text of the same post', OLD_KEY);
    release();
    await run;
    assert.match(dumpEventLog(), /outcome=stored-and-rendered/);
    assert.match(getFeedSlot('0', 0)?.html ?? '', /coder_42/);
});

test('noSave mode: a replaced slot does not discard the pinned reply', async () => {
    // The pin is not keyed by slot and self-heals when the queued run lands.
    state.settings.noSaveMode = true;
    const { run, release } = startGated();
    await flushAsync();
    getCtx().chat[0] = ai('Глава 2: ночь в маяке', NEW_KEY);
    release();
    await run;
    assert.match(dumpEventLog(), /outcome=stored-and-rendered/);
    assert.doesNotMatch(dumpEventLog(), /reason=anchor/);
});
