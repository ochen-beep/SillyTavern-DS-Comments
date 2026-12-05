// @ts-check
/**
 * DS Comments — Generator module
 * API calls, prompt building, context assembly.
 *
 * {{count}} is substituted before ST macros; the scene reaches the model as
 * [Previously — ...] (background) and [Current chapter: ...] (anchor), each
 * source block as its own user message (see assemblePrompt).
 */

import { state, getCtx, BASE_URL, resolveSTMacro, buildPrompt, extractText, trace, warn, error, tr, escapeHtml, isCommentaryGenerationEligible, resolveLastCommentablePost, beginGenerationEpoch, isEpochCurrent, pushRestoreLog, setLastFpDiag, getLastFpDiag, getGiphyKey, notifyUser, fetchWithTimeout } from './core.js';
import { refreshEmoteManifest, getEmoteCodes } from './emotes.js';
import { planPostImages, loadImageParts } from './images.js';
import { PROMPT_CONTRACT, buildContract } from './prompt-contract.js';
import { resolveCommentMedia } from './media.js';
import { renderMessages } from './renderer.js';
import { recordEvent } from './event-log.js';
import { parseCommentary } from './parser.js';
import { getCachedPost, setCurrentPost, storeFeed, showCurrentFeed, getCurrentFeedSource } from './cache.js';
import { getChatLoreConfig, LORE_MODE, LORE_SCOPE, collectAutomaticLore, resolveManualLore, buildGenerationFingerprintInput, buildGenerationFingerprint, hashFingerprint } from './lorebooks.js';
import { collectPastCommentThreads, getMirrorRevision, slotKeyOf } from './feed-file-store.js';
import { showFeedHtml as setFeedText } from './ui/feed-controller.js';
import { setStatus, syncRegenVisual } from './ui/chrome.js';
import { playNotificationSound } from './sound.js';

// ── Prompt Cache (builtin .md templates, keyed by name) ──
const _builtinPromptCache = {};

/**
 * Detect an OS sleep mid-flight: performance.now() freezes while the host is
 * suspended, Date.now() (wall clock) keeps ticking — a gap far beyond any
 * legitimate stall means the machine slept and timers/fetches froze with it.
 * Diagnostics only: after wake everything self-heals (timers mature, fetches
 * re-resolve), so the generation must continue, not abort.
 */
function sleptSince(wallAt, monotonicAt, thresholdMs = 180_000) {
    return (Date.now() - wallAt) - (performance.now() - monotonicAt) > thresholdMs;
}

/**
 * Load the active prompt template text (raw, macros NOT yet substituted).
 *
 * Resolution order (edit-on-place):
 *   1. User template in localforage DSComments_prompts[templateName] (working copies)
 *   2. Builtin .md file from chat-styles/<name>.md (cached)
 *   3. Fallback: builtin 'main'
 *
 * @returns {Promise<string>} raw template text
 */
async function fetchBuiltinPrompt(name) {
    if (_builtinPromptCache[name]) return _builtinPromptCache[name];
    // Hard timeout like every other CDN fetch — a hung same-origin request must
    // not stall the style phase indefinitely (the caller's fallback ladder
    // treats this exactly like an HTTP error).
    const resp = await fetchWithTimeout(`${BASE_URL}/chat-styles/${name}.md`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const text = await resp.text();
    _builtinPromptCache[name] = text;
    return text;
}

export async function loadStylePrompt() {
    const settings = state.settings;
    const name = settings.promptTemplate || 'main';

    // 1. User template (settings working copy — server-synced, survives
    //    browsers/devices; see migrateTemplatesFromLocalforage).
    const userPrompts = settings.promptTemplates;
    // hasOwn, not truthiness: an empty string is a legitimately saved (if
    // unusual) template and must not silently fall through to the builtin.
    if (userPrompts && typeof userPrompts === 'object' && Object.hasOwn(userPrompts, name)) {
        return userPrompts[name];
    }

    // 2. Builtin .md (cached) — vibe only, contract lives in code
    try {
        return await fetchBuiltinPrompt(name);
    } catch (e) {
        warn(`Failed to load prompt template ${name}.md:`, e);
        // 3. Transient fallback for THIS generation only. Never rewrite the
        // user's selection: a template missing here may exist elsewhere
        // (other browser/device) and reappear later — persisting 'main' here
        // used to silently destroy the choice on the server.
        if (name !== 'main') {
            recordEvent('warn', `event=template_missing name=${name} fallback=main(transient)`);
            try { return await fetchBuiltinPrompt('main'); } catch { return ''; }
        }
        return '';
    }
}

/**
 * Build the input consumed by SillyTavern's automatic lore activation.
 */
function buildLoreScanInput(ctx) {
    const chatMessages = (ctx.chat || [])
        .filter(m => m && !m.is_system && !m.is_hidden)
        .map(m => {
            const name = m.is_user ? (ctx.name1 || 'User') : (m.name || ctx.name2 || 'Character');
            return `${name}: ${String(m.mes || '')}`;
        })
        .reverse();

    const globalScanData = { trigger: 'quiet' };
    try {
        if (ctx.characterId !== undefined && ctx.characters?.[ctx.characterId]) {
            const ch = ctx.characters[ctx.characterId];
            if (ch.description) globalScanData.characterDescription = ch.description;
            if (ch.personality) globalScanData.characterPersonality = ch.personality;
            if (ch.scenario) globalScanData.scenario = ch.scenario;
        }
        const pd = ctx.powerUserSettings?.persona_description;
        if (pd) globalScanData.personaDescription = pd;
    } catch { /* skip */ }

    return { chatMessages, globalScanData };
}

// Test-only export (NODE_TEST guard — invisible in the ST browser host).
export const _testBuildLoreScanInput = typeof process !== 'undefined' && process?.env?.NODE_TEST === '1'
    ? (ctx) => buildLoreScanInput(ctx)
    : undefined;

/**
 * Build context block for the prompt (persona, character description, world info).
 */
function buildContextParts(ctx, lore) {
    const settings = state.settings;
    const parts = { persona: '', character: '', lore: '' };
    if (!ctx?.chatId) return parts;

    if (settings.includePersona) {
        try {
            const pd = ctx.powerUserSettings?.persona_description;
            if (pd) parts.persona = `[Persona: ${pd}]`;
        } catch { /* skip */ }
    }
    if (settings.includeCharacterDescription) {
        try {
            if (ctx.characterId !== undefined && ctx.characters?.[ctx.characterId]) {
                const ch = ctx.characters[ctx.characterId];
                if (ch.description) parts.character = `[Character: ${ch.name}\n${ch.description}]`;
            }
        } catch { /* skip */ }
    }
    if (lore?.text) parts.lore = `[Details of the fictional world the RP is set in:\n${lore.text}]`;
    return parts;
}

function buildContextBlock(ctx, lore) {
    return Object.values(buildContextParts(ctx, lore)).filter(Boolean).join('\n\n');
}

/**
 * Read the text of a specific swipe for a message. ST keeps msg.mes in sync
 * with msg.swipes[msg.swipe_id]; the standard prompt builder reads mes. But our
 * local swipe index (state.currentSwipeIdx) can differ from msg.swipe_id after
 * a horizontal commentary navigation that intentionally does NOT touch the chat.
 * For the anchor — the exact swipe the user is commenting on — we must read the
 * requested index, not the active one, so the prompt text and the cache key agree.
 */
function readSwipeText(msg, swipeIdx) {
    const idx = parseInt(swipeIdx) || 0;
    if (Array.isArray(msg?.swipes) && msg.swipes[idx] !== undefined) {
        return String(msg.swipes[idx] ?? '');
    }
    return String(msg?.mes ?? '');
}

/**
 * Build chat history block for context. The anchor ([Current chapter] — the
 * post being commented on) is ALWAYS included: without it the model reacts to
 * nothing. includeChatHistory gates only [Previously].
 *
 * anchorSwipeIdx: the swipe index whose text the anchor message should use.
 *   Defaults to msg.swipe_id when omitted (pre-existing behaviour for callers
 *   that don't track a separate local index). Only the anchor is affected —
 *   earlier messages always use their active mes (we never navigate those).
 */
function buildChatHistoryParts(anchorMsgId, anchorSwipeIdx, ctx = getCtx()) {
    try {
        const settings = state.settings;
        const chat = ctx.chat;
        if (!chat) return { earlier: [], anchor: '' };
        // Anchor by explicit index: a system/hidden message at the anchor
        // position must still anchor the prompt (it IS the post being read).
        const anchorIdx = anchorMsgId !== undefined && anchorMsgId !== null ? parseInt(anchorMsgId) : -1;
        let anchor = '';
        if (anchorIdx >= 0 && chat[anchorIdx]) {
            const m = chat[anchorIdx];
            const anchorName = m.is_user ? (ctx.name1 || 'User') : (m.name || 'AI');
            const anchorText = extractText(readSwipeText(m, anchorSwipeIdx));
            anchor = `[Current chapter:\n${anchorName}: ${anchorText}]`;
        }
        if (!settings.includeChatHistory) return { earlier: [], anchor };
        const depth = Math.max(2, parseInt(settings.contextDepth) || 4);
        const endIdx = anchorIdx >= 0 ? anchorIdx + 1 : chat.length;
        const recent = chat.slice(0, endIdx).filter(m => !m.is_system && !m.is_hidden).slice(-depth);
        if (!recent.length) return { earlier: [], anchor };
        const fmtLine = m => {
            const name = m.is_user ? (ctx.name1 || 'User') : (m.name || 'AI');
            return `${name}: ${extractText(m.mes || '')}`;
        };
        return {
            earlier: recent.slice(0, -1).map(fmtLine),
            anchor,
        };
    } catch { return { earlier: [], anchor: '' }; }
}

function buildChatHistory(anchorMsgId, anchorSwipeIdx) {
    const { earlier, anchor } = buildChatHistoryParts(anchorMsgId, anchorSwipeIdx);
    const previous = earlier.length
        ? `[Previously — earlier chapters; you've read and remember them, do NOT react to these as current:\n${earlier.join('\n')}]`
        : '';
    return [previous, anchor].filter(Boolean).join('\n\n');
}

// ── Community memory: comment threads of past chapters ──
// Threads of the PRECEDING AI posts (active swipe of each) serialized into
// prompt blocks. The anchor's own thread and anything after it are excluded
// by collectPastCommentThreads — regenerating post N must not quote post N.

// Per-thread serialization ceiling: with count up to 100 a thread can be
// huge; the block is community memory, not a transcript. Oldest comments
// are trimmed first — replies lose their target quote-wise, so trim whole
// comments, never lines.
const THREAD_BUDGET_CHARS = 2000;
const THREAD_MESSAGE_SEPARATOR = '\n';

function normalizeCommentText(text) {
    return String(text ?? '').replace(/\s*\n\s*/g, ' / ').trim();
}

/**
 * One prompt line per comment: `@nick: text`, replies as
 * `@nick (replying to @target, "quote"): text` — mirrors the rendered reply
 * bar. Returns null for comments that carry no usable text.
 */
function serializeThreadMessage(msg) {
    const username = String(msg?.username ?? '').trim();
    const content = normalizeCommentText(msg?.content);
    if (!username || !content) return null;
    const replyTo = String(msg?.replyTo ?? '').trim();
    const replyQuote = normalizeCommentText(msg?.replyQuote);
    const prefix = replyTo
        ? `@${username} (replying to @${replyTo}${replyQuote ? `, "${replyQuote}"` : ''}): `
        : `@${username}: `;
    return prefix + content;
}

/**
 * Serialize one cached thread into its block body within the char budget.
 * Keeps the LAST messages within budget (newest survive — replies reference
 * recent comments, and fresh reactions matter more to the community voice).
 */
function serializeThread(thread) {
    const lines = [];
    let total = 0;
    for (let i = thread.messages.length - 1; i >= 0; i--) {
        const line = serializeThreadMessage(thread.messages[i]);
        if (line === null) continue;
        const cost = line.length + THREAD_MESSAGE_SEPARATOR.length;
        if (total + cost > THREAD_BUDGET_CHARS && lines.length) break;
        if (total + cost > THREAD_BUDGET_CHARS && !lines.length) continue;   // skip oversized single comments
        lines.unshift(line);
        total += cost;
    }
    return lines.join(THREAD_MESSAGE_SEPARATOR);
}

/**
 * Build the [Reader comments on ...] user-message blocks from the cached
 * threads of preceding posts. Oldest block first. The thread of the post
 * immediately before the anchor gets the "previous chapter" framing (its
 * arguments may still be hot); older ones get the "earlier chapter" framing.
 * Returns [] when the feature is off or there is nothing to include.
 */
function buildPastCommentParts(anchorMsgId) {
    const settings = state.settings;
    // noSaveMode keeps one feed per chat — no per-post thread history exists.
    if (!settings.includePastComments || settings.noSaveMode) return [];
    const threads = collectPastCommentThreads(
        { msgId: anchorMsgId, swipeIdx: 0 },
        parseInt(settings.pastCommentsDepth) || 0,
    );
    const blocks = [];
    for (let index = 0; index < threads.length; index++) {
        const body = serializeThread(threads[index]);
        // A thread whose every comment exceeds the per-thread budget serializes
        // to '' — an empty [.. \n] block in the prompt. Skip it instead; the
        // framing stays anchored to the thread's original position.
        if (!body) continue;
        const isPrevious = index === threads.length - 1;
        const header = isPrevious
            ? `[Reader comments on the previous chapter — the most recent discussion before this one. The commenters remember what they said there; ongoing arguments and callbacks are welcome, but do NOT react to it as current:`
            : `[Reader comments on an earlier chapter — part of this community's past discussion. The commenters remember it; callbacks and running jokes from it are welcome, but do NOT react to it as current:`;
        blocks.push(`${header}\n${body}]`);
    }
    return blocks;
}

// Test-only export (NODE_TEST guard — invisible in the ST browser host).
export const _testBuildPastCommentParts = typeof process !== 'undefined' && process?.env?.NODE_TEST === '1'
    ? (anchorMsgId) => buildPastCommentParts(anchorMsgId)
    : undefined;

// Test-only export (NODE_TEST guard — invisible in the ST browser host).
export const _testBuildChatHistory = typeof process !== 'undefined' && process?.env?.NODE_TEST === '1'
    ? (anchorMsgId, swipeIdx) => buildChatHistory(anchorMsgId, swipeIdx)
    : undefined;

/**
 * Each source block becomes its own {role:'user'} message instead of one
 * joined blob: the request log then shows where the persona / character card /
 * lorebook / chapters are, and backends get clean message boundaries. The
 * split changes transport only — block text stays byte-identical to a single
 * '\n\n'-joined string, so cache fingerprints and prompt content do not
 * change.
 *
 * jailbreakRole 'assistant' is a prefill: the jailbreak leaves system/user
 * messages untouched and returns as `assistantPrefill`, which the connection
 * layer appends as a trailing {role:'assistant'} message — the model continues
 * its "own" answer. ST's request pipeline natively recognises a trailing
 * assistant message as prefill (shared.js passes message arrays through as-is;
 * TextCompletionService.constructPrompt formats the trailing assistant as
 * prefill for text-completion backends).
 */
function assemblePrompt(parts) {
    const userMessages = [
        parts.persona,
        parts.character,
        parts.lore,
        parts.earlier.length
            ? `[Previously — earlier chapters; you've read and remember them, do NOT react to these as current:\n${parts.earlier.join('\n')}]`
            : '',
        ...parts.pastComments,
        parts.anchor,
    ].filter(Boolean);
    if (!userMessages.length) userMessages.push('Generate the commentary now.');
    let systemPrompt = parts.systemPrompt;
    let assistantPrefill = '';
    if (parts.jailbreak) {
        if (parts.jailbreakRole === 'user') userMessages[0] = `${parts.jailbreak}\n\n${userMessages[0]}`;
        else if (parts.jailbreakRole === 'assistant') assistantPrefill = parts.jailbreak;
        else systemPrompt = `${systemPrompt}\n\n${parts.jailbreak}`;
    }
    return { systemPrompt, userMessages, assistantPrefill };
}

/**
 * Media feature flags for this generation, derived from settings. GIFs ride
 * the provider selection; memes need no provider. GIF/sticker sections enter
 * the contract only when a usable provider is configured.
 */
function mediaFeatures(settings) {
    const provider = settings.mediaProvider === 'giphy' ? 'giphy' : '';
    return {
        provider,
        gif: !!provider,
        sticker: !!provider && settings.mediaStickers !== false,
        meme: settings.mediaMemes === true,
        emotes: settings.reactionEmotes === true,
    };
}

/**
 * mediaFeatures resolved against provider reality: when the Giphy provider is
 * selected but its API key is empty, gif/sticker are forced OFF — teaching
 * the model to request GIFs the resolver must drop leaves "[gif: ...]"
 * brackets in the feed. Async (reads the localforage key); callers compute it
 * ONCE per generation so the contract, the mediaHash and the resolve phase
 * can never disagree. The user notice fires once per session (actionable:
 * the fix is pasting a key in settings).
 */
let _giphyKeyNoticeShown = false;
async function resolveMediaFeatures(settings) {
    const media = mediaFeatures(settings);
    if (media.provider && !(await getGiphyKey())) {
        if (!_giphyKeyNoticeShown) {
            _giphyKeyNoticeShown = true;
            notifyUser('warning',
                tr('Giphy is selected but its API key is empty — comments stay text-only until you add one in settings.', 'dscomments.media.keyMissing'),
                'giphy-key-missing');
        }
        return { ...media, provider: '', gif: false, sticker: false };
    }
    return media;
}

/**
 * Identity of the media settings shape, feeding the conditional mediaHash fp
 * field. Empty when every media feature is off, so legacy fingerprints stay
 * byte-identical (same discipline as imagesHash). Rating participates: it
 * reaches both provider requests and, transitively, what gets attached.
 * Reaction emotes change the contract text (pack codes) and the rendered
 * reactions, so the flag and the set id participate too.
 * @param {object} settings state.settings
 * @param {{gif: boolean, sticker: boolean, meme: boolean, emotes: boolean}} media key-aware resolved features
 */
function computeMediaHash(settings, media) {
    if (!media.gif && !media.sticker && !media.meme && !media.emotes) return '';
    const rating = ['off', 'low', 'medium', 'high'].includes(settings.mediaRating)
        ? settings.mediaRating
        : 'medium';
    const setId = media.emotes ? String(settings.emoteSetId || '').trim() : '';
    return hashFingerprint(`media:${media.provider}|${media.sticker}|${media.meme}|${media.emotes}|${setId}|${rating}|${settings.gifMax}|${settings.stickerMax}|${settings.memeMax}`);
}

function assembleCompletePrompt({ ctx, stylePrompt, lore, anchorMsgId, anchorSwipeIdx, media }) {
    const settings = state.settings;
    const context = buildContextParts(ctx, lore);
    const history = buildChatHistoryParts(anchorMsgId, anchorSwipeIdx, ctx);
    const pastComments = buildPastCommentParts(anchorMsgId);
    // The manifest cache is refreshed before render (generateFeed); the codes
    // here ride the same cache — a stale-but-populated cache only shifts the
    // taught code list, never breaks rendering.
    const emoteCodes = media.emotes ? getEmoteCodes() : null;
    const contract = (media.gif || media.sticker || media.meme || media.emotes)
        ? buildContract({
            ...media,
            gifMax: settings.gifMax,
            stickerMax: settings.stickerMax,
            memeMax: settings.memeMax,
            emoteCodes,
        })
        : PROMPT_CONTRACT;
    const parts = {
        ...context,
        ...history,
        pastComments,
        systemPrompt: buildPrompt(stylePrompt, {
            count: parseInt(settings.userCount) || 5,
            contract,
        }),
        jailbreak: settings.enableJailbreakBlock
            ? resolveSTMacro(String(settings.jailbreakText || '').trim())
            : '',
        jailbreakRole: settings.jailbreakRole,
    };
    return {
        ...assemblePrompt(parts),
        selectedHistoryMessages: history.earlier.length,
        pastCommentThreads: pastComments.length,
        loreIncluded: Boolean(context.lore),
        personaIncluded: Boolean(context.persona),
        characterIncluded: Boolean(context.character),
        jailbreakIncluded: Boolean(parts.jailbreak),
    };
}

/**
 * Call the generation API (connection profile or custom endpoint).
 */
let _testFakeApi = null;

async function callGenerationAPI(systemPrompt, userMessages, assistantPrefill, signal) {
    if (_testFakeApi) return _testFakeApi(systemPrompt, userMessages, assistantPrefill, signal);
    const settings = state.settings;

    if (settings.apiSource === 'profile') {
        return await callConnectionProfile(systemPrompt, userMessages, assistantPrefill, signal);
    }
    if (settings.apiSource === 'custom') {
        return await callCustomEndpoint(systemPrompt, userMessages, assistantPrefill, signal);
    }
    // Unreachable (core.js normalizes apiSource to 'profile' on load), but guard
    // against silent fallback to nothing.
    throw new Error(tr('No generation source selected. Choose Profile or Custom in DS Comments settings.', 'dscomments.error.noSource'));
}

/**
 * Generate via connection profile.
 */
async function callConnectionProfile(systemPrompt, userMessages, assistantPrefill, signal) {
    const { generateWithProfile } = await import('./connection.js');
    return await generateWithProfile(state.settings.profileId, systemPrompt, userMessages, assistantPrefill, signal);
}

/**
 * Generate via custom OpenAI-compatible endpoint.
 */
async function callCustomEndpoint(systemPrompt, userMessages, assistantPrefill, signal) {
    const { generateWithCustomEndpoint } = await import('./connection.js');
    const settings = state.settings;
    return await generateWithCustomEndpoint(
        systemPrompt, userMessages, assistantPrefill, signal,
        settings.customEndpoint, settings.customModel,
    );
}

async function buildCurrentFingerprintInput(settings, loreConfig, stylePrompt) {
    let profile = null;
    let profileResolved = false;
    if (settings.apiSource === 'profile' && settings.profileId) {
        const { getProfileDetails } = await import('./connection.js');
        profile = await getProfileDetails(settings.profileId);
        profileResolved = !!profile;
    }
    const input = buildGenerationFingerprintInput({ settings, loreConfig, stylePrompt, profile });
    setLastFpDiag(`apiSource=${settings.apiSource} profileResolved=${profileResolved} profileApi=${JSON.stringify(input.profileApi)} profileModel=${JSON.stringify(input.profileModel)} styleLen=${input.stylePrompt.length}`);
    return input;
}

// Fingerprint cache for the CHARACTER_MESSAGE_RENDERED pre-check.
// getCurrentGenerationFingerprint awaits loadStylePrompt() and (when
// apiSource === 'profile') getProfileDetails() on every call; the render
// handler fires on every AI message, and on rapid renders (streaming, swipe
// redraw) this duplicated async work — localforage + profile lookup — runs
// per message even when generation would not occur. The fingerprint is a
// pure function of (settings, loreConfig, stylePrompt, profile) plus, when
// includePastComments is on, the CONTENT of the cached past-comment threads
// (pastCommentsHash) and which anchor post they are gathered for. Those
// thread inputs only change across chat switches (CHAT_CHANGED bumps the
// epoch), lore-config changes (the lore picker's invalidate bumps it) and
// profile updates (CONNECTION_PROFILE_UPDATED) — EXCEPT mirror mutations:
// regenerating an older post rewrites its thread without any epoch bump,
// so the cache key also carries the feed-store mirror revision. Settings
// edits that do NOT bump the epoch (apiSource / promptTemplate / style /
// profileId / count / depth) are covered by `_fpSettingsKey` — a compact
// serialization of the fields that flow into buildGenerationFingerprintInput
// (see below). Cache key = (epoch, chatId, settings key, mirror revision,
// anchor). If a relevant input ever changes without any key component
// changing, the worst case is a stale cache-query returning a cache miss at
// the cached fp — generation still runs and builds the real fp.
let _fpCacheKey = null;   // `${epoch}:${chatId}:${settingsKey}:${mirrorRev}:${anchor}`
let _fpCacheValue = null; // { fp: string, diag: string }

/**
 * Shared tail of the generation-input build: past-comment thread hash, image
 * plan and key-aware media hash. BOTH the render-precheck fingerprint
 * (getCurrentGenerationFingerprint) and the generation path (generateFeed)
 * consume this one function, so the precheck fp and the stored fp can never
 * disagree — the invariant is structural, not by parallel edits.
 * @returns {Promise<{ input: object, imagePlan: object }>}
 */
async function buildGenerationInput({ settings, loreConfig, stylePrompt, anchorMsgId, anchorSwipeIdx, ctx, media }) {
    const input = await buildCurrentFingerprintInput(settings, loreConfig, stylePrompt);
    // Threads belong to a specific anchor: without one the fp is only used
    // for anchor-less probes, where thread content must not be baked in.
    const includeThreads = Boolean(settings.includePastComments) && !settings.noSaveMode
        && anchorMsgId !== undefined && anchorMsgId !== null;
    if (includeThreads) {
        // The stored fp must reflect the threads INCLUDED IN THIS PROMPT:
        // a changed/absent past-thread set is a different prompt, and the
        // cache entry written below must not hit for another thread set.
        input.includePastComments = true;
        input.pastCommentsDepth = Number.isFinite(parseInt(settings.pastCommentsDepth))
            ? Math.max(0, Math.min(10, parseInt(settings.pastCommentsDepth)))
            : null;
        input.pastCommentsHash = computePastCommentsHash(anchorMsgId);
    } else {
        input.includePastComments = false;
        input.pastCommentsHash = '';
    }
    // Post images: plan (sync, no fetching) rides the fingerprint so a
    // changed/removed attachment makes the cached feed soft-stale. The actual
    // download happens after the cache check — a cache hit must not pay for
    // image fetches. The plan is computed against the same profile data the
    // fp input carries (profileApi/profileModel), keeping the fp-time and
    // attach-time decisions identical.
    const anchorMsg = ctx?.chat?.[parseInt(anchorMsgId)];
    const imagePlan = planPostImages(anchorMsg, anchorSwipeIdx, settings, {
        api: input.profileApi,
        model: input.profileModel,
    });
    input.imagesHash = imagePlan.hash;
    input.mediaHash = computeMediaHash(settings, media);
    return { input, imagePlan };
}

/**
 * Content hash of the past-comment threads included for this anchor. Empty
 * when the feature is off or no cached threads exist — keeps the fp
 * identical to the pre-feature fp for unchanged prompts.
 */
function computePastCommentsHash(anchorMsgId) {
    const settings = state.settings;
    if (!settings.includePastComments || settings.noSaveMode) return '';
    const threads = collectPastCommentThreads(
        { msgId: anchorMsgId, swipeIdx: 0 },
        parseInt(settings.pastCommentsDepth) || 0,
    );
    if (!threads.length) return '';
    const canonical = JSON.stringify(threads.map(t => [
        t.msgId,
        t.swipeIdx,
        t.messages.map(m => [m?.username ?? '', m?.content ?? '', m?.replyTo ?? '', m?.replyQuote ?? '']),
    ]));
    return hashFingerprint(canonical);
}

export async function getCurrentGenerationFingerprint(ctx = getCtx(), anchorMsgId = undefined) {
    const settings = state.settings;
    const chatId = ctx?.chatId;
    const includeThreads = Boolean(settings.includePastComments) && !settings.noSaveMode;
    // Threads belong to a specific anchor: without one the fp is only used
    // for anchor-less probes, where thread content must not be baked in.
    const anchorKey = includeThreads ? String(anchorMsgId ?? '') : '';
    const cacheKey = `${state.generationEpoch}:${chatId}:${_fpSettingsKey(settings)}:${getMirrorRevision()}:${anchorKey}`;
    if (_fpCacheKey === cacheKey && _fpCacheValue) {
        pushRestoreLog('fingerprint', `cache hit diag=${_fpCacheValue.diag} fp=${_fpCacheValue.fp}`);
        return _fpCacheValue.fp;
    }
    const stylePrompt = await loadStylePrompt();
    const anchorMsg = anchorMsgId !== undefined && anchorMsgId !== null
        ? ctx?.chat?.[parseInt(anchorMsgId)]
        : null;
    const anchorSwipeIdx = typeof anchorMsg?.swipe_id === 'number' ? anchorMsg.swipe_id : 0;
    // Key-aware media features — the same resolution generateFeed uses, so
    // the precheck fingerprint and the stored one can never disagree.
    const media = await resolveMediaFeatures(settings);
    const { input } = await buildGenerationInput({
        settings,
        loreConfig: getChatLoreConfig(ctx),
        stylePrompt,
        anchorMsgId,
        anchorSwipeIdx,
        ctx,
        media,
    });
    const fp = buildGenerationFingerprint(input);
    const diag = getLastFpDiag();
    _fpCacheKey = cacheKey;
    _fpCacheValue = { fp, diag };
    pushRestoreLog('fingerprint', `${diag} fp=${fp} (computed, cached)`);
    return fp;
}

// Settings fields that do NOT flow into the generation fingerprint (UI
// gating, display, transport, sound, diagnostics). DENYLIST on purpose: any
// NEW settings field automatically participates in the cache key — an
// allowlist silently served a stale precheck fingerprint when a new
// fp-relevant field was added without extending the list. promptTemplates
// participates WITH its content: template text is part of the prompt, and an
// edited template must invalidate the key even when the name stays the same.
const FP_INERT_SETTINGS = new Set([
    'enabled', 'collapsed', 'autoUpdate', 'autoUpdateUserPosts',
    'stream', 'extraBody',
    'launcherMode', 'fontFamily', 'fontSize',
    'includeUser',
    'soundEnabled', 'soundVolume', 'soundId', 'soundFiles',
    'windowGeom', 'insecureHttpOrigins', 'debugMode',
]);

/**
 * Compact stringification of the fingerprint-relevant settings shape. Used
 * only as a cache-key suffix: when the user edits any fingerprint-relevant
 * setting without bumping the epoch, the key changes and the cache misses
 * (worst case of a wrong key is a recompute, never a stale fp).
 */
function _fpSettingsKey(s) {
    const parts = [];
    for (const key of Object.keys(s)) {
        if (FP_INERT_SETTINGS.has(key)) continue;
        const value = JSON.stringify(s[key]);
        parts.push(`${key}:${value ?? 'undefined'}`);
    }
    return parts.join('|');
}

/**
 * Resolve a stored feed source only when it still addresses a generatable chat
 * message and an existing swipe. A noSave pin can outlive message deletion,
 * hiding, or a start-screen session, so it must never become an unsafe explicit
 * generation target.
 */
function normalizeGenerationTarget(target, ctx) {
    if (!target || target.msgId === null || target.msgId === undefined) return null;
    const messageIdx = Number(target.msgId);
    const swipeIdx = Number(target.swipeIdx ?? 0);
    if (!Number.isInteger(messageIdx) || messageIdx < 0
        || !Number.isInteger(swipeIdx) || swipeIdx < 0) return null;
    const msg = ctx.chat?.[messageIdx];
    if (!isCommentaryGenerationEligible(msg)) return null;
    if (Array.isArray(msg.swipes) ? msg.swipes[swipeIdx] === undefined : swipeIdx !== 0) return null;
    return { msgId: String(messageIdx), swipeIdx };
}

/**
 * Resolve an implicit generation request. A forced noSave regeneration favors
 * the source of the visible pin; otherwise follow the current chat position,
 * then use the normal last-AI fallback.
 */
function resolveImplicitGenerationTarget(forceRegenerate, ctx) {
    if (state.settings.noSaveMode && forceRegenerate) {
        const pinned = normalizeGenerationTarget(getCurrentFeedSource(), ctx);
        if (pinned) return { ...pinned, source: 'pinnedFeed' };
    }
    const current = normalizeGenerationTarget({
        msgId: state.currentPostId,
        swipeIdx: state.currentSwipeIdx,
    }, ctx);
    if (current) return { ...current, source: 'currentPost' };
    const last = resolveLastCommentablePost();
    return last ? { ...last, source: 'lastAI' } : null;
}

/**
 * Main generation function.
 *
 * Macro order: buildPrompt() substitutes {{count}} (non-standard) BEFORE
 * ctx.substituteParams, then ST resolves {{random::}}, {{user}}, {{char}}.
 * No external user wrapper — blocks from buildChatHistory() are self-contained.
 *
 * @param {string|null} targetMsgId chat[] index as string; null = auto-detect
 * @param {number|null} targetSwipeIdx swipe_id; null = auto-detect
 * @param {boolean} forceRegenerate if true, ignore cache
 */
export async function generateFeed(targetMsgId, targetSwipeIdx, forceRegenerate = false) {
    const settings = state.settings;
    if (state.generationInProgress) {
        // One-slot coalescing queue: park the request (latest wins) instead of
        // dropping it. Without this, an AI reply rendering while a {{user}}-post
        // generation is in flight would get no auto-commentary at all. Drained
        // by the running generation's finally on normal completion; cleared on
        // CHAT_CHANGED so a stale request never fires into the new chat.
        state.queuedGeneration = {
            targetMsgId: targetMsgId !== null && targetMsgId !== undefined ? String(targetMsgId) : null,
            targetSwipeIdx,
            forceRegenerate: !!forceRegenerate,
        };
        trace(`generateFeed: busy, queued #${targetMsgId}[${targetSwipeIdx}]`);
        return;
    }

    // Resolve which post/swipe to generate for. Explicit event targets always
    // win. An explicit manual regeneration in noSave preserves the provenance
    // of the one visible pinned feed instead of following a later scroll pick.
    let resolvedMsgId, resolvedSwipeIdx, msgSource;
    if (targetMsgId !== null && targetMsgId !== undefined) {
        resolvedMsgId = String(targetMsgId);
        resolvedSwipeIdx = targetSwipeIdx !== null && targetSwipeIdx !== undefined ? parseInt(targetSwipeIdx) : 0;
        msgSource = 'explicit';
    } else {
        const target = resolveImplicitGenerationTarget(forceRegenerate, getCtx());
        if (!target) { warn('generateFeed: no AI post found'); return; }
        resolvedMsgId = target.msgId;
        resolvedSwipeIdx = target.swipeIdx;
        msgSource = target.source;
    }
    trace('generateFeed', {
        target: `#${resolvedMsgId}[${resolvedSwipeIdx}]`,
        source: msgSource,
        force: !!forceRegenerate,
        noSaveMode: !!settings.noSaveMode,
    });
    const generationStartedAt = performance.now();
    const wallStartedAt = Date.now();
    const phaseMs = {};
    let outcome = 'running';
    const markPhase = (name, startedAt) => { phaseMs[name] = Math.round(performance.now() - startedAt); };
    const recordStale = (reason) => {
        outcome = `stale-${reason}`;
        const durationMs = Math.round(performance.now() - generationStartedAt);
        recordEvent('warn', `event=generation_stale target=#${resolvedMsgId}[${resolvedSwipeIdx}] reason=${reason} durationMs=${durationMs}`);
    };
    recordEvent('log', `event=generation_start target=#${resolvedMsgId}[${resolvedSwipeIdx}] source=${msgSource} force=${!!forceRegenerate} noSave=${!!settings.noSaveMode}`);

    // Snapshot chat-scoped generation inputs before any asynchronous resolution.
    const ctx = getCtx();
    const loreConfig = getChatLoreConfig(ctx);
    const loreScanInput = buildLoreScanInput(ctx);

    state.generationTarget = {
        chatId: ctx?.chatId ?? null,
        msgId: resolvedMsgId,
        swipeIdx: resolvedSwipeIdx,
    };
    state.generationObservedTarget = null;
    recordEvent('log', `event=generation_target chat=${ctx?.chatId || 'none'} target=#${resolvedMsgId}[${resolvedSwipeIdx}]`);

    state.generationInProgress = true;
    // No long navLockUntil here: the scroll observer reads only
    // generationInProgress in handleBestVisible, and the epoch guard already
    // discards stale results on a mid-flight chat change, while a long
    // generator lock starves scroll-follow on mobile (every pick is dropped
    // until the lock expires). The post-gen settle buffer is set in the
    // finally block below.
    const generationOwner = Symbol('generation');
    const controller = new AbortController();
    state.generationOwner = generationOwner;
    state.abortController = controller;
    const signal = controller.signal;
    // Snapshot the epoch before any await. If the chat changes mid-flight, the
    // epoch bump makes isEpochCurrent() return false and we discard the result.
    const epoch = beginGenerationEpoch();

    // Pulse every launcher control (QR-bar button + floating FAB) during generation.
    const launcherEls = ['dsc_launcher', 'dsc_fab']
        .map(id => document.getElementById(id))
        .filter(Boolean);
    for (const el of launcherEls) el.classList.add('dsc_generating');
    setFeedText('');   // clear feed → empty-state renders blank (generating) instead of CTA
    setStatus(tr('Generation in progress', 'dscomments.status.generating'), { isAction: true, actionLabel: tr('Cancel', 'dscomments.action.cancel') });
    syncRegenVisual();   // ⟳ → spinner (Lucide)

    try {
        const phaseStartedAt = performance.now();
        // Abort can land between async phases whose APIs take no signal (the
        // style fetch, template/lore reads): without this check a cancel in
        // such a phase is fiction — the request still goes out.
        signal?.throwIfAborted();
        // Media features resolved ONCE (key-aware) — the contract text, the
        // mediaHash and the post-parse resolve phase all consume this snapshot,
        // so they can never disagree about whether GIFs/stickers are in play.
        const media = await resolveMediaFeatures(settings);
        // Reaction emotes: the manifest must exist BEFORE the prompt is built —
        // the contract teaches the live code list. The cache makes every later
        // touch (init warmup) a no-op; a dead CDN degrades to text reactions.
        if (media.emotes) {
            try {
                await refreshEmoteManifest(signal);
            } catch (e) {
                if (e?.name === 'AbortError') throw e;
                warn('refreshEmoteManifest failed — reactions stay text-only:', e);
            }
        }
        const stylePrompt = await loadStylePrompt();
        markPhase('style', phaseStartedAt);
        // Diagnostics only — a wall-clock gap here means the host slept mid-phase
        // (timers freeze with it), explaining an absurd styleMs in the dump.
        if (sleptSince(wallStartedAt, generationStartedAt)) {
            recordEvent('warn', `event=host_slept target=#${resolvedMsgId}[${resolvedSwipeIdx}] phaseMs=${phaseMs.style || 0}`);
        }
        if (!isEpochCurrent(epoch)) {
            trace('generateFeed: discarding stale result (epoch changed during style load)');
            recordStale('style-load');
            return;
        }
        if (!stylePrompt) throw new Error(tr('Prompt template could not be loaded', 'dscomments.error.noTemplate'));

        const fingerprintStartedAt = performance.now();
        signal?.throwIfAborted();
        // Shared fp-input tail with the render precheck (see buildGenerationInput):
        // one function guarantees the precheck fp and this stored fp agree.
        const { input: generationInput, imagePlan } = await buildGenerationInput({
            settings,
            loreConfig,
            stylePrompt,
            anchorMsgId: resolvedMsgId,
            anchorSwipeIdx: resolvedSwipeIdx,
            ctx,
            media,
        });
        // Images present but not attached: one diagnostics line explains why
        // (the 'off' default is deliberate and stays silent — the confusing
        // cases are auto/always silently not attaching).
        if (imagePlan.images.length && !imagePlan.attach && settings.includeImages !== 'off') {
            recordEvent('log', `event=images_plan images=${imagePlan.images.length} attach=0 reason=${imagePlan.reason || 'unknown'}`);
        }
        markPhase('fingerprint', fingerprintStartedAt);
        if (!isEpochCurrent(epoch)) {
            trace('generateFeed: discarding stale result (epoch changed during fingerprint input resolution)');
            recordStale('fingerprint');
            return;
        }
        const generationFp = buildGenerationFingerprint(generationInput);

        // noSaveMode / cache. Style must be loaded first because its text is part
        // of the generation fingerprint.
        if (!settings.noSaveMode && !forceRegenerate) {
            const cached = getCachedPost(resolvedMsgId, resolvedSwipeIdx, generationFp);
            if (cached) {
                if (!isEpochCurrent(epoch)) {
                    trace('generateFeed: discarding stale cache (epoch changed before render)');
                    recordStale('cache-render');
                    return;
                }
                setFeedText(cached);
                setCurrentPost(resolvedMsgId, resolvedSwipeIdx);
                outcome = 'cache-hit';
                return;
            }
        }

        // Per-chat master toggle: when lore is disabled, no resolution runs at
        // all (neither ST activation nor manual loading) and no block is added.
        let lore = { text: '', entries: [], missing: [] };
        const loreStartedAt = performance.now();
        signal?.throwIfAborted();
        const loreScope = loreConfig.autoScope ?? LORE_SCOPE.ALL;
        if (loreConfig.enabled) {
            try {
                lore = loreConfig.mode === LORE_MODE.MANUAL
                    ? await resolveManualLore(ctx, loreConfig.selectedEntries)
                    : await collectAutomaticLore(ctx, {
                          ...loreScanInput,
                          anchorMsgId: resolvedMsgId,
                          anchorSwipeIdx: resolvedSwipeIdx,
                          scope: loreScope,
                      });
            } catch (e) {
                warn('Lorebook resolution error:', e);
                recordEvent('warn', `event=lore_resolution result=error mode=${loreConfig.mode} scope=${loreScope} target=#${resolvedMsgId}[${resolvedSwipeIdx}] error=${e?.message || e}`);
            }
        }
        markPhase('lore', loreStartedAt);
        trace('Lorebook context attached', {
            enabled: loreConfig.enabled,
            mode: loreConfig.mode,
            scope: loreScope,
            attached: Boolean(lore.text),
            entries: lore.entries,
            missing: lore.missing,
        });
        if (loreConfig.enabled && loreConfig.mode === LORE_MODE.AUTOMATIC) {
            // Scope diagnostics: in attached mode a cache miss means the lore
            // block is legitimately empty (anchor mismatch), so the dump must
            // show why instead of looking like a resolution failure.
            const cacheMatched = Boolean(state.lastActivatedWorldInfo
                && state.lastActivatedWorldInfo.chatId === ctx?.chatId
                && state.lastActivatedWorldInfo.msgId !== null
                && String(state.lastActivatedWorldInfo.msgId) === String(resolvedMsgId)
                && state.lastActivatedWorldInfo.swipeIdx === resolvedSwipeIdx);
            recordEvent('log', `event=lore_resolution result=${lore.text ? 'attached' : 'empty'} mode=automatic scope=${loreScope} cache=${cacheMatched ? 'hit' : 'miss'} entries=${lore.entries.length} target=#${resolvedMsgId}[${resolvedSwipeIdx}]`);
        }

        const promptStartedAt = performance.now();
        signal?.throwIfAborted();
        const assembled = assembleCompletePrompt({
            ctx,
            stylePrompt,
            lore,
            anchorMsgId: resolvedMsgId,
            anchorSwipeIdx: resolvedSwipeIdx,
            media,
        });
        markPhase('prompt', promptStartedAt);
        if (!isEpochCurrent(epoch)) {
            trace('generateFeed: discarding stale result (epoch changed during context assembly)');
            recordStale('prompt');
            return;
        }
        const { systemPrompt, userMessages, assistantPrefill } = assembled;
        const jailbreakBlock = assembled.jailbreakIncluded;
        // Identity of the swipe slot this prompt was built for (same tick as
        // the anchor read above). Checked again before the store.
        const anchorSlotKey = slotKeyOf(ctx?.chat?.[parseInt(resolvedMsgId, 10)], resolvedSwipeIdx);

        // Attach the anchor post's images as one trailing user message. The
        // fetch happens HERE — after the cache check above — so a cache hit
        // costs no downloads. Failures skip individual images; a post whose
        // images all failed generates text-only (never aborts the run).
        let finalUserMessages = userMessages;
        let imagesAttached = 0;
        if (imagePlan.attach && imagePlan.images.length) {
            const imagesStartedAt = performance.now();
            const imageParts = await loadImageParts(imagePlan.images, signal);
            markPhase('images', imagesStartedAt);
            if (!isEpochCurrent(epoch)) {
                trace('generateFeed: discarding stale result (epoch changed during image load)');
                recordStale('images');
                return;
            }
            imagesAttached = imageParts.length;
            if (imageParts.length) {
                finalUserMessages = [...userMessages, [
                    { type: 'text', text: `[The current chapter includes ${imageParts.length} attached image(s). The commenters can see them and react to what is shown in them, not only to the text.]` },
                    ...imageParts,
                ]];
            }
            recordEvent('log', `event=generation_images target=#${resolvedMsgId}[${resolvedSwipeIdx}] attached=${imageParts.length}/${imagePlan.images.length}`);
        }

        // Prompt assembly summary (block sizes only, no content).
        trace('generateFeed: prompt built', {
            anchor: `#${resolvedMsgId}[${resolvedSwipeIdx}]`,
            historyMessages: assembled.selectedHistoryMessages,
            pastCommentThreads: assembled.pastCommentThreads,
            loreIncluded: assembled.loreIncluded,
            personaIncluded: assembled.personaIncluded,
            characterIncluded: assembled.characterIncluded,
            systemChars: systemPrompt.length,
            userChars: finalUserMessages.reduce((total, message) => total + (typeof message === 'string' ? message.length : message.reduce((t, p) => t + String(p?.text ?? '').length, 0)), 0),
            imagesAttached,
            prefillChars: assistantPrefill.length,
            jailbreak: !!jailbreakBlock,
            apiSource: settings.apiSource,
        });

        const apiStartedAt = performance.now();
        let rawText;
        try {
            rawText = await callGenerationAPI(systemPrompt, finalUserMessages, assistantPrefill, signal);
        } catch (cause) {
            const apiDurationMs = Math.round(performance.now() - apiStartedAt);
            phaseMs.api = apiDurationMs;
            recordEvent('error', `event=generation_api target=#${resolvedMsgId}[${resolvedSwipeIdx}] result=error durationMs=${apiDurationMs} name=${cause?.name || 'Error'} error=${cause?.message || cause}`);
            throw cause;
        }
        const apiDurationMs = Math.round(performance.now() - apiStartedAt);
        phaseMs.api = apiDurationMs;
        recordEvent('log', `event=generation_api target=#${resolvedMsgId}[${resolvedSwipeIdx}] result=success durationMs=${apiDurationMs} responseChars=${String(rawText || '').length}`);

        // Epoch check after the await: the chat may have changed while we generated.
        if (!isEpochCurrent(epoch)) {
            trace('generateFeed: discarding stale result (epoch changed mid-flight)');
            recordStale('api');
            return;
        }

        if (!rawText) throw new Error(tr('The model returned an empty response', 'dscomments.error.emptyResponse'));

        trace('parseCommentary: raw response length', rawText.length);

        const parseStartedAt = performance.now();
        const messages = parseCommentary(rawText);
        markPhase('parse', parseStartedAt);
        if (!messages) {
            recordEvent('warn', `event=generation_parse target=#${resolvedMsgId}[${resolvedSwipeIdx}] result=error responseChars=${rawText.length}`);
            throw new Error(tr('Could not parse the commentary.', 'dscomments.error.parse'));
        }
        recordEvent('log', `event=generation_parse target=#${resolvedMsgId}[${resolvedSwipeIdx}] result=success messages=${messages.length} responseChars=${rawText.length}`);

        // Resolve model media requests (gif/sticker queries, meme recipes) to
        // allow-listed URLs. Runs AFTER the parse, BEFORE the render/store —
        // storeFeed persists the mutated message array. Abort propagates (the
        // catch below shows 'cancelled'); any other failure leaves the feed
        // text-only, which is why the epoch check below still applies.
        // resolveCommentMedia writes its own `event=media_resolve` diagnostics
        // line (attached/skip/fail/miss counters).
        const mediaStartedAt = performance.now();
        try {
            if (media.gif || media.sticker || media.meme) {
                await resolveCommentMedia(messages, {
                    provider: media.provider,
                    giphyKey: await getGiphyKey(),
                    rating: settings.mediaRating,
                    stickersEnabled: media.sticker,
                    memeEnabled: media.meme,
                    gifMax: settings.gifMax,
                    stickerMax: settings.stickerMax,
                    memeMax: settings.memeMax,
                    signal,
                });
            }
        } catch (e) {
            if (e?.name === 'AbortError') throw e;
            warn('resolveCommentMedia failed — feed stays text-only:', e);
        }
        markPhase('media', mediaStartedAt);
        if (!isEpochCurrent(epoch)) {
            trace('generateFeed: discarding stale result (epoch changed during media resolution)');
            recordStale('media');
            return;
        }

        const html = renderMessages(messages);

        // Re-check right before the irreversible writes — the chat could have changed
        // during parse/render too.
        if (!isEpochCurrent(epoch)) {
            trace('generateFeed: discarding stale result (epoch changed before store)');
            recordStale('store');
            return;
        }

        // Regenerate deletes the message and writes a NEW one on this index
        // while the request is in flight. The reply is about text that no
        // longer exists; stored, it would be stamped as commentary on the new
        // slot and the queued run for the new text would cache-hit on it.
        // An edit keeps the slot, so an edited post still keeps its comments
        // until an explicit regeneration.
        if (!settings.noSaveMode
            && slotKeyOf(ctx?.chat?.[parseInt(resolvedMsgId, 10)], resolvedSwipeIdx) !== anchorSlotKey) {
            trace('generateFeed: discarding result (anchor slot replaced mid-flight)');
            recordStale('anchor');
            return;
        }

        setFeedText(html);
        storeFeed(html, resolvedMsgId, resolvedSwipeIdx, generationFp, messages);
        outcome = 'stored-and-rendered';
        recordEvent('log', `event=generation_store target=#${resolvedMsgId}[${resolvedSwipeIdx}] result=success htmlChars=${html.length}`);
        setCurrentPost(resolvedMsgId, resolvedSwipeIdx);
        playNotificationSound();
    } catch (e) {
        // Chat changed during generation: CHAT_CHANGED bumped the epoch and
        // already restored the new chat's feed. Discard this stale result
        // instead of overwriting the restore with a cancelled/error overlay.
        if (!isEpochCurrent(epoch)) {
            trace('generateFeed: discarding stale error (epoch changed)', e?.name);
            recordStale('error');
            return;
        }
        if (e.name === 'AbortError') {
            outcome = 'cancelled';
            recordEvent('warn', `generateFeed aborted #${resolvedMsgId}[${resolvedSwipeIdx}]`);
            // noSaveMode: restore pinned feed so the panel isn't empty; saveMode: overlay.
            if (settings.noSaveMode) {
                showCurrentFeed();
            } else {
                setFeedText(`<div class="dsc_status dsc_cancelled"><i class="fa-solid fa-circle-stop"></i> ${tr('Generation cancelled', 'dscomments.status.cancelled')}</div>`);
            }
            return;
        }
        outcome = 'error';
        error('generateFeed error:', e);
        recordEvent('error', `generateFeed error #${resolvedMsgId}[${resolvedSwipeIdx}]: ${e?.message || e}`);
        setFeedText(`<div class="dsc_status dsc_error"><i class="fa-solid fa-circle-exclamation"></i> ${escapeHtml(tr('Error: {msg}', 'dscomments.status.error').replace('{msg}', e.message))}</div>`);
    } finally {
        const ownsGeneration = state.generationOwner === generationOwner;
        const observed = ownsGeneration ? state.generationObservedTarget : null;
        const viewChanged = Boolean(observed)
            && (observed.msgId !== resolvedMsgId || observed.swipeIdx !== resolvedSwipeIdx);
        const durationMs = Math.round(performance.now() - generationStartedAt);
        const finish = {
            target: { chatId: ctx?.chatId ?? null, msgId: resolvedMsgId, swipeIdx: resolvedSwipeIdx },
            observedTarget: observed ? { ...observed } : null,
            outcome,
            ownerCurrent: ownsGeneration,
            viewChanged,
            durationMs,
            phaseMs: { ...phaseMs },
        };
        recordEvent(
            'log',
            `event=generation_finish target=#${resolvedMsgId}[${resolvedSwipeIdx}] outcome=${outcome} durationMs=${durationMs} ownerCurrent=${ownsGeneration} viewChanged=${viewChanged} observed=${observed ? `#${observed.msgId}[${observed.swipeIdx}]` : 'none'} phases=${JSON.stringify(phaseMs)}`
        );
        // State resets only when we still own the generation - a newer gen that
        // started after a chat change must not have its flags cleared.
        if (state.generationOwner === generationOwner) {
            state.lastGenerationDiagnostics = finish;
            state.generationInProgress = false;
            state.abortController = null;
            state.generationOwner = null;
            state.generationTarget = null;
            state.generationObservedTarget = null;
            // Short one-frame settle buffer so the post-gen observer pick does
            // not clobber the feed we just wrote. A long start-lock here is
            // the primary cause of observer starvation on mobile; this single
            // short settle lets scroll-follow resume immediately after
            // generation.
            // Math.max: don't lower a higher lock set by the restore path
            // (index.js) — same discipline, so a finally during a restore
            // window doesn't shorten it.
            state.navLockUntil = Math.max(state.navLockUntil, Date.now() + 250);
            // Drain the one-slot queue on normal completion (owner still ours).
            // The follow-up call sets a new generationOwner synchronously, so
            // the UI-cleanup branch below sees a live owner and leaves the
            // spinner/status running for the queued generation.
            const queued = state.queuedGeneration;
            state.queuedGeneration = null;
            if (queued) {
                recordEvent('log', `event=generation_queue action=drain target=#${queued.targetMsgId}[${queued.targetSwipeIdx}]`);
                generateFeed(queued.targetMsgId, queued.targetSwipeIdx, queued.forceRegenerate)
                    .catch(e => warn('queued generateFeed error:', e));
            }
        }
        // UI cleanup (launcher spinner, status overlay, regen visual) must run
        // both on normal completion (owner matched -> nulled above) and on a
        // chat-change abort (owner already null - no newer gen owns the UI).
        // Skip only when a different generation has taken ownership.
        if (state.generationOwner === null) {
            for (const el of launcherEls) el.classList.remove('dsc_generating');
            setStatus('');
            syncRegenVisual();
            // A discarded reply left the 'generating' placeholder in the
            // panel; now that the flag is down the same call renders the
            // empty state with the Generate button.
            if (outcome === 'stale-anchor') setFeedText('');
        }
    }
}

// Test-only entry: injects a fake API so epoch-guard tests control completion.
// NODE_TEST guard keeps this invisible in the ST browser host.
export const _testGenerateFeed = typeof process !== 'undefined' && process?.env?.NODE_TEST === '1'
    ? async (targetMsgId, targetSwipeIdx, forceRegenerate, fakeApi) => {
        // Monkey-patch callGenerationAPI for this one call via a closure flag.
        _testFakeApi = fakeApi;
        try {
            return await generateFeed(targetMsgId, targetSwipeIdx, forceRegenerate);
        } finally {
            _testFakeApi = null;
        }
    }
    : undefined;

// Test-only: expose the sleep detector (NODE_TEST guard, same as above).
export const _testSleptSince = typeof process !== 'undefined' && process?.env?.NODE_TEST === '1'
    ? sleptSince
    : undefined;

// Test-only: simulate the generation `finally` cleanup tail without running an
// actual LLM call. Lets lock-duration tests assert that generation completion
// trims navLockUntil to a short settle window (<1s) instead of leaving a long
// suppression that starves the scroll observer. NODE_TEST guard keeps this
// invisible in the ST browser host.
export const _testReleaseGenerationCleanup = typeof process !== 'undefined' && process?.env?.NODE_TEST === '1'
    ? (opts = {}) => {
        state.generationInProgress = false;
        state.abortController = null;
        state.generationOwner = null;
        state.queuedGeneration = null;
        state.generationTarget = null;
        state.generationObservedTarget = null;
        // Matches the 250ms settle buffer set in generateFeed's `finally` block.
        state.navLockUntil = Date.now() + (opts.settleMs ?? 250);
    }
    : undefined;
