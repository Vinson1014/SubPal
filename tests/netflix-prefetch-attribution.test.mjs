import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

const pageScriptSource = await readFile(new URL('../netflix-page-script.js', import.meta.url), 'utf8');
const TTML_ACQUISITION_CAPTURED_EVENT = 'subpal-ttml-acquisition-captured';

function createTTML(language, text, uuid = 'fixture-uuid') {
  return `<tt xmlns="http://www.w3.org/ns/ttml" xmlns:nttm="urn:netflix:ttml" xml:lang="${language}">` +
    `<head><metadata><nttm:ttm nttm:uuid="${uuid}"/></metadata></head>` +
    `<body><p begin="0s">${text}</p></body></tt>`;
}

function createPageHarness({ routeVideoId = '81262746', playerMovieId = routeVideoId, nextViewableId = '81262748' } = {}) {
  const listeners = new Map();
  const responses = [];
  let now = 1_000_000;
  let body = createTTML('zh-Hant', 'fixture');
  const state = {
    routeVideoId,
    playerMovieId,
    sessionId: `watch-${routeVideoId}`,
    nextViewableId,
    throwInternal: false,
    sessionHint: true
  };
  const location = {
    get href() { return state.routeVideoId ?
      `https://www.netflix.com/watch/${state.routeVideoId}` : 'https://www.netflix.com/title/81262746'; },
    origin: 'https://www.netflix.com'
  };
  const history = {
    pushState(_state, _title, url) { if (url) state.routeVideoId = url.match(/\/watch\/(\d+)/)?.[1] || null; },
    replaceState(_state, _title, url) { if (url) state.routeVideoId = url.match(/\/watch\/(\d+)/)?.[1] || null; }
  };
  class TestXHR {
    status = 200;
    responseType = '';
    listeners = new Map();
    open() {}
    addEventListener(type, listener) { this.listeners.set(type, listener); }
    getResponseHeader(name) { return name === 'content-type' ? 'application/xml' : null; }
    send() { this.responseText = body; this.listeners.get('load')?.(); }
  }
  const window = {
    location,
    history,
    fetch: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'application/xml' },
      clone() { return this; },
      text: async () => body
    }),
    addEventListener(type, listener) {
      const registered = listeners.get(type) ?? new Set();
      registered.add(listener);
      listeners.set(type, registered);
    },
    removeEventListener(type, listener) { listeners.get(type)?.delete(listener); },
    dispatchEvent(event) {
      for (const listener of [...(listeners.get(event.type) ?? [])]) listener(event);
      return true;
    },
    postMessage(message) { responses.push(message); }
  };
  const player = {
    getMovieId: () => state.playerMovieId,
    getCurrentTime: () => 10,
    getDuration: () => 100,
    getTimedTextTrack: () => ({
      bcp47: 'zh-Hant',
      displayName: '繁體中文',
      trackId: 'T:2:0;1;zh-Hant;0;0;0;0;',
      trackType: 'PRIMARY',
      rawTrackType: 'SUBTITLES'
    }),
    getInternalPlayer: () => {
      if (state.throwInternal) throw new Error('internal player unavailable');
      return {
        playback: {
          playbackViewablesDataByMovieId: viewables,
          nextViewableInfoToPrepare: { viewableId: state.nextViewableId },
          viewableStateManager: { nextViewableInfoToPrepare: { viewableId: state.nextViewableId } }
        }
      };
    }
  };
  const viewables = new Map();
  const api = {
    getOpenPlaybackSessions: () => [{ sessionId: state.sessionId, videoId: state.playerMovieId }],
    getVideoIdBySessionId: () => state.playerMovieId,
    getSessionDataBySessionId: () => state.sessionHint ? ({ nextVideoIdentity: { viewableId: state.nextViewableId } }) : null,
    videoPlayer: { getVideoPlayerBySessionId: () => player }
  };
  window.netflix = { appContext: { state: { playerApp: { getAPI: () => api } } } };
  const context = vm.createContext({
    window,
    location,
    history,
    document: { addEventListener() {}, removeEventListener() {} },
    XMLHttpRequest: TestXHR,
    CustomEvent: class CustomEvent {
      constructor(type, options = {}) { this.type = type; this.detail = options.detail; }
    },
    Request,
    TextDecoder,
    URL,
    URLSearchParams,
    Promise,
    Math,
    JSON,
    Error,
    console: { log() {}, error() {} },
    setTimeout: () => 0,
    clearTimeout() {},
    Date: class HarnessDate extends Date { static now() { return now; } }
  });
  vm.runInContext(pageScriptSource, context, { filename: 'netflix-page-script.js' });

  async function settle() {
    for (let turn = 0; turn < 16; turn += 1) await Promise.resolve();
  }

  return {
    state,
    window,
    addTrack(viewableId, url, { code = 'zh-Hant', trackId = `${code}-track`, ...flags } = {}) {
      const tracks = viewables.get(Number(viewableId))?.tracks.audioTrack.timedTextTrackList ?? [];
      tracks.push({ bcp47: code, trackId, urls: [{ url }], isForcedNarrative: false, ...flags });
      viewables.set(Number(viewableId), {
        movieId: Number(viewableId),
        tracks: { audioTrack: { timedTextTrackList: tracks } }
      });
    },
    advance(milliseconds) { now += milliseconds; },
    async captureManifest(viewableId, reqName = 'postplay/licensedManifest') {
      const xhr = new TestXHR();
      xhr.open('GET', `https://www.netflix.com/api/shakti/licensedmanifest?mainContentViewableId=${viewableId}` +
        `&reqName=${encodeURIComponent(reqName)}`);
      xhr.send();
      await settle();
    },
    async captureTtml(input, language = 'zh-Hant', text = 'fixture', uuid = 'fixture-uuid') {
      body = createTTML(language, text, uuid);
      await window.fetch(input);
      await settle();
    },
    navigate(url) {
      window.history.replaceState(null, '', url);
    },
    async rawPool() {
      const requestId = `typed-${responses.length}`;
      window.dispatchEvent({
        type: 'message',
        source: window,
        origin: location.origin,
        data: {
          source: 'subpal-content-script',
          target: 'subpal-page-script',
          envelope: {
            protocolVersion: 1,
            requestId,
            kind: 'ttml-acquisition-query',
            payload: { variant: 'raw-pool', payload: {} }
          }
        }
      });
      await settle();
      return responses.at(-1).response;
    },
    snapshot() { return window.subpalPageScript.getDebugSnapshot(); }
  };
}

const ttmlUrl = (token) => `https://oca.nflxvideo.net/?o=1&v=191&e=entry&t=${token}`;

test('Given postplay manifest names the player next viewable When its TTML arrives during episode A Then it is attributed to B while request-time evidence stays A', async () => {
  const page = createPageHarness();
  const captured = [];
  page.window.addEventListener(TTML_ACQUISITION_CAPTURED_EVENT, event => captured.push(event.detail.evidence));

  await page.captureManifest('81262748');
  page.addTrack('81262748', ttmlUrl('token-a'));
  await page.captureTtml(ttmlUrl('token-a'), 'zh-Hant', 'B primary', 'uuid-b');

  assert.equal(captured.length, 1);
  const evidence = captured[0];
  assert.match(evidence.cacheKey, /^zh-Hant_81262746_/);
  assert.equal(evidence.requestInfo.activePlayerVideoIdAtRequest, '81262746');
  assert.equal(evidence.requestInfo.attributedViewableId, '81262748');
  assert.equal(evidence.requestInfo.attributionSource, 'manifest-prefetch');
  assert.equal(evidence.requestInfo.attributionEvidence, 'track-directory-url');

  const snapshot = page.snapshot();
  assert.equal(snapshot.prefetch.candidate.viewableId, '81262748');
  assert.equal(snapshot.prefetch.stats.candidateCreatedCount, 1);
  assert.equal(snapshot.prefetch.stats.attributedTtmlCount, 1);
});

test('Given route already moved to B while the player still reports A When the in-flight prefetch TTML arrives Then it is still attributed to B', async () => {
  const page = createPageHarness();
  const captured = [];
  page.window.addEventListener(TTML_ACQUISITION_CAPTURED_EVENT, event => captured.push(event.detail.evidence));

  await page.captureManifest('81262748');
  // 模擬自動接續：route 已變 B，但 player 尚未確認，request-time snapshot 仍是 A。
  page.navigate('/watch/81262748');
  page.state.playerMovieId = '81262746';
  page.addTrack('81262748', ttmlUrl('token-in-flight'));
  await page.captureTtml(ttmlUrl('token-in-flight'), 'zh-Hant', 'B primary', 'uuid-in-flight');

  assert.equal(captured.length, 1);
  assert.equal(captured[0].requestInfo.activePlayerVideoIdAtRequest, '81262746');
  assert.equal(captured[0].requestInfo.pageUrlVideoIdAtRequest, '81262748');
  assert.equal(captured[0].requestInfo.attributedViewableId, '81262748');
});

test('Given a title page manifest and TTML When intercepted Then no playback prefetch candidate or attribution is created', async () => {
  const page = createPageHarness({ routeVideoId: '81262746' });
  const captured = [];
  page.window.addEventListener(TTML_ACQUISITION_CAPTURED_EVENT, event => captured.push(event.detail.evidence));

  page.navigate('/title/81262746');
  await page.captureManifest('81262748');
  await page.captureTtml(ttmlUrl('token-title'), 'zh-Hant', 'billboard', 'uuid-title');

  const snapshot = page.snapshot();
  assert.equal(snapshot.prefetch.candidate, null);
  assert.equal(snapshot.prefetch.stats.titlePageCandidateRejectedCount, 1);
  assert.equal(snapshot.prefetch.stats.attributedTtmlCount, 0);
  for (const evidence of captured) {
    assert.equal(evidence.requestInfo.attributedViewableId, undefined);
  }
});

test('Given manifest viewable is not the player next viewable When TTML arrives Then it is not attributed', async () => {
  const page = createPageHarness({ nextViewableId: '81262750' });
  await page.captureManifest('81262748');
  await page.captureTtml(ttmlUrl('token-wrong-next'), 'zh-Hant', 'not next', 'uuid-wrong-next');

  const snapshot = page.snapshot();
  assert.equal(snapshot.prefetch.candidate, null);
  assert.equal(snapshot.prefetch.stats.candidateRejectedCount, 1);
  assert.equal(snapshot.prefetch.stats.attributedTtmlCount, 0);
});

test('Given internal next-viewable APIs throw When manifest arrives Then no candidate is created and the capture path keeps working', async () => {
  const page = createPageHarness({ nextViewableId: '81262748' });
  page.state.throwInternal = true;
  const captured = [];
  page.window.addEventListener(TTML_ACQUISITION_CAPTURED_EVENT, event => captured.push(event.detail.evidence));

  await page.captureManifest('81262748');
  await page.captureTtml(ttmlUrl('token-no-internal'), 'zh-Hant', 'primary', 'uuid-no-internal');

  const snapshot = page.snapshot();
  assert.equal(snapshot.prefetch.candidate, null);
  assert.equal(snapshot.prefetch.stats.nextViewableUnavailableCount, 1);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].requestInfo.attributedViewableId, undefined);
});

test('An expired candidate cannot verify a later request', async () => {
  const page = createPageHarness();
  await page.captureManifest('81262748');
  page.advance(120_001);
  page.addTrack('81262748', ttmlUrl('token-late'));
  await page.captureTtml(ttmlUrl('token-late'), 'zh-Hant', 'late', 'uuid-late');

  assert.equal(page.snapshot().prefetch.stats.attributedTtmlCount, 0);
  assert.equal(page.snapshot().prefetch.candidate.viewableId, '81262748');
  assert.equal(page.snapshot().prefetch.active, false);
});

test('Given the same TTML content is fetched with different t tokens Then the pool keeps one content entry while preserving all capture events', async () => {
  const page = createPageHarness();
  const keys = [];
  page.window.addEventListener(TTML_ACQUISITION_CAPTURED_EVENT, event => keys.push(event.detail.evidence.cacheKey));

  await page.captureTtml(ttmlUrl('token-one'), 'zh-Hant', 'same content', 'uuid-same');
  await page.captureTtml(ttmlUrl('token-two'), 'zh-Hant', 'same content', 'uuid-same');

  const pool = await page.rawPool();
  assert.equal(Object.keys(pool.value.entries).length, 1);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  assert.equal(page.snapshot().prefetch.stats.contentDedupedCount, 1);
});

test('Given the same content identity appears under different languages Then content dedupe keeps both language entries', async () => {
  const page = createPageHarness();
  await page.captureTtml(ttmlUrl('token-zh'), 'zh-Hant', 'same body', 'uuid-cross-language');
  await page.captureTtml(ttmlUrl('token-en'), 'en', 'same body', 'uuid-cross-language');

  const pool = await page.rawPool();
  assert.equal(Object.keys(pool.value.entries).length, 2);
  assert.equal(page.snapshot().prefetch.stats.contentDedupedCount, 0);
});

test('Given episode B is playing and its manifest prefetches C When C TTML arrives Then attribution is C rather than B', async () => {
  const page = createPageHarness({ routeVideoId: '81262748', playerMovieId: '81262748', nextViewableId: '81262750' });
  const captured = [];
  page.window.addEventListener(TTML_ACQUISITION_CAPTURED_EVENT, event => captured.push(event.detail.evidence));

  await page.captureManifest('81262750');
  page.addTrack('81262750', ttmlUrl('token-c'));
  await page.captureTtml(ttmlUrl('token-c'), 'zh-Hant', 'C primary', 'uuid-c');

  assert.equal(captured.length, 1);
  assert.equal(captured[0].requestInfo.activePlayerVideoIdAtRequest, '81262748');
  assert.equal(captured[0].requestInfo.attributedViewableId, '81262750');
  assert.equal(captured[0].requestInfo.attributionSource, 'manifest-prefetch');
});

test('Given session nextVideoIdentity is unavailable When the viewable state manager exposes next viewable Then the candidate is still validated', async () => {
  const page = createPageHarness({ nextViewableId: '81262748' });
  page.state.sessionHint = false;
  await page.captureManifest('81262748');

  assert.equal(page.snapshot().prefetch.candidate.viewableId, '81262748');
  assert.equal(page.snapshot().prefetch.stats.candidateCreatedCount, 1);
});

test('Given a prefetch candidate for B When the route returns from B to A Then the stale candidate is cleared and later TTML is not attributed', async () => {
  const page = createPageHarness();
  const captured = [];
  page.window.addEventListener(TTML_ACQUISITION_CAPTURED_EVENT, event => captured.push(event.detail.evidence));

  await page.captureManifest('81262748');
  page.navigate('/watch/81262748');
  page.state.playerMovieId = '81262748';
  page.navigate('/watch/81262746');
  page.state.playerMovieId = '81262746';
  await page.captureTtml(ttmlUrl('token-back'), 'zh-Hant', 'A primary again', 'uuid-back');

  assert.equal(page.snapshot().prefetch.candidate, null);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].requestInfo.attributedViewableId, undefined);
});

test('Given a prefetch candidate for B When a postplay manifest for the current viewable arrives Then the candidate is preserved', async () => {
  const page = createPageHarness();
  await page.captureManifest('81262748');
  assert.equal(page.snapshot().prefetch.candidate.viewableId, '81262748');

  await page.captureManifest('81262746');
  assert.equal(page.snapshot().prefetch.candidate.viewableId, '81262748');
});

test('Interleaved source refetch and next prefetch keep distinct owners when the next track becomes available late', async () => {
  const page = createPageHarness();
  const captured = [];
  page.window.addEventListener(TTML_ACQUISITION_CAPTURED_EVENT, event => captured.push(event.detail.evidence));

  await page.captureManifest('81262748');
  page.addTrack('81262746', ttmlUrl('source-refetch'));
  await page.captureTtml(ttmlUrl('next-prefetch'), 'zh-Hant', 'next', 'uuid-next');
  await page.captureTtml(ttmlUrl('source-refetch'), 'zh-Hant', 'source', 'uuid-source');
  assert.equal(captured[0].requestInfo.prefetchPending, true);
  assert.equal(captured[0].requestInfo.attributedViewableId, undefined);
  assert.equal(captured[1].requestInfo.prefetchPending, false);
  assert.equal(captured[1].requestInfo.attributedViewableId, undefined);

  // Netflix may retry the manifest before publishing the new episode's track list.
  await page.captureManifest('81262748');
  assert.equal(page.snapshot().prefetch.stats.candidateCreatedCount, 1);
  page.navigate('/watch/81262748');
  page.state.playerMovieId = '81262748';
  page.addTrack('81262748', ttmlUrl('next-prefetch'), { trackId: 'next-track' });
  const { entries } = (await page.rawPool()).value;
  const next = entries[captured[0].cacheKey].requestInfo;
  assert.equal(next.prefetchPending, false);
  assert.equal(next.activePlayerVideoIdAtRequest, '81262746');
  assert.equal(next.attributedViewableId, '81262748');
  assert.equal(next.attributedTrack.trackId, 'next-track');
  assert.equal(entries[captured[1].cacheKey].requestInfo.attributedViewableId, undefined);
});

test('An identical UUID in different viewables preserves separate ownership evidence', async () => {
  const page = createPageHarness();
  await page.captureTtml(ttmlUrl('token-a'), 'zh-Hant', 'shared body', 'uuid-shared');
  await page.captureManifest('81262748');
  page.addTrack('81262748', ttmlUrl('token-b'));
  await page.captureTtml(ttmlUrl('token-b'), 'zh-Hant', 'shared body', 'uuid-shared');

  const pool = await page.rawPool();
  const entries = Object.values(pool.value.entries);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].requestInfo.attributedViewableId, undefined);
  assert.equal(entries[1].requestInfo.attributedViewableId, '81262748');
});

test('The same UUID fetched live in a new watch session retains the fresh request evidence', async () => {
  const page = createPageHarness({ routeVideoId: '81262748', playerMovieId: '81262748', nextViewableId: '81262750' });
  await page.captureManifest('81262750');
  page.addTrack('81262750', ttmlUrl('token-prefetch'));
  await page.captureTtml(ttmlUrl('token-prefetch'), 'zh-Hant', 'C primary', 'uuid-c-live');

  page.navigate('/watch/81262750');
  page.state.playerMovieId = '81262750';
  page.state.sessionId = 'watch-81262750';
  page.state.nextViewableId = '81262752';
  await page.captureTtml(ttmlUrl('token-live'), 'zh-Hant', 'C primary', 'uuid-c-live');

  const pool = await page.rawPool();
  const entries = Object.values(pool.value.entries);
  assert.equal(entries.length, 2);
  assert.match(Object.keys(pool.value.entries)[1], /^zh-Hant_81262750_/);
  assert.equal(entries[0].requestInfo.sessionIdAtRequest, 'watch-81262748');
  assert.equal(entries[0].requestInfo.attributedViewableId, '81262750');
  assert.equal(entries[1].requestInfo.sessionIdAtRequest, 'watch-81262750');
  assert.equal(entries[1].requestInfo.attributedViewableId, undefined);
});

test('A URL in both viewables stays unverified', async () => {
  const page = createPageHarness();
  const url = ttmlUrl('ambiguous');
  page.addTrack('81262746', url);
  page.addTrack('81262748', url);
  await page.captureManifest('81262748');
  await page.captureTtml(url);
  const { entries } = (await page.rawPool()).value;
  const [{ requestInfo }] = Object.values(entries);
  assert.equal(requestInfo.prefetchPending, true);
  assert.equal(requestInfo.attributedViewableId, undefined);
});

test('A forced target track does not authorize prefetch promotion', async () => {
  const page = createPageHarness();
  const url = ttmlUrl('forced');
  page.addTrack('81262748', url, { isForcedNarrative: true });
  await page.captureManifest('81262748');
  await page.captureTtml(url);
  const { entries } = (await page.rawPool()).value;
  assert.equal(Object.values(entries)[0].requestInfo.prefetchPending, true);
});
