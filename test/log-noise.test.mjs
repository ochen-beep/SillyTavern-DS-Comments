// @ts-check
// Regression tests for notification/log-noise hygiene:
// - a failed feed write toasts at most once per 5s (core.notifyUser dedupe);
// - a loopback HTTP endpoint is a static fact — warned once per session;
// - one chat-change restore outcome stays ONE event-log line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../test-helpers/stub-runtime.mjs';
import { resetCtx } from '../test-helpers/stub-runtime.mjs';
import { _resetFeedFileStore, loadFeedStore, setFeedSlot, flushFeedStoreWrites }
    from '../src/feed-file-store.js';
import { authorizeCustomEndpoint } from '../src/connection.js';
import { bindEvents, unbindEvents } from '../src/events.js';
import { _resetEventLog, dumpEventLog } from '../src/event-log.js';

function makeMsg() {
    return {
        name: 'Char', is_user: false, is_system: false, is_hidden: false,
        mes: 'ai reply', send_date: '2026-08-19T10:00:00.000Z',
        swipes: ['ai reply'], swipe_id: 0,
    };
}

function trackToastr() {
    const calls = [];
    globalThis.toastr = {
        info: (m) => calls.push({ level: 'info', msg: String(m) }),
        warning: (m) => calls.push({ level: 'warning', msg: String(m) }),
        error: (m) => calls.push({ level: 'error', msg: String(m) }),
    };
    return calls;
}

test('feed-store write failure toasts on EVERY failed write (expected: deduped)', async () => {
    const calls = trackToastr();
    resetCtx();
    globalThis._stFilesReset();
    _resetFeedFileStore();
    globalThis._stCtx.chatId = 'c1';
    globalThis._stCtx.chat = [makeMsg()];
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init = {}) => {
        if (String(url) === '/api/files/upload') return { ok: false, status: 500, text: async () => 'boom' };
        return origFetch(url, init);
    };
    try {
        await loadFeedStore();
        setFeedSlot('0', 0, '<p>one</p>', 'fp1');
        await flushFeedStoreWrites();   // toast #1
        setFeedSlot('0', 0, '<p>two</p>', 'fp2');
        await flushFeedStoreWrites();   // seconds later, same failure
    } finally { globalThis.fetch = origFetch; }
    const errors = calls.filter(c => c.level === 'error');
    assert.equal(errors.length, 1, `store-fail toast must dedupe, got ${errors.length}`);
});

test('loopback HTTP warning fires once per session, not per generation', async () => {
    const calls = trackToastr();
    await authorizeCustomEndpoint('http://127.0.0.1:5000/v1');
    await authorizeCustomEndpoint('http://127.0.0.1:5000/v1');
    await authorizeCustomEndpoint('http://127.0.0.1:5000/v1');   // each call = one generation
    const warnings = calls.filter(c => c.level === 'warning');
    assert.equal(warnings.length, 1, `loopback HTTP is a static fact, must warn session-once, got ${warnings.length}`);
});

// ── CHAT_CHANGED harness (mirrors events-lifecycle.test.mjs) ──

function makeEventSource() {
    const listeners = new Map();
    return {
        addedFor(name) { return listeners.get(name) ? [...listeners.get(name)] : []; },
        on(name, fn) {
            if (!listeners.has(name)) listeners.set(name, []);
            listeners.get(name).push(fn);
        },
        removeListener(name, fn) {
            const arr = listeners.get(name);
            const i = arr ? arr.indexOf(fn) : -1;
            if (i !== -1) arr.splice(i, 1);
        },
    };
}

function makeCtx(overrides = {}) {
    return {
        eventSource: overrides.eventSource ?? makeEventSource(),
        eventTypes: { CHAT_CHANGED: 'CHAT_CHANGED' },
        chat: [],
        chatMetadata: {},
        ...overrides,
    };
}

test('chat-change restore records its outcome exactly once', async () => {
    resetCtx();
    globalThis._stFilesReset();
    _resetFeedFileStore();
    _resetEventLog();
    const source = makeEventSource();
    const ctx = makeCtx({ eventSource: source, chatId: 'noise-chat' });
    ctx.chat = [makeMsg()];
    globalThis.SillyTavern.getContext = () => ctx;
    bindEvents(() => {}, ctx, {});
    source.addedFor(ctx.eventTypes.CHAT_CHANGED)[0]();
    await new Promise(r => setTimeout(r, 30));
    try {
        const restoreLines = dumpEventLog().split('\n').filter(l => /event=restore /.test(l));
        assert.equal(restoreLines.length, 1,
            `one restore outcome = one event-log line, got:\n${restoreLines.join('\n')}`);
        assert.match(restoreLines[0], /source=chat restore status=missing/);
    } finally { unbindEvents(); }
});
