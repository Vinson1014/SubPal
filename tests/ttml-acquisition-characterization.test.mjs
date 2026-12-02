import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import * as secondarySelection from '../shared/secondary-track-selection.js';
import * as secondaryPreference from '../shared/secondary-language-preference.js';
import { createPageSecondaryRuntimeStatus } from '../content/system/capabilities/secondary-runtime-status.js';
import { formatSecondaryRuntimeStatus } from '../shared/secondary-runtime-status.js';
import { createPrivatePlaybackPage } from './helpers/private-playback-page.mjs';

const interceptorSource = await readFile(new URL('../content/subtitle-modes/subtitle-interceptor.js', import.meta.url), 'utf8');

function createPlaybackContext(videoId, epoch) {
  return {
    epoch,
    videoId,
    sessionId: `watch-${videoId}`,
    currentTrack: null,
    state: 'ready',
    startedAt: 1,
    updatedAt: 1,
    source: 'fixture',
    snapshot: null,
    selectedSessionReason: 'fixture-watch-session',
    sessionSelectionConfidence: 'high'
  };
}

function createRequestInfo(videoId, language, requestTime = Date.now()) {
  return {
    requestTime,
    sessionIdAtRequest: `watch-${videoId}`,
    sessionSelectionConfidenceAtRequest: 'high',
    currentTrackAtRequest: { code: language, trackId: language === 'en' ? 'en-track' : 'zh-track' },
    derivedSubtitleVideo: {
      videoId,
      confidence: 'high',
      reason: 'fixture-request-evidence'
    }
  };
}

async function createSyntheticModule(context, identifier, exports) {
  const module = new vm.SyntheticModule(Object.keys(exports), function initialize() {
    for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
  }, { context, identifier });
  await module.link(() => { throw new Error('Unexpected synthetic dependency'); });
  await module.evaluate();
  return module;
}

async function createTTMLHarness({
  prepareSecondary = true, domSample = null, domMatchResult = null, realContextPoll = false,
  realDomMatcher = false, runtimeImportGate = null, parseRawSubtitle = null
} = {}) {
  let context = createPlaybackContext('episode-A', 1);
  let currentTimestamp = 1;
  let clockOffset = 0;
  let videoPaused = false;
  let nativeSubtitleNode = null;
  const rawCache = new Map();
  const rendered = [];
  const genericPageRpcCalls = [];
  const playbackCalls = [];
  const matcherOptions = [];
  const matcherLanguages = [];
  const ingressInstances = [];
  const internalEvents = [];
  const internalHandlers = new Map();
  const notifyInternalHandlers = (type, event) =>
    [...(internalHandlers.get(type) ?? [])].map(handler => handler(event));
  const uiHandlers = new Map();
  const pendingInternalEvents = [];
  const intervals = [];
  const eventListeners = new Map();
  const runtimePublications = [];
  const errors = [];
  const track = {
    code: 'en',
    name: 'English',
    trackId: 'en-track',
    trackType: 'PRIMARY',
    rawTrackType: 'SUBTITLES',
    isNoneTrack: false,
    isForcedNarrative: false
  };
  let nativeTrack = { ...track };
  const playbackResults = new Map();
  const defaultPlaybackResult = (input) => {
    switch (input.variant) {
      case 'context-snapshot':
        return { ok: true, value: { variant: input.variant, playback: {
          pageUrlVideoId: context.videoId, playerApiVideoId: context.videoId, movieId: context.videoId,
          selectedSessionId: context.sessionId, selectedSessionReason: 'watch-player-api-video-id-match',
          sessionSelectionConfidence: 'high', currentTime: 1, duration: 600, currentTrack: context.currentTrack,
          trackListRevision: context.trackListRevision ?? null
        } } };
      case 'available-languages':
        return { ok: true, value: { variant: input.variant, languages: [track, { ...track, code: 'zh-Hant', trackId: 'zh-track' }] } };
      case 'current-language':
        return { ok: true, value: { variant: input.variant, language: { ...nativeTrack } } };
      case 'switch-language':
        return { ok: true, value: { variant: input.variant, language: {
          ...track, code: input.payload.languageCode, trackId: input.payload.languageCode === 'zh-Hant' ? 'zh-track' : `${input.payload.languageCode}-track`
        } } };
      case 'switch-track':
        return { ok: true, value: { variant: input.variant, language: {
          ...track, code: input.payload.trackId === 'zh-track' ? 'zh-Hant' : 'en', trackId: input.payload.trackId
        } } };
      default:
        throw new Error(`Unexpected Playback variant: ${input.variant}`);
    }
  };
  const window = {
    get location() { return { pathname: `/watch/${context.videoId}` }; },
    dispatchEvent(event) {
      if (event.type === 'messageToContentScript') {
        runtimePublications.push(structuredClone(event.detail.message));
        for (const listener of eventListeners.get('responseFromContentScript') ?? []) {
          listener({ detail: { messageId: event.detail.messageId, response: { ok: true, value: { published: true } } } });
        }
      }
      for (const listener of eventListeners.get(event.type) ?? []) listener(event);
    },
    addEventListener(type, listener) {
      const listeners = eventListeners.get(type) ?? new Set();
      listeners.add(listener);
      eventListeners.set(type, listeners);
    },
    removeEventListener(type, listener) { eventListeners.get(type)?.delete(listener); },
    listenerCount(type) { return eventListeners.get(type)?.size ?? 0; }
  };
  const sandbox = vm.createContext({
    Date: class extends Date { static now() { return Date.now() + clockOffset; } },
    Promise,
    console: { log() {}, warn() {}, error(message) { errors.push(message); } },
    window,
    document: {
      body: {},
      getElementById() { return null; },
      querySelector(selector) {
        if (selector === 'video') return { paused: videoPaused };
        if (selector === '.player-timedtext-text-container') return nativeSubtitleNode;
        return null;
      },
      querySelectorAll(selector) {
        return selector === '.player-timedtext-text-container' && nativeSubtitleNode ? [nativeSubtitleNode] : [];
      }
    },
    setTimeout,
    clearTimeout,
    setInterval(callback, delay) { intervals.push({ callback, delay }); return intervals.length; },
    clearInterval() {},
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    AbortController
  });
  const parser = await createSyntheticModule(sandbox, 'subtitle-parser.js', {
    parseSubtitle(rawContent) {
      if (parseRawSubtitle) return parseRawSubtitle(rawContent);
      return {
        subtitles: realDomMatcher && rawContent.startsWith('[') ?
          JSON.parse(rawContent) : [{ startTime: 0, endTime: 60, text: rawContent }],
        regionConfigs: {}
      };
    },
    findSubtitleByTime(subtitles, currentTime) {
      return subtitles.find(subtitle => subtitle.startTime <= currentTime && currentTime <= subtitle.endTime) || null;
    },
    buildTimeIndex(subtitles) { return subtitles; },
    findSubtitleByTimeIndex(index, currentTime) {
      return index.find(subtitle => subtitle.startTime <= currentTime && currentTime <= subtitle.endTime) || null;
    }
  });
  const messaging = await createSyntheticModule(sandbox, 'messaging.js', {
    sendMessage: async () => ({}),
    registerInternalEventHandler(type, handler) {
      const handlers = internalHandlers.get(type) ?? new Set();
      handlers.add(handler);
      internalHandlers.set(type, handlers);
      return () => handlers.delete(handler);
    },
    dispatchInternalEvent(event) {
      internalEvents.push(event);
      // 對齊正式初始化順序：UI 先註冊，interceptor 後註冊。
      uiHandlers.get(event.type)?.(event);
      for (const result of notifyInternalHandlers(event.type, event)) {
        if (result) pendingInternalEvents.push(Promise.resolve(result));
      }
    }
  });
  const videoInfo = await createSyntheticModule(sandbox, 'video-info.js', {
    getCurrentTimestamp: () => currentTimestamp,
    getVideoId: () => context.videoId
  });
  const fakePlayback = {
    async perform(input) {
      playbackCalls.push(JSON.parse(JSON.stringify(input)));
      const result = playbackResults.get(input.variant);
      const response = await (typeof result === 'function' ? result(input) : result || defaultPlaybackResult(input));
      if (input.variant.startsWith('switch-') && response?.ok && response.value.language) nativeTrack = { ...response.value.language };
      return response;
    }
  };
  let manager;
  if (realContextPoll) {
    const source = await readFile(new URL('../content/core/playback-context-manager.js', import.meta.url), 'utf8');
    const managerModule = new vm.SourceTextModule(source, { context: sandbox });
    const capability = await createSyntheticModule(sandbox, 'playback.js', { createPagePlayback() { throw new Error('Use injected playback'); } });
    await managerModule.link(specifier => specifier === '../system/messaging.js' ? messaging : capability);
    await managerModule.evaluate();
    manager = new managerModule.namespace.PlaybackContextManager({ playback: fakePlayback });
    await manager.initialize();
    playbackCalls.length = 0;
  }
  const playback = await createSyntheticModule(sandbox, 'playback-context-manager.js', {
    playbackContextManager: manager || {
      getCurrentContext: () => ({ ...context }),
      getPlayback: () => fakePlayback
    }
  });
  const playerAdapter = await createSyntheticModule(sandbox, 'netflix-player-adapter.js', {
    getPlayerAdapter: () => ({ calculatePosition: () => null }),
    setRegionConfigs() {}
  });
  const overlapMatcher = await createSyntheticModule(sandbox, 'dom-overlap-matcher.js', {
    DOMOverlapMatcher: class DOMOverlapMatcher {
      constructor(options) {
        this.options = options;
        matcherOptions.push(options);
      }

      startWatching() { return true; }
      stopWatching() {}
      isWatching() { return false; }
      getDebugInfo() { return {}; }
      collectDOMSample() { return typeof domSample === 'function' ? domSample() : domSample; }
      async runMatchOnce(language) {
        matcherLanguages.push(language);
        if (domMatchResult) return domMatchResult;
        const rawPool = await this.options.readRawPool();
        return { matched: false, failureReason: rawPool.ok ? 'no-match' : 'raw-pool-unavailable', allResults: [] };
      }
    }
  });
  const ingress = await createSyntheticModule(sandbox, 'ttml-acquisition-ingress.js', {
    bindTtmlAcquisitionCapture(targetWindow, instance) {
      const listener = (event) => instance.acceptPhysicalCapture(event.detail);
      targetWindow.addEventListener('subpal-ttml-acquisition-captured', listener);
      return () => targetWindow.removeEventListener('subpal-ttml-acquisition-captured', listener);
    },
    TtmlAcquisitionIngress: class TtmlAcquisitionIngress {
      constructor(owner) {
        this.owner = owner;
        this.disposeCalls = 0;
        ingressInstances.push(this);
      }

      capture(evidence, options) {
        return this.owner.captureTtmlEvidence(evidence, options);
      }

      acceptPhysicalCapture(envelope) {
        return this.capture(envelope?.evidence || envelope, { resolveWaiters: true });
      }

      async readRawPool() {
        const entries = {};
        for (const [cacheKey, entry] of rawCache.entries()) {
          entries[cacheKey] = {
            rawContent: entry.rawContent,
            requestInfo: entry.requestInfo,
            rawMetadata: entry.rawMetadata || null,
            metadata: entry.metadata || null,
            language: entry.language,
            timestamp: entry.requestInfo?.requestTime || 1
          };
        }
        return { ok: true, value: { entries } };
      }

      async readDiagnosticSummary() {
        return { ok: true, value: { recentNonTtmlCandidateCount: 3 } };
      }

      dispose() {
        this.disposeCalls += 1;
      }
    }
  });
  const dependencies = new Map([
    ['../../shared/secondary-language-preference.js', await createSyntheticModule(sandbox, 'secondary-language-preference.js', secondaryPreference)],
    ['../../shared/secondary-track-selection.js', await createSyntheticModule(sandbox, 'secondary-track-selection.js', secondarySelection)],
    ['../utils/subtitle-parser.js', parser],
    ['../system/messaging.js', messaging],
    ['../core/video-info.js', videoInfo],
    ['../core/playback-context-manager.js', playback],
    ['../ui/netflix-player-adapter.js', playerAdapter],
    ['./dom-overlap-matcher.js', overlapMatcher],
    ['../system/capabilities/ttml-acquisition-ingress.js', ingress]
  ]);
  if (realDomMatcher) {
    const source = await readFile(new URL('../content/subtitle-modes/dom-overlap-matcher.js', import.meta.url), 'utf8');
    const matcherModule = new vm.SourceTextModule(source, { context: sandbox });
    await matcherModule.link(specifier => dependencies.get(specifier));
    await matcherModule.evaluate();
    dependencies.set('./dom-overlap-matcher.js', matcherModule);
  }
  const module = new vm.SourceTextModule(interceptorSource, {
    context: sandbox,
    identifier: 'content/subtitle-modes/subtitle-interceptor.js',
    async importModuleDynamically(specifier) {
      if (specifier.endsWith('capabilities/secondary-runtime-status.js')) {
        if (runtimeImportGate) await runtimeImportGate();
        return createSyntheticModule(sandbox, 'secondary-runtime-status.js', { createPageSecondaryRuntimeStatus });
      }
      throw new Error(`Unexpected dynamic import: ${specifier}`);
    }
  });
  await module.link(specifier => {
    const dependency = dependencies.get(specifier);
    if (!dependency) throw new Error(`Unexpected import: ${specifier}`);
    return dependency;
  });
  await module.evaluate();

  const interceptor = new module.namespace.SubtitleInterceptor();
  interceptor.primaryLanguage = 'zh-Hant';
  interceptor.applyConfiguredSecondaryLanguage('en');
  interceptor.dualSubtitleEnabled = true;
  if (prepareSecondary) {
    await interceptor.prepareSecondaryTrack();
    playbackCalls.length = 0;
  }
  const recordRendered = output => {
    rendered.push({
      primaryText: output.dualSubtitle.primaryText,
      secondaryText: output.dualSubtitle.secondaryText,
      secondaryLanguage: output.dualSubtitle.secondaryLanguage
    });
  };
  interceptor.onSubtitleDetected(recordRendered);

  return {
    async connectNativeVisibilityUi({ processSubtitle = async value => value, processDetectedSubtitle, render = () => true, dualSubtitleEnabled = false, getProjection = () => { throw new Error('Unexpected contribution access'); } } = {}) {
      // 使用真實 coordinator、初始化事件流與 UIManager；只替代 DOM／外部取得與不相關元件。
      const elements = new Map();
      sandbox.document = {
        querySelector: sandbox.document.querySelector,
        querySelectorAll: sandbox.document.querySelectorAll,
        getElementById(id) { return elements.get(id) || null; },
        createElement() { return { id: '', textContent: '', remove() { elements.delete(this.id); } }; },
        head: { appendChild(element) { elements.set(element.id, element); } }
      };
      const uiMessaging = await createSyntheticModule(sandbox, 'ui-messaging.js', {
        registerInternalEventHandler(type, handler) {
          uiHandlers.set(type, handler);
          return () => uiHandlers.delete(type);
        },
        dispatchInternalEvent: messaging.namespace.dispatchInternalEvent
      });
      const components = await createSyntheticModule(sandbox, 'ui-components.js', Object.fromEntries(
        ['SubtitleDisplay', 'InteractionPanel', 'SubmissionDialog', 'FullscreenHandler', 'UIAvoidanceHandler', 'ToastManager', 'SubtitleReplacer']
          .map(name => [name, class {}])
      ));
      const uiDependencies = new Map([
        ['../system/messaging.js', uiMessaging],
        ['./netflix-player-adapter.js', playerAdapter],
        ['../system/config/config-schema.js', await createSyntheticModule(sandbox, 'config-schema.js', { SUPPORTED_LANGUAGES: [] })],
        ['../system/capabilities/contributions.js', await createSyntheticModule(sandbox, 'contributions.js', {
          createPageContributions() { return { getProjection }; }
        })]
      ]);
      const load = async (path, resolve) => {
        const source = await readFile(new URL(`../${path}`, import.meta.url), 'utf8');
        const module = new vm.SourceTextModule(source, { context: sandbox, identifier: path });
        await module.link(resolve);
        await module.evaluate();
        return module.namespace;
      };
      const { UIManager } = await load('content/ui/ui-manager-new.js', specifier => uiDependencies.get(specifier) || components);
      const ui = new UIManager();
      const shown = [];
      const toasts = [];
      ui.isInitialized = true;
      ui.currentMode = 'intercept';
      ui.subtitleDisplay = {
        show(data) {
          const result = render(data);
          if (result === true) shown.push(data);
          return result;
        },
        hide() {}
      };
      ui.interactionPanel = { hide() {} };
      ui.subtitleReplacer = { isInitialized: true, processSubtitle };
      ui.updateVoteDisplay = () => {};
      ui.setupSubtitleHoverEvents = () => {};
      ui.showInfoToast = message => toasts.push(message);
      ui.showWarningToast = message => toasts.push(message);
      ui.setupEventHandlers();
      const languageCode = await createSyntheticModule(sandbox, 'language-code.js', { toAPILanguageCode: value => value });
      const slotKey = await createSyntheticModule(sandbox, 'slot-key.js', { buildSlotKey: () => 'fixture-slot' });
      const { SubtitleCoordinator } = await load('content/subtitle-modes/subtitle-coordinator.js', specifier => ({
        '../core/video-info.js': videoInfo,
        '../utils/language-code.js': languageCode,
        '../utils/slot-key.js': slotKey
      })[specifier]);
      const coordinator = new SubtitleCoordinator();
      coordinator.interceptor = interceptor;
      coordinator.currentMode = 'intercept';
      const initMessaging = await createSyntheticModule(sandbox, 'init-messaging.js', { waitForPageScript: async () => {} });
      const { InitializationManager } = await load('content/system/initialization-manager.js', specifier => ({
        './messaging.js': initMessaging,
        '../core/video-info.js': videoInfo,
        '../core/playback-context-manager.js': playback
      })[specifier]);
      const initialization = new InitializationManager();
      initialization.configBridge = { get: () => true, subscribe() {} };
      initialization.components = { uiManager: ui, subtitleCoordinator: coordinator };
      if (processDetectedSubtitle) initialization.processSubtitleReplacement = processDetectedSubtitle;
      initialization.setupEventFlow();
      const onDetected = interceptor.callback;
      interceptor.onSubtitleDetected(output => { recordRendered(output); onDetected(output); });
      interceptor.dualSubtitleEnabled = dualSubtitleEnabled;
      interceptor.setupEventHandlers();
      interceptor.isActive = true;
      return {
        ui,
        errors,
        shown,
        toasts,
        nativeHidden: () => elements.has('subpal-hide-native-subtitles'),
        dispatch: messaging.namespace.dispatchInternalEvent,
        settle: () => new Promise(resolve => setImmediate(resolve))
      };
    },
    internalEvents,
    runtimePublications,
    async settleRuntime() { await new Promise(resolve => setImmediate(resolve)); },
    setContextState(state) { context.state = state; },
    setTimestamp(timestamp) { currentTimestamp = timestamp; },
    advanceClock(milliseconds) { clockOffset += milliseconds; },
    setVideoPaused(value) { videoPaused = value; },
    setNativeSubtitleText(text, remount = false) {
      if (remount || !nativeSubtitleNode) nativeSubtitleNode = {
        textContent: text,
        get innerText() { return this.textContent; },
        querySelectorAll: () => [],
        getBoundingClientRect: () => ({ top: 95, bottom: 135, left: 850, right: 1070, width: 220, height: 40 })
      };
      else nativeSubtitleNode.textContent = text;
    },
    createInterceptor() { return new module.namespace.SubtitleInterceptor(); },
    async poll() {
      if (realContextPoll) {
        assert.equal(intervals.length, 1);
        assert.equal(intervals[0].delay, 3000);
        intervals[0].callback();
        await new Promise(resolve => setImmediate(resolve));
        while (pendingInternalEvents.length) await Promise.all(pendingInternalEvents.splice(0));
        return;
      }
      return Promise.all(notifyInternalHandlers('PLAYBACK_CONTEXT_POLLED', { context: { ...context }, reason: 'poll' }));
    },
    setTrackListRevision(revision) { context.trackListRevision = revision; },
    changeContext(update) {
      context = { ...context, ...update };
      return Promise.all(notifyInternalHandlers('PLAYBACK_CONTEXT_CHANGED', {
        context: { ...context }, reason: 'fixture-context-change'
      }));
    },
    capture({ videoId, language, text, requestTime, trackId, attribution, keySuffix, sessionVideoId }) {
      const cacheKey = `${language}_${videoId}_fixture_${trackId || 'track'}${keySuffix ? `_${keySuffix}` : ''}`;
      const requestInfo = createRequestInfo(videoId, language, requestTime);
      if (sessionVideoId) requestInfo.sessionIdAtRequest = `watch-${sessionVideoId}`;
      if (trackId !== undefined) requestInfo.currentTrackAtRequest.trackId = trackId;
      if (attribution) Object.assign(requestInfo, attribution);
      const event = vm.runInContext(`(${JSON.stringify({
        cacheKey,
        rawContent: text,
        requestInfo,
        language
      })})`, sandbox);
      rawCache.set(cacheKey, event);
      interceptor.captureRawTTMLEvidence(event, { resolveWaiters: true });
      return cacheKey;
    },
    async readPageRawCacheKeys() {
      return [...rawCache.keys()];
    },
    async reloadCurrentContext() {
      await interceptor.checkExistingCache();
    },
    switchPlayback(videoId, { keepSession = false } = {}) {
      const oldVideoId = context.videoId;
      const nextContext = createPlaybackContext(videoId, context.epoch + 1);
      if (keepSession) nextContext.sessionId = context.sessionId;
      context = nextContext;
      if (manager) {
        messaging.namespace.dispatchInternalEvent({ type: 'VIDEO_ID_CHANGED', oldVideoId, newVideoId: videoId });
      } else {
        interceptor.cleanupOldVideoCache(videoId);
      }
    },
    render() {
      interceptor.updateSubtitleDisplay();
      return rendered.at(-1) || null;
    },
    readiness() {
      return interceptor.getSubtitleReadinessSnapshot();
    },
    bindIngress() {
      interceptor.bindTtmlAcquisitionIngress();
    },
    stop() {
      interceptor.stop();
      manager?.cleanup();
    },
    ingressListenerCount() {
      return window.listenerCount('subpal-ttml-acquisition-captured');
    },
    genericPageRpcCalls() {
      return genericPageRpcCalls;
    },
    playbackCalls() {
      return playbackCalls;
    },
    matcherOptions() {
      return matcherOptions;
    },
    matcherLanguages() {
      return matcherLanguages;
    },
    async enterDomEmergency(reason) {
      const source = await readFile(new URL('../content/subtitle-modes/subtitle-coordinator.js', import.meta.url), 'utf8');
      const coordinatorModule = new vm.SourceTextModule(source, { context: sandbox });
      const languageCode = await createSyntheticModule(sandbox, 'language-code.js', { toAPILanguageCode: value => value });
      const slotKey = await createSyntheticModule(sandbox, 'slot-key.js', { buildSlotKey: () => 'fixture-slot' });
      await coordinatorModule.link(specifier => ({
        '../core/video-info.js': videoInfo,
        '../utils/language-code.js': languageCode,
        '../utils/slot-key.js': slotKey
      })[specifier]);
      await coordinatorModule.evaluate();
      const coordinator = new coordinatorModule.namespace.SubtitleCoordinator();
      coordinator.interceptor = interceptor;
      coordinator.currentMode = 'intercept';
      let nativeStarted = false;
      coordinator.domMonitor = { start() { nativeStarted = true; } };
      await coordinator.enterDomEmergency(reason);
      coordinator.stopBackgroundUpgrade('fixture-complete');
      return { currentMode: coordinator.currentMode, nativeStarted };
    },
    ingressInstances() {
      return ingressInstances;
    },
    setPlaybackResult(variant, result) {
      if (variant === 'current-language' && result?.ok) {
        nativeTrack = { ...result.value.language };
        playbackResults.delete(variant);
        return;
      }
      playbackResults.set(variant, result);
    },
    interceptor() {
      return interceptor;
    }
  };
}

function captureActiveEpisode(harness, videoId, label, requestTime, sessionVideoId) {
  const secondaryCacheKey = harness.capture({
    videoId,
    language: 'en',
    text: `${label} secondary`,
    requestTime,
    sessionVideoId
  });
  const primaryCacheKey = harness.capture({
    videoId,
    language: 'zh-Hant',
    text: `${label} primary`,
    requestTime,
    sessionVideoId
  });
  return { primaryCacheKey, secondaryCacheKey };
}

test('a fresh poll with the previous player keeps the new episode transitioning and cannot reactivate old subtitles', async t => {
  const harness = await createTTMLHarness({ prepareSecondary: false, realContextPoll: true });
  t.after(() => harness.stop());
  const interceptor = harness.interceptor();
  harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: {
    status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en']
  } } });
  interceptor.applyConfiguredSecondaryLanguage('auto');
  captureActiveEpisode(harness, 'episode-A', 'A');
  assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce('first-episode')).success, true);
  assert.deepEqual(harness.render(), { primaryText: 'A primary', secondaryText: 'A secondary', secondaryLanguage: 'en' });
  interceptor.setupEventHandlers();
  harness.internalEvents.length = 0;
  harness.playbackCalls().length = 0;

  harness.switchPlayback('episode-B');
  const transition = harness.readiness().context;
  const stalePlayer = {
    pageUrlVideoId: 'episode-B', playerApiVideoId: 'episode-A', movieId: 'episode-A',
    selectedSessionId: 'watch-episode-A', selectedSessionReason: 'watch-reasonable-playback-state',
    sessionSelectionConfidence: 'medium', currentTime: 179, duration: 180,
    currentTrack: { code: 'zh-Hant', trackId: 'old-track' }, trackListRevision: 5
  };
  const setSnapshot = playback =>
    harness.setPlaybackResult('context-snapshot', { ok: true, value: { variant: 'context-snapshot', playback } });
  interceptor.isActive = true;
  for (const snapshot of [
    stalePlayer,
    { ...stalePlayer, playerApiVideoId: null, movieId: null },
    { ...stalePlayer, playerApiVideoId: 'episode-B', selectedSessionId: 'watch-episode-B',
      selectedSessionReason: 'watch-player-api-video-id-match', sessionSelectionConfidence: 'high' }
  ]) {
    setSnapshot(snapshot);
    await harness.poll();
  }

  const contextEvents = () => harness.internalEvents.filter(event => event.type.startsWith('PLAYBACK_CONTEXT_'))
    .map(({ type, context }) => [type, context.videoId, context.state, context.epoch]);
  const transitionEvents = [
    ['PLAYBACK_CONTEXT_CHANGED', 'episode-B', 'transitioning', transition.epoch],
    ['PLAYBACK_CONTEXT_POLLED', 'episode-B', 'transitioning', transition.epoch],
    ['PLAYBACK_CONTEXT_POLLED', 'episode-B', 'transitioning', transition.epoch],
    ['PLAYBACK_CONTEXT_POLLED', 'episode-B', 'transitioning', transition.epoch]
  ];
  assert.deepEqual(contextEvents(), transitionEvents);
  assert.equal(harness.readiness().context.sessionId, null);
  assert.equal(harness.readiness().context.currentTrack, null);
  assert.equal(harness.readiness().context.trackListRevision, null);
  captureActiveEpisode(harness, 'episode-A', 'stale A');
  assert.equal(harness.readiness().primary.ready, false);
  assert.equal(harness.readiness().secondary.ready, false);
  assert.equal(harness.render().primaryText, '');
  assert.equal(harness.render().secondaryText, '');
  assert.deepEqual(harness.playbackCalls().map(call => call.variant), Array(3).fill('context-snapshot'));

  setSnapshot({
    ...stalePlayer, playerApiVideoId: null, movieId: 'episode-B', selectedSessionId: 'watch-episode-B',
    selectedSessionReason: 'watch-movie-id-match', sessionSelectionConfidence: 'high',
    currentTrack: null, trackListRevision: null
  });
  await harness.poll();
  assert.deepEqual(contextEvents().slice(transitionEvents.length), [
    ['PLAYBACK_CONTEXT_CHANGED', 'episode-B', 'ready', transition.epoch + 1],
    ['PLAYBACK_CONTEXT_POLLED', 'episode-B', 'ready', transition.epoch + 1]
  ]);
  assert.equal(harness.readiness().context.sessionId, 'watch-episode-B');
  captureActiveEpisode(harness, 'episode-B', 'B');
  assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce('next-episode')).success, true);
  assert.deepEqual(harness.render(), { primaryText: 'B primary', secondaryText: 'B secondary', secondaryLanguage: 'en' });
});

test('first cue handoff hides native subtitles without waiting for another cue', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const view = await harness.connectNativeVisibilityUi();
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'first cue' });
  await view.settle();
  assert.equal(view.nativeHidden(), false);

  harness.render();
  await view.settle();

  assert.equal(view.shown.length, 1);
  assert.equal(view.shown[0].text, 'first cue');
  assert.equal(view.nativeHidden(), true, 'the first visible custom cue must hide native subtitles');
});

test('short native cues use SubPal while the generic TTML and second line are still unverified', async t => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  t.after(() => harness.stop());
  const view = await harness.connectNativeVisibilityUi({ dualSubtitleEnabled: true, processSubtitle() {
    throw new Error('A display-only native cue must not create a replacement slot');
  } });
  const track = { code: 'zh-Hant', trackId: 'zh-track' };
  await harness.changeContext({ currentTrack: { code: 'en', trackId: 'en-track' } });
  harness.setPlaybackResult('current-language', ({ expected }) => {
    assert.deepEqual(Object.keys(expected).sort(), ['epoch', 'sessionId', 'videoId']);
    return { ok: true, value: { variant: 'current-language', language: track } };
  });
  harness.capture({ videoId: 'episode-A', language: 'zh', text: '整包尚未確認' });

  for (const text of ['你呢', '好']) {
    harness.setNativeSubtitleText(text, true);
    harness.render();
    await view.settle();
    assert.equal(view.shown.at(-1)?.text, text);
    assert.equal(view.shown.at(-1)?.position.top, 95, 'a native cue at the top must not jump down during handoff');
    assert.equal(view.shown.at(-1)?.dualSubtitleData?.secondaryText, '');
    assert.equal(view.nativeHidden(), true);
    assert.equal(harness.readiness().primary.ready, false);
    assert.equal(harness.readiness().secondary.ready, false);
    assert.equal(harness.readiness().canHideNativeSubtitles, false, 'temporary display must not give TTML sticky ownership');

    const count = view.shown.length;
    await harness.changeContext({ currentTrack: track });
    harness.setNativeSubtitleText(text, true);
    harness.render();
    assert.equal(view.nativeHidden(), true, 'a Netflix redraw of the same cue must not flash native');
    await view.settle();
    assert.equal(view.shown.length, count);

    harness.setNativeSubtitleText('');
    harness.render();
    await view.settle();
    assert.equal(view.nativeHidden(), false, 'native is restored during the gap');
  }
  assert.deepEqual(view.errors, []);
  assert.deepEqual(view.toasts, []);
});

test('primary fallback gives one notice only for playback time spent seeing unhandled native subtitles', async t => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  t.after(() => harness.stop());
  const view = await harness.connectNativeVisibilityUi({ render: () => false });
  const track = { code: 'zh-Hant', trackId: 'zh-track' };
  await harness.changeContext({ currentTrack: track });
  harness.setPlaybackResult('current-language', { ok: true, value: { variant: 'current-language', language: track } });
  harness.capture({ videoId: 'episode-A', language: 'zh', text: '整包尚未確認' });
  async function playFrom(start, ticks) {
    for (let tick = 0; tick < ticks; tick++) {
      harness.setTimestamp(start + tick / 10);
      harness.render();
      await view.settle();
    }
  }
  await playFrom(0, 150);
  assert.deepEqual(view.toasts, []);
  harness.setNativeSubtitleText('仍由 Netflix 顯示');
  await playFrom(25, 15);
  await playFrom(90, 15);
  assert.deepEqual(view.toasts, [], 'silence or a seek must not count as exposed fallback');
  await playFrom(100, 80);
  assert.equal(view.toasts.length, 1);
  assert.match(view.toasts[0], /同步.*Netflix 原生字幕/);
  assert.equal(view.nativeHidden(), false);
});

test('native fallback rejects a different script and a track reply for a cue that already expired', async t => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  t.after(() => harness.stop());
  const view = await harness.connectNativeVisibilityUi();
  const track = { code: 'zh-Hant', trackId: 'zh-track' };
  await harness.changeContext({ currentTrack: track });
  harness.setPlaybackResult('current-language', { ok: true, value: {
    variant: 'current-language', language: { ...track, code: 'zh-Hans' }
  } });
  harness.setNativeSubtitleText('错');
  harness.render();
  await view.settle();
  assert.equal(view.shown.length, 0);
  assert.equal(view.nativeHidden(), false);

  let resolveTrack;
  harness.setPlaybackResult('current-language', () => new Promise(resolve => { resolveTrack = resolve; }));
  harness.setNativeSubtitleText('好', true);
  harness.render();
  harness.setNativeSubtitleText('');
  resolveTrack({ ok: true, value: { variant: 'current-language', language: track } });
  await view.settle();
  assert.equal(view.shown.length, 0);
  assert.equal(view.nativeHidden(), false);
});

test('a verified TTML cue takes ownership from the same temporary cue without dropping native hiding', async t => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  t.after(() => harness.stop());
  const view = await harness.connectNativeVisibilityUi();
  const track = { code: 'zh-Hant', trackId: 'zh-track' };
  await harness.changeContext({ currentTrack: track });
  harness.setPlaybackResult('current-language', { ok: true, value: { variant: 'current-language', language: track } });
  harness.setNativeSubtitleText('好');
  harness.render();
  await view.settle();
  assert.equal(view.shown.length, 1);
  assert.equal(harness.readiness().canHideNativeSubtitles, false);

  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: '好' });
  harness.render();
  await view.settle();
  assert.equal(view.shown.length, 2);
  assert.equal(view.nativeHidden(), true);
  assert.equal(harness.readiness().canHideNativeSubtitles, true);

  harness.setTimestamp(75);
  harness.setNativeSubtitleText('');
  harness.render();
  await view.settle();
  assert.equal(view.nativeHidden(), true);
});

test('a delayed same-generation cue snapshot cannot restore native after the first successful render', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const view = await harness.connectNativeVisibilityUi();
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'first cue' });
  await view.settle();
  harness.render();
  await view.settle();
  assert.equal(view.nativeHidden(), true);

  await view.ui.showSubtitle({ ...view.shown[0], text: 'delayed cue', timestamp: 2 });

  assert.equal(view.shown.at(-1).text, 'delayed cue');
  assert.equal(view.nativeHidden(), true, 'a stale cue readiness snapshot must not undo the successful handoff');
});

test('pending first-cue replacement preserves native until display commits successfully', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const view = await harness.connectNativeVisibilityUi({ processSubtitle: async value => { await gate; return value; } });
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'first cue' });
  await view.settle();
  harness.render();
  await view.settle();

  assert.equal(view.shown.length, 0);
  assert.equal(view.nativeHidden(), false);
  assert.equal(harness.readiness().canHideNativeSubtitles, false);

  release();
  await view.settle();
  assert.equal(view.shown.length, 1);
  assert.equal(view.nativeHidden(), true);
});

test('uncommitted first-cue display preserves native and does not claim render success', async () => {
  for (const result of [false, undefined]) {
    const harness = await createTTMLHarness({ prepareSecondary: false });
    const view = await harness.connectNativeVisibilityUi({ render: () => result });
    harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'first cue' });
    await view.settle();
    harness.render();
    await view.settle();

    assert.equal(view.shown.length, 0);
    assert.equal(view.ui.currentSubtitle, null);
    assert.equal(view.nativeHidden(), false);
    assert.equal(harness.readiness().canHideNativeSubtitles, false);
  }
});

test('a thrown display error does not hide native or claim the cue as displayed', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const view = await harness.connectNativeVisibilityUi({ render: () => { throw new Error('display failed'); } });
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'first cue' });
  await view.settle();

  harness.render();
  await view.settle();

  assert.ok(view.errors.includes('原始字幕降級顯示失敗:'));
  assert.equal(view.ui.currentSubtitle, null);
  assert.equal(view.nativeHidden(), false);
  assert.equal(harness.readiness().canHideNativeSubtitles, false);
});

test('successful first display hides native before a pending vote-authority lookup finishes', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  let release;
  let authorityRequested = false;
  const gate = new Promise(resolve => { release = resolve; });
  const view = await harness.connectNativeVisibilityUi({
    processSubtitle: async value => ({ ...value, translationID: 'fixture-translation' }),
    getProjection: () => { authorityRequested = true; return gate; }
  });
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'first cue' });
  await view.settle();
  harness.render();
  await view.settle();

  assert.equal(authorityRequested, true);
  assert.equal(view.shown.length, 1);
  assert.equal(view.nativeHidden(), true);

  release({ ok: true, value: {} });
  await view.settle();
});

test('a cue gap keeps native hidden after the first successful display', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const view = await harness.connectNativeVisibilityUi();
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'first cue' });
  await view.settle();
  harness.render();
  await view.settle();
  assert.equal(view.nativeHidden(), true);

  harness.setTimestamp(61);
  harness.render();
  await view.settle();

  assert.equal(view.ui.currentSubtitle, null);
  assert.equal(view.nativeHidden(), true);
});

test('a verified secondary cue remains visible when its primary cue ends sooner', async t => {
  const harness = await createTTMLHarness({ realDomMatcher: true });
  t.after(() => harness.stop());
  const replacements = [];
  const view = await harness.connectNativeVisibilityUi({
    dualSubtitleEnabled: true,
    async processSubtitle(subtitle) { replacements.push(subtitle.text); return subtitle; }
  });
  harness.capture({ videoId: 'episode-A', language: 'en', text: JSON.stringify([
    { startTime: 0, endTime: 4, text: 'A longer secondary cue' }
  ]) });
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: JSON.stringify([
    { startTime: 0.5, endTime: 1.5, text: '主要字幕' }
  ]) });
  assert.equal(harness.readiness().primary.ready, true);
  assert.equal(harness.readiness().secondary.ready, true);

  harness.setTimestamp(0.25);
  harness.render();
  await view.settle();
  assert.equal(view.shown.length, 0, 'no secondary-only display before the first verified primary handoff');
  assert.equal(view.nativeHidden(), false);

  harness.setTimestamp(1);
  harness.render();
  await view.settle();
  assert.equal(view.shown.at(-1)?.text, '主要字幕');
  assert.equal(view.nativeHidden(), true);

  harness.setTimestamp(2);
  harness.render();
  await view.settle();
  assert.equal(view.shown.at(-1)?.text, '');
  assert.equal(view.shown.at(-1)?.dualSubtitleData?.secondaryText, 'A longer secondary cue');
  assert.equal(view.nativeHidden(), true);
  assert.deepEqual(replacements, ['主要字幕'], 'secondary-only display has no primary replacement slot');

  harness.setTimestamp(5);
  harness.render();
  await view.settle();
  assert.equal(view.ui.currentSubtitle, null);
  assert.equal(view.nativeHidden(), true);

  harness.setTimestamp(3);
  harness.render();
  await view.settle();
  assert.equal(view.ui.currentSubtitle?.dualSubtitleData?.secondaryText, 'A longer secondary cue');
  const readiness = harness.readiness();
  view.dispatch({ type: 'SUBTITLE_READINESS_CHANGED', readiness: {
    ...readiness,
    renderReadiness: { ...readiness.renderReadiness, canHideNativeSubtitles: false, primarySubtitleSlotReady: false }
  } });
  assert.equal(view.ui.currentSubtitle, null, 'losing primary handoff must clear the secondary-only display');
  assert.equal(view.nativeHidden(), false);
});

test('an old delayed empty result cannot hide a new-generation cue or restore native', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const view = await harness.connectNativeVisibilityUi({
    processDetectedSubtitle: async value => { if (!value.text) { await gate; return null; } return value; }
  });
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'first cue' });
  await view.settle();
  harness.render();
  await view.settle();
  const source = view.shown[0];
  harness.setTimestamp(61);
  harness.render();
  view.ui.handleSubtitleRenderReset({ renderGeneration: 1 });
  await view.ui.showSubtitle({
    ...source, text: 'new generation', renderGeneration: 1,
    renderReadiness: { canHideNativeSubtitles: true, nativeHideReason: 'current-generation' }
  });
  assert.equal(view.nativeHidden(), true);

  release();
  await view.settle();

  assert.equal(view.ui.currentSubtitle?.text, 'new generation');
  assert.equal(view.nativeHidden(), true);
});

test('stopping intercept mode invalidates a pending first-cue display', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const view = await harness.connectNativeVisibilityUi({ processSubtitle: async value => { await gate; return value; } });
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'old pending cue' });
  await view.settle();
  harness.render();
  await view.settle();

  harness.stop();
  release();
  await view.settle();

  assert.equal(view.shown.length, 0, 'a stopped-mode render must not commit after its replacement completes');
  assert.equal(view.nativeHidden(), false);
});

test('seeking drops a pending old render without undoing the new render handoff', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const view = await harness.connectNativeVisibilityUi({
    processSubtitle: async value => { if (value.renderGeneration === 0) await gate; return value; }
  });
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'first cue' });
  await view.settle();
  harness.render();
  await view.settle();
  view.dispatch({ type: 'PLAYER_STATE_CHANGED', state: 'seeked', videoId: 'episode-A', timestamp: 2 });
  await view.settle();
  assert.equal(view.shown.length, 1);
  assert.equal(view.shown[0].renderGeneration, 1);
  assert.equal(view.nativeHidden(), true);

  release();
  await view.settle();

  assert.equal(view.shown.length, 1);
  assert.equal(view.nativeHidden(), true);
});

test('changing videos invalidates a pending old render even when the UI components are reused', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const view = await harness.connectNativeVisibilityUi({ processSubtitle: async value => { await gate; return value; } });
  // 元件重建另有 lifecycle 測試；此處保留容器以單獨驗證換片對 pending render 的失效契約。
  view.ui.reinitializeVideoComponents = async () => {};
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'old video cue' });
  await view.settle();
  harness.render();
  await view.settle();
  harness.interceptor().isActive = false;
  harness.switchPlayback('episode-B');
  view.dispatch({ type: 'VIDEO_ID_CHANGED', oldVideoId: 'episode-A', newVideoId: 'episode-B' });

  release();
  await view.settle();

  assert.equal(view.shown.length, 0);
  assert.equal(view.nativeHidden(), false);
});

test('a new video with the same first-cue text keeps native until its own display succeeds', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const view = await harness.connectNativeVisibilityUi();
  view.ui.reinitializeVideoComponents = async () => {};
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'same cue' });
  await view.settle();
  harness.render();
  await view.settle();
  assert.equal(view.nativeHidden(), true);

  const interceptor = harness.interceptor();
  interceptor.isActive = false;
  harness.switchPlayback('episode-B');
  view.dispatch({ type: 'VIDEO_ID_CHANGED', oldVideoId: 'episode-A', newVideoId: 'episode-B' });
  interceptor.isActive = true;
  harness.capture({ videoId: 'episode-B', language: 'zh-Hant', text: 'same cue' });
  await view.settle();

  assert.equal(harness.readiness().primary.ready, true);
  assert.equal(harness.readiness().canHideNativeSubtitles, false);
  assert.equal(view.nativeHidden(), false);
  harness.render();
  await view.settle();

  assert.equal(view.shown.length, 2, 'matching text across videos must still render a fresh cue');
  assert.equal(view.shown[1].videoId, 'episode-B');
  assert.equal(view.nativeHidden(), true);
});

test('restarting intercept mode keeps native until a fresh first-cue display succeeds', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const view = await harness.connectNativeVisibilityUi();
  const interceptor = harness.interceptor();
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'same cue' });
  await view.settle();
  harness.render();
  await view.settle();
  assert.equal(view.nativeHidden(), true);

  harness.stop();
  interceptor.isInitialized = true;
  interceptor.start();
  try {
    await view.settle();
    assert.equal(harness.readiness().primary.ready, true);
    assert.equal(harness.readiness().canHideNativeSubtitles, false);
    assert.equal(view.nativeHidden(), false);
    harness.render();
    await view.settle();

    assert.equal(view.shown.length, 2);
    assert.equal(view.nativeHidden(), true);
  } finally {
    harness.stop();
  }
});

test('a render reset discards cached readiness before a not-ready cue is evaluated', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const view = await harness.connectNativeVisibilityUi();
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'first cue' });
  await view.settle();
  harness.render();
  await view.settle();
  assert.equal(view.nativeHidden(), true);

  view.ui.handleSubtitleRenderReset({ renderGeneration: 1 });
  view.ui.syncNativeSubtitleVisibilityForSubtitle({
    mode: 'intercept', renderGeneration: 1,
    renderReadiness: { canHideNativeSubtitles: false, nativeHideReason: 'awaiting-new-render' }
  });

  assert.equal(view.nativeHidden(), false);
});

test('a render confirmation for another video is rejected without claiming first-cue success', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const view = await harness.connectNativeVisibilityUi();
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'first cue' });
  await view.settle();

  view.dispatch({
    type: 'SUBTITLE_RENDERED', source: 'ui-manager', mode: 'intercept',
    videoId: 'episode-B', renderGeneration: 0, hasPrimaryText: true
  });

  assert.equal(harness.readiness().canHideNativeSubtitles, false);
  assert.equal(view.nativeHidden(), false);
  assert.equal(harness.internalEvents.some(event => event.reason === 'first-subtitle-rendered'), false);
  const rejected = harness.interceptor().getStatus().recentEvents.find(event => event.type === 'UI_RENDER_ACK_REJECTED');
  assert.equal(rejected?.reason, 'video-id-mismatch');
  assert.equal(rejected?.renderedVideoId, 'episode-B');
  assert.equal(rejected?.contextVideoId, 'episode-A');
});

test('a render confirmation before primary readiness cannot authorize hiding native when data later arrives', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const view = await harness.connectNativeVisibilityUi();

  view.dispatch({
    type: 'SUBTITLE_RENDERED', source: 'ui-manager', mode: 'intercept',
    videoId: 'episode-A', renderGeneration: 0, hasPrimaryText: true
  });

  assert.equal(harness.internalEvents.some(event => event.reason === 'first-subtitle-rendered'), false);
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'first cue' });
  await view.settle();
  assert.equal(harness.readiness().primary.ready, true);
  assert.equal(harness.readiness().canHideNativeSubtitles, false);
  assert.equal(view.nativeHidden(), false);

  harness.render();
  await view.settle();
  assert.equal(view.nativeHidden(), true);
});

test('auto same-source primary keeps identity and suppresses secondary acquisition, cache assignment and render', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  interceptor.primaryLanguage = 'en';
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'en', text: 'primary', trackId: 'en-track' });
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'translated', trackId: 'zh-track' });
  interceptor.applyConfiguredSecondaryLanguage('auto');
  harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language',
    originalLanguage: { status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en'] } } });
  interceptor.dualSubtitleEnabled = true;
  const result = await interceptor.ensureSecondaryLanguageAvailableOnce('same-track');
  assert.equal(result.reason, 'same-primary-track');
  assert.equal(interceptor.getStatus().secondaryResolution.status, 'ready');
  assert.equal(interceptor.getStatus().secondaryResolution.reason, 'same-primary-track');
  assert.equal(harness.readiness().primary.trackId, 'en-track');
  assert.equal(harness.readiness().primary.ready, true);
  assert.equal(harness.readiness().secondary.ready, false);
  assert.equal(harness.readiness().secondary.missingReason, 'same-primary-track');
  await interceptor.loadLanguageDataFromCache('en', 'secondary');
  await interceptor.ensureLanguageAvailable('en', 'secondary');
  assert.equal(await interceptor.trySecondaryDomRecovery('same-track-recovery'), false);
  assert.equal(interceptor.secondarySubtitles.length, 0);
  assert.equal(harness.render().secondaryText, '');
  assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-') || call.variant === 'current-language'), false);
  const callsBeforePrimaryChange = harness.playbackCalls().length;
  interceptor.configBridge = { async setSubtitleLanguages() {} };
  await interceptor.setLanguages('zh-Hant', 'auto');
  assert.equal(harness.readiness().secondary.ready, true);
  assert.equal(harness.render().secondaryText, 'primary');
  assert.equal(harness.playbackCalls().length, callsBeforePrimaryChange);
});

test('auto original and manual-fallback success caches preserve same-track suppression through real polls and primary-only cache restoration', async () => {
  for (const [initiallySuppressed, manualFallback] of [[true, false], [false, false], [true, true], [false, true]]) {
    const harness = await createTTMLHarness({ prepareSecondary: false, realContextPoll: true });
    const interceptor = harness.interceptor();
    interceptor.setupEventHandlers();
    interceptor.primaryLanguage = initiallySuppressed ? 'en' : 'zh-Hant';
    let preferenceReads = 0;
    interceptor.configBridge = {
      async setSubtitleLanguages() {},
      async readLastManualSecondaryLanguage() { preferenceReads += 1; return 'en'; }
    };
    interceptor.dualSubtitleEnabled = false;
    captureActiveEpisode(harness, 'episode-A', 'A');
    interceptor.applyConfiguredSecondaryLanguage('auto');
    harness.setPlaybackResult('original-language', manualFallback ? {
      ok: false, error: { kind: 'domain-rejected', code: 'original-language-unavailable', retryable: false }
    } : { ok: true, value: { variant: 'original-language', originalLanguage: {
      status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en']
    } } });
    interceptor.dualSubtitleEnabled = true;
    interceptor.isActive = true;
    interceptor.isInitialized = true;
    const initialResult = await interceptor.ensureSecondaryLanguageAvailableOnce('initial');
    assert.equal(initialResult.success, true);
    interceptor.setLanguageAcquisitionResult('secondary', initialResult);
    await harness.settleRuntime();
    assert.equal(harness.runtimePublications.at(-1)?.payload.snapshot.status, 'ready');
    assert.equal(harness.runtimePublications.at(-1)?.payload.snapshot.isManualFallback, manualFallback);
    const readyReason = manualFallback ? 'last-manual-subtitles-ready' : 'original-language-subtitles-ready';
    assert.equal(harness.readiness().secondary.resolution.status, 'ready');
    assert.equal(harness.readiness().secondary.resolution.reason, initiallySuppressed ? 'same-primary-track' : readyReason);
    assert.equal(interceptor.getStatus().configuredSecondaryLanguage, 'auto');
    assert.equal(interceptor.getStatus().effectiveSecondaryLanguage, 'en');
    assert.deepEqual(Array.from(harness.readiness().secondary.originalLanguages), manualFallback ? [] : ['en']);
    if (initiallySuppressed) {
      assert.equal(initialResult.source, 'suppressed');
      assert.equal(initialResult.reason, 'same-primary-track');
    }
    const attempts = () => interceptor.debugEvents.filter(event => event.type === 'AUTO_SECONDARY_ATTEMPT').length;
    const secondaryCalls = () => harness.playbackCalls().filter(call => call.variant !== 'context-snapshot').length;
    const callsAfterSuccess = secondaryCalls();
    const primaryChanges = initiallySuppressed ? ['zh-Hant', 'en', 'zh-Hant', 'en'] : ['en', 'zh-Hant', 'en', 'zh-Hant'];
    for (const primaryLanguage of primaryChanges) {
      await interceptor.setLanguages(primaryLanguage, 'auto');
      const suppressed = primaryLanguage === 'en';
      assert.equal(harness.readiness().secondary.ready, !suppressed);
      assert.equal(harness.readiness().secondary.resolution.status, 'ready');
      assert.equal(harness.readiness().secondary.resolution.reason,
        suppressed ? 'same-primary-track' : readyReason);
      await harness.settleRuntime();
      assert.equal(harness.runtimePublications.at(-1)?.payload.snapshot.reason, suppressed ? 'same-primary-track' : readyReason);
      assert.equal(harness.runtimePublications.at(-1)?.payload.snapshot.isManualFallback, manualFallback);
      const label = formatSecondaryRuntimeStatus('auto', harness.runtimePublications.at(-1).payload.snapshot);
      assert.equal(label.includes('與主要字幕同軌，已省略'), suppressed);
      assert.equal(label.includes('使用上次手動語言'), manualFallback);
      assert.equal(label.includes('目前無法讀取原始語言'), manualFallback);
      assert.equal(harness.render().secondaryText, suppressed ? '' : 'A secondary');
      assert.equal(harness.readiness().primary.ready, true);
      interceptor.applyDualSubtitleEnabled(false);
      interceptor.applyDualSubtitleEnabled(true);
      for (let poll = 0; poll < 4; poll += 1) await harness.poll();
      await harness.settleRuntime();
      const reenabled = harness.runtimePublications.at(-1)?.payload.snapshot;
      assert.equal(reenabled?.status, 'ready', 'a fresh poll must reauthorize completed context cache after off/on');
      assert.equal(reenabled.effectiveLanguage, 'en');
      assert.equal(reenabled.reason, suppressed ? 'same-primary-track' : readyReason);
      assert.equal(reenabled.isManualFallback, manualFallback);
      assert.equal(await interceptor.ensureSecondaryLanguageAvailableOnce('ordinary-reload'), initialResult);
      assert.equal(harness.readiness().secondary.ready, !suppressed);
      assert.equal(secondaryCalls(), callsAfterSuccess, 'primary-only changes and stable polls must not resolve, select or switch again');
      assert.equal(attempts(), 1, 'suppression is a successful result, not a retryable missing slot');
    }
    assert.equal(interceptor.debugEvents.some(event => event.type === 'AUTO_SECONDARY_ATTEMPT_FAILED'), false);
    assert.equal(harness.internalEvents.some(event => event.reason === 'language-acquisition-failed'), false);
    assert.equal(preferenceReads, manualFallback ? 1 : 0);
    assert.equal(harness.playbackCalls().filter(call => call.variant === 'original-language').length, 1);
  }
});

test('runtime status producer publishes unresolved/negative/manual changes and never re-labels late old-context resolution', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  interceptor.isActive = true;
  interceptor.isInitialized = true;
  interceptor.applyConfiguredSecondaryLanguage('auto');
  await harness.settleRuntime();
  assert.equal(harness.runtimePublications.at(-1)?.payload.snapshot.status, 'resolving');
  for (const status of ['unknown', 'ambiguous']) {
    interceptor.applyConfiguredSecondaryLanguage('en');
    interceptor.applyConfiguredSecondaryLanguage('auto');
    harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: {
      status, reason: status === 'unknown' ? 'no-native-audio' : 'multiple-native-languages', languages: []
    } } });
    await interceptor.resolveAutoSecondaryLanguage();
    await harness.settleRuntime();
    assert.equal(harness.runtimePublications.at(-1).payload.snapshot.status, status);
    assert.equal(harness.runtimePublications.at(-1).payload.snapshot.effectiveLanguage, null);
  }
  interceptor.applyConfiguredSecondaryLanguage('en');
  interceptor.applyConfiguredSecondaryLanguage('auto');
  let release;
  harness.setPlaybackResult('original-language', () => new Promise(resolve => { release = resolve; }));
  const pending = interceptor.resolveAutoSecondaryLanguage();
  harness.switchPlayback('episode-B');
  interceptor.applyConfiguredSecondaryLanguage('ja');
  await harness.settleRuntime();
  const latest = harness.runtimePublications.at(-1).payload;
  assert.equal(latest.snapshot.videoId, 'episode-B');
  assert.equal(latest.snapshot.status, 'manual');
  assert.equal(latest.snapshot.effectiveLanguage, 'ja');
  release({ ok: true, value: { variant: 'original-language', originalLanguage: {
    status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en']
  } } });
  await pending;
  await harness.settleRuntime();
  assert.equal(harness.runtimePublications.at(-1).payload.sequence, latest.sequence);
  assert.equal(harness.runtimePublications.some(item => item.payload.snapshot.videoId === 'episode-B' && item.payload.snapshot.status === 'ready'), false);
});

test('runtime publisher retries after a context transition blocks its delayed initial import', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const harness = await createTTMLHarness({ prepareSecondary: false, runtimeImportGate: () => gate });
  const interceptor = harness.interceptor();
  interceptor.isActive = true;
  interceptor.isInitialized = true;
  interceptor.applyConfiguredSecondaryLanguage('auto');
  harness.setContextState('transitioning');
  release();
  await harness.settleRuntime();
  assert.equal(harness.runtimePublications.length, 0);
  harness.setContextState('ready');
  interceptor.dispatchSubtitleReadinessChanged('context-ready');
  await harness.settleRuntime();
  assert.equal(harness.runtimePublications.at(-1)?.payload.snapshot.status, 'resolving');
});

test('recreated MAIN interceptors keep publication ordering in the same isolated owner lifetime', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const first = harness.interceptor();
  first.isActive = true;
  first.isInitialized = true;
  first.applyConfiguredSecondaryLanguage('auto');
  await harness.settleRuntime();
  const firstSequence = harness.runtimePublications.at(-1).payload.sequence;
  const second = harness.createInterceptor();
  second.isActive = true;
  second.isInitialized = true;
  second.applyConfiguredSecondaryLanguage('auto');
  await harness.settleRuntime();
  assert.ok(harness.runtimePublications.at(-1).payload.sequence > firstSequence);
});

test('context publication observes synchronous secondary cleanup before reload and cannot label delayed fallback ready as the new video', async () => {
  for (const update of [
    { videoId: 'episode-B', sessionId: 'watch-episode-B', epoch: 2 },
    { sessionId: 'watch-episode-A-new' },
    { epoch: 2 }
  ]) {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const harness = await createTTMLHarness({ runtimeImportGate: () => gate });
    const interceptor = harness.interceptor();
    interceptor.primaryLanguage = 'en';
    interceptor.dualSubtitleEnabled = false;
    captureActiveEpisode(harness, 'episode-A', 'A');
    interceptor.dualSubtitleEnabled = true;
    interceptor.applyConfiguredSecondaryLanguage('auto');
    interceptor.configBridge = { async readLastManualSecondaryLanguage() { return 'en'; } };
    harness.setPlaybackResult('original-language', { ok: false, error: {
      kind: 'domain-rejected', code: 'original-language-unavailable', retryable: false
    } });
    const result = await interceptor.ensureSecondaryLanguageAvailableOnce('fallback-A');
    interceptor.setLanguageAcquisitionResult('secondary', result);
    assert.equal(result.reason, 'same-primary-track');
    interceptor.isInitialized = true;
    interceptor.isActive = true;
    void interceptor.publishSecondaryRuntimeStatus();
    const primary = interceptor.primarySubtitles;
    const primaryMeta = interceptor.primarySubtitleMeta;
    let reloads = 0;
    let earlyDiscovery = 0;
    // 此處只隔離 primary 的既有 stale-slot gate，觀察 context 同步失效與發布的邊界。
    interceptor.tryStartPrimaryDiscovery = () => {
      earlyDiscovery++;
      assert.equal(interceptor.secondarySubtitles.length, 0);
      assert.equal(interceptor.effectiveSecondaryLanguage, null);
      assert.equal(interceptor.primarySubtitles, primary);
      return false;
    };
    interceptor.loadInterceptedSubtitles = async () => {
      reloads++;
      assert.equal(interceptor.secondarySubtitles.length, 0);
      assert.equal(interceptor.effectiveSecondaryLanguage, null);
    };
    interceptor.setupEventHandlers();
    harness.changeContext(update);
    assert.equal(earlyDiscovery, 1);
    assert.equal(reloads, 0, 'context invalidation is synchronous, reload is still scheduled');
    assert.equal(interceptor.secondarySubtitles.length, 0);
    assert.equal(interceptor.secondaryTimeIndex, null);
    assert.equal(interceptor.secondarySubtitleMeta, null);
    assert.equal(interceptor.selectedSecondaryTrack, null);
    assert.equal(interceptor.effectiveSecondaryLanguage, null);
    assert.equal(interceptor.primarySubtitles, primary);
    assert.equal(interceptor.primarySubtitleMeta, primaryMeta);
    release();
    await harness.settleRuntime();
    assert.equal(harness.runtimePublications.length, 1);
    const publication = harness.runtimePublications[0].payload;
    assert.equal(publication.context.videoId, update.videoId || 'episode-A');
    assert.equal(publication.context.sessionId, update.sessionId || 'watch-episode-A');
    assert.equal(publication.context.epoch, update.epoch || 1);
    assert.equal(publication.snapshot.status, 'resolving');
    assert.equal(publication.snapshot.effectiveLanguage, null);
    assert.equal(publication.snapshot.isManualFallback, false);
    assert.deepEqual(publication.snapshot.quality, { isCC: false, degraded: false });
    assert.equal(formatSecondaryRuntimeStatus('auto', publication.snapshot), '自動：解析中…');
    interceptor.stop();
    await harness.settleRuntime();
  }
});

test('DOM emergency invalidation replaces a delayed ready publication without reviving secondary or changing primary data', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const harness = await createTTMLHarness({ runtimeImportGate: () => gate });
  const interceptor = harness.interceptor();
  interceptor.dualSubtitleEnabled = false;
  captureActiveEpisode(harness, 'episode-A', 'A');
  interceptor.dualSubtitleEnabled = true;
  interceptor.applyConfiguredSecondaryLanguage('auto');
  harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: {
    status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en']
  } } });
  await interceptor.ensureSecondaryLanguageAvailableOnce('ready-before-emergency');
  interceptor.isInitialized = true;
  interceptor.isActive = true;
  void interceptor.publishSecondaryRuntimeStatus();
  const primary = interceptor.primarySubtitles;
  assert.equal((await harness.enterDomEmergency('page-script-unavailable')).currentMode, 'dom');
  release();
  await harness.settleRuntime();
  assert.equal(harness.runtimePublications.length, 1);
  const snapshot = harness.runtimePublications[0].payload.snapshot;
  assert.equal(snapshot.status, 'unavailable');
  assert.equal(snapshot.effectiveLanguage, null);
  assert.equal(snapshot.isManualFallback, false);
  assert.equal(interceptor.secondarySubtitles.length, 0);
  assert.equal(interceptor.primarySubtitles, primary);
  assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);
});

test('a delayed ready publication cannot borrow a new resolution generation after dual mode is disabled and reenabled in the same context', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const harness = await createTTMLHarness({ runtimeImportGate: () => gate });
  const interceptor = harness.interceptor();
  interceptor.dualSubtitleEnabled = false;
  captureActiveEpisode(harness, 'episode-A', 'A');
  interceptor.dualSubtitleEnabled = true;
  interceptor.applyConfiguredSecondaryLanguage('auto');
  harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: {
    status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en']
  } } });
  await interceptor.ensureSecondaryLanguageAvailableOnce('ready-before-disable');
  interceptor.isInitialized = true;
  interceptor.isActive = true;
  void interceptor.publishSecondaryRuntimeStatus();
  interceptor.applyDualSubtitleEnabled(false);
  interceptor.applyDualSubtitleEnabled(true);
  release();
  await harness.settleRuntime();
  assert.equal(harness.runtimePublications.length, 0, 'old ready snapshot must not gain authority from the reenabled lifecycle');
  interceptor.dispatchSubtitleReadinessChanged('reenabled');
  await harness.settleRuntime();
  assert.equal(harness.runtimePublications.at(-1)?.payload.snapshot.status, 'resolving');
  const callsBeforeFreshInvocation = harness.playbackCalls().length;
  await interceptor.ensureSecondaryLanguageAvailableOnce('fresh-reenabled-invocation');
  await harness.settleRuntime();
  assert.equal(harness.runtimePublications.at(-1)?.payload.snapshot.status, 'ready');
  assert.equal(harness.runtimePublications.at(-1)?.payload.snapshot.effectiveLanguage, 'en');
  assert.equal(harness.playbackCalls().length, callsBeforeFreshInvocation);
  interceptor.stop();
  await harness.settleRuntime();
});

test('same-language different-source captures promote secondary independently without replacing the primary CC slot', async () => {
  const harness = await createTTMLHarness();
  const interceptor = harness.interceptor();
  interceptor.primaryLanguage = 'en';
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'en', text: 'primary CC', trackId: 'en-cc' });
  interceptor.dualSubtitleEnabled = true;
  harness.capture({ videoId: 'episode-A', language: 'en', text: 'secondary full', trackId: 'en-track' });
  assert.equal(harness.readiness().primary.trackId, 'en-cc');
  assert.equal(harness.readiness().secondary.trackId, 'en-track');
  assert.equal(harness.readiness().secondary.ready, true);
  assert.equal(harness.render().primaryText, 'primary CC');
  assert.equal(harness.render().secondaryText, 'secondary full');
});

test('primary-only changes suppress and restore retained secondary data without resolution, downloads or track switches', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  interceptor.configBridge = { async setSubtitleLanguages() {} };
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary zh' });
  harness.capture({ videoId: 'episode-A', language: 'en', text: 'original en' });
  interceptor.applyConfiguredSecondaryLanguage('auto');
  harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language',
    originalLanguage: { status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en'] } } });
  interceptor.dualSubtitleEnabled = true;
  await interceptor.ensureSecondaryLanguageAvailableOnce('initial');
  assert.equal(harness.render().secondaryText, 'original en');
  interceptor.isInitialized = true;
  interceptor.isActive = true;
  harness.playbackCalls().length = 0;
  await interceptor.setLanguages('en', 'auto');
  assert.equal(harness.readiness().primary.trackId, 'en-track');
  assert.equal(interceptor.secondarySubtitles.length, 0);
  assert.equal(harness.render().secondaryText, '');
  await interceptor.setLanguages('zh-Hant', 'auto');
  assert.equal(harness.readiness().secondary.ready, true);
  assert.equal(harness.render().secondaryText, 'original en');
  assert.equal(harness.playbackCalls().length, 0);
});

test('same-language distinct primary CC and secondary full tracks survive cache acquisition and readiness independently', async () => {
  const harness = await createTTMLHarness();
  const interceptor = harness.interceptor();
  interceptor.primaryLanguage = 'en';
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'en', text: 'primary CC', trackId: 'en-cc' });
  harness.capture({ videoId: 'episode-A', language: 'en', text: 'cached full', trackId: 'en-track' });
  interceptor.dualSubtitleEnabled = true;
  const result = await interceptor.ensureSecondaryLanguageAvailableOnce('same-language-cache');
  assert.equal(result.success, true);
  assert.equal(harness.readiness().primary.trackId, 'en-cc');
  assert.equal(harness.readiness().secondary.trackId, 'en-track');
  assert.equal(harness.render().secondaryText, 'cached full');
  assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);
});

test('either missing track identity suppresses only canonical exact language, not a shared base', async () => {
  for (const [primaryId, secondaryId] of [[null, 'en-track'], ['en-cc', null], [null, null]]) {
    for (const [primaryLanguage, suppressed] of [['EN', true], ['en-US', false]]) {
      const harness = await createTTMLHarness({ prepareSecondary: false });
      const interceptor = harness.interceptor();
      harness.setPlaybackResult('available-languages', { ok: true, value: { variant: 'available-languages', languages: [
        { code: 'en', trackId: secondaryId, trackType: 'PRIMARY', rawTrackType: 'SUBTITLES',
          isNoneTrack: false, isForcedNarrative: false }
      ] } });
      await interceptor.prepareSecondaryTrack();
      interceptor.primaryLanguage = primaryLanguage;
      interceptor.dualSubtitleEnabled = false;
      harness.capture({ videoId: 'episode-A', language: primaryLanguage, text: 'primary', trackId: primaryId });
      harness.capture({ videoId: 'episode-A', language: 'en', text: 'full', trackId: secondaryId });
      interceptor.dualSubtitleEnabled = true;
      const result = await interceptor.ensureSecondaryLanguageAvailableOnce('identity-fallback');
      assert.equal(result.success, true);
      assert.equal(harness.readiness().secondary.ready, !suppressed);
      assert.equal(harness.render().secondaryText, suppressed ? '' : 'full');
      assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);
    }
  }
});

test('new video, session and epoch contexts immediately clear only secondary runtime before any reload or render', async () => {
  for (const update of [
    { videoId: 'episode-B', sessionId: 'watch-episode-B', epoch: 2 },
    { sessionId: 'watch-episode-A-new' },
    { epoch: 2 },
    { state: 'transitioning' },
    { state: 'unavailable', videoId: null, sessionId: null }
  ]) {
    const harness = await createTTMLHarness();
    const interceptor = harness.interceptor();
    interceptor.dualSubtitleEnabled = false;
    captureActiveEpisode(harness, 'episode-A', 'A');
    interceptor.dualSubtitleEnabled = true;
    interceptor.applyConfiguredSecondaryLanguage('auto');
    harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: {
      status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en']
    } } });
    await interceptor.ensureSecondaryLanguageAvailableOnce('seed');
    assert.equal(harness.readiness().secondary.ready, true);
    const primary = interceptor.primarySubtitles;
    const primaryMeta = interceptor.primarySubtitleMeta;
    interceptor.setupEventHandlers();
    harness.changeContext(update);
    assert.equal(interceptor.secondarySubtitles.length, 0);
    assert.equal(interceptor.secondaryTimeIndex, null);
    assert.equal(interceptor.secondarySubtitleMeta, null);
    assert.equal(interceptor.effectiveSecondaryLanguage, null);
    assert.equal(interceptor.selectedSecondaryTrack, null);
    assert.equal(interceptor.primarySubtitles, primary);
    assert.equal(interceptor.primarySubtitleMeta, primaryMeta);
    interceptor.stop();
  }
});

test('auto secondary resolves Japanese original language into the selected full track, cache and render without persisting inferred settings', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  const writes = [];
  interceptor.configBridge = { async setSubtitleLanguages(...languages) { writes.push(languages); } };
  await interceptor.setLanguages('zh-Hant', 'auto');
  const full = { code: 'ja', trackId: 'ja-full', trackType: 'PRIMARY', rawTrackType: 'SUBTITLES',
    isNoneTrack: false, isForcedNarrative: false };
  harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language',
    originalLanguage: { status: 'resolved', reason: 'native-audio-language', baseLanguage: 'ja', languages: ['ja'] } } });
  harness.setPlaybackResult('available-languages', { ok: true, value: { variant: 'available-languages', languages: [
    { ...full, trackId: 'ja-forced', isForcedNarrative: true },
    { ...full, trackId: 'ja-none', isNoneTrack: true },
    { ...full, trackId: 'ja-cc', trackType: 'ASSISTIVE', rawTrackType: 'CLOSEDCAPTIONS' }, full
  ] } });
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: '主要字幕' });
  harness.capture({ videoId: 'episode-A', language: 'ja', text: '日本語 CC', trackId: 'ja-cc' });
  harness.capture({ videoId: 'episode-A', language: 'ja', text: '日本語', trackId: 'ja-full' });
  interceptor.dualSubtitleEnabled = true;
  const result = await interceptor.ensureSecondaryLanguageAvailableOnce('auto-japanese');
  assert.equal(result.success, true);
  assert.equal(interceptor.getStatus().configuredSecondaryLanguage, 'auto');
  assert.equal(interceptor.getStatus().effectiveSecondaryLanguage, 'ja');
  assert.equal(interceptor.getStatus().selectedSecondaryTrack.trackId, 'ja-full');
  assert.equal(interceptor.getStatus().secondaryResolution.status, 'ready');
  assert.deepEqual(harness.render(), { primaryText: '主要字幕', secondaryText: '日本語', secondaryLanguage: 'ja' });
  assert.equal(harness.readiness().secondary.ready, true);
  assert.deepEqual(writes, [['zh-Hant', 'auto']]);
  assert.deepEqual(harness.playbackCalls().filter(call => call.variant === 'original-language'), [{
    variant: 'original-language', payload: {}, expected: { videoId: 'episode-A', sessionId: 'watch-episode-A', epoch: 1 }
  }]);
  assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);
});

test('auto secondary intercepted after primary defer publishes ready instead of caching a permanent resolving success', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  interceptor.applyConfiguredSecondaryLanguage('auto');
  interceptor.isInitialized = true;
  interceptor.isActive = true;
  interceptor.setupEventHandlers();
  harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: {
    status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en']
  } } });
  harness.setPlaybackResult('available-languages', { ok: true, value: { variant: 'available-languages', languages: [{ code: 'en', trackId: 'en-track',
    trackType: 'PRIMARY', rawTrackType: 'SUBTITLES', isNoneTrack: false, isForcedNarrative: false }] } });
  const deferred = await interceptor.ensureSecondaryLanguageAvailableOnce('next-episode-before-primary');
  assert.equal(deferred.reason, 'deferred-primary-not-ready');
  // Netflix 已攔截目標字幕後，下一個取得入口應完成狀態，而不是重新切軌。
  harness.capture({ videoId: 'episode-A', language: 'en', text: 'Original subtitles', trackId: 'en-track' });
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: '主要字幕' });
  const result = await interceptor.ensureSecondaryLanguageAvailableOnce('next-episode-interception');
  assert.equal(result.success, true);
  assert.equal(result.source, 'already-ready');
  assert.equal(harness.readiness().secondary.ready, true);
  assert.equal(interceptor.getStatus().secondaryResolution.status, 'ready');
  assert.equal(interceptor.getStatus().secondaryResolution.reason, 'original-language-subtitles-ready');
  await harness.poll();
  await harness.settleRuntime();
  assert.equal(harness.runtimePublications.at(-1).payload.snapshot.status, 'ready');
  assert.equal(formatSecondaryRuntimeStatus('auto', harness.runtimePublications.at(-1).payload.snapshot), '自動：English');
  assert.equal(harness.playbackCalls().filter(call => call.variant === 'original-language').length, 1);
  assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);
  assert.deepEqual(harness.render(), { primaryText: '主要字幕', secondaryText: 'Original subtitles', secondaryLanguage: 'en' });
  interceptor.stop();
});

test('a DOM-verified generic primary lets auto secondary render from the warm pool without switching tracks', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  const requestInfo = createRequestInfo('episode-A', 'zh-Hant');
  const primaryText = '原生畫面上比對成功的字幕';
  const secondaryText = 'English subtitles already in the pool';
  harness.changeContext({ currentTrack: requestInfo.currentTrackAtRequest });
  harness.setPlaybackResult('current-language', { ok: true, value: {
    variant: 'current-language', language: requestInfo.currentTrackAtRequest
  } });
  harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: {
    status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en']
  } } });
  interceptor.applyConfiguredSecondaryLanguage('auto');
  const primaryKey = harness.capture({ videoId: 'episode-A', language: 'zh', text: primaryText });
  const englishKey = harness.capture({ videoId: 'episode-A', language: 'en', text: secondaryText, trackId: 'en-track' });

  const beforeMatch = await interceptor.ensureSecondaryLanguageAvailableOnce('before-native-dom-match');
  assert.equal(beforeMatch.reason, 'deferred-primary-not-ready');
  assert.equal(harness.readiness().primary.ready, false);
  assert.equal(harness.readiness().secondary.ready, false);

  interceptor.handleDomMatchResult({ matched: true, result: {
    cacheKey: primaryKey, language: 'zh', rawContent: primaryText, requestInfo,
    score: 1, domText: primaryText, cueText: primaryText
  } });
  assert.equal(harness.readiness().primary.ready, true);
  const afterMatch = await interceptor.ensureSecondaryLanguageAvailableOnce('after-native-dom-match');
  assert.equal(afterMatch.success, true, afterMatch.reason);
  assert.equal(afterMatch.source, 'cache');
  assert.equal(harness.readiness().secondary.cacheKey, englishKey);
  assert.deepEqual(harness.render(), { primaryText, secondaryText, secondaryLanguage: 'en' });
  assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);
  assert.deepEqual(await harness.readPageRawCacheKeys(), [primaryKey, englishKey]);

  assert.equal(interceptor.isLanguageSlotReady('zh-Hans', 'primary'), false);
  harness.setContextState('transitioning');
  assert.equal(harness.readiness().primary.ready, false);
  harness.setContextState('ready');
  harness.changeContext({ sessionId: 'watch-other-session' });
  assert.equal(harness.readiness().primary.ready, false);
  harness.changeContext({ sessionId: requestInfo.sessionIdAtRequest, epoch: 2 });
  assert.equal(harness.readiness().primary.ready, false);
  harness.changeContext({ videoId: 'episode-B', epoch: 1 });
  assert.equal(harness.readiness().primary.ready, false);
});

test('primary discovery renders a preloaded generic track only after confirming it belongs to the new episode', async t => {
  const harness = await createTTMLHarness({ realDomMatcher: true });
  t.after(() => harness.stop());
  const interceptor = harness.interceptor();
  interceptor.applyDualSubtitleEnabled(false);
  const commonText = '我們走吧';
  const newText = '火車快要進站了';
  function captureFromA(trackId, secondText) {
    return harness.capture({ videoId: 'episode-A', language: 'zh', trackId, text: JSON.stringify([
      { startTime: 0, endTime: 2, text: commonText },
      { startTime: 4, endTime: 6, text: secondText }
    ]) });
  }
  captureFromA('old-track', '今天一起上山');
  const preloadKey = captureFromA('zh-track', newText);
  harness.switchPlayback('episode-B');
  harness.changeContext({ currentTrack: { code: 'zh-Hant', trackId: 'zh-track' } });

  harness.setNativeSubtitleText(commonText);
  interceptor.startPrimaryDiscovery();
  await harness.settleRuntime();
  assert.equal(harness.readiness().primary.ready, false);
  assert.equal(harness.render().primaryText, '');

  harness.setTimestamp(5);
  harness.setNativeSubtitleText(newText);
  await interceptor.tryPrimaryDiscoveryMatch();
  assert.equal(harness.readiness().primary.ready, true);
  assert.equal(harness.readiness().primary.cacheKey, preloadKey);
  assert.equal(harness.render().primaryText, newText);
  assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);
});

test('the first live TTML retries a primary switch blocked by an empty track list without waiting for a context poll', async t => {
  for (const epochChanged of [false, true]) {
    await t.test(epochChanged ? 'ignores the previous epoch’s failure' : 'retries once for the current watch session', async t => {
      const harness = await createTTMLHarness({ prepareSecondary: false });
      t.after(() => harness.stop());
      const interceptor = harness.interceptor();
      const videoId = '81234567';
      const context = { videoId, sessionId: `watch-${videoId}`, epoch: 1 };
      await harness.changeContext(context);
      interceptor.isActive = true;
      interceptor.applyDualSubtitleEnabled(false);
      const original = { bcp47: 'en', trackId: 'en-track', isForcedNarrative: false };
      const primary = { bcp47: 'zh-Hant', trackId: 'zh-track', isForcedNarrative: false };
      const tracks = [];
      const page = createPrivatePlaybackPage({
        context, tracks, startingTrack: original,
        async afterSet(track) {
          if (track === primary) harness.capture({ videoId, language: 'zh-Hant', text: 'primary', trackId: primary.trackId });
        }
      });
      for (const variant of ['current-language', 'switch-language', 'switch-track']) {
        harness.setPlaybackResult(variant, input => page.perform(input.variant, input.payload, input.expected));
      }
      const switchCalls = () => harness.playbackCalls().filter(call => call.variant === 'switch-language').length;
      const blocked = await interceptor.ensureLanguageAvailable('zh-Hant', 'primary');
      assert.equal(blocked.reason, 'timed-text-track-list-not-ready');
      assert.equal(switchCalls(), 1);
      assert.deepEqual(page.mutations, []);

      tracks.push(original, primary);
      if (epochChanged) await harness.changeContext({ epoch: 2 });
      harness.capture({ videoId, language: 'en', text: 'An old session', sessionVideoId: 'old' });
      await harness.settleRuntime();
      assert.equal(switchCalls(), 1);
      harness.capture({ videoId, language: 'en', text: 'The actual native track' });
      harness.capture({ videoId, language: 'en', text: 'Repeated capture' });
      await harness.settleRuntime();

      assert.equal(switchCalls(), epochChanged ? 1 : 2);
      assert.equal(harness.readiness().primary.ready, !epochChanged);
      assert.equal(interceptor.debugEvents.filter(event => event.type === 'PRIMARY_TRACK_LIST_RETRY_AFTER_LIVE_TTML').length,
        epochChanged ? 0 : 1);
      assert.deepEqual(page.mutations, epochChanged ? [] : ['zh-track', 'en-track']);
      assert.equal(page.current(), original);
    });
  }
});

test('primary acquisition can use the current viewable’s active TTML before any native cue', async t => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  t.after(() => harness.stop());
  const interceptor = harness.interceptor();
  const videoId = '70236040';
  await harness.changeContext({ videoId, sessionId: `watch-${videoId}` });
  interceptor.applyDualSubtitleEnabled(false);
  interceptor.isActive = true;
  const body = '<tt xmlns="http://www.w3.org/ns/ttml" xml:lang="zh"><body><p begin="49s" end="52s">片頭</p></body></tt>';
  const activeTrack = {
    bcp47: 'zh-Hant', trackId: 'same-id-in-several-episodes', rawTrackType: 'SUBTITLES', downloadableId: '12895',
    subsManager: { manager: { _stream: { _ttml: body } } }
  };
  const viewable = { movieId: Number(videoId), tracks: { timedTextTrack: activeTrack } };
  const directory = new Map([[Number(videoId), viewable]]);
  const internalPlayer = { segment: { movieId: Number(videoId) }, playback: {
    timedTextManager: { currentTrack: activeTrack }, playbackViewablesDataByMovieId: directory
  } };
  const page = createPrivatePlaybackPage({
    context: harness.readiness().context, tracks: [activeTrack], startingTrack: activeTrack,
    readInternalPlayer: () => internalPlayer
  });
  harness.setPlaybackResult('active-primary-ttml', ({ payload, expected }) => page.perform('active-primary-ttml', payload, expected));
  harness.setPlaybackResult('current-language', ({ expected }) => page.perform('current-language', {}, expected));
  harness.setPlaybackResult('switch-language', () => ({ ok: false, error: { kind: 'domain-rejected', code: 'unexpected-switch' } }));

  const available = await interceptor.ensureLanguageAvailable('zh-Hant', 'primary');
  assert.equal(available.success, true);
  assert.equal(available.source, 'active-player-track');
  assert.equal(harness.readiness().primary.ready, true);
  assert.equal(harness.readiness().primary.trackId, activeTrack.trackId);
  assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);

  const { sessionId, epoch } = harness.readiness().context;
  const read = () => page.perform('active-primary-ttml', { languageCode: 'zh-Hant' }, { videoId, sessionId, epoch });
  // 相鄰集可以共用 trackId，但不能沿用另一集的下載內容。
  viewable.tracks.timedTextTrack = { ...activeTrack, downloadableId: '12896' };
  assert.equal((await read()).error?.code, 'active-primary-ttml-unavailable');
  viewable.tracks.timedTextTrack = activeTrack;
  activeTrack.isImageBased = true;
  assert.equal((await read()).error?.code, 'active-primary-ttml-unavailable');
  activeTrack.isImageBased = false;
  activeTrack.isForcedNarrative = true;
  assert.equal((await read()).error?.code, 'active-primary-ttml-unavailable');
  activeTrack.isForcedNarrative = false;

  const stream = activeTrack.subsManager.manager._stream;
  stream._ttml = body.replace('xml:lang="zh"', 'xml:lang="zh-Hans"');
  assert.equal((await read()).error?.code, 'active-primary-ttml-unavailable');
  Object.defineProperty(stream, '_ttml', { get() {
    internalPlayer.segment.movieId = Number(videoId) + 1;
    return body;
  } });
  assert.equal((await read()).error?.kind, 'stale-context');
});

test('secondary acquisition reads only the newly selected track’s internal TTML and keeps the existing fallback and restore', async t => {
  for (const scenario of ['internal hit', 'missing TTML', 'empty parse', 'foreign track object', 'downloadable changed',
    'user switched during setter', 'user switched before delivery', 'user switched away and back',
    'episode changed before delivery', 'epoch changed before delivery']) {
    await t.test(scenario, async t => {
      const body = '<tt xml:lang="en"><body><p begin="0s" end="2s">Selected subtitles</p></body></tt>';
      const harness = await createTTMLHarness({
        prepareSecondary: false,
        parseRawSubtitle: scenario === 'empty parse' ? rawContent => ({
          subtitles: rawContent === body ? [] : [{ startTime: 0, endTime: 60, text: rawContent }], regionConfigs: {}
        }) : null
      });
      t.after(() => harness.stop());
      const interceptor = harness.interceptor();
      const videoId = '81234567';
      const context = { videoId, sessionId: `watch-${videoId}`, epoch: 1 };
      await harness.changeContext(context);
      interceptor.applyDualSubtitleEnabled(false);
      const primaryKey = harness.capture({ videoId, language: 'zh-Hant', text: 'primary' });
      interceptor.applyDualSubtitleEnabled(true);

      const target = { bcp47: 'en', trackId: 'en-track', rawTrackType: 'SUBTITLES', downloadableId: '12895' };
      const primary = { ...target, bcp47: 'zh-Hant', trackId: 'zh-track' };
      const user = { ...target, trackId: 'user-en-cc', downloadableId: '12896' };
      let selectNative;
      const timedTextManager = { currentTrack: primary };
      const viewable = { movieId: Number(videoId), tracks: { audioTrack: {
        timedTextTrackList: [primary, scenario === 'foreign track object' ? { ...target, downloadableId: '12894' } : target, user]
      } } };
      const playback = { timedTextManager, playbackViewablesDataByMovieId: new Map([[Number(videoId), viewable]]) };
      let internalReads = 0;
      target.subsManager = { manager: { _stream: { get _ttml() {
        internalReads += 1;
        if (scenario === 'downloadable changed') target.downloadableId = '12895:replaced';
        return scenario === 'missing TTML' ? undefined : body;
      } } } };
      user.subsManager = target.subsManager;
      const page = createPrivatePlaybackPage({
        context, tracks: [primary, target, user], startingTrack: primary,
        readInternalPlayer: () => ({ segment: { movieId: Number(videoId) }, playback }),
        async afterSet(track, select) {
          selectNative = value => { select(value); timedTextManager.currentTrack = value; };
          selectNative(track);
          if (track === target) {
            assert.ok([...interceptor.acquisitionWaiters.values()].some(waiter => waiter.trackId === target.trackId));
            if (scenario === 'user switched during setter') selectNative(user);
          }
        }
      });
      const switchedAwayAndBack = scenario === 'user switched away and back';
      let observedUserTrack = false;
      harness.setPlaybackResult('switch-track', input => page.perform(input.variant, input.payload, input.expected));
      harness.setPlaybackResult('current-language', async input => {
        const result = await page.perform(input.variant, input.payload, input.expected);
        if (switchedAwayAndBack && result.value?.language?.trackId === user.trackId) {
          // SubPal 已讀到使用者選的另一軌；在本次取得收尾前，使用者又選回目標軌。
          observedUserTrack = true;
          selectNative(target);
        }
        return result;
      });
      let readResult;
      let fallbackKey;
      let waiterResult;
      const waitForInterception = interceptor.waitForInterception.bind(interceptor);
      interceptor.waitForInterception = async (...args) => {
        waiterResult = await waitForInterception(...args);
        return waiterResult;
      };
      const captureFallback = () => {
        fallbackKey = harness.capture({ videoId, language: 'en', text: 'intercepted', trackId: target.trackId });
      };
      harness.setPlaybackResult('active-secondary-ttml', async input => {
        assert.deepEqual(JSON.parse(JSON.stringify(input.payload)), { languageCode: 'en', trackId: 'en-track' });
        readResult = await page.perform(input.variant, input.payload, input.expected);
        if (scenario === 'user switched before delivery' || switchedAwayAndBack) selectNative(user);
        if (scenario === 'episode changed before delivery') harness.switchPlayback('81234568', { keepSession: true });
        if (scenario === 'epoch changed before delivery') await harness.changeContext({ epoch: 2 });
        if (scenario === 'missing TTML') captureFallback();
        if (scenario === 'empty parse') setImmediate(captureFallback);
        return readResult;
      });

      const result = await interceptor.ensureSecondaryTrackAvailable({ timeoutMs: 40 });
      const direct = scenario === 'internal hit';
      const fallback = scenario === 'missing TTML' || scenario === 'empty parse';
      const contextChanged = scenario.includes('changed before delivery');
      const userChanged = scenario.startsWith('user switched');
      assert.equal(result.success, direct || fallback);
      assert.equal(result.source, direct ? 'active-player-track' : fallback ? 'track-switch' : undefined);
      assert.equal(harness.readiness().secondary.ready, direct || fallback);
      if (direct) {
        assert.equal(harness.readiness().secondary.trackId, 'en-track');
        assert.equal(harness.render().secondaryText, body);
        assert.deepEqual(await harness.readPageRawCacheKeys(), [primaryKey]);
        assert.equal(waiterResult.reason, 'secondary-track-attempt-finished');
      }
      if (fallback) {
        assert.equal(harness.readiness().secondary.cacheKey, fallbackKey);
        assert.equal(waiterResult.matched, true);
      }
      if (scenario === 'empty parse') assert.ok(interceptor.debugEvents.some(event => event.type === 'RAW_TTML_PARSE_EMPTY'));
      assert.equal(readResult?.ok, direct || contextChanged || scenario === 'empty parse' ||
        scenario === 'user switched before delivery' || switchedAwayAndBack);
      if (scenario === 'foreign track object' || scenario === 'user switched during setter') assert.equal(internalReads, 0);
      if (switchedAwayAndBack) {
        assert.equal(observedUserTrack, true);
        assert.equal(page.current(), target);
      } else {
        assert.equal(page.current(), userChanged ? user : contextChanged ? target : primary);
      }
      assert.deepEqual(page.mutations, userChanged || contextChanged ? ['en-track'] : ['en-track', 'zh-track']);
      if (!contextChanged) assert.equal(harness.readiness().primary.cacheKey, primaryKey);
      assert.equal(interceptor.acquisitionWaiters.size, 0);
    });
  }
});

test('primary acquisition leaves the native track on the requested language while a preloaded candidate awaits confirmation', async t => {
  const harness = await createTTMLHarness({ realDomMatcher: true });
  t.after(() => harness.stop());
  const interceptor = harness.interceptor();
  interceptor.isActive = true;
  interceptor.applyDualSubtitleEnabled(false);
  interceptor.sleep = async () => {};
  interceptor.waitForInterception = async () => ({ matched: false, reason: 'timeout' });
  const target = { code: 'zh-Hant', trackId: 'zh-track' };
  const text = '這是新一集的第一句字幕';
  const next = '這是新一集的第二句字幕';
  const key = harness.capture({ videoId: 'episode-A', language: 'zh', text: JSON.stringify([
    { startTime: 0, endTime: 2, text },
    { startTime: 4, endTime: 6, text: next }
  ]) });
  harness.switchPlayback('episode-B');
  await harness.changeContext({ currentTrack: target });
  harness.setPlaybackResult('current-language', { ok: true, value: { variant: 'current-language', language: target } });

  const first = await interceptor.ensureLanguageAvailable('zh-Hant', 'primary');
  assert.equal(first.reason, 'deferred-primary-dom-confirmation');
  assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);
  assert.equal(harness.readiness().primary.ready, false);

  harness.setNativeSubtitleText(text);
  await interceptor.tryPrimaryDiscoveryMatch();
  assert.equal(harness.readiness().primary.ready, false);
  harness.setTimestamp(5);
  harness.setNativeSubtitleText(next);
  await interceptor.tryPrimaryDiscoveryMatch();
  assert.equal(harness.readiness().primary.cacheKey, key);
  assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);
});

test('expired primary discovery refreshes only if playback is still on the original native track', async t => {
  for (const trackChanged of [false, true]) {
    await t.test(trackChanged ? 'preserves a native track chosen in the meantime' : 'retries with the previous native-track strategy', async t => {
      const harness = await createTTMLHarness({ prepareSecondary: false });
      t.after(() => harness.stop());
      const interceptor = harness.interceptor();
      interceptor.isActive = true;
      interceptor.sleep = async () => {};
      interceptor.waitForInterception = async () => ({ matched: false, reason: 'timeout' });
      const target = { code: 'zh-Hant', trackId: 'zh-track' };
      const selectNative = language => harness.setPlaybackResult('current-language', {
        ok: true, value: { variant: 'current-language', language }
      });
      selectNative(target);
      harness.capture({ videoId: 'episode-A', language: 'zh', text: '尚待驗證的繁體中文字幕' });
      assert.equal((await interceptor.ensureLanguageAvailable('zh-Hant', 'primary')).reason, 'deferred-primary-dom-confirmation');
      if (trackChanged) selectNative({ code: 'en', trackId: 'en-track' });

      harness.advanceClock(240001);
      assert.equal(interceptor.checkDiscoveryStopConditions(), true);
      await harness.settleRuntime();
      const setters = harness.playbackCalls().filter(call => call.variant === 'switch-language');
      assert.deepEqual(setters.map(call => call.payload.languageCode), trackChanged ? [] : ['en', 'zh-Hant']);
    });
  }
});

test('primary discovery discards a match that settles during a transition and keeps sampling', async t => {
  const harness = await createTTMLHarness({ domMatchResult: { matched: false, failureReason: 'no-match' } });
  t.after(() => harness.stop());
  const interceptor = harness.interceptor();
  interceptor.isActive = true;
  interceptor.startPrimaryDiscovery();
  await harness.settleRuntime();
  clearTimeout(interceptor.primaryDiscoveryTimer);
  interceptor.primaryDiscoveryTimer = null;
  const previousKey = 'zh_episode-A_fixture';
  let finish;
  interceptor.domOverlapMatcher.runMatchOnce = () => new Promise(resolve => { finish = resolve; });
  const attempt = interceptor.tryPrimaryDiscoveryMatch();
  harness.setContextState('transitioning');
  finish({ matched: true, result: {
    cacheKey: previousKey, language: 'zh', rawContent: '先前的字幕',
    requestInfo: createRequestInfo('episode-A', 'zh-Hant'), score: 1
  } });
  await attempt;

  assert.equal(harness.readiness().primary.ready, false);
  assert.equal(interceptor.getStatus().primaryDiscovery.state, 'collecting');
  assert.ok(interceptor.primaryDiscoveryTimer, '轉場仍需安排下一輪取樣');
});

test('late selected-track reads cannot cross an auto/manual/auto generation or overwrite the newer selected identity', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  let finishOld;
  let started;
  const reading = new Promise(resolve => { started = resolve; });
  harness.setPlaybackResult('available-languages', () => {
    started();
    return new Promise(resolve => { finishOld = resolve; });
  });
  const old = interceptor.prepareSecondaryTrack();
  await reading;
  interceptor.applyConfiguredSecondaryLanguage('ja');
  interceptor.applyConfiguredSecondaryLanguage('en');
  const track = { code: 'en', trackId: 'new-en', trackType: 'PRIMARY', rawTrackType: 'SUBTITLES', isNoneTrack: false, isForcedNarrative: false };
  harness.setPlaybackResult('available-languages', { ok: true, value: { variant: 'available-languages', languages: [track] } });
  await interceptor.prepareSecondaryTrack();
  finishOld({ ok: true, value: { variant: 'available-languages', languages: [{ ...track, trackId: 'old-en' }] } });
  await old;
  assert.equal(interceptor.getStatus().selectedSecondaryTrack.trackId, 'new-en');
});

test('stop invalidates pending original-language work even before the interceptor was started', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  interceptor.applyConfiguredSecondaryLanguage('auto');
  let finish;
  harness.setPlaybackResult('original-language', () => new Promise(resolve => { finish = resolve; }));
  const old = interceptor.ensureSecondaryLanguageAvailableOnce('pending-stop');
  interceptor.stop();
  finish({ ok: true, value: { variant: 'original-language', originalLanguage: {
    status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en']
  } } });
  await old;
  assert.equal(interceptor.effectiveSecondaryLanguage, null);
  assert.equal(interceptor.secondarySubtitles.length, 0);
  assert.equal(harness.playbackCalls().length, 1);
});

test('real page setter responses retain actual targets and never restore over a user CC selection during the setter', async () => {
  for (const [mode, variant] of [
    ['en', 'switch-track'], ['auto', 'switch-track'],
    ['en', 'switch-secondary-language'], ['auto', 'switch-secondary-language'],
    ['en', 'switch-language'], ['auto', 'switch-language']
  ]) {
    const target = { bcp47: 'en', trackId: 'en-track', trackType: 'PRIMARY', rawTrackType: 'SUBTITLES', isNoneTrack: false, isForcedNarrative: false };
    const user = { ...target, trackId: 'user-en-cc', trackType: 'ASSISTIVE', rawTrackType: 'CLOSEDCAPTIONS' };
    const starting = { ...target, bcp47: 'zh-Hant', trackId: 'zh-track' };
    const page = createPrivatePlaybackPage({
      context: { videoId: '81234567', sessionId: 'watch-81234567', epoch: 1 },
      tracks: [starting, target, user], startingTrack: starting,
      async afterSet(track, select) {
        if (track.trackId === 'en-track') {
          select(user);
          // 即使 Netflix 後續改寫原物件，ack 仍須保存 setter 前的 target evidence。
          track.trackId = 'mutated-target';
        }
      }
    });
    if (variant !== 'switch-track') {
      const response = await page.perform(variant, variant === 'switch-secondary-language' ?
        { languageCode: 'en', excludedTrackIds: [] } : { languageCode: 'en' });
      assert.equal(response.ok, true);
      assert.equal(response.value.variant, variant);
      assert.equal(response.value.language.trackId, 'en-track');
      assert.equal(page.current().trackId, 'user-en-cc');
      assert.deepEqual(page.mutations, ['en-track']);
      continue;
    }
    const harness = await createTTMLHarness({ prepareSecondary: false });
    harness.changeContext({ videoId: '81234567', sessionId: 'watch-81234567', epoch: 1 });
    const interceptor = harness.interceptor();
    interceptor.applyDualSubtitleEnabled(false);
    harness.capture({ videoId: '81234567', language: 'zh-Hant', text: 'primary' });
    interceptor.applyConfiguredSecondaryLanguage(mode);
    harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: {
      status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en']
    } } });
    interceptor.applyDualSubtitleEnabled(true);
    const setterResponses = [];
    for (const operation of ['current-language', 'switch-track']) {
      harness.setPlaybackResult(operation, async input => {
        const response = await page.perform(input.variant, input.payload, input.expected);
        if (operation === 'switch-track') setterResponses.push(response);
        return response;
      });
    }
    await interceptor.ensureSecondaryLanguageAvailableOnce('producer-user-race', { timeoutMs: 1 });
    assert.equal(setterResponses.length, 1);
    assert.equal(setterResponses[0].ok, true);
    assert.equal(setterResponses[0].value.language.trackId, 'en-track');
    assert.equal(page.current().trackId, 'user-en-cc');
    assert.deepEqual(page.mutations, ['en-track']);
  }
});

test('consumer rejects a mismatched setter acknowledgement before claiming the user track', async () => {
  const harness = await createTTMLHarness();
  const interceptor = harness.interceptor();
  interceptor.applyDualSubtitleEnabled(false);
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  interceptor.applyDualSubtitleEnabled(true);
  let native = { code: 'zh-Hant', trackId: 'zh-track' };
  harness.setPlaybackResult('current-language', () => ({ ok: true, value: { variant: 'current-language', language: native } }));
  harness.setPlaybackResult('switch-track', () => {
    native = { code: 'en', trackId: 'user-en-cc' };
    return { ok: true, value: { variant: 'switch-track', language: native } };
  });
  await interceptor.ensureSecondaryLanguageAvailableOnce('mismatched-ack', { timeoutMs: 1 });
  assert.equal(native.trackId, 'user-en-cc');
  assert.deepEqual(harness.playbackCalls().filter(call => call.variant.startsWith('switch-')).map(call => call.payload.trackId), ['en-track']);
});

test('secondary finally never restores over a user-selected Netflix track, including same-language different identity', async () => {
  const harness = await createTTMLHarness();
  const interceptor = harness.interceptor();
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  interceptor.dualSubtitleEnabled = true;
  let native = { code: 'zh-Hant', trackId: 'zh-track' };
  harness.setPlaybackResult('current-language', () => ({ ok: true, value: { variant: 'current-language', language: native } }));
  harness.setPlaybackResult('switch-track', input => {
    native = { code: 'en', trackId: input.payload.trackId };
    harness.capture({ videoId: 'episode-A', language: 'en', text: 'secondary', trackId: input.payload.trackId });
    // 使用者選到另一條同語言軌；只比較語言會錯誤 restore。
    native = { code: 'en', trackId: 'user-en-cc' };
    return { ok: true, value: { variant: 'switch-track', language: { code: 'en', trackId: input.payload.trackId } } };
  });
  assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce('user-changed', { timeoutMs: 20 })).success, true);
  assert.equal(native.trackId, 'user-en-cc');
  assert.deepEqual(harness.playbackCalls().filter(call => call.variant.startsWith('switch-')).map(call => call.payload.trackId), ['en-track']);
});

test('native primary and legacy secondary operations wait for secondary acquisition and its owned restore', async () => {
  const harness = await createTTMLHarness();
  const interceptor = harness.interceptor();
  interceptor.sleep = async () => {};
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  interceptor.dualSubtitleEnabled = true;
  let native = { code: 'zh-Hant', trackId: 'zh-track' };
  let finish;
  let started;
  const switching = new Promise(resolve => { started = resolve; });
  harness.setPlaybackResult('current-language', () => ({ ok: true, value: { variant: 'current-language', language: native } }));
  harness.setPlaybackResult('switch-track', input => {
    native = { code: input.payload.trackId === 'en-track' ? 'en' : 'zh-Hant', trackId: input.payload.trackId };
    if (input.payload.trackId !== 'en-track') return { ok: true, value: { variant: 'switch-track', language: native } };
    started();
    return new Promise(resolve => { finish = () => {
      harness.capture({ videoId: 'episode-A', language: 'en', text: 'secondary', trackId: 'en-track' });
      resolve({ ok: true, value: { variant: 'switch-track', language: native } });
    }; });
  });
  harness.setPlaybackResult('switch-language', input => {
    native = { code: input.payload.languageCode, trackId: `${input.payload.languageCode}-track` };
    return { ok: true, value: { variant: 'switch-language', language: native } };
  });
  const secondary = interceptor.ensureSecondaryLanguageAvailableOnce('serialized', { timeoutMs: 100 });
  await switching;
  const primary = interceptor.switchLanguageAndWait('ja', 'primary', { timeoutMs: 5 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(harness.playbackCalls().some(call => call.payload?.languageCode === 'ja'), false);
  finish();
  await Promise.all([secondary, primary]);
  assert.deepEqual(harness.playbackCalls().filter(call => call.variant.startsWith('switch-')).map(call => call.payload.trackId || call.payload.languageCode),
    ['en-track', 'zh-track', 'ja', 'zh-track']);
});

test('secondary DOM recovery uses the warm raw pool through a cue gap before the network deadline', async t => {
  for (const alreadyOnSecondary of [false, true]) {
    await t.test(alreadyOnSecondary ? 'uses the current target track without switching' : 'switches once and restores', async () => {
      const requestInfo = createRequestInfo('episode-A', 'en');
      let samples = 0;
      let networkDeadlineReached = false;
      const harness = await createTTMLHarness({
        domSample: () => {
          assert.equal(networkDeadlineReached, false, 'warm pool must be sampled before network timeout');
          return ++samples === 1 ? null : { text: 'Next secondary cue', timestamp: 1 };
        },
        domMatchResult: { matched: true, result: {
          cacheKey: 'en_episode-B_fixture_en-track', language: 'en', rawContent: 'Next secondary cue', requestInfo,
          score: 1, matchedUnits: 8, totalDomUnits: 8
        } }
      });
      const interceptor = harness.interceptor();
      const waitForInterception = interceptor.waitForInterception.bind(interceptor);
      interceptor.waitForInterception = async (...args) => {
        const result = await waitForInterception(...args);
        networkDeadlineReached = result.reason === 'timeout';
        return result;
      };
      interceptor.applyDualSubtitleEnabled(false);
      harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
      harness.capture({ videoId: 'episode-B', language: 'en', text: 'Next secondary cue', trackId: 'en-track' });
      interceptor.applyDualSubtitleEnabled(true);
      // Netflix 可能已在新軌重繪，但這句文字剛好和上一軌一樣。
      if (!alreadyOnSecondary) harness.setNativeSubtitleText('Next secondary cue');
      interceptor.sleep = async () => { harness.setNativeSubtitleText('Next secondary cue', true); };
      const startingTrack = alreadyOnSecondary ? { code: 'en', trackId: 'en-track' } : { code: 'zh-Hant', trackId: 'zh-track' };
      harness.setPlaybackResult('current-language', { ok: true, value: {
        variant: 'current-language', language: startingTrack
      } });

      const result = await interceptor.ensureSecondaryLanguageAvailableOnce('initial', { timeoutMs: 1 });

      assert.equal(result.source, 'dom-recovery');
      assert.equal(harness.render().primaryText, 'primary');
      assert.equal(harness.render().secondaryText, 'Next secondary cue');
      assert.deepEqual(harness.playbackCalls().filter(call => call.variant === 'switch-track').map(call => call.payload.trackId),
        alreadyOnSecondary ? [] : ['en-track', 'zh-track']);
    });
  }
});

test('secondary DOM recovery waits for confirmation on the same track before promoting a cross-episode preload', async () => {
  const harness = await createTTMLHarness({ realDomMatcher: true });
  const interceptor = harness.interceptor();
  const cues = [
    { startTime: 0, endTime: 2, text: 'A common line' },
    { startTime: 3, endTime: 5, text: 'Different confirmed cue' }
  ];
  const preloadKey = harness.capture({ videoId: 'episode-A', language: 'en', text: JSON.stringify(cues), trackId: 'en-track' });
  harness.switchPlayback('episode-B');
  interceptor.applyDualSubtitleEnabled(false);
  harness.capture({ videoId: 'episode-B', language: 'zh-Hant', text: 'Primary' });
  interceptor.applyDualSubtitleEnabled(true);
  let cueIndex = 0;
  interceptor.sleep = async () => {
    assert.equal(harness.readiness().secondary.ready, false, '第一句不得先提升');
    const cue = cues[cueIndex++];
    harness.setTimestamp(cue.startTime + 1);
    harness.setNativeSubtitleText(cue.text);
  };
  harness.setPlaybackResult('current-language', { ok: true, value: { variant: 'current-language',
    language: { code: 'zh-Hant', trackId: 'zh-track' } } });

  const result = await interceptor.ensureSecondaryLanguageAvailableOnce('warm-preload', { timeoutMs: 1 });

  assert.equal(result.source, 'dom-recovery');
  assert.equal(cueIndex, 2);
  assert.equal(harness.readiness().secondary.cacheKey, preloadKey);
  assert.equal(harness.render().secondaryText, cues[1].text);
  assert.deepEqual(harness.playbackCalls().filter(call => call.variant === 'switch-track').map(call => call.payload.trackId),
    ['en-track', 'zh-track']);
});

test('a missed cue on the preferred track does not cool down recovery of a different same-language track', async () => {
  const full = { code: 'en', trackId: 'en-track', trackType: 'PRIMARY', rawTrackType: 'SUBTITLES' };
  const cc = { code: 'en', trackId: 'en-cc', trackType: 'ASSISTIVE', rawTrackType: 'CLOSEDCAPTIONS' };
  const primary = { code: 'zh-Hant', trackId: 'zh-track', trackType: 'PRIMARY', rawTrackType: 'SUBTITLES' };
  const requestInfo = createRequestInfo('episode-A', 'en');
  requestInfo.currentTrackAtRequest = cc;
  let native = primary;
  const harness = await createTTMLHarness({
    prepareSecondary: false,
    domSample: () => native === cc ? { text: 'Caption fallback', timestamp: 1 } : null,
    domMatchResult: { matched: true, result: {
      cacheKey: 'en_episode-B_fixture_en-cc', language: 'en', rawContent: 'Caption fallback', requestInfo,
      score: 1, matchedUnits: 8, totalDomUnits: 8
    } }
  });
  const interceptor = harness.interceptor();
  interceptor.applyDualSubtitleEnabled(false);
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  harness.capture({ videoId: 'episode-B', language: 'en', text: 'Caption fallback', trackId: cc.trackId });
  interceptor.applyDualSubtitleEnabled(true);
  interceptor.sleep = async () => {};
  harness.setPlaybackResult('available-languages', { ok: true, value: {
    variant: 'available-languages', languages: [full, cc, primary]
  } });
  harness.setPlaybackResult('current-language', () => ({ ok: true, value: { variant: 'current-language', language: native } }));
  harness.setPlaybackResult('switch-track', input => {
    native = input.payload.trackId === full.trackId ? full : primary;
    return { ok: true, value: { variant: input.variant, language: native } };
  });
  harness.setPlaybackResult('switch-secondary-language', input => {
    assert.deepEqual(Array.from(input.payload.excludedTrackIds), [full.trackId]);
    native = cc;
    return { ok: true, value: { variant: input.variant, language: native } };
  });

  const result = await interceptor.ensureSecondaryLanguageAvailableOnce('warm-same-language-fallback', { timeoutMs: 1 });

  assert.equal(result.source, 'dom-recovery');
  assert.equal(result.selectedTrack.trackId, cc.trackId);
  assert.equal(harness.render().secondaryText, 'Caption fallback');
  assert.equal(native.trackId, primary.trackId);
});

test('manual warm recovery retries when the primary DOM observer releases the matcher', async () => {
  const requestInfo = createRequestInfo('episode-A', 'en');
  const harness = await createTTMLHarness({
    realContextPoll: true, domSample: { text: 'Cached cue after observer', timestamp: 1 },
    domMatchResult: { matched: true, result: {
      cacheKey: 'en_episode-B_fixture_en-track', language: 'en', rawContent: 'Cached cue after observer', requestInfo,
      score: 1, matchedUnits: 8, totalDomUnits: 8
    } }
  });
  const interceptor = harness.interceptor();
  interceptor.setupEventHandlers();
  interceptor.applyDualSubtitleEnabled(false);
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  harness.capture({ videoId: 'episode-B', language: 'en', text: 'Cached cue after observer', trackId: 'en-track' });
  interceptor.applyDualSubtitleEnabled(true);
  interceptor.isActive = true;
  interceptor.domOverlapMatcher = { isWatching: () => true };
  harness.setPlaybackResult('current-language', { ok: true, value: {
    variant: 'current-language', language: { code: 'en', trackId: 'en-track' }
  } });

  assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce('initial', { timeoutMs: 1 })).success, false);
  await harness.poll();
  assert.equal(harness.render().secondaryText, '');

  interceptor.domOverlapMatcher = null;
  await harness.poll();
  assert.equal(harness.render().secondaryText, 'Cached cue after observer');
  assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);
});

test('secondary recovery disregards the previous native cue and does not restore over a user switch', async () => {
  const requestInfo = createRequestInfo('episode-A', 'en');
  const harness = await createTTMLHarness({
    domSample: { text: 'Old primary cue', timestamp: 1 },
    domMatchResult: { matched: true, result: {
      cacheKey: 'en_episode-B_fixture_en-track', language: 'en', rawContent: 'wrong cue', requestInfo,
      score: 1, matchedUnits: 8, totalDomUnits: 8
    } }
  });
  const interceptor = harness.interceptor();
  interceptor.applyDualSubtitleEnabled(false);
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  harness.capture({ videoId: 'episode-B', language: 'en', text: 'wrong cue', trackId: 'en-track' });
  interceptor.applyDualSubtitleEnabled(true);
  harness.setNativeSubtitleText('Old primary cue');
  harness.setPlaybackResult('current-language', { ok: true, value: {
    variant: 'current-language', language: { code: 'zh-Hant', trackId: 'zh-track' }
  } });
  interceptor.sleep = async () => {
    harness.setNativeSubtitleText('User selected track');
    let trackReads = 0;
    // 使用者先選別軌，再手動選回目標軌；finally 不能把切回目標視為仍持有 ownership。
    harness.setPlaybackResult('current-language', () => ({ ok: true, value: {
      variant: 'current-language', language: { code: 'en', trackId: ++trackReads === 1 ? 'user-en-cc' : 'en-track' }
    } }));
  };

  assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce('initial', { timeoutMs: 1 })).success, false);
  assert.equal(harness.render().primaryText, 'primary');
  assert.equal(harness.render().secondaryText, '');
  assert.deepEqual(harness.playbackCalls().filter(call => call.variant === 'switch-track').map(call => call.payload.trackId),
    ['en-track']);
});

test('secondary recovery retries a missed native cue after cooldown on the normal context poll', async () => {
  const requestInfo = createRequestInfo('episode-A', 'en');
  let sample = null;
  const harness = await createTTMLHarness({
    realContextPoll: true, domSample: () => sample,
    domMatchResult: { matched: true, result: {
      cacheKey: 'en_episode-B_fixture_en-track', language: 'en', rawContent: 'Later secondary cue', requestInfo,
      score: 1, matchedUnits: 8, totalDomUnits: 8
    } }
  });
  const interceptor = harness.interceptor();
  interceptor.setupEventHandlers();
  interceptor.applyDualSubtitleEnabled(false);
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  harness.capture({ videoId: 'episode-B', language: 'en', text: 'Later secondary cue', trackId: 'en-track' });
  interceptor.applyDualSubtitleEnabled(true);
  interceptor.isActive = true;
  interceptor.sleep = async () => {};
  harness.setPlaybackResult('current-language', { ok: true, value: {
    variant: 'current-language', language: { code: 'zh-Hant', trackId: 'zh-track' }
  } });
  const switchedTracks = () => harness.playbackCalls().filter(call => call.variant === 'switch-track')
    .map(call => call.payload.trackId);

  assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce('initial', { timeoutMs: 1 })).success, false);
  sample = { text: 'Later secondary cue', timestamp: 1 };
  await harness.poll();
  assert.deepEqual(switchedTracks(), ['en-track', 'zh-track']);
  assert.equal(harness.render().secondaryText, '');

  harness.advanceClock(60_001);
  await harness.poll();
  await harness.poll();
  assert.equal(harness.render().primaryText, 'primary');
  assert.equal(harness.render().secondaryText, 'Later secondary cue');
  assert.deepEqual(switchedTracks(), ['en-track', 'zh-track', 'en-track', 'zh-track']);
});

test('manual secondary DOM recovery resumes after a pause during both the first attempt and its retry', async () => {
  const requestInfo = createRequestInfo('episode-A', 'en');
  let sample = null;
  const harness = await createTTMLHarness({
    realContextPoll: true, domSample: () => sample,
    domMatchResult: { matched: true, result: {
      cacheKey: 'en_episode-B_fixture_en-track', language: 'en', rawContent: 'Resumed cue', requestInfo,
      score: 1, matchedUnits: 8, totalDomUnits: 8
    } }
  });
  const interceptor = harness.interceptor();
  interceptor.setupEventHandlers();
  interceptor.applyDualSubtitleEnabled(false);
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  harness.capture({ videoId: 'episode-B', language: 'en', text: 'Resumed cue', trackId: 'en-track' });
  interceptor.applyDualSubtitleEnabled(true);
  interceptor.isActive = true;
  harness.setPlaybackResult('current-language', { ok: true, value: {
    variant: 'current-language', language: { code: 'zh-Hant', trackId: 'zh-track' }
  } });
  interceptor.sleep = async () => { harness.setVideoPaused(true); };
  const switchedTracks = () => harness.playbackCalls().filter(call => call.variant === 'switch-track')
    .map(call => call.payload.trackId);

  assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce('initial', { timeoutMs: 1 })).success, false);
  await harness.poll();
  assert.deepEqual(switchedTracks(), ['en-track', 'zh-track']);

  harness.setVideoPaused(false);
  await harness.poll();
  assert.deepEqual(switchedTracks(), ['en-track', 'zh-track', 'en-track', 'zh-track']);

  sample = { text: 'Resumed cue', timestamp: 1 };
  harness.setVideoPaused(false);
  await harness.poll();
  assert.equal(harness.render().secondaryText, 'Resumed cue');
  assert.deepEqual(switchedTracks(), ['en-track', 'zh-track', 'en-track', 'zh-track', 'en-track', 'zh-track']);
});

test('manual secondary retries a temporarily unreadable track list and uses the existing TTML', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false, realContextPoll: true });
  const interceptor = harness.interceptor();
  const english = { code: 'en', trackId: 'en-track', trackType: 'PRIMARY', rawTrackType: 'SUBTITLES',
    isNoneTrack: false, isForcedNarrative: false };
  let listReady = false;
  harness.setPlaybackResult('available-languages', () => listReady ?
    { ok: true, value: { variant: 'available-languages', languages: [english] } } :
    { ok: false, error: { kind: 'transport-failed', code: 'timeout', retryable: true } });
  interceptor.setupEventHandlers();
  interceptor.applyDualSubtitleEnabled(false);
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  harness.capture({ videoId: 'episode-A', language: 'en', text: 'cached secondary', trackId: english.trackId });
  interceptor.applyDualSubtitleEnabled(true);
  interceptor.isActive = true;

  assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce('initial')).success, false);
  assert.equal(harness.render().secondaryText, '');

  listReady = true;
  await harness.poll();
  await harness.poll();
  assert.equal(harness.render().primaryText, 'primary');
  assert.equal(harness.render().secondaryText, 'cached secondary');
  assert.equal(harness.playbackCalls().filter(call => call.variant === 'available-languages').length, 2);
  assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);
});

test('late TTML recovers auto secondary after ordinary attempts are exhausted', async t => {
  for (const needsDomMatch of [false, true]) {
    await t.test(needsDomMatch ? 'late candidate needs native attribution' : 'late verified TTML needs no switch', async () => {
      const requestInfo = createRequestInfo('episode-A', 'en');
      const harness = await createTTMLHarness({
        prepareSecondary: false, realContextPoll: true,
        domSample: { text: 'Late secondary cue', timestamp: 1 },
        domMatchResult: { matched: true, result: {
          cacheKey: 'en_episode-B_fixture_en-track', language: 'en', rawContent: 'Late secondary cue', requestInfo,
          score: 1, matchedUnits: 8, totalDomUnits: 8
        } }
      });
      const interceptor = harness.interceptor();
      interceptor.setupEventHandlers();
      interceptor.applyDualSubtitleEnabled(false);
      harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
      interceptor.applyConfiguredSecondaryLanguage('auto');
      interceptor.applyDualSubtitleEnabled(true);
      interceptor.isActive = true;
      interceptor.sleep = async () => {};
      harness.setPlaybackResult('current-language', { ok: true, value: {
        variant: 'current-language', language: { code: 'zh-Hant', trackId: 'zh-track' }
      } });
      harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: {
        status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en']
      } } });
      const switchCount = () => harness.playbackCalls().filter(call => call.variant === 'switch-track').length;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce(`attempt-${attempt}`, {
          retryAuto: true, timeoutMs: 1
        })).success, false);
      }
      const previousSwitches = switchCount();

      harness.capture({
        videoId: needsDomMatch ? 'episode-B' : 'episode-A', language: 'en', text: 'Late secondary cue', trackId: 'en-track'
      });
      await harness.poll();
      await harness.poll();
      await harness.settleRuntime();

      assert.equal(harness.render().primaryText, 'primary');
      assert.equal(harness.render().secondaryText, 'Late secondary cue');
      assert.equal(harness.runtimePublications.at(-1)?.payload.snapshot.status, 'ready');
      assert.equal(switchCount(), previousSwitches + (needsDomMatch ? 2 : 0));
    });
  }
});

test('secondary recovery does not lose an ambiguously attributed candidate captured during a raw pool read', async () => {
  const harness = await createTTMLHarness({
    realContextPoll: true, domSample: { text: 'Concurrent secondary cue', timestamp: 1 },
    domMatchResult: { matched: true, result: {
      cacheKey: 'en_episode-B_fixture_en-track', language: 'en', rawContent: 'Concurrent secondary cue',
      requestInfo: createRequestInfo('episode-A', 'en'), score: 1, matchedUnits: 8, totalDomUnits: 8
    } }
  });
  const interceptor = harness.interceptor();
  interceptor.setupEventHandlers();
  interceptor.applyDualSubtitleEnabled(false);
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  interceptor.applyDualSubtitleEnabled(true);
  interceptor.isActive = true;
  const ingress = interceptor.getTtmlAcquisitionIngress();
  const readRawPool = ingress.readRawPool.bind(ingress);
  ingress.readRawPool = async () => {
    ingress.readRawPool = readRawPool;
    const emptySnapshot = await readRawPool();
    // request 時原生字幕可能已回到主要軌；只能依 TTML 語言喚醒，仍由 matcher 驗證歸屬。
    harness.capture({ videoId: 'episode-B', language: 'en', text: 'Concurrent secondary cue', trackId: 'zh-track' });
    return emptySnapshot;
  };

  assert.equal(await interceptor.trySecondaryDomRecovery('initial'), false);
  await harness.poll();
  assert.equal(harness.render().secondaryText, 'Concurrent secondary cue');
});

test('DOM recovery success returns the common success result and a third auto attempt stays ready across later polls', async () => {
  for (const mode of ['auto', 'en']) {
    const requestInfo = createRequestInfo('episode-A', 'en');
    const harness = await createTTMLHarness({
      prepareSecondary: false, realContextPoll: true,
      domSample: { text: 'Recovered', timestamp: 1 },
      domMatchResult: { matched: true, result: {
        cacheKey: 'en_episode-B_fixture_en-track', language: 'en', rawContent: 'Recovered', requestInfo,
        score: 1, matchedUnits: 1, totalDomUnits: 1
      } }
    });
    const interceptor = harness.interceptor();
    interceptor.setupEventHandlers();
    interceptor.applyDualSubtitleEnabled(false);
    harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
    interceptor.applyConfiguredSecondaryLanguage(mode);
    interceptor.applyDualSubtitleEnabled(true);
    interceptor.isActive = true;
    interceptor.sleep = async () => {};
    harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: {
      status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en']
    } } });
    harness.setPlaybackResult('current-language', { ok: true, value: { variant: 'current-language', language: { code: 'zh-Hant', trackId: 'zh-track' } } });
    if (mode === 'auto') {
      for (const reason of ['first', 'second']) {
        assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce(reason, { retryAuto: true, timeoutMs: 1 })).success, false);
      }
    }
    harness.capture({ videoId: 'episode-B', language: 'en', text: 'Recovered', trackId: 'en-track' });
    const recovered = await interceptor.ensureSecondaryLanguageAvailableOnce('recovery', { retryAuto: true, timeoutMs: 1 });
    assert.equal(recovered.success, true, `${mode}: ready recovery cannot return or cache the preceding timeout`);
    assert.equal(recovered.source, 'dom-recovery');
    assert.equal(harness.readiness().secondary.ready, true);
    assert.equal(harness.readiness().primary.ready, true);
    assert.equal(harness.readiness().secondary.resolution.status, mode === 'auto' ? 'ready' : 'manual');
    assert.equal(harness.render().secondaryText, 'Recovered');
    await harness.settleRuntime();
    assert.equal(harness.runtimePublications.at(-1)?.payload.snapshot.status, mode === 'auto' ? 'ready' : 'manual');
    const callsAfterRecovery = harness.playbackCalls().filter(call => call.variant !== 'context-snapshot').length;
    for (let poll = 0; poll < 5; poll += 1) await harness.poll();
    assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce('after-recovery', { retryAuto: true, timeoutMs: 1 })).success, true);
    assert.equal(harness.playbackCalls().filter(call => call.variant !== 'context-snapshot').length, callsAfterRecovery);
    assert.equal(interceptor.debugEvents.filter(event => event.type === 'AUTO_SECONDARY_ATTEMPT').at(-1)?.attempt ?? 0, mode === 'auto' ? 3 : 0);
    assert.equal(harness.readiness().secondary.resolution.status, mode === 'auto' ? 'ready' : 'manual');
  }
});

test('disabling manual or auto acquisition restores only a still-owned native target in the same context', async () => {
  for (const mode of ['en', 'auto']) {
    for (const boundary of ['owned', 'late-setter', 'user-track', 'context']) {
      const harness = await createTTMLHarness({ prepareSecondary: false });
      const interceptor = harness.interceptor();
      interceptor.configBridge = { async setDualSubtitleEnabled() {} };
      interceptor.applyDualSubtitleEnabled(false);
      harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
      interceptor.applyConfiguredSecondaryLanguage(mode);
      interceptor.applyDualSubtitleEnabled(true);
      harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: {
        status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en']
      } } });
      let native = { code: 'zh-Hant', trackId: 'zh-track' };
      let switched;
      const switching = new Promise(resolve => { switched = resolve; });
      let releaseSetter;
      const setterGate = new Promise(resolve => { releaseSetter = resolve; });
      harness.setPlaybackResult('current-language', () => ({ ok: true, value: { variant: 'current-language', language: native } }));
      harness.setPlaybackResult('switch-track', async input => {
        native = { code: input.payload.trackId === 'en-track' ? 'en' : 'zh-Hant', trackId: input.payload.trackId };
        if (input.payload.trackId === 'en-track') switched();
        if (boundary === 'late-setter') await setterGate;
        return { ok: true, value: { variant: 'switch-track', language: native } };
      });
      const pending = interceptor.ensureSecondaryLanguageAvailableOnce('cancel-acquisition', { timeoutMs: 1000 });
      await switching;
      await new Promise(resolve => setImmediate(resolve));
      if (boundary === 'user-track') native = { code: 'en', trackId: 'user-en-cc' };
      if (boundary === 'context') harness.changeContext({ videoId: 'episode-B', sessionId: 'watch-episode-B', epoch: 2 });
      await interceptor.setDualSubtitleEnabled(false);
      releaseSetter();
      await pending;
      const stillOwned = boundary === 'owned' || boundary === 'late-setter';
      assert.deepEqual(harness.playbackCalls().filter(call => call.variant.startsWith('switch-')).map(call => call.payload.trackId),
        stillOwned ? ['en-track', 'zh-track'] : ['en-track'], `${mode}/${boundary}`);
      assert.equal(native.trackId, stillOwned ? 'zh-track' : boundary === 'user-track' ? 'user-en-cc' : 'en-track');
      assert.equal(harness.readiness().primary.ready, boundary !== 'context');
      assert.equal(harness.readiness().secondary.ready, false);
    }
  }
});

test('disabled then reenabled cannot revive a pending resolution but completed context cache remains reusable', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  interceptor.configBridge = { async setDualSubtitleEnabled() {} };
  interceptor.applyConfiguredSecondaryLanguage('auto');
  let finish;
  harness.setPlaybackResult('original-language', () => new Promise(resolve => { finish = resolve; }));
  const old = interceptor.ensureSecondaryLanguageAvailableOnce('before-disable');
  await interceptor.setDualSubtitleEnabled(false);
  await interceptor.setDualSubtitleEnabled(true);
  finish({ ok: true, value: { variant: 'original-language', originalLanguage: {
    status: 'resolved', reason: 'native-audio-language', baseLanguage: 'ja', languages: ['ja']
  } } });
  await old;
  assert.equal(interceptor.effectiveSecondaryLanguage, null);
  assert.equal(interceptor.selectedSecondaryTrack, null);
  assert.equal(harness.playbackCalls().length, 1);
});

test('a late secondary setter from A cannot restore using ready B context or overwrite B slot, retry or identity', async () => {
  const harness = await createTTMLHarness();
  const interceptor = harness.interceptor();
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'A primary' });
  interceptor.dualSubtitleEnabled = true;
  let finish;
  let started;
  const switching = new Promise(resolve => { started = resolve; });
  harness.setPlaybackResult('current-language', () => ({ ok: true, value: { variant: 'current-language', language: { code: 'zh-Hant', trackId: 'zh-track' } } }));
  harness.setPlaybackResult('switch-track', () => { started(); return new Promise(resolve => { finish = resolve; }); });
  const old = interceptor.ensureSecondaryLanguageAvailableOnce('old-A', { timeoutMs: 20 });
  await switching;
  interceptor.setupEventHandlers();
  harness.changeContext({ videoId: 'episode-B', sessionId: 'watch-episode-B', epoch: 2 });
  interceptor.dualSubtitleEnabled = false;
  captureActiveEpisode(harness, 'episode-B', 'B');
  interceptor.dualSubtitleEnabled = true;
  const current = interceptor.ensureSecondaryLanguageAvailableOnce('new-B', { timeoutMs: 20 });
  await interceptor.loadLanguageDataFromCache('zh-Hant', 'primary');
  finish({ ok: true, value: { variant: 'switch-track', language: { code: 'en', trackId: 'en-track' } } });
  await Promise.all([old, current]);
  assert.deepEqual(harness.render(), { primaryText: 'B primary', secondaryText: 'B secondary', secondaryLanguage: 'en' });
  assert.equal(harness.playbackCalls().filter(call => call.variant.startsWith('switch-')).length, 1);
  assert.equal(interceptor.lastAcquisitionResults.secondary.success, true);
  interceptor.stop();
});

test('restore fails closed when the native current track loses its known owned identity', async () => {
  const harness = await createTTMLHarness();
  const interceptor = harness.interceptor();
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  interceptor.dualSubtitleEnabled = true;
  let native = { code: 'zh-Hant', trackId: 'zh-track' };
  harness.setPlaybackResult('current-language', () => ({ ok: true, value: { variant: 'current-language', language: native } }));
  harness.setPlaybackResult('switch-track', input => {
    harness.capture({ videoId: 'episode-A', language: 'en', text: 'secondary', trackId: 'en-track' });
    native = { code: 'en', trackId: null };
    return { ok: true, value: { variant: 'switch-track', language: { code: 'en', trackId: input.payload.trackId } } };
  });
  await interceptor.ensureSecondaryLanguageAvailableOnce('unknown-current-identity', { timeoutMs: 10 });
  assert.equal(harness.playbackCalls().filter(call => call.variant.startsWith('switch-')).length, 1);
});

test('manual concurrent acquisition shares selected-track discovery and the complete switch plus restore promise', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  interceptor.dualSubtitleEnabled = false;
  captureActiveEpisode(harness, 'episode-A', 'A');
  interceptor.dualSubtitleEnabled = true;
  const results = await Promise.all([
    interceptor.ensureSecondaryLanguageAvailableOnce('manual-1'),
    interceptor.ensureSecondaryLanguageAvailableOnce('manual-2')
  ]);
  assert.equal(results.every(result => result.success), true);
  assert.equal(harness.playbackCalls().filter(call => call.variant === 'available-languages').length, 1);
  assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);
});

test('a late restore current-track read cannot borrow the new context even when B reports the old owned target', async () => {
  const harness = await createTTMLHarness();
  const interceptor = harness.interceptor();
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  interceptor.dualSubtitleEnabled = true;
  let native = { code: 'zh-Hant', trackId: 0 };
  let switched = false;
  let restoreRead;
  let finishRead;
  const restoring = new Promise(resolve => { restoreRead = resolve; });
  harness.setPlaybackResult('current-language', () => {
    if (switched) {
      restoreRead();
      return new Promise(resolve => { finishRead = resolve; });
    }
    return { ok: true, value: { variant: 'current-language', language: native } };
  });
  harness.setPlaybackResult('switch-track', input => {
    const startReference = native;
    native = { code: 'en', trackId: input.payload.trackId };
    startReference.trackId = 'mutated-after-capture';
    switched = true;
    harness.capture({ videoId: 'episode-A', language: 'en', text: 'secondary', trackId: 'en-track' });
    return { ok: true, value: { variant: 'switch-track', language: native } };
  });
  const old = interceptor.ensureSecondaryLanguageAvailableOnce('restore-read-A', { timeoutMs: 20 });
  await restoring;
  interceptor.setupEventHandlers();
  harness.changeContext({ videoId: 'episode-B', sessionId: 'watch-episode-B', epoch: 2 });
  finishRead({ ok: true, value: { variant: 'current-language', language: native } });
  await old;
  assert.equal(harness.playbackCalls().filter(call => call.variant.startsWith('switch-')).length, 1);
  assert.equal(interceptor.effectiveSecondaryLanguage, null);
  assert.equal(interceptor.secondarySubtitles.length, 0);
  interceptor.stop();
});

test('the immutable numeric-zero starting track survives mutation of the returned playback object', async () => {
  const harness = await createTTMLHarness();
  const interceptor = harness.interceptor();
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  interceptor.dualSubtitleEnabled = true;
  let native = { code: 'zh-Hant', trackId: 0 };
  harness.setPlaybackResult('current-language', () => ({ ok: true, value: { variant: 'current-language', language: native } }));
  harness.setPlaybackResult('switch-track', input => {
    const previous = native;
    native = { code: input.payload.trackId === 0 ? 'zh-Hant' : 'en', trackId: input.payload.trackId };
    previous.trackId = 'mutated';
    if (input.payload.trackId === 'en-track') harness.capture({ videoId: 'episode-A', language: 'en', text: 'secondary', trackId: 'en-track' });
    return { ok: true, value: { variant: 'switch-track', language: native } };
  });
  await interceptor.ensureSecondaryLanguageAvailableOnce('immutable-start', { timeoutMs: 20 });
  assert.deepEqual(harness.playbackCalls().filter(call => call.variant === 'switch-track').map(call => call.payload.trackId), ['en-track', 0]);
});

test('late last-manual fallback preference cannot revive stopped, disabled, mode-replaced or newer-video work', async () => {
  for (const boundary of ['stop', 'disabled', 'mode', 'context']) {
    const harness = await createTTMLHarness({ prepareSecondary: false });
    const interceptor = harness.interceptor();
    interceptor.dualSubtitleEnabled = false;
    captureActiveEpisode(harness, 'episode-A', 'A');
    interceptor.dualSubtitleEnabled = true;
    interceptor.applyConfiguredSecondaryLanguage('auto');
    let finish;
    let reading;
    const preferenceRead = new Promise(resolve => { reading = resolve; });
    interceptor.configBridge = {
      async setDualSubtitleEnabled() {},
      readLastManualSecondaryLanguage() { reading(); return new Promise(resolve => { finish = resolve; }); }
    };
    harness.setPlaybackResult('original-language', { ok: false, error: {
      kind: 'domain-rejected', code: 'original-language-unavailable', retryable: false
    } });
    const old = interceptor.ensureSecondaryLanguageAvailableOnce(`pending-preference-${boundary}`);
    await preferenceRead;
    if (boundary === 'stop') interceptor.stop();
    if (boundary === 'disabled') {
      await interceptor.setDualSubtitleEnabled(false);
      await interceptor.setDualSubtitleEnabled(true);
    }
    if (boundary === 'mode') {
      interceptor.applyConfiguredSecondaryLanguage('ja');
      interceptor.applyConfiguredSecondaryLanguage('auto');
    }
    if (boundary === 'context') {
      interceptor.setupEventHandlers();
      harness.changeContext({ videoId: 'episode-B', sessionId: 'watch-episode-B', epoch: 2 });
      interceptor.dualSubtitleEnabled = false;
      captureActiveEpisode(harness, 'episode-B', 'B');
      interceptor.dualSubtitleEnabled = true;
      harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: {
        status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en']
      } } });
      await interceptor.loadLanguageDataFromCache('zh-Hant', 'primary');
      assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce('new-B')).success, true);
    }
    finish('ja');
    assert.equal((await old).reason, 'stale-original-language-resolution');
    assert.equal(interceptor.effectiveSecondaryLanguage, boundary === 'context' ? 'en' : null);
    if (boundary === 'context') assert.equal(harness.render().secondaryText, 'B secondary');
    assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);
    interceptor.stop();
  }
});

test('effective-language ABA starts a fresh acquisition rather than borrowing an older same-key pending job', async () => {
  const harness = await createTTMLHarness();
  const interceptor = harness.interceptor();
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  interceptor.dualSubtitleEnabled = true;
  let finish;
  let started;
  const switching = new Promise(resolve => { started = resolve; });
  harness.setPlaybackResult('current-language', { ok: true, value: { variant: 'current-language', language: { code: 'zh-Hant', trackId: 'zh-track' } } });
  harness.setPlaybackResult('switch-track', input => {
    started();
    return new Promise(resolve => { finish = () => resolve({ ok: true, value: { variant: 'switch-track', language: { code: 'en', trackId: input.payload.trackId } } }); });
  });
  const old = interceptor.ensureSecondaryLanguageAvailableOnce('old-target', { timeoutMs: 20 });
  await switching;
  interceptor.setEffectiveSecondaryLanguage('ja', { status: 'manual', reason: 'temporary-target' });
  interceptor.setEffectiveSecondaryLanguage('en', { status: 'manual', reason: 'new-target' });
  harness.capture({ videoId: 'episode-A', language: 'en', text: 'new target', trackId: 'en-track' });
  const current = interceptor.ensureSecondaryLanguageAvailableOnce('new-target', { timeoutMs: 20 });
  finish();
  const [oldResult, currentResult] = await Promise.all([old, current]);
  assert.equal(oldResult.success, false);
  assert.equal(currentResult.success, true);
  assert.equal(harness.render().secondaryText, 'new target');
});

test('context invalidation during DOM recovery current-track capture releases the recovery owner without restoring', async () => {
  const harness = await createTTMLHarness();
  const interceptor = harness.interceptor();
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  harness.capture({ videoId: 'episode-B', language: 'en', text: 'raw candidate', trackId: 'en-track' });
  interceptor.dualSubtitleEnabled = true;
  let finish;
  let started;
  const capturing = new Promise(resolve => { started = resolve; });
  harness.setPlaybackResult('current-language', () => {
    started();
    return new Promise(resolve => { finish = resolve; });
  });
  const old = interceptor.trySecondaryDomRecovery('capture-old-context');
  await capturing;
  interceptor.setupEventHandlers();
  harness.changeContext({ videoId: 'episode-B', sessionId: 'watch-episode-B', epoch: 2 });
  finish({ ok: true, value: { variant: 'current-language', language: { code: 'zh-Hant', trackId: 'zh-track' } } });
  assert.equal(await old, false);
  assert.equal(interceptor.getStatus().secondaryRecovery.inFlight, false);
  assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);
  interceptor.stop();
});

test('exhausted auto negative cache resets for session, epoch and track revision but not an ordinary reload', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  interceptor.applyConfiguredSecondaryLanguage('auto');
  interceptor.setupEventHandlers();
  interceptor.isActive = true;
  harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: {
    status: 'unknown', reason: 'no-valid-native-audio-language'
  } } });
  const originals = () => harness.playbackCalls().filter(call => call.variant === 'original-language').length;
  await interceptor.ensureSecondaryLanguageAvailableOnce('initial');
  await harness.poll();
  await harness.poll();
  for (let i = 0; i < 4; i += 1) await harness.poll();
  await interceptor.ensureSecondaryLanguageAvailableOnce('ordinary-reload');
  assert.equal(originals(), 3);
  harness.changeContext({ sessionId: 'watch-episode-A-reconnected' });
  await harness.poll();
  assert.equal(originals(), 4);
  harness.changeContext({ epoch: 2 });
  await harness.poll();
  assert.equal(originals(), 5);
  harness.setTrackListRevision(1);
  await harness.poll();
  assert.equal(originals(), 6);
  interceptor.stop();
});

test('dubbing and audio-description observations with stable video session epoch and list revision keep the successful secondary cache', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  interceptor.dualSubtitleEnabled = false;
  captureActiveEpisode(harness, 'episode-A', 'A');
  interceptor.applyConfiguredSecondaryLanguage('auto');
  interceptor.dualSubtitleEnabled = true;
  harness.setTrackListRevision(0);
  harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: {
    status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en']
  } } });
  await interceptor.ensureSecondaryLanguageAvailableOnce('initial');
  const calls = harness.playbackCalls().length;
  interceptor.setupEventHandlers();
  interceptor.isActive = true;
  for (const observed of ['dubbing', 'audio-description']) {
    harness.changeContext({ source: observed, updatedAt: Date.now() });
    await harness.poll();
    assert.equal(harness.readiness().secondary.ready, true);
    assert.equal(harness.render().secondaryText, 'A secondary');
    assert.equal(harness.playbackCalls().length, calls);
  }
  interceptor.stop();
});

test('real coordinator DOM emergency and page-script-unavailable transitions clear secondary work without interrupting primary data', async () => {
  for (const pending of [false, true]) {
    const harness = await createTTMLHarness({ prepareSecondary: false });
    const interceptor = harness.interceptor();
    interceptor.dualSubtitleEnabled = false;
    captureActiveEpisode(harness, 'episode-A', 'A');
    interceptor.dualSubtitleEnabled = true;
    interceptor.applyConfiguredSecondaryLanguage('auto');
    let finish;
    const response = { ok: true, value: { variant: 'original-language', originalLanguage: {
      status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en']
    } } };
    harness.setPlaybackResult('original-language', pending ? () => new Promise(resolve => { finish = resolve; }) : response);
    const acquisition = interceptor.ensureSecondaryLanguageAvailableOnce('before-emergency');
    if (!pending) {
      await acquisition;
      assert.equal(harness.readiness().secondary.ready, true);
    }
    const primary = interceptor.primarySubtitles;
    const result = await harness.enterDomEmergency(pending ? 'page-script-unavailable' : 'interception-failure-threshold');
    assert.deepEqual(result, { currentMode: 'dom', nativeStarted: true });
    if (pending) finish(response);
    await acquisition;
    assert.equal(interceptor.secondarySubtitles.length, 0);
    assert.equal(interceptor.secondaryTimeIndex, null);
    assert.equal(interceptor.secondarySubtitleMeta, null);
    assert.equal(interceptor.selectedSecondaryTrack, null);
    assert.equal(interceptor.effectiveSecondaryLanguage, null);
    assert.equal(interceptor.primarySubtitles, primary);
    assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);
  }
});

test('primary switch finishes before the settle delay only after the setter and current TTML are ready', async t => {
  for (const arrivesBeforeAck of [true, false]) {
    await t.test(arrivesBeforeAck ? 'TTML before setter acknowledgement' : 'TTML after setter acknowledgement', async t => {
      const harness = await createTTMLHarness({ prepareSecondary: false });
      t.after(() => harness.stop());
      const interceptor = harness.interceptor();
      interceptor.applyDualSubtitleEnabled(false);
      let acknowledge;
      const setter = new Promise(resolve => { acknowledge = resolve; });
      harness.setPlaybackResult('switch-language', () => setter);
      const acknowledgedTrack = { ok: true, value: { variant: 'switch-language', language: {
        code: 'zh-Hant', trackId: 'zh-track'
      } } };
      let finishDelay;
      let delayStarted = false;
      const delay = new Promise(resolve => { finishDelay = resolve; });
      interceptor.sleep = ms => {
        assert.equal(ms, 600);
        delayStarted = true;
        return delay;
      };
      const capture = videoId => harness.capture({ videoId, language: 'zh-Hant', text: 'Primary cue' });
      const restores = () => harness.playbackCalls().filter(call => call.variant === 'switch-track')
        .map(call => call.payload.trackId);

      let result;
      const acquisition = interceptor.switchLanguageAndWait('zh-Hant', 'primary', { timeoutMs: 1000 })
        .then(value => { result = value; });
      try {
        await harness.settleRuntime();
        assert.ok(harness.playbackCalls().some(call => call.variant === 'switch-language'));
        if (arrivesBeforeAck) {
          capture('episode-A');
          await harness.settleRuntime();
          assert.equal(harness.readiness().primary.ready, true);
          assert.deepEqual(restores(), [], 'TTML alone cannot release the pending setter');
        }

        acknowledge(acknowledgedTrack);
        if (!arrivesBeforeAck) {
          await harness.settleRuntime();
          assert.equal(delayStarted, true);
          capture('episode-B');
          await harness.settleRuntime();
          assert.equal(harness.readiness().primary.ready, false);
          assert.deepEqual(restores(), [], 'TTML from another episode cannot release the wait');
          capture('episode-A');
        }
        await harness.settleRuntime();
        assert.equal(result?.ready, true, 'verified TTML should release the native sequence before the delay');
        assert.deepEqual(restores(), ['en-track']);
      } finally {
        acknowledge(acknowledgedTrack);
        finishDelay();
        await acquisition;
      }
    });
  }
});

test('an accepted but empty primary TTML does not bypass track settling', async t => {
  const harness = await createTTMLHarness({ prepareSecondary: false, realDomMatcher: true });
  t.after(() => harness.stop());
  const interceptor = harness.interceptor();
  interceptor.applyDualSubtitleEnabled(false);
  let finishDelay;
  const delay = new Promise(resolve => { finishDelay = resolve; });
  interceptor.sleep = () => delay;
  let result;
  const acquisition = interceptor.switchLanguageAndWait('zh-Hant', 'primary', { timeoutMs: 1000 })
    .then(value => { result = value; });
  try {
    await harness.settleRuntime();
    harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: '[]' });
    await harness.settleRuntime();
    assert.equal(harness.readiness().primary.ready, false);
    assert.equal(interceptor.acquisitionWaiters.size, 0, 'the interception waiter matched the empty TTML');
    assert.equal(result, undefined);
    assert.equal(harness.playbackCalls().some(call => call.variant === 'switch-track'), false);
  } finally {
    finishDelay();
    await acquisition;
  }
  assert.equal(result.ready, false);
  assert.deepEqual(harness.playbackCalls().filter(call => call.variant === 'switch-track').map(call => call.payload.trackId),
    ['en-track']);
});

test('new context releases an old primary interception wait without clearing primary data or delaying the native queue', async () => {
  const harness = await createTTMLHarness();
  const interceptor = harness.interceptor();
  interceptor.sleep = async () => {};
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  interceptor.dualSubtitleEnabled = true;
  const primaryData = interceptor.primarySubtitles;
  let started;
  const switching = new Promise(resolve => { started = resolve; });
  harness.setPlaybackResult('switch-language', input => {
    started();
    return { ok: true, value: { variant: 'switch-language', language: { code: input.payload.languageCode, trackId: 'ja-track' } } };
  });
  let settled = false;
  const old = interceptor.switchLanguageAndWait('ja', 'primary', { timeoutMs: 100 }).then(result => { settled = true; return result; });
  await switching;
  interceptor.setupEventHandlers();
  harness.changeContext({ videoId: 'episode-B', sessionId: 'watch-episode-B', epoch: 2 });
  assert.equal(interceptor.primarySubtitles, primaryData);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, true);
  assert.equal((await old).reason, 'stale-native-work');
  assert.equal(harness.playbackCalls().filter(call => call.variant.startsWith('switch-')).length, 1);
  interceptor.stop();
});

test('standalone DOM recovery holds the shared native sequence through its wait and restore before legacy primary refresh', async () => {
  const harness = await createTTMLHarness();
  const interceptor = harness.interceptor();
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  harness.capture({ videoId: 'episode-B', language: 'en', text: 'raw candidate', trackId: 'en-track' });
  interceptor.dualSubtitleEnabled = true;
  harness.setPlaybackResult('current-language', { ok: true, value: { variant: 'current-language', language: { code: 'zh-Hant', trackId: 'zh-track' } } });
  let finish;
  let started;
  const waiting = new Promise(resolve => { started = resolve; });
  interceptor.sleep = async () => {
    if (finish) return;
    started();
    await new Promise(resolve => { finish = resolve; });
  };
  const recovery = interceptor.trySecondaryDomRecovery('serialized-recovery');
  await waiting;
  const primary = interceptor.switchLanguageAndWait('ja', 'primary', { timeoutMs: 5 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(harness.playbackCalls().some(call => call.payload?.languageCode === 'ja'), false);
  finish();
  assert.equal(await recovery, false);
  await primary;
  assert.deepEqual(harness.playbackCalls().filter(call => call.variant.startsWith('switch-')).map(call => call.payload.trackId || call.payload.languageCode),
    ['en-track', 'zh-track', 'ja', 'zh-track']);
});

test('auto original unknown, ambiguous and missing subtitles keep primary ready and publish distinct reasons without manual fallback', async () => {
  for (const resolution of [
    { status: 'unknown', reason: 'no-valid-native-audio-language' },
    { status: 'ambiguous', reason: 'multiple-native-audio-languages' },
    { status: 'resolved', reason: 'native-audio-language', baseLanguage: 'ja', languages: ['ja'] }
  ]) {
    const harness = await createTTMLHarness({ prepareSecondary: false });
    const interceptor = harness.interceptor();
    interceptor.configBridge = { async readLastManualSecondaryLanguage() { assert.fail('negative original resolution must not read manual preference'); } };
    interceptor.dualSubtitleEnabled = false;
    captureActiveEpisode(harness, 'episode-A', 'A');
    interceptor.applyConfiguredSecondaryLanguage('auto');
    interceptor.isActive = true;
    harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: resolution } });
    interceptor.dualSubtitleEnabled = true;
    const expectedReason = resolution.status === 'resolved' ? 'no-eligible-secondary-track' : resolution.reason;
    const view = await harness.connectNativeVisibilityUi({ dualSubtitleEnabled: true });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const result = await interceptor.ensureSecondaryLanguageAvailableOnce('auto-negative');
      assert.equal(result.reason, expectedReason);
      assert.equal(harness.readiness().primary.ready, true);
      assert.equal(harness.readiness().secondary.ready, false);
      assert.equal(harness.readiness().secondary.missingReason, expectedReason);
      assert.equal(harness.render().secondaryText, '');
      assert.equal(harness.render().primaryText, 'A primary');
      await view.settle();
      assert.equal(harness.readiness().canHideNativeSubtitles, true);
    }
    assert.equal(interceptor.getStatus().secondaryResolution.status, resolution.status === 'resolved' ? 'missing' : resolution.status);
    await harness.settleRuntime();
    assert.equal(harness.runtimePublications.at(-1).payload.snapshot.status, resolution.status === 'resolved' ? 'missing' : resolution.status);
    assert.equal(harness.runtimePublications.at(-1).payload.snapshot.reason, expectedReason);
    assert.equal(harness.playbackCalls().filter(call => call.variant === 'original-language').length, 1);
    assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);
    assert.equal(interceptor.getStatus().selectedSecondaryTrack, null);
  }
});

test('auto secondary warns only after all retries fail, and stays quiet if the original audio appears on the next poll', async t => {
  for (const recovers of [true, false]) {
    await t.test(recovers ? 'cold audio list becomes ready' : 'audio list never exposes an original language', async t => {
      const harness = await createTTMLHarness({ prepareSecondary: false });
      t.after(() => harness.stop());
      const interceptor = harness.interceptor();
      const view = await harness.connectNativeVisibilityUi({ dualSubtitleEnabled: true });
      await harness.changeContext({ videoId: '12345678', sessionId: 'watch-12345678' });
      interceptor.applyConfiguredSecondaryLanguage('auto');
      let audioTracks = recovers ? [] : [{ bcp47: 'en', isNative: false }];
      const page = createPrivatePlaybackPage({
        context: harness.readiness().context,
        tracks: [],
        startingTrack: null,
        readAudioTracks: () => audioTracks
      });
      const getAudioListRevision = async () => {
        const result = await page.perform('context-snapshot');
        assert.equal(result.ok, true, result.error?.code);
        return result.value.playback.trackListRevision;
      };
      harness.setPlaybackResult('original-language', ({ expected }) => page.perform('original-language', {}, expected));
      await interceptor.ensureSecondaryLanguageAvailableOnce('startup');
      assert.deepEqual(view.toasts, [], 'an initial empty or unready list must not warn');
      captureActiveEpisode(harness, '12345678', 'warm');
      await harness.poll();
      assert.deepEqual(view.toasts, []);

      if (recovers) {
        assert.equal(await getAudioListRevision(), null);
        for (let tick = 0; tick < 4; tick += 1) await harness.poll();
        assert.deepEqual(view.toasts, [], 'an empty list must not spend the failure budget');
        assert.equal(harness.readiness().secondary.resolution.status, 'resolving');
        audioTracks = [{ bcp47: 'en', isNative: true }];
      }
      await harness.poll();
      await harness.poll();
      if (recovers) {
        assert.equal(harness.readiness().secondary.ready, true);
        assert.deepEqual(view.toasts, []);
        const readyTracks = audioTracks;
        const revision = await getAudioListRevision();
        assert.ok(Number.isSafeInteger(revision));
        audioTracks = [];
        assert.equal(await getAudioListRevision(), null);
        audioTracks = readyTracks;
        assert.equal(await getAudioListRevision(), revision, 'a transient empty list must not invalidate the ready revision');
      } else {
        assert.equal(harness.readiness().secondary.ready, false);
        assert.equal(view.toasts.length, 1);
        assert.match(view.toasts[0], /無法判斷原始語言/);
      }
    });
  }
});

test('primary TTML retries a cold audio list and promotes cached secondary before the next context poll', async t => {
  for (const firstReadPending of [false, true]) {
    await t.test(firstReadPending ? 'initial audio read still in flight' : 'initial audio read already returned empty', async t => {
      const harness = await createTTMLHarness({ prepareSecondary: false, realContextPoll: true });
      t.after(() => harness.stop());
      const interceptor = harness.interceptor();
      interceptor.applyConfiguredSecondaryLanguage('auto');
      interceptor.applyDualSubtitleEnabled(true);
      interceptor.isActive = true;
      const empty = { ok: false, error: { kind: 'domain-rejected', code: 'audio-track-list-not-ready', retryable: true } };
      let finish;
      const initialAudioRead = firstReadPending ? new Promise(resolve => { finish = resolve; }) : empty;
      harness.setPlaybackResult('original-language', () => initialAudioRead);
      const initial = interceptor.ensureSecondaryLanguageAvailableOnce('startup');
      if (!firstReadPending) assert.equal((await initial).reason, 'audio-track-list-not-ready');

      harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: {
        status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en']
      } } });
      harness.capture({ videoId: 'episode-A', language: 'en', text: 'Cached secondary', trackId: 'en-track' });
      harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'Current primary' });
      if (firstReadPending) {
        harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'Current primary' });
        assert.equal(interceptor.debugEvents.filter(event => event.type === 'SECONDARY_ACQUISITION_TRIGGERED_AFTER_PRIMARY_READY').length, 2);
      }
      finish?.(empty);
      assert.equal((await initial).reason, 'audio-track-list-not-ready');
      await harness.settleRuntime();

      assert.equal(harness.render().primaryText, 'Current primary');
      assert.equal(harness.render().secondaryText, 'Cached secondary');
      assert.equal(harness.playbackCalls().filter(call => call.variant === 'original-language').length, 2);
      assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);
    });
  }
});

test('repeated primary updates allow only one early empty-audio retry and leave the context poll fallback', async t => {
  const harness = await createTTMLHarness({ prepareSecondary: false, realContextPoll: true });
  t.after(() => harness.stop());
  const interceptor = harness.interceptor();
  const videoId = '12345678';
  await harness.changeContext({ videoId, sessionId: `watch-${videoId}` });
  await harness.poll();
  interceptor.setupEventHandlers();
  interceptor.applyConfiguredSecondaryLanguage('auto');
  interceptor.applyDualSubtitleEnabled(true);
  interceptor.isActive = true;
  let audioTracks = [];
  const page = createPrivatePlaybackPage({
    context: harness.readiness().context,
    tracks: [],
    startingTrack: null,
    readAudioTracks: () => audioTracks
  });
  const readRevision = async () => (await page.perform('context-snapshot')).value.playback.trackListRevision;
  harness.setPlaybackResult('original-language', ({ expected }) => page.perform('original-language', {}, expected));
  const reads = () => harness.playbackCalls().filter(call => call.variant === 'original-language').length;
  assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce('startup')).reason, 'audio-track-list-not-ready');
  harness.capture({ videoId, language: 'en', text: 'Cached secondary', trackId: 'en-track' });
  harness.capture({ videoId, language: 'zh-Hant', text: 'Current primary' });
  await harness.settleRuntime();
  assert.equal(reads(), 2);
  assert.equal(await readRevision(), null);
  await harness.poll();
  await harness.poll();
  assert.equal(reads(), 4);
  assert.equal(harness.readiness().secondary.resolution.status, 'resolving');

  const readyAudioTracks = [{ bcp47: 'en', isNative: true }];
  audioTracks = readyAudioTracks;
  harness.capture({ videoId, language: 'zh-Hant', text: 'Updated primary' });
  await harness.settleRuntime();
  assert.equal(interceptor.debugEvents.filter(event => event.type === 'SECONDARY_ACQUISITION_TRIGGERED_AFTER_PRIMARY_READY').length, 2);
  assert.equal(reads(), 4);
  assert.equal(harness.readiness().secondary.ready, false);
  await harness.poll();
  assert.equal(reads(), 5);
  assert.equal(harness.render().secondaryText, 'Cached secondary');

  const revision = await readRevision();
  assert.ok(Number.isSafeInteger(revision));
  audioTracks = [];
  assert.equal(await readRevision(), null);
  audioTracks = readyAudioTracks;
  assert.equal(await readRevision(), revision);
});

test('primary-ready audio retry is discarded if the playback context changes during the first read', async t => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  t.after(() => harness.stop());
  const interceptor = harness.interceptor();
  interceptor.applyConfiguredSecondaryLanguage('auto');
  interceptor.applyDualSubtitleEnabled(true);
  let finish;
  harness.setPlaybackResult('original-language', () => new Promise(resolve => { finish = resolve; }));
  const initial = interceptor.ensureSecondaryLanguageAvailableOnce('startup');
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'Previous primary' });
  assert.ok(interceptor.debugEvents.some(event => event.type === 'SECONDARY_ACQUISITION_TRIGGERED_AFTER_PRIMARY_READY'));
  await harness.changeContext({ videoId: 'episode-B', sessionId: 'watch-episode-B', epoch: 2 });
  finish({ ok: false, error: { kind: 'domain-rejected', code: 'audio-track-list-not-ready', retryable: true } });
  await initial;
  await harness.settleRuntime();

  assert.equal(harness.readiness().context.videoId, 'episode-B');
  assert.equal(harness.readiness().secondary.ready, false);
  assert.equal(harness.playbackCalls().filter(call => call.variant === 'original-language').length, 1);
});

test('cached primary load retries a cold audio list before the next context poll', async t => {
  const harness = await createTTMLHarness({ prepareSecondary: false, realContextPoll: true });
  t.after(() => harness.stop());
  const interceptor = harness.interceptor();
  interceptor.setupEventHandlers();
  interceptor.applyConfiguredSecondaryLanguage('auto');
  interceptor.applyDualSubtitleEnabled(true);
  interceptor.isActive = true;
  harness.setPlaybackResult('original-language', {
    ok: false, error: { kind: 'domain-rejected', code: 'audio-track-list-not-ready', retryable: true }
  });
  assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce('startup')).reason, 'audio-track-list-not-ready');

  interceptor.primaryLanguage = 'ja';
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'Cached primary' });
  harness.capture({ videoId: 'episode-A', language: 'en', text: 'Cached secondary', trackId: 'en-track' });
  interceptor.primaryLanguage = 'zh-Hant';
  harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: {
    status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en']
  } } });

  await interceptor.loadInterceptedSubtitles();
  assert.equal(harness.render().primaryText, 'Cached primary');
  assert.equal(harness.render().secondaryText, 'Cached secondary');
  assert.equal(harness.playbackCalls().filter(call => call.variant === 'original-language').length, 2);
  assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);
});

test('only audio capability unavailable with working playback falls back to last manual and keeps configured auto', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  let preferenceReads = 0;
  interceptor.configBridge = { async readLastManualSecondaryLanguage() { preferenceReads += 1; return 'en'; } };
  interceptor.applyConfiguredSecondaryLanguage('auto');
  interceptor.dualSubtitleEnabled = false;
  captureActiveEpisode(harness, 'episode-A', 'fallback', Date.now());
  await harness.reloadCurrentContext();
  harness.setPlaybackResult('original-language', { ok: false, error: { kind: 'domain-rejected', code: 'original-language-unavailable', retryable: false } });
  interceptor.dualSubtitleEnabled = true;
  const result = await interceptor.ensureSecondaryLanguageAvailableOnce('audio-unavailable');
  assert.equal(result.success, true, JSON.stringify({ result, events: interceptor.debugEvents }));
  assert.equal(interceptor.getStatus().configuredSecondaryLanguage, 'auto');
  assert.equal(interceptor.getStatus().effectiveSecondaryLanguage, 'en');
  assert.equal(harness.render().secondaryText, 'fallback secondary');
  assert.equal(harness.readiness().primary.ready, true);
  await interceptor.ensureSecondaryLanguageAvailableOnce('cached-fallback');
  assert.equal(preferenceReads, 1);
  assert.equal(harness.playbackCalls().filter(call => call.variant === 'original-language').length, 1);
  assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);
});

test('page-script failure, timeout, invalid response or unavailable playback never reads fallback preference or acquires secondary', async () => {
  for (const error of [
    { kind: 'disconnected', code: 'playback-disconnected', retryable: true },
    { kind: 'timeout', code: 'playback-timeout', retryable: true },
    { kind: 'stale', code: 'stale-playback-context', retryable: false },
    { kind: 'domain-rejected', code: 'invalid-playback-response', retryable: false },
    { kind: 'domain-rejected', code: 'original-language-unavailable', retryable: true },
    { kind: 'domain-rejected', code: 'original-language-unavailable', retryable: false }
  ]) {
    const harness = await createTTMLHarness({ prepareSecondary: false });
    const interceptor = harness.interceptor();
    interceptor.applyConfiguredSecondaryLanguage('auto');
    interceptor.configBridge = { async readLastManualSecondaryLanguage() { assert.fail('no preference read without playback'); } };
    harness.setPlaybackResult('original-language', { ok: false, error });
    if (error.code === 'original-language-unavailable' && error.retryable === false) {
      harness.setPlaybackResult('available-languages', { ok: false, error: { kind: 'disconnected', code: 'playback-disconnected', retryable: true } });
    }
    const result = await interceptor.ensureSecondaryLanguageAvailableOnce('page-unavailable');
    assert.equal(result.success, false);
    assert.equal(interceptor.getStatus().effectiveSecondaryLanguage, null);
    assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);
  }
});

test('unavailable fallback still requires an eligible manual subtitle track and never chooses forced or guesses another language', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  interceptor.applyConfiguredSecondaryLanguage('auto');
  interceptor.configBridge = { async readLastManualSecondaryLanguage() { return 'ja'; } };
  harness.setPlaybackResult('original-language', { ok: false, error: { kind: 'domain-rejected', code: 'original-language-unavailable', retryable: false } });
  harness.setPlaybackResult('available-languages', { ok: true, value: { variant: 'available-languages', languages: [
    { code: 'ja', trackId: 'ja-forced', isNoneTrack: false, isForcedNarrative: true, trackType: 'PRIMARY', rawTrackType: 'SUBTITLES' }
  ] } });
  assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce('missing-manual')).success, false);
  assert.equal(interceptor.getStatus().secondaryResolution.status, 'missing');
  assert.equal(interceptor.getStatus().selectedSecondaryTrack, null);
  assert.equal(interceptor.secondarySubtitles.length, 0);
  assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);
});

test('auto English original acquires the structured selected track through interception and restores the original Netflix subtitle track', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  interceptor.applyConfiguredSecondaryLanguage('auto');
  harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language',
    originalLanguage: { status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en'] } } });
  harness.setPlaybackResult('current-language', { ok: true, value: { variant: 'current-language', language: { code: 'zh-Hant', trackId: 'zh-track' } } });
  harness.setPlaybackResult('switch-track', input => {
    if (input.payload.trackId === 'en-track') harness.capture({ videoId: 'episode-A', language: 'en', text: 'English original', trackId: 'en-track' });
    return { ok: true, value: { variant: input.variant, language: { code: input.payload.trackId === 'en-track' ? 'en' : 'zh-Hant', trackId: input.payload.trackId } } };
  });
  interceptor.dualSubtitleEnabled = true;
  assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce('auto-english', { timeoutMs: 25 })).success, true);
  assert.deepEqual(harness.render(), { primaryText: 'primary', secondaryText: 'English original', secondaryLanguage: 'en' });
  assert.deepEqual(harness.playbackCalls().filter(call => call.variant.startsWith('switch-')).map(call => [call.variant, call.payload.trackId]),
    [['switch-track', 'en-track'], ['switch-track', 'zh-track']]);
  assert.equal(interceptor.getStatus().secondaryResolution.status, 'ready');
});

test('auto acquisition failure publishes unavailable acquisition readiness without interrupting the primary slot', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  let manualPreferenceReads = 0;
  interceptor.configBridge = { async readLastManualSecondaryLanguage() { manualPreferenceReads += 1; return 'ja'; } };
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary survives' });
  interceptor.applyConfiguredSecondaryLanguage('auto');
  harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: {
    status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en']
  } } });
  harness.setPlaybackResult('switch-track', { ok: false, error: { code: 'switch-rejected' } });
  interceptor.dualSubtitleEnabled = true;
  interceptor.isActive = true;
  const result = await interceptor.ensureSecondaryLanguageAvailableOnce('failure', { timeoutMs: 1 });
  assert.equal(result.success, false);
  assert.equal(harness.readiness().secondary.configuredLanguage, 'auto');
  assert.equal(harness.readiness().secondary.resolution.status, 'unavailable');
  assert.equal(harness.readiness().secondary.resolution.failureKind, 'acquisition-failed');
  assert.equal(harness.readiness().secondary.resolution.reason, 'switch-track-timeout');
  assert.equal(harness.readiness().primary.ready, true);
  const view = await harness.connectNativeVisibilityUi({ dualSubtitleEnabled: true });
  assert.equal(harness.render().primaryText, 'primary survives');
  assert.equal(harness.render().secondaryText, '');
  await view.settle();
  assert.equal(harness.readiness().canHideNativeSubtitles, true);
  await interceptor.ensureSecondaryLanguageAvailableOnce('acquisition-retry', { retryAuto: true, timeoutMs: 1 });
  assert.equal(harness.playbackCalls().filter(call => call.variant === 'original-language').length, 1);
  assert.equal(harness.readiness().secondary.resolution.failureKind, 'acquisition-failed');
  assert.equal(manualPreferenceReads, 0);
  await harness.settleRuntime();
  assert.equal(harness.runtimePublications.at(-1).payload.snapshot.status, 'unavailable');
  assert.equal(harness.runtimePublications.at(-1).payload.snapshot.reason, 'switch-track-timeout');
  assert.equal(harness.runtimePublications.at(-1).payload.snapshot.isManualFallback, false);
});

test('unchanged context polling retries late original-language information, then negative-caches after three attempts without repeated readiness', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false, realContextPoll: true });
  const interceptor = harness.interceptor();
  interceptor.setupEventHandlers();
  interceptor.dualSubtitleEnabled = false;
  captureActiveEpisode(harness, 'episode-A', 'A');
  interceptor.applyConfiguredSecondaryLanguage('auto');
  interceptor.isActive = true;
  harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: {
    status: 'unknown', reason: 'no-valid-native-audio-language'
  } } });
  interceptor.dualSubtitleEnabled = true;
  await interceptor.ensureSecondaryLanguageAvailableOnce('initial');
  for (let count = 0; count < 7; count += 1) {
    await harness.poll();
    await interceptor.ensureSecondaryLanguageAvailableOnce('ordinary-cache-reload');
  }
  assert.equal(harness.playbackCalls().filter(call => call.variant === 'original-language').length, 3);
  assert.equal(harness.internalEvents.filter(event => event.reason === 'language-acquisition-failed').length, 1);
  assert.equal(harness.render().primaryText, 'A primary');
  assert.equal(harness.readiness().primary.ready, true);
  assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);
  // 同 context 清單真的改變才解鎖；單純換配音並沒有 revision 訊號。
  harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: {
    status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en']
  } } });
  await harness.poll();
  assert.equal(harness.readiness().secondary.ready, false);
  harness.setTrackListRevision(1);
  await harness.poll();
  assert.equal(harness.readiness().secondary.ready, true);
  assert.equal(harness.render().primaryText, 'A primary');
  assert.equal(harness.render().secondaryText, 'A secondary');
});

test('late native information and subtitle tracks recover on an unchanged real context poll before the retry limit', async () => {
  for (const initial of ['unknown', 'missing']) {
    const harness = await createTTMLHarness({ prepareSecondary: false, realContextPoll: true });
    const interceptor = harness.interceptor();
    interceptor.setupEventHandlers();
    interceptor.dualSubtitleEnabled = false;
    captureActiveEpisode(harness, 'episode-A', 'A');
    interceptor.applyConfiguredSecondaryLanguage('auto');
    interceptor.isActive = true;
    const resolved = { ok: true, value: { variant: 'original-language', originalLanguage: {
      status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en']
    } } };
    harness.setPlaybackResult('original-language', initial === 'unknown' ? { ok: true, value: {
      variant: 'original-language', originalLanguage: { status: 'unknown', reason: 'no-valid-native-audio-language' }
    } } : resolved);
    if (initial === 'missing') harness.setPlaybackResult('available-languages', { ok: true, value: { variant: 'available-languages', languages: [] } });
    interceptor.dualSubtitleEnabled = true;
    assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce('initial')).success, false);
    harness.setPlaybackResult('original-language', resolved);
    harness.setPlaybackResult('available-languages', null);
    await harness.poll();
    assert.equal(harness.readiness().secondary.ready, true);
    assert.equal(harness.render().primaryText, 'A primary');
    assert.equal(harness.render().secondaryText, 'A secondary');
    assert.equal(harness.internalEvents.filter(event => event.type === 'PLAYBACK_CONTEXT_CHANGED').length, 1, 'only initialize changes context');
  }
});

test('auto acquisition switching is bounded, disabled polls do no work, and user mode or video reset grants a new bounded attempt', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  interceptor.setupEventHandlers();
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  interceptor.applyConfiguredSecondaryLanguage('auto');
  harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: {
    status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en']
  } } });
  harness.setPlaybackResult('current-language', { ok: true, value: { variant: 'current-language', language: { code: 'zh-Hant', trackId: 'zh-track' } } });
  harness.setPlaybackResult('switch-track', { ok: false, error: { code: 'switch-rejected' } });
  interceptor.dualSubtitleEnabled = true;
  interceptor.isActive = true;
  await interceptor.ensureSecondaryLanguageAvailableOnce('initial', { timeoutMs: 1 });
  const attempts = () => harness.playbackCalls().filter(call => call.variant === 'switch-track' && call.payload.trackId === 'en-track').length;
  interceptor.dualSubtitleEnabled = false;
  for (let count = 0; count < 4; count += 1) await harness.poll();
  assert.equal(attempts(), 1);
  interceptor.dualSubtitleEnabled = true;
  for (let count = 0; count < 8; count += 1) {
    await harness.poll();
    await interceptor.ensureSecondaryLanguageAvailableOnce('cache-reload', { timeoutMs: 1 });
  }
  assert.equal(attempts(), 3);
  assert.equal(harness.playbackCalls().filter(call => call.variant === 'original-language').length, 1, 'resolved language stays cached');
  assert.equal(harness.internalEvents.filter(event => event.reason === 'language-acquisition-failed').length, 1);
  assert.equal(harness.render().primaryText, 'primary');
  interceptor.applyConfiguredSecondaryLanguage('en');
  interceptor.applyConfiguredSecondaryLanguage('auto');
  await interceptor.ensureSecondaryLanguageAvailableOnce('user-mode-reset', { timeoutMs: 1 });
  assert.equal(attempts(), 4);
  assert.equal(harness.playbackCalls().filter(call => call.variant === 'original-language').length, 2);
  harness.switchPlayback('episode-B');
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-B', language: 'zh-Hant', text: 'B primary' });
  interceptor.dualSubtitleEnabled = true;
  await interceptor.ensureSecondaryLanguageAvailableOnce('context-reset', { timeoutMs: 1 });
  assert.equal(attempts(), 5);
  assert.equal(harness.playbackCalls().filter(call => call.variant === 'original-language').length, 3);
  assert.equal(harness.render().primaryText, 'B primary');
});

test('auto original matching retains all native labels and promotes actual exact or unique-base subtitle codes including unsupported languages', async () => {
  for (const fixture of [
    { languages: ['ja', 'ja-JP'], codes: ['ja', 'ja-JP'], selectedCode: 'ja-JP' },
    { languages: ['pt-BR'], codes: ['pt'], selectedCode: 'pt' },
    { languages: ['da'], codes: ['da'], selectedCode: 'da' }
  ]) {
    const harness = await createTTMLHarness({ prepareSecondary: false });
    const interceptor = harness.interceptor();
    const tracks = fixture.codes.map((code, index) => ({ code, trackId: `track-${index}`, trackType: 'PRIMARY', rawTrackType: 'SUBTITLES',
      isForcedNarrative: false, isNoneTrack: false }));
    if (tracks.length > 1) Object.assign(tracks[0], { trackType: 'ASSISTIVE', rawTrackType: 'CLOSEDCAPTIONS' });
    harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: {
      status: 'resolved', reason: 'native-audio-language', baseLanguage: fixture.languages[0].split('-')[0], languages: fixture.languages
    } } });
    harness.setPlaybackResult('available-languages', { ok: true, value: { variant: 'available-languages', languages: tracks } });
    interceptor.dualSubtitleEnabled = false;
    harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
    for (const track of tracks) harness.capture({ videoId: 'episode-A', language: track.code, text: track.code, trackId: track.trackId });
    interceptor.applyConfiguredSecondaryLanguage('auto');
    interceptor.dualSubtitleEnabled = true;
    assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce('auto-matching')).success, true);
    assert.equal(harness.render().secondaryLanguage, fixture.selectedCode);
    assert.equal(harness.render().secondaryText, fixture.selectedCode);
    assert.equal(interceptor.getStatus().effectiveSecondaryLanguage, fixture.selectedCode);
    assert.equal(harness.readiness().secondary.ready, true);
  }
});

test('auto context cache survives dubbing, primary changes and dual off/on while disabled mode never starts resolution or acquisition', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  interceptor.dualSubtitleEnabled = false;
  captureActiveEpisode(harness, 'episode-A', 'A');
  interceptor.applyConfiguredSecondaryLanguage('auto');
  const original = { status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en'] };
  harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: original } });
  assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce('disabled')).reason, 'dual-subtitle-disabled');
  assert.equal(harness.playbackCalls().length, 0);
  interceptor.dualSubtitleEnabled = true;
  assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce('enabled')).success, true);
  const calls = harness.playbackCalls().length;
  // 模擬切配音／口述影像後播放器的讀取值已改變；同 context 的解析不得再讀。
  harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: {
    status: 'unknown', reason: 'no-valid-native-audio-language'
  } } });
  assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce('dubbing-or-audio-description-changed')).success, true);
  interceptor.configBridge = { async setSubtitleLanguages() {}, async setDualSubtitleEnabled() {} };
  await interceptor.setLanguages('ja', 'auto');
  assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce('primary-changed')).success, true);
  await interceptor.setDualSubtitleEnabled(false);
  assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce('disabled-again')).reason, 'dual-subtitle-disabled');
  await interceptor.setDualSubtitleEnabled(true);
  assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce('enabled-again')).success, true);
  assert.equal(harness.playbackCalls().length, calls);
  assert.equal(interceptor.getStatus().effectiveSecondaryLanguage, 'en');
  assert.equal(harness.readiness().secondary.ready, true);
});

test('a pending auto resolution invalidated by a manual choice cannot start acquisition for the new choice', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  interceptor.dualSubtitleEnabled = false;
  captureActiveEpisode(harness, 'episode-A', 'A');
  interceptor.applyConfiguredSecondaryLanguage('auto');
  let resolveOriginal;
  harness.setPlaybackResult('original-language', () => new Promise(resolve => { resolveOriginal = resolve; }));
  interceptor.dualSubtitleEnabled = true;
  const pending = interceptor.ensureSecondaryLanguageAvailableOnce('pending-auto');
  interceptor.applyConfiguredSecondaryLanguage('en');
  resolveOriginal({ ok: true, value: { variant: 'original-language', originalLanguage: {
    status: 'resolved', reason: 'native-audio-language', baseLanguage: 'ja', languages: ['ja']
  } } });
  assert.equal((await pending).reason, 'stale-original-language-resolution');
  assert.equal(interceptor.getStatus().configuredSecondaryLanguage, 'en');
  assert.equal(interceptor.getStatus().effectiveSecondaryLanguage, 'en');
  assert.equal(harness.playbackCalls().length, 1);
  assert.equal(harness.readiness().primary.ready, true);
});

test('auto resolution cache is context bound and a late previous-video result cannot replace the current effective language', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  interceptor.dualSubtitleEnabled = false;
  captureActiveEpisode(harness, 'episode-A', 'A');
  interceptor.applyConfiguredSecondaryLanguage('auto');
  let resolveA;
  harness.setPlaybackResult('original-language', input => input.expected.videoId === 'episode-A' ?
    new Promise(resolve => { resolveA = resolve; }) : {
      ok: true, value: { variant: 'original-language', originalLanguage: {
        status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en']
      } }
    });
  interceptor.dualSubtitleEnabled = true;
  const pendingA = interceptor.ensureSecondaryLanguageAvailableOnce('pending-A');
  harness.switchPlayback('episode-B');
  interceptor.dualSubtitleEnabled = false;
  captureActiveEpisode(harness, 'episode-B', 'B');
  interceptor.dualSubtitleEnabled = true;
  assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce('current-B')).success, true);
  resolveA({ ok: true, value: { variant: 'original-language', originalLanguage: {
    status: 'resolved', reason: 'native-audio-language', baseLanguage: 'ja', languages: ['ja']
  } } });
  assert.equal((await pendingA).reason, 'stale-original-language-resolution');
  assert.equal(interceptor.getStatus().effectiveSecondaryLanguage, 'en');
  assert.deepEqual(harness.render(), { primaryText: 'B primary', secondaryText: 'B secondary', secondaryLanguage: 'en' });
  assert.deepEqual(harness.playbackCalls().filter(call => call.variant === 'original-language').map(call => call.expected.videoId),
    ['episode-A', 'episode-B']);
  assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);
});

test('manual secondary configuration exposes separate effective language, selected track and resolution without persisting runtime state', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  const writes = [];
  interceptor.configBridge = { async setSubtitleLanguages(...languages) { writes.push(languages); } };
  await interceptor.setLanguages('zh-Hant', 'en');
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  harness.capture({ videoId: 'episode-A', language: 'en', text: 'manual secondary' });
  interceptor.dualSubtitleEnabled = true;
  const result = await interceptor.ensureSecondaryLanguageAvailableOnce('manual-state');
  assert.equal(result.success, true);
  const status = interceptor.getStatus();
  assert.equal(status.configuredSecondaryLanguage, 'en');
  assert.equal(status.effectiveSecondaryLanguage, 'en');
  assert.equal(status.secondaryLanguage, 'en');
  assert.equal(status.selectedSecondaryTrack.trackId, 'en-track');
  assert.equal(status.secondaryResolution.status, 'manual');
  assert.equal(harness.readiness().secondary.language, 'en');
  assert.deepEqual(harness.render(), { primaryText: 'primary', secondaryText: 'manual secondary', secondaryLanguage: 'en' });
  assert.deepEqual(writes, [['zh-Hant', 'en']]);
});

test('manual secondary cache chooses full track identity instead of another same-language CC capture', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  harness.capture({ videoId: 'episode-A', language: 'en', text: 'CC', trackId: 'en-cc' });
  harness.capture({ videoId: 'episode-A', language: 'en', text: 'full', trackId: 'en-track' });
  interceptor.dualSubtitleEnabled = true;
  const result = await interceptor.ensureSecondaryLanguageAvailableOnce('manual-cache');
  assert.equal(result.success, true);
  assert.equal(harness.render().secondaryText, 'full');
  assert.equal(interceptor.secondarySubtitleMeta.trackId, 'en-track');
  assert.equal(interceptor.selectedSecondaryTrack.isCC, false);
  assert.equal(interceptor.isLanguageSlotReady('ja', 'secondary'), false);
  assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);
});

test('secondary legacy acquisition uses effective language rather than a configured auto argument', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  const writes = [];
  interceptor.configBridge = { async setSubtitleLanguages(...languages) { writes.push(languages); } };
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  harness.capture({ videoId: 'episode-A', language: 'en', text: 'effective secondary' });
  interceptor.applyConfiguredSecondaryLanguage('auto');
  interceptor.setEffectiveSecondaryLanguage('en', { status: 'ready', reason: 'fixture-resolution' });
  interceptor.dualSubtitleEnabled = true;
  const result = await interceptor.switchLanguageAndWait('auto', 'secondary', { timeoutMs: 25 });
  assert.equal(result.ready, true);
  assert.equal(result.languageCode, 'en');
  assert.equal(harness.render().secondaryText, 'effective secondary');
  assert.equal(harness.readiness().secondary.language, 'en');
  assert.equal(interceptor.getStatus().configuredSecondaryLanguage, 'auto');
  assert.equal(interceptor.getStatus().secondaryResolution.status, 'ready');
  assert.deepEqual(writes, []);
  assert.equal(harness.playbackCalls().some(call => call.variant === 'original-language' || call.payload?.languageCode === 'auto'), false);
});

test('unresolved configured auto clears only secondary state and never reaches cache, readiness, recovery or legacy switching as a language', async () => {
  const harness = await createTTMLHarness();
  const interceptor = harness.interceptor();
  const view = await harness.connectNativeVisibilityUi({ dualSubtitleEnabled: true });
  interceptor.isActive = true;
  captureActiveEpisode(harness, 'episode-A', 'A');
  harness.render();
  await view.settle();
  assert.equal(harness.readiness().secondary.ready, true);
  interceptor.applyConfiguredSecondaryLanguage('auto');
  assert.equal(harness.readiness().primary.ready, true);
  assert.equal(harness.readiness().canHideNativeSubtitles, true);
  assert.equal(harness.readiness().secondary.language, null);
  assert.equal(harness.readiness().secondary.ready, false);
  assert.equal(interceptor.secondaryTimeIndex, null);
  assert.equal(interceptor.getStatus().selectedSecondaryTrack, null);
  assert.equal(interceptor.getStatus().secondaryResolution.status, 'resolving');
  assert.deepEqual(harness.render(), { primaryText: 'A primary', secondaryText: '', secondaryLanguage: null });
  const callsBefore = harness.playbackCalls().length;
  harness.setPlaybackResult('original-language', { ok: false, error: { kind: 'disconnected', code: 'original-language-unavailable', retryable: true } });
  harness.setPlaybackResult('switch-language', { ok: false, error: { code: 'invalid-language' } });
  const result = await interceptor.ensureSecondaryLanguageAvailableOnce('unresolved');
  assert.equal(result.reason, 'original-language-unavailable');
  assert.equal(interceptor.getStatus().secondaryResolution.status, 'unavailable');
  assert.equal(harness.readiness().primary.ready, true);
  assert.equal(harness.readiness().secondary.missingReason, 'original-language-unavailable');
  assert.equal(await interceptor.trySecondaryDomRecovery('unresolved'), false);
  await interceptor.fetchLanguageIfNeeded('auto', 'zh-Hant');
  await interceptor.loadSubtitleForLanguage('auto', 'secondary');
  await interceptor.refreshLanguageTrack('auto', 'secondary', null, { timeoutMs: 1 });
  assert.equal(harness.playbackCalls().length, callsBefore + 1);
  assert.equal(harness.playbackCalls().at(-1).variant, 'original-language');
  assert.equal(interceptor.selectBestLanguageCacheEntry('auto', 'secondary'), null);
  assert.equal(interceptor.isLanguageSlotReady('auto', 'secondary'), false);
  assert.equal(interceptor.acquisitionWaiters.size, 0);
  assert.equal(interceptor.analyzeCacheStatus(new Map([['auto', {}]])).needsSecondary, false);
});

test('secondary cache and diagnostics use an effective language outside configured language choices, never the auto request label', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  interceptor.applyConfiguredSecondaryLanguage('auto');
  interceptor.setEffectiveSecondaryLanguage('da', { status: 'ready', reason: 'fixture-resolution' });
  harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: {
    status: 'resolved', reason: 'native-audio-language', baseLanguage: 'da', languages: ['da']
  } } });
  harness.setPlaybackResult('available-languages', { ok: true, value: { variant: 'available-languages', languages: [
    { code: 'da', trackId: 'da-track', trackType: 'PRIMARY', rawTrackType: 'SUBTITLES',
      isNoneTrack: false, isForcedNarrative: false }
  ] } });
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  harness.capture({ videoId: 'episode-A', language: 'da', text: 'Danish secondary', trackId: 'da-track' });
  interceptor.dualSubtitleEnabled = true;
  assert.equal((await interceptor.ensureSecondaryLanguageAvailableOnce('effective-danish')).success, true);
  await interceptor.loadLanguageDataFromCache('auto', 'secondary');
  assert.equal(interceptor.debugEvents.filter(event => event.type === 'LANGUAGE_CACHE_SELECTED').at(-1).languageCode, 'da');
  assert.equal((await interceptor.diagnoseLanguageAvailability('auto', 'secondary')).rawEntryCount, 1);
  assert.equal(harness.readiness().secondary.language, 'da');
  assert.equal(harness.readiness().secondary.ready, true);
  assert.equal(harness.render().secondaryLanguage, 'da');
  assert.equal(harness.render().secondaryText, 'Danish secondary');
  assert.equal(interceptor.getStatus().configuredSecondaryLanguage, 'auto');
  assert.equal(interceptor.getStatus().secondaryLanguage, 'da');
  const inFlightIdentity = JSON.parse(interceptor.debugEvents.find(event => event.type === 'SECONDARY_ACQUISITION_STARTED').inFlightKey);
  assert.deepEqual(inFlightIdentity.slice(-5), ['episode-A', 'watch-episode-A', 1, 'da', 'da-track']);
  assert.equal(inFlightIdentity.includes('auto'), false);
  assert.equal(interceptor.debugEvents.some(event => event.languageCode === 'auto'), false);
});

test('setLanguages persists configured choices without mistaking an existing effective result for a setting', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  const writes = [];
  interceptor.configBridge = { async setSubtitleLanguages(...languages) { writes.push(languages); } };
  interceptor.applyConfiguredSecondaryLanguage('auto');
  interceptor.setEffectiveSecondaryLanguage('en', { status: 'ready', reason: 'fixture-resolution' });
  interceptor.dualSubtitleEnabled = false;
  harness.setPlaybackResult('original-language', { ok: true, value: { variant: 'original-language', originalLanguage: {
    status: 'resolved', reason: 'native-audio-language', baseLanguage: 'en', languages: ['en']
  } } });
  captureActiveEpisode(harness, 'episode-A', 'A');
  interceptor.dualSubtitleEnabled = true;
  await interceptor.ensureSecondaryLanguageAvailableOnce('configured-setting');
  const callsBefore = harness.playbackCalls().length;
  await interceptor.setLanguages('ja', 'auto');
  assert.deepEqual(writes, [['ja', 'auto']]);
  assert.equal(interceptor.getStatus().configuredSecondaryLanguage, 'auto');
  assert.equal(interceptor.getStatus().effectiveSecondaryLanguage, 'en');
  assert.equal(interceptor.getStatus().secondaryResolution.status, 'ready');
  assert.equal(harness.readiness().secondary.ready, true);
  assert.equal(harness.playbackCalls().length, callsBefore);
  await interceptor.setLanguages('ja', 'en');
  assert.deepEqual(writes, [['ja', 'auto'], ['ja', 'en']]);
  assert.equal(interceptor.getStatus().configuredSecondaryLanguage, 'en');
  assert.equal(interceptor.getStatus().effectiveSecondaryLanguage, 'en');
  assert.equal(interceptor.getStatus().secondaryResolution.status, 'manual');
  assert.equal(harness.readiness().secondary.ready, true);
  await interceptor.setLanguages('ja', 'ko');
  assert.equal(interceptor.getStatus().configuredSecondaryLanguage, 'ko');
  assert.equal(interceptor.getStatus().effectiveSecondaryLanguage, 'ko');
  assert.equal(interceptor.getStatus().selectedSecondaryTrack, null);
  assert.equal(harness.readiness().secondary.ready, false);
});

test('manual secondary switches the selected full track and does not reuse same-language CC readiness', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  harness.capture({ videoId: 'episode-A', language: 'en', text: 'wrong CC', trackId: 'en-cc' });
  interceptor.dualSubtitleEnabled = true;
  harness.setPlaybackResult('switch-track', input => {
    if (input.payload.trackId === 'en-track') harness.capture({
      videoId: 'episode-A', language: 'en', text: 'selected full', trackId: 'en-track'
    });
    return { ok: true, value: { variant: input.variant, language: { code: 'en', trackId: input.payload.trackId } } };
  });
  // Current Netflix track is a different language, not the already-cached CC.
  harness.setPlaybackResult('current-language', { ok: true, value: { variant: 'current-language', language: { code: 'zh-Hant', trackId: 'zh-track' } } });
  const result = await interceptor.ensureSecondaryLanguageAvailableOnce('manual-switch', { timeoutMs: 25 });
  assert.equal(result.success, true, JSON.stringify({ result, calls: harness.playbackCalls(), events: interceptor.debugEvents }));
  assert.equal(harness.render().secondaryText, 'selected full');
  assert.deepEqual(harness.playbackCalls().filter(call => call.variant === 'switch-track').map(call => call.payload.trackId),
    ['en-track', 'zh-track']);
});

test('unavailable full secondary track falls back to eligible CC with degraded identity, never forced or none', async () => {
  const harness = await createTTMLHarness({ prepareSecondary: false });
  const interceptor = harness.interceptor();
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  interceptor.dualSubtitleEnabled = true;
  const full = { code: 'en', name: 'English', trackId: 'en-track', trackType: 'PRIMARY', rawTrackType: 'SUBTITLES',
    isForcedNarrative: false, isNoneTrack: false };
  const cc = { ...full, trackId: 'en-cc', trackType: 'ASSISTIVE', rawTrackType: 'CLOSEDCAPTIONS' };
  harness.setPlaybackResult('available-languages', { ok: true, value: { variant: 'available-languages', languages: [
    { ...full, trackId: 'forced', isForcedNarrative: true }, { ...full, trackId: 'none', isNoneTrack: true }, cc, full
  ] } });
  harness.setPlaybackResult('current-language', { ok: true, value: { variant: 'current-language', language: { code: 'zh-Hant', trackId: 'zh-track' } } });
  harness.setPlaybackResult('switch-track', input => input.payload.trackId === 'en-track' ?
    { ok: false, error: { kind: 'domain-rejected', code: 'track-unavailable', retryable: false } } :
    { ok: true, value: { variant: input.variant, language: { code: 'zh-Hant', trackId: 'zh-track' } } });
  harness.setPlaybackResult('switch-secondary-language', input => {
    assert.deepEqual(JSON.parse(JSON.stringify(input.payload)), { languageCode: 'en', excludedTrackIds: ['en-track'] });
    harness.capture({ videoId: 'episode-A', language: 'en', text: 'CC fallback', trackId: 'en-cc' });
    return { ok: true, value: { variant: input.variant, language: cc } };
  });
  const result = await interceptor.ensureSecondaryLanguageAvailableOnce('manual-fallback', { timeoutMs: 25 });
  assert.equal(result.success, true);
  assert.equal(result.selectedTrack.trackId, 'en-cc');
  assert.equal(result.selectedTrack.isCC, true);
  assert.equal(result.selectedTrack.degraded, true);
  assert.equal(harness.render().secondaryText, 'CC fallback');
  assert.equal(interceptor.secondarySubtitleMeta.trackId, 'en-cc');
  assert.equal(interceptor.secondarySubtitleMeta.degraded, true);
  assert.equal(interceptor.secondarySubtitleMeta.isCC, true);
});

test('Given episode A active and episode B TTML is prefetched When raw B arrives Then B is retained in raw cache without mutating A active slots', async () => {
  const harness = await createTTMLHarness();
  const activeA = captureActiveEpisode(harness, 'episode-A', 'A');
  harness.render();
  const prefetchedB = harness.capture({ videoId: 'episode-B', language: 'zh-Hant', text: 'B primary' });
  harness.render();

  assert.equal((await harness.readPageRawCacheKeys()).includes(prefetchedB), true);
  assert.deepEqual(harness.render(), { primaryText: 'A primary', secondaryText: 'A secondary', secondaryLanguage: 'en' });
  assert.equal(harness.readiness().primary.cacheKey, activeA.primaryCacheKey);
  assert.equal(harness.readiness().secondary.cacheKey, activeA.secondaryCacheKey);
});

test('Given retained B TTML from prefetch When PlaybackContext switches to B Then B is reevaluated, selected, and rendered', async () => {
  const harness = await createTTMLHarness();
  captureActiveEpisode(harness, 'episode-A', 'A');
  const prefetchedB = harness.capture({ videoId: 'episode-B', language: 'zh-Hant', text: 'B primary' });

  harness.switchPlayback('episode-B');
  await harness.reloadCurrentContext();

  assert.equal((await harness.readPageRawCacheKeys()).includes(prefetchedB), true);
  assert.deepEqual(harness.render(), { primaryText: 'B primary', secondaryText: '', secondaryLanguage: 'en' });
  assert.equal(harness.readiness().primary.cacheKey, prefetchedB);
});

test('Given B is active When delayed A TTML arrives Then A is retained but cannot replace B active slot', async () => {
  const harness = await createTTMLHarness();
  harness.switchPlayback('episode-B');
  const activeB = captureActiveEpisode(harness, 'episode-B', 'B');
  harness.render();
  const delayedA = harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'A primary' });
  harness.render();

  assert.equal((await harness.readPageRawCacheKeys()).includes(delayedA), true);
  assert.deepEqual(harness.render(), { primaryText: 'B primary', secondaryText: 'B secondary', secondaryLanguage: 'en' });
  assert.equal(harness.readiness().primary.cacheKey, activeB.primaryCacheKey);
  assert.equal(harness.readiness().secondary.cacheKey, activeB.secondaryCacheKey);
});

test('Given TTML capture evidence is old When cache is reevaluated Then age alone retains it while current evidence and gates own the active slot', async () => {
  const harness = await createTTMLHarness();
  const activeB = captureActiveEpisode(harness, 'episode-B', 'B', 1);
  harness.render();
  harness.switchPlayback('episode-B');

  assert.equal((await harness.readPageRawCacheKeys()).includes(activeB.primaryCacheKey), true);

  harness.switchPlayback('episode-A');
  const activeA = captureActiveEpisode(harness, 'episode-A', 'A');
  await harness.reloadCurrentContext();

  assert.equal((await harness.readPageRawCacheKeys()).includes(activeB.primaryCacheKey), true);
  assert.deepEqual(harness.render(), { primaryText: 'A primary', secondaryText: 'A secondary', secondaryLanguage: 'en' });
  assert.equal(harness.readiness().primary.cacheKey, activeA.primaryCacheKey);
  assert.equal(harness.readiness().secondary.cacheKey, activeA.secondaryCacheKey);
});

test('Given a stopped interceptor When late cache capture runs Then it does not rebind the dedicated physical listener', async () => {
  const harness = await createTTMLHarness();
  harness.bindIngress();
  assert.equal(harness.ingressListenerCount(), 1);
  harness.stop();
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'late capture' });
  assert.equal(harness.ingressListenerCount(), 0);
});

test('Given an interceptor owns a bound ingress When it stops repeatedly Then capture unbinds, ingress disposes once, and a later lifecycle gets a fresh ingress', async () => {
  const harness = await createTTMLHarness();
  const interceptor = harness.interceptor();
  harness.bindIngress();
  const first = harness.ingressInstances()[0];
  assert.equal(harness.ingressListenerCount(), 1);

  harness.stop();
  harness.stop();

  assert.equal(harness.ingressListenerCount(), 0);
  assert.equal(first.disposeCalls, 1);
  assert.equal(interceptor.ttmlAcquisitionIngress, null);
  const second = interceptor.getTtmlAcquisitionIngress();
  assert.notEqual(second, first);
});

test('Given a ready playback context When SubtitleInterceptor reads and mutates language state Then it performs every typed operation with that exact context', async () => {
  const harness = await createTTMLHarness();
  const interceptor = harness.interceptor();
  interceptor.sleep = async () => {};

  assert.equal(await interceptor.waitForPlayerReady(), true);
  assert.equal(await interceptor.recordDefaultLanguage(), 'en');
  assert.deepEqual(await interceptor.getCurrentNetflixLanguage(), {
    code: 'en', name: 'English', trackId: 'en-track', trackType: 'PRIMARY', rawTrackType: 'SUBTITLES',
    isNoneTrack: false, isForcedNarrative: false
  });
  assert.equal((await interceptor.getAvailableNetflixLanguages()).length, 2);
  assert.equal((await interceptor.captureCurrentNetflixTrack()).trackId, 'en-track');
  await interceptor.switchNetflixLanguage('zh-Hant', 'test-switch');
  await interceptor.restoreNetflixTrack({ code: 'en', trackId: 'en-track' }, 'en', 'test-restore');

  const expected = { videoId: 'episode-A', sessionId: 'watch-episode-A', epoch: 1 };
  assert.deepEqual(harness.playbackCalls().slice(0, 5), [
    { variant: 'available-languages', payload: {}, expected },
    { variant: 'current-language', payload: {}, expected },
    { variant: 'current-language', payload: {}, expected },
    { variant: 'available-languages', payload: {}, expected },
    { variant: 'current-language', payload: {}, expected }
  ]);
  assert.deepEqual(harness.playbackCalls().filter(call => call.variant.startsWith('switch-')), [
    { variant: 'switch-language', payload: { languageCode: 'zh-Hant' }, expected },
    { variant: 'switch-track', payload: { trackId: 'en-track' }, expected }
  ]);
  assert.equal(harness.playbackCalls().every(call => JSON.stringify(call.expected) === JSON.stringify(expected)), true);
  assert.deepEqual(harness.genericPageRpcCalls(), []);
});

test('Given typed track restore rejects When SubtitleInterceptor restores the starting track Then it falls back once to the typed language operation', async () => {
  const harness = await createTTMLHarness();
  const interceptor = harness.interceptor();
  harness.setPlaybackResult('switch-track', {
    ok: false,
    error: { kind: 'domain-rejected', code: 'track-unavailable', retryable: false }
  });

  await interceptor.restoreNetflixTrack({ code: 'en', trackId: 'en-track' }, 'en', 'test-fallback');

  const expected = { videoId: 'episode-A', sessionId: 'watch-episode-A', epoch: 1 };
  assert.deepEqual(harness.playbackCalls().filter(call => call.variant.startsWith('switch-')), [
    { variant: 'switch-track', payload: { trackId: 'en-track' }, expected },
    { variant: 'switch-language', payload: { languageCode: 'en' }, expected }
  ]);
  assert.deepEqual(harness.genericPageRpcCalls(), []);
});

test('numeric zero secondary starting track is restored by exact identity rather than language', async () => {
  const harness = await createTTMLHarness();
  await harness.interceptor().restoreNetflixTrack({ code: 'en', trackId: 0 }, 'en', 'zero-track');
  assert.equal(harness.playbackCalls().at(-1).variant, 'switch-track');
  assert.equal(harness.playbackCalls().at(-1).payload.trackId, 0);
});

test('secondary DOM recovery switches the selected track even when the current same-language track is CC', async () => {
  const harness = await createTTMLHarness();
  const interceptor = harness.interceptor();
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  harness.capture({ videoId: 'episode-B', language: 'en', text: 'unattributed raw', trackId: 'en-track' });
  interceptor.dualSubtitleEnabled = true;
  interceptor.sleep = async () => {};
  harness.setPlaybackResult('current-language', { ok: true, value: { variant: 'current-language',
    language: { code: 'en', trackId: 'en-cc' } } });
  await interceptor.trySecondaryDomRecovery('manual-recovery');
  assert.deepEqual(harness.playbackCalls().filter(call => call.variant === 'switch-track').map(call => call.payload.trackId),
    ['en-track', 'en-cc']);
  assert.equal(harness.playbackCalls().some(call => call.variant === 'switch-language'), false);
});

test('legacy secondary switching entry uses the same selected-track cache without the primary language variant', async () => {
  const harness = await createTTMLHarness();
  const interceptor = harness.interceptor();
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  harness.capture({ videoId: 'episode-A', language: 'en', text: 'selected full', trackId: 'en-track' });
  interceptor.dualSubtitleEnabled = true;
  interceptor.sleep = async () => {};
  const result = await interceptor.switchLanguageAndWait('en', 'secondary', { timeoutMs: 1 });
  assert.equal(result.ready, true);
  assert.equal(harness.playbackCalls().some(call => call.variant.startsWith('switch-')), false);
});

test('secondary DOM recovery matches and promotes the effective language while configured auto stays out of cooldown and matcher targets', async () => {
  const requestInfo = createRequestInfo('episode-A', 'da');
  requestInfo.currentTrackAtRequest = { code: 'da', trackId: 'da-track' };
  const harness = await createTTMLHarness({
    prepareSecondary: false,
    domSample: { text: 'Danish secondary', timestamp: 1 },
    domMatchResult: { matched: true, result: {
      cacheKey: 'da_episode-B_fixture_da-track', language: 'da', rawContent: 'Danish secondary', requestInfo,
      score: 1, matchedUnits: 1, totalDomUnits: 1
    } }
  });
  const interceptor = harness.interceptor();
  interceptor.dualSubtitleEnabled = false;
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'primary' });
  harness.capture({ videoId: 'episode-B', language: 'da', text: 'Danish secondary', trackId: 'da-track' });
  interceptor.applyConfiguredSecondaryLanguage('auto');
  interceptor.setEffectiveSecondaryLanguage('da', { status: 'ready', reason: 'fixture-resolution' });
  harness.setPlaybackResult('available-languages', { ok: true, value: { variant: 'available-languages', languages: [
    { code: 'da', trackId: 'da-track', trackType: 'PRIMARY', rawTrackType: 'SUBTITLES',
      isNoneTrack: false, isForcedNarrative: false }
  ] } });
  interceptor.dualSubtitleEnabled = true;
  interceptor.sleep = async () => {};
  assert.equal(await interceptor.trySecondaryDomRecovery('effective-recovery'), true);
  assert.deepEqual(harness.matcherLanguages(), ['da']);
  assert.equal(harness.readiness().secondary.ready, true);
  assert.equal(harness.readiness().secondary.language, 'da');
  assert.equal(harness.render().secondaryText, 'Danish secondary');
  const started = interceptor.debugEvents.find(event => event.type === 'SECONDARY_DOM_RECOVERY_STARTED');
  assert.deepEqual(JSON.parse(started.cooldownKey), ['episode-A', 'watch-episode-A', 1, 'da', 'da-track']);
  assert.equal(started.secondaryLanguage, 'da');
  assert.equal(interceptor.getStatus().configuredSecondaryLanguage, 'auto');
  assert.equal(harness.playbackCalls().some(call => call.variant === 'original-language' || call.payload?.languageCode === 'auto'), false);
});

test('Given raw TTML and a diagnostic summary owned by the ingress When cache, diagnosis, and primary discovery run Then callers use the normalized reader and matcher receives it', async () => {
  const harness = await createTTMLHarness();
  const interceptor = harness.interceptor();
  const cacheKey = harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: '<tt><p>primary</p></tt>', requestTime: 1 });

  await interceptor.checkExistingCache();
  assert.equal(await interceptor.hasRawTTMLCandidateForLanguage('zh-Hant'), true);
  const diagnosis = await interceptor.diagnoseLanguageAvailability('zh-Hant', 'primary');
  assert.equal(diagnosis.recentNonTTMLCandidateCount, 3);
  assert.equal(diagnosis.rawEntryCount, 1);
  assert.equal(diagnosis.rawEntries[0].cacheKey, cacheKey);

  interceptor.isActive = true;
  interceptor.primarySubtitles = [];
  interceptor.primarySubtitleMeta = null;
  interceptor.tryPrimaryDiscoveryMatch = () => Promise.resolve();
  interceptor.startPrimaryDiscovery();

  assert.equal(harness.matcherOptions().length, 1);
  assert.equal(typeof harness.matcherOptions()[0].readRawPool, 'function');
  assert.deepEqual(JSON.parse(JSON.stringify(await harness.matcherOptions()[0].readRawPool())), {
    ok: true,
    value: {
      entries: {
        [cacheKey]: {
          rawContent: '<tt><p>primary</p></tt>',
          requestInfo: createRequestInfo('episode-A', 'zh-Hant', 1),
          rawMetadata: null,
          metadata: null,
          language: 'zh-Hant',
          timestamp: 1
        }
      }
    }
  });
  assert.deepEqual(harness.genericPageRpcCalls(), []);
});

test('Given an interceptor render generation When it emits a subtitle Then the payload carries that generation', async () => {
  const harness = await createTTMLHarness();
  const interceptor = harness.interceptor();
  interceptor._renderGeneration = 3;

  const subtitle = interceptor.convertToStandardFormat({
    primaryText: 'seek target cue',
    secondaryText: '',
    timestamp: 1202.13,
    primarySubtitle: null,
    secondarySubtitle: null,
    renderReadiness: {}
  });

  assert.equal(subtitle.renderGeneration, 3);
});

const prefetchAttribution = (viewableId, code = 'zh-Hant', trackId = code === 'en' ? 'en-track' : 'zh-track') => ({
  attributedViewableId: viewableId,
  attributionSource: 'manifest-prefetch',
  attributionEvidence: 'track-directory-url',
  attributedTrack: { code, trackId },
  attributionCandidateGeneration: 1
});

test('Given episode A active and episode B TTML attributed by manifest prefetch When raw B arrives Then B is retained and A slots stay unchanged', async () => {
  const harness = await createTTMLHarness();
  const activeA = captureActiveEpisode(harness, 'episode-A', 'A');
  harness.render();

  const prefetchedB = harness.capture({
    videoId: 'episode-A',
    language: 'zh-Hant',
    text: 'B primary',
    attribution: prefetchAttribution('episode-B'),
    keySuffix: 'prefetch'
  });
  harness.render();

  assert.equal((await harness.readPageRawCacheKeys()).includes(prefetchedB), true);
  assert.equal(harness.readiness().primary.cacheKey, activeA.primaryCacheKey);
  assert.deepEqual(harness.render(), { primaryText: 'A primary', secondaryText: 'A secondary', secondaryLanguage: 'en' });
  assert.equal(harness.interceptor().interceptedSubtitles.has(prefetchedB), false);
  assert.equal(harness.interceptor().transitionMetrics.blockedWrongViewablePromotionCount, 0);
});

test('Given E1-keyed TTML attributed to episode B When PlaybackContext becomes B Then B is re-indexed and promoted as primary', async () => {
  const harness = await createTTMLHarness();
  captureActiveEpisode(harness, 'episode-A', 'A');
  const prefetchedB = harness.capture({
    videoId: 'episode-A',
    language: 'zh-Hant',
    text: 'B primary',
    attribution: prefetchAttribution('episode-B'),
    keySuffix: 'prefetch'
  });

  harness.switchPlayback('episode-B', { keepSession: true });
  await harness.reloadCurrentContext();

  assert.deepEqual(harness.render(), { primaryText: 'B primary', secondaryText: '', secondaryLanguage: 'en' });
  assert.equal(harness.readiness().primary.cacheKey, prefetchedB);
  assert.equal(harness.interceptor().primarySubtitleMeta.attributionSource, 'manifest-prefetch');
  assert.equal(harness.interceptor().primarySubtitleMeta.attributedViewableId, 'episode-B');
  assert.equal(harness.interceptor().transitionMetrics.attributedPromotionCount, 1);
});

test('Given episode B active and episode C TTML attributed to episode C arrives with a B-keyed cache key Then C cannot enter a B slot', async () => {
  const harness = await createTTMLHarness();
  harness.switchPlayback('episode-B', { keepSession: true });
  const activeB = captureActiveEpisode(harness, 'episode-B', 'B', undefined, 'episode-A');
  harness.render();

  const prefetchedC = harness.capture({
    videoId: 'episode-B',
    language: 'zh-Hant',
    text: 'C primary',
    sessionVideoId: 'episode-A',
    attribution: prefetchAttribution('episode-C'),
    keySuffix: 'prefetch'
  });
  harness.render();

  assert.equal((await harness.readPageRawCacheKeys()).includes(prefetchedC), true);
  assert.equal(harness.readiness().primary.cacheKey, activeB.primaryCacheKey);
  assert.deepEqual(harness.render(), { primaryText: 'B primary', secondaryText: 'B secondary', secondaryLanguage: 'en' });
  const gate = harness.interceptor().evaluateSubtitleGate(prefetchedC, {
    ...createRequestInfo('episode-B', 'zh-Hant'),
    ...prefetchAttribution('episode-C')
  });
  assert.equal(gate.accepted, false);
  assert.equal(gate.reason, 'attributed-viewable-mismatch');
});

test('Given C TTML was prefetched during B When PlaybackContext becomes C Then the same entry becomes usable', async () => {
  const harness = await createTTMLHarness();
  harness.switchPlayback('episode-B', { keepSession: true });
  captureActiveEpisode(harness, 'episode-B', 'B', undefined, 'episode-A');
  const prefetchedC = harness.capture({
    videoId: 'episode-B',
    language: 'zh-Hant',
    text: 'C primary',
    sessionVideoId: 'episode-A',
    attribution: prefetchAttribution('episode-C'),
    keySuffix: 'prefetch'
  });

  harness.switchPlayback('episode-C', { keepSession: true });
  await harness.reloadCurrentContext();

  assert.equal(harness.readiness().primary.cacheKey, prefetchedC);
  assert.deepEqual(harness.render(), { primaryText: 'C primary', secondaryText: '', secondaryLanguage: 'en' });
});

test('Given English secondary TTML attributed to episode B When PlaybackContext becomes B Then secondary is ready from cache without a new interception', async () => {
  const harness = await createTTMLHarness();
  const interceptor = harness.interceptor();
  const activeA = captureActiveEpisode(harness, 'episode-A', 'A');
  const prefetchedSecondary = harness.capture({
    videoId: 'episode-A',
    language: 'en',
    text: 'B secondary',
    attribution: prefetchAttribution('episode-B', 'en'),
    keySuffix: 'prefetch'
  });
  assert.equal(harness.readiness().secondary.cacheKey, activeA.secondaryCacheKey);

  harness.switchPlayback('episode-B', { keepSession: true });
  await harness.reloadCurrentContext();

  assert.equal(harness.readiness().secondary.ready, true);
  assert.equal(harness.readiness().secondary.cacheKey, prefetchedSecondary);
  assert.equal(interceptor.secondarySubtitleMeta.attributionSource, 'manifest-prefetch');

  // primary 換集後才抵達時，secondary 不應因等待新 TTML 而消失。
  harness.capture({ videoId: 'episode-B', language: 'zh-Hant', text: 'B primary', sessionVideoId: 'episode-A' });
  assert.deepEqual(harness.render(), { primaryText: 'B primary', secondaryText: 'B secondary', secondaryLanguage: 'en' });
});

test('Given E2-keyed TTML attributed to episode B When cleanupOldVideoCache runs for B Then the entry and active slot survive', async () => {
  const harness = await createTTMLHarness();
  const interceptor = harness.interceptor();
  const prefetchedB = harness.capture({
    videoId: 'episode-A',
    language: 'zh-Hant',
    text: 'B primary',
    attribution: prefetchAttribution('episode-B'),
    keySuffix: 'prefetch'
  });

  harness.switchPlayback('episode-B', { keepSession: true });
  await harness.reloadCurrentContext();
  harness.render();
  assert.equal(interceptor.primarySubtitleMeta.cacheKey, prefetchedB);

  interceptor.cleanupOldVideoCache('episode-B');
  assert.equal(interceptor.interceptedSubtitles.has(prefetchedB), true);
  assert.equal(interceptor.primarySubtitleMeta.cacheKey, prefetchedB);
  assert.equal(harness.render().primaryText, 'B primary');
});

test('Given prefetch attribution points to another viewable When the promotion guard runs Then it rejects even if the target slot is empty', async () => {
  const harness = await createTTMLHarness();
  const interceptor = harness.interceptor();
  interceptor.primarySubtitles = [];
  interceptor.primarySubtitleMeta = null;

  const promotion = interceptor.shouldPromoteParsedTTMLToActiveSlot('zh-Hant', [{ startTime: 0, endTime: 1, text: 'x' }], {
    cacheKey: 'zh-Hant_episode-A_fixture_track',
    requestInfo: prefetchAttribution('episode-B'),
    gate: { currentVideoId: 'episode-A' }
  }, 'primary');

  assert.deepEqual(JSON.parse(JSON.stringify(promotion)), {
    promote: false,
    reason: 'attributed-viewable-mismatch',
    existingSlotCacheKey: null
  });
  assert.equal(interceptor.transitionMetrics.blockedWrongViewablePromotionCount, 1);
});

test('Given manifest prefetch attribution is absent When a stale cache key arrives Then the existing video mismatch gate still rejects it', async () => {
  const harness = await createTTMLHarness();
  harness.switchPlayback('episode-B', { keepSession: true });
  harness.capture({ videoId: 'episode-A', language: 'zh-Hant', text: 'A primary' });

  assert.equal(harness.readiness().primary.ready, false);
  assert.equal(harness.interceptor().primarySubtitleMeta, null);
  const gate = harness.interceptor().evaluateSubtitleGate('zh-Hant_episode-A_fixture_track', createRequestInfo('episode-A', 'zh-Hant'));
  assert.equal(gate.accepted, false);
  assert.equal(gate.reason, 'evidence-video-mismatch');
});

test('Given attributed TTML came from a different watch session When PlaybackContext changes without that session Then the strict session gate still rejects it', async () => {
  const harness = await createTTMLHarness();
  harness.switchPlayback('episode-A', { keepSession: true });
  const prefetchedB = harness.capture({
    videoId: 'episode-A',
    language: 'zh-Hant',
    text: 'B primary',
    attribution: prefetchAttribution('episode-B'),
    keySuffix: 'prefetch'
  });

  // 手動換集若建立新 watch session，attribution 不能繞過 session 檢查。
  harness.switchPlayback('episode-B');
  await harness.reloadCurrentContext();

  assert.equal(harness.readiness().primary.ready, false);
  assert.equal(harness.interceptor().primarySubtitleMeta, null);
  const gate = harness.interceptor().evaluateSubtitleGate(prefetchedB, {
    ...createRequestInfo('episode-A', 'zh-Hant'),
    ...prefetchAttribution('episode-B')
  });
  assert.equal(gate.accepted, false);
  assert.equal(gate.reason, 'request-session-mismatch');
});

test('A fresh live capture in a new watch session is accepted after the stale prefetch is rejected', async () => {
  const harness = await createTTMLHarness();
  harness.switchPlayback('episode-B', { keepSession: true });
  harness.capture({
    videoId: 'episode-B',
    language: 'zh-Hant',
    text: 'C primary',
    attribution: prefetchAttribution('episode-C'),
    sessionVideoId: 'episode-A',
    keySuffix: 'prefetch'
  });

  harness.switchPlayback('episode-C');
  await harness.reloadCurrentContext();
  assert.equal(harness.readiness().primary.ready, false);

  const liveC = harness.capture({ videoId: 'episode-C', language: 'zh-Hant', text: 'C primary' });
  assert.equal(harness.readiness().primary.ready, true);
  assert.equal(harness.readiness().primary.cacheKey, liveC);
  assert.deepEqual(harness.render(), { primaryText: 'C primary', secondaryText: '', secondaryLanguage: 'en' });
});

test('An unresolved candidate cannot fill a slot even when its request-time evidence matches', async () => {
  const harness = await createTTMLHarness();
  const key = harness.capture({
    videoId: 'episode-A', language: 'zh-Hant', text: 'Unknown primary',
    attribution: { prefetchPending: true, prefetchTargetViewableId: 'episode-B' }
  });
  await harness.reloadCurrentContext();
  assert.equal(harness.readiness().primary.ready, false);
  const interceptor = harness.interceptor();
  assert.equal(interceptor.interceptedSubtitles.has(key), false);

  const requestInfo = {
    ...createRequestInfo('episode-A', 'zh-Hant'),
    prefetchPending: true,
    prefetchTargetViewableId: 'episode-B',
    attributionReason: 'native-dom-match',
    overlapScore: 1
  };
  assert.equal(interceptor.evaluateSubtitleGate(key, { ...requestInfo, attributedVideoId: 'episode-A' }).accepted, false);
  harness.switchPlayback('episode-B', { keepSession: true });
  assert.equal(interceptor.evaluateSubtitleGate(key, { ...requestInfo, attributedVideoId: 'episode-B' }).reason,
    'accepted-native-dom-match');
  harness.switchPlayback('episode-B');
  assert.equal(interceptor.evaluateSubtitleGate(key, { ...requestInfo, attributedVideoId: 'episode-B' }).accepted,
    false);
});

test('Verified prefetch honors the selected secondary track even when another track shares its language', async () => {
  const harness = await createTTMLHarness();
  harness.capture({
    videoId: 'episode-A', language: 'en', text: 'Unselected caption track',
    attribution: prefetchAttribution('episode-B', 'en', 'another-en-track'), keySuffix: 'other',
  });
  harness.switchPlayback('episode-B', { keepSession: true });
  await harness.reloadCurrentContext();
  assert.equal(harness.readiness().secondary.ready, false);
});
