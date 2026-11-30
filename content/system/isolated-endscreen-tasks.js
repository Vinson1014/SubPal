import { EndscreenSignalAdapter } from '../core/endscreen-signal-adapter.js';
import { EndscreenTaskController } from '../core/endscreen-task-controller.js';
import { EndscreenTaskPanel } from '../ui/endscreen-task-panel.js';
import { SubmissionDialog } from '../ui/submission-dialog.js';
import { translationBridge } from '../core/translation-bridge.js';
import { voteBridge } from '../core/vote-bridge.js';
import { configBridge } from './config/config-bridge.js';
import { toAPILanguageCode } from '../utils/language-code.js';
import { requestCrowdsourcingTasks } from './crowdsourcing-task-client.js';
import { EndscreenActionCoordinator } from './endscreen-action-coordinator.js';
import { registerInternalEventHandler } from './messaging.js';
import { playbackContextManager } from '../core/playback-context-manager.js';
import { createPagePlayback } from './capabilities/playback.js';

class IsolatedEndscreenTasks {
  constructor({
    document, Observer, location, configManager, schedule, cancel, clock, sendMessage, playback = null, createPlayback = createPagePlayback, routeTarget,
    Adapter = EndscreenSignalAdapter, Controller = EndscreenTaskController, Panel = EndscreenTaskPanel,
    Dialog = SubmissionDialog, translation = translationBridge, vote = voteBridge, config = configBridge,
    playbackContextManager: contextManager = playbackContextManager, ownsPlaybackContextManager = false,
    registerInternalEventHandler: registerEventHandler = registerInternalEventHandler
  }) {
    this.document = document;
    this.Observer = Observer;
    this.location = location;
    this.configManager = configManager;
    this.schedule = schedule;
    this.cancel = cancel;
    this.clock = clock;
    this.sendMessage = sendMessage;
    this.playbackContextManager = contextManager;
    this.ownsPlaybackContextManager = ownsPlaybackContextManager;
    this.playbackContextOwnership = null;
    this.registerInternalEventHandler = registerEventHandler;
    this.videoIdChangedDisposer = null;
    this.routeTarget = routeTarget ?? document?.defaultView ?? null;
    this.createPlayback = createPlayback;
    this.ownsPlayback = playback === null;
    this.playback = playback;
    this.Adapter = Adapter;
    this.Controller = Controller;
    this.Panel = Panel;
    this.Dialog = Dialog;
    this.routeGeneration = 0;
    this.routeVideoId = null;
    this.lastTrustedWatchContext = null;
    this.recommendationReview = null;
    this.started = false;
    this.startPromise = null;
    this.lifecycleGeneration = 0;
    this.routeListeners = [];
    this.cleanedPanels = new WeakSet();
    this.stoppedAdapters = new WeakSet();
    this.configSubscriptionDisposer = typeof this.configManager.subscribe === 'function' ? this.configManager.subscribe('crowdsourcing.endscreenTasksEnabled', (_key, value) => this.handlePreferenceChange(value)) : null;
    this.pendingOptOut = null; this.pendingReenable = null; this.disposed = false;
    this.actionCoordinator = new EndscreenActionCoordinator({
      Dialog,
      translationBridge: translation,
      voteBridge: vote,
      actionConfig: config,
      configManager,
      getPanel: () => this.panel,
      getContext: () => this.getContext(),
      getRouteGeneration: () => this.routeGeneration,
      isCurrentLifecycle: (lifecycle) => this.isCurrentLifecycle(lifecycle),
      playback: this.playback
    });
  }

  get submissionDialog() {
    return this.actionCoordinator.submissionDialog;
  }

  get pendingSubmission() {
    return this.actionCoordinator.pendingSubmission;
  }

  get actionConfig() {
    return this.actionCoordinator.actionConfig;
  }

  set actionConfig(config) {
    this.actionCoordinator.actionConfig = config;
  }

  start() {
    if (this.disposed || this.started) return Promise.resolve();
    if (this.startPromise) return this.startPromise;

    const lifecycle = ++this.lifecycleGeneration;
    const startPromise = this.startInternal(lifecycle);
    const trackedPromise = startPromise.finally(() => { if (this.startPromise === trackedPromise) { this.startPromise = null; this.flushPendingReenable(lifecycle); } });
    this.startPromise = trackedPromise;
    return trackedPromise;
  }

  async startInternal(lifecycle) {
    let panel = null;
    let adapter = null;

    try {
      const endscreenTasksEnabled = this.configManager.get('crowdsourcing.endscreenTasksEnabled');
      if (endscreenTasksEnabled === false || !this.isCurrentLifecycle(lifecycle)) return;

      const languageCode = toAPILanguageCode(this.configManager.get('subtitle.primaryLanguage'));
      if (!languageCode || !this.isCurrentLifecycle(lifecycle)) return;

      if (this.ownsPlaybackContextManager) {
        await this.initializeOwnedPlaybackContextManager();
        if (!this.isCurrentLifecycle(lifecycle)) return;
      }
      this.ensureOwnedPlayback();

      panel = new this.Panel({ document: this.document, schedule: this.schedule, cancel: this.cancel, configSource: this.configManager });
      this.panel = panel;
      await panel.initialize();
      if (!this.isCurrentLifecycle(lifecycle)) {
        this.cleanupPanel(panel);
        return;
      }

      panel.onOptOut((payload) => this.handleOptOut(panel, lifecycle, payload));
      panel.onDismiss?.(() => this.handlePanelDismiss(panel, lifecycle));
      if (typeof panel.onAction === 'function') {
        panel.onAction((payload) => this.handlePanelAction(panel, lifecycle, payload));
      }

      this.refreshRoute();
      const controller = new this.Controller({
        clock: this.clock,
        schedule: this.schedule,
        debounceMs: 500,
        languageCode,
        canRequestTasks: (variant, context) => {
          const current = this.getContext();
          if (!current || current.videoId !== context.videoId || current.sessionId !== context.sessionId ||
            current.epoch !== context.epoch) return false;
          return variant !== 'type-b' || adapter?.isRecommendationCountdownActive(context) === true;
        },
        sendMessage: (message, expectedContext) => this.requestCurrentTasks(languageCode, lifecycle, expectedContext),
        onTasks: (tasks, context, variant) => {
          if (!this.isCurrentLifecycle(lifecycle) || this.panel !== panel) return;
          if (variant === 'type-b') {
            if (!tasks.length || !adapter?.isRecommendationCountdownActive(context)) return;
            this.recommendationReview = { context, opening: false, opened: false, expired: false };
          } else {
            this.recommendationReview = null;
          }
          tasks.length > 0 ? panel.show(tasks, context, { requireRecommendationExit: variant === 'type-b' }) : panel.hide();
        }
      });
      this.controller = controller;
      adapter = new this.Adapter({
        document: this.document,
        Observer: this.Observer,
        schedule: this.schedule,
        cancel: this.cancel,
        getContext: () => this.getContext(),
        controller,
        onRecommendationCountdownEnded: () => {
          if (!this.isCurrentLifecycle(lifecycle) || this.panel !== panel || this.controller !== controller) return;
          controller.handleInternalEvent({ type: 'ENDSCREEN_INACTIVE' });
          const review = this.recommendationReview;
          if (!review || review.opened) return;
          review.expired = true;
          if (!review.opening) this.dismissExpiredRecommendationReview(review);
        },
        onInactive: () => {
          if (!this.isCurrentLifecycle(lifecycle) || this.panel !== panel || this.controller !== controller) return;
          if (panel.isVisible) return;
          this.closePendingSubmission('片尾任務已結束，請再試一次。');
          panel.hide();
          controller.handleInternalEvent({ type: 'ENDSCREEN_INACTIVE' });
        }
      });
      this.adapter = adapter;
      adapter.start();
      if (!this.isCurrentLifecycle(lifecycle)) {
        this.stopAdapter(adapter);
        this.cleanupPanel(panel);
        return;
      }
      this.bindRouteListeners(lifecycle);
      this.started = true;
    } catch (error) {
      if (this.isCurrentLifecycle(lifecycle)) {
        this.cleanup();
      } else {
        this.stopAdapter(adapter);
        this.cleanupPanel(panel);
      }
      throw error;
    }
  }

  handlePreferenceChange(value) {
    if (value === false) { this.pendingReenable = null; if (this.pendingOptOut) return; if (this.started || this.startPromise || this.panel || this.adapter || this.controller) this.cleanup(); return; }
    if (value !== true || this.disposed || this.started) return;
    if (this.startPromise) { this.pendingReenable = { lifecycle: this.lifecycleGeneration }; return; }

    void this.start().catch((error) => {
      console.error('片尾字幕任務重新啟動失敗:', error);
    });
  }

  flushPendingReenable(lifecycle) {
    const pendingReenable = this.pendingReenable; this.pendingReenable = null;
    if (!pendingReenable || pendingReenable.lifecycle < lifecycle || this.disposed || this.started || this.startPromise || this.configManager.get('crowdsourcing.endscreenTasksEnabled') !== true) return;

    void this.start().catch((error) => {
      console.error('片尾字幕任務重新啟動失敗:', error);
    });
  }

  handleOptOut(panel, lifecycle, payload) {
    if (!this.isCurrentLifecycle(lifecycle) || this.panel !== panel) return Promise.resolve();

    const pendingOptOut = { lifecycle, panel, promise: null }; this.pendingOptOut = pendingOptOut;
    try {
      pendingOptOut.promise = Promise.resolve(
        this.configManager.set('crowdsourcing.endscreenTasksEnabled', false)
      );
    } catch (error) {
      pendingOptOut.promise = Promise.reject(error);
    }

    const result = pendingOptOut.promise.then(
      () => {
        if (this.pendingOptOut !== pendingOptOut) return;
        this.pendingOptOut = null;
        if (this.isCurrentLifecycle(lifecycle) && this.panel === panel) this.cleanup();
      },
      (error) => {
        if (this.pendingOptOut === pendingOptOut) this.pendingOptOut = null;
        console.error('片尾字幕任務偏好設定保存失敗:', error);
        if (this.isCurrentLifecycle(lifecycle) && this.panel === panel) {
          this.markOptOutFailure(panel, payload);
        }
        throw error;
      }
    );
    result.catch((error) => ({ status: 'rejected', error }));
    return result;
  }

  async handlePanelAction(panel, lifecycle, payload) {
    const review = this.recommendationReview;
    if (payload?.intent !== 'jump-to-timecode' || !review || review.opened ||
      !this.isCurrentLifecycle(lifecycle) || this.panel !== panel) {
      return this.actionCoordinator.handlePanelAction(panel, lifecycle, payload);
    }
    if (review.expired || !this.adapter?.isRecommendationCountdownActive(review.context)) {
      this.dismissExpiredRecommendationReview(review);
      return { status: 'error', error: '推薦倒數已結束，字幕任務已收起。' };
    }

    review.opening = true;
    try {
      const result = await this.actionCoordinator.handlePanelAction(panel, lifecycle, payload, { requireRecommendationExit: true });
      review.opened = result?.status === 'success';
      if (review.opened) panel.setJumpRequiresRecommendationExit?.(false);
      return result;
    } finally {
      review.opening = false;
      if (!review.opened && (review.expired || !this.adapter?.isRecommendationCountdownActive(review.context))) {
        this.dismissExpiredRecommendationReview(review);
      }
    }
  }

  dismissExpiredRecommendationReview(review) {
    if (this.recommendationReview !== review) return;
    this.recommendationReview = null;
    this.routeGeneration += 1;
    this.closePendingSubmission('推薦倒數已結束，字幕任務已收起。');
    this.panel?.hide();
  }

  handlePanelDismiss(panel, lifecycle) {
    if (!this.isCurrentLifecycle(lifecycle) || this.panel !== panel) return;
    this.recommendationReview = null;
    this.routeGeneration += 1;
    this.actionCoordinator.cancelPending('任務已關閉，請再試一次。');
  }

  closePendingSubmission(error) {
    this.actionCoordinator.cancelPending(error);
  }

  markOptOutFailure(panel, payload) {
    if (typeof payload?.setFailure === 'function') return payload.setFailure();
    panel.setActionState('error');
  }

  async initializeOwnedPlaybackContextManager() {
    if (!this.ownsPlaybackContextManager) return;
    if (this.playbackContextOwnership) {
      await this.playbackContextOwnership.promise;
      return;
    }

    const ownership = { pending: true, cleanupRequested: false, cleaned: false, promise: null };
    this.playbackContextOwnership = ownership;
    ownership.promise = (async () => {
      try {
        await this.playbackContextManager.initialize();
      } catch (error) {
        ownership.cleanupRequested = true;
        throw error;
      } finally {
        ownership.pending = false;
        if (ownership.cleanupRequested) this.cleanupOwnedPlaybackContextManager(ownership);
      }
    })();
    await ownership.promise;
  }

  cleanupOwnedPlaybackContextManager(ownership = this.playbackContextOwnership) {
    if (!this.ownsPlaybackContextManager || !ownership || ownership.cleaned) return;
    ownership.cleanupRequested = true;
    if (ownership.pending) return;

    ownership.cleaned = true;
    if (this.playbackContextOwnership === ownership) this.playbackContextOwnership = null;
    this.playbackContextManager.cleanup();
  }

  createOwnedPlayback() {
    return this.createPlayback({
      getCurrentContext: () => this.getContext(),
      window: this.routeTarget ?? undefined,
      setTimeout: this.schedule,
      clearTimeout: this.cancel
    });
  }

  ensureOwnedPlayback() {
    if (!this.ownsPlayback || this.playback) return;
    this.playback = this.createOwnedPlayback();
    this.actionCoordinator.playback = this.playback;
  }

  cleanupOwnedPlayback() {
    if (!this.ownsPlayback || !this.playback) return;
    const playback = this.playback;
    this.playback = null;
    this.actionCoordinator.playback = null;
    playback.dispose();
  }

  cleanup() {
    const wasStarted = this.started;
    this.lifecycleGeneration += 1;
    this.routeGeneration += 1;
    this.started = false;
    this.teardownRouteListeners();
    const disposeVideoIdChanged = this.videoIdChangedDisposer;
    this.videoIdChangedDisposer = null;
    disposeVideoIdChanged?.();
    this.closePendingSubmission('任務已失效，請稍後再試。');

    const adapter = this.adapter;
    const panel = this.panel;
    this.adapter = null;
    this.controller = null;
    this.panel = null;
    this.lastTrustedWatchContext = null;
    this.recommendationReview = null;
    this.stopAdapter(adapter);
    this.cleanupPanel(panel);
    this.cleanupOwnedPlayback();
    this.cleanupOwnedPlaybackContextManager();
    if (wasStarted || !this.startPromise) this.startPromise = null;
    this.actionCoordinator.cleanup('任務已失效，請稍後再試。');
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.pendingReenable = null;
    this.cleanup();
    const unsubscribe = this.configSubscriptionDisposer;
    this.configSubscriptionDisposer = null; unsubscribe?.();
  }

  stopAdapter(adapter) {
    if (!adapter || this.stoppedAdapters.has(adapter)) return;
    this.stoppedAdapters.add(adapter);
    adapter.stop();
  }

  cleanupPanel(panel) {
    if (!panel || this.cleanedPanels.has(panel)) return;
    this.cleanedPanels.add(panel);
    panel.cleanup();
  }

  bindRouteListeners(lifecycle) {
    if (!this.videoIdChangedDisposer) {
      this.videoIdChangedDisposer = this.registerInternalEventHandler('VIDEO_ID_CHANGED', (event) => {
        if (!this.isCurrentLifecycle(lifecycle)) return;
        const overrideVideoId = this.toRouteVideoId(event?.newVideoId) ?? this.toRouteVideoId(event?.videoId);
        this.refreshRoute(overrideVideoId);
      });
    }
    if (!this.routeTarget?.addEventListener) return;
    const refresh = () => {
      if (this.isCurrentLifecycle(lifecycle)) this.refreshRoute();
    };
    for (const type of ['popstate', 'hashchange']) {
      this.routeTarget.addEventListener(type, refresh);
      this.routeListeners.push({ type, refresh });
    }
  }

  teardownRouteListeners() {
    if (this.routeTarget?.removeEventListener) {
      for (const { type, refresh } of this.routeListeners) {
        this.routeTarget.removeEventListener(type, refresh);
      }
    }
    this.routeListeners = [];
  }

  isCurrentLifecycle(lifecycle) {
    return this.lifecycleGeneration === lifecycle;
  }

  getVideoId() {
    const match = /^\/watch\/(\d+)(?:\/|$)/.exec(this.location.pathname);
    return match ? match[1] : null;
  }

  toRouteVideoId(videoId) {
    return typeof videoId === 'string' && /^\d+$/.test(videoId) ? videoId : null;
  }

  getContext() {
    const context = this.playbackContextManager?.getCurrentContext?.();
    const routeVideoId = this.getVideoId();
    if (this.lastTrustedWatchContext?.videoId !== routeVideoId) {
      this.lastTrustedWatchContext = null;
    }
    const isAuthoritativeWatchContext = context?.state === 'ready' &&
      typeof context.videoId === 'string' &&
      typeof context.sessionId === 'string' && context.sessionId.startsWith('watch-') &&
      Number.isInteger(context.epoch) && context.epoch >= 0;
    if (isAuthoritativeWatchContext &&
      (context.videoId !== routeVideoId ||
        (this.lastTrustedWatchContext && context.videoId !== this.lastTrustedWatchContext.videoId))) {
      this.lastTrustedWatchContext = null;
      return null;
    }
    if (isAuthoritativeWatchContext) {
      this.lastTrustedWatchContext = { ...context };
    }
    return this.lastTrustedWatchContext ? { ...this.lastTrustedWatchContext } : null;
  }

  refreshRoute(videoId = null) {
    const nextVideoId = this.toRouteVideoId(videoId) ?? this.getVideoId();
    if (nextVideoId === this.routeVideoId) return;
    this.lastTrustedWatchContext = null;
    this.recommendationReview = null;
    this.routeVideoId = nextVideoId;
    this.routeGeneration += 1;
    this.controller?.handleInternalEvent({ type: 'VIDEO_ID_CHANGED', newVideoId: nextVideoId });
    this.closePendingSubmission('影片已切換，請再試一次。');
    this.panel?.hide();
  }

  async requestCurrentTasks(languageCode, lifecycle = this.lifecycleGeneration, expectedContext = null) {
    this.refreshRoute();
    const videoID = this.routeVideoId;
    const generation = this.routeGeneration;
    if (!videoID || !this.isCurrentLifecycle(lifecycle)) return { tasks: [] };
    if (this.configManager.get('crowdsourcing.endscreenTasksEnabled') !== true) return { tasks: [] };
    const requestContext = this.getContext();
    if (!requestContext || requestContext.videoId !== videoID) return { tasks: [] };
    if (expectedContext && (expectedContext.videoId !== requestContext.videoId ||
      expectedContext.sessionId !== requestContext.sessionId ||
      expectedContext.epoch !== requestContext.epoch)) return { tasks: [] };
    const response = await this.sendMessage({ type: 'GET_CROWDSOURCING_TASKS', videoID, languageCode, limit: 5 });
    const currentContext = this.getContext();
    if (!this.isCurrentLifecycle(lifecycle) || generation !== this.routeGeneration || videoID !== this.getVideoId() ||
      currentContext?.videoId !== requestContext.videoId || currentContext?.sessionId !== requestContext.sessionId ||
      currentContext?.epoch !== requestContext.epoch) {
      return { tasks: [] };
    }
    return response;
  }
}

async function startIsolatedEndscreenTasks(configManager, contextManager = playbackContextManager) {
  const system = new IsolatedEndscreenTasks({
    document,
    Observer: MutationObserver,
    location: window.location,
    routeTarget: window,
    configManager,
    schedule: (...args) => window.setTimeout(...args),
    cancel: (timerId) => window.clearTimeout(timerId),
    clock: Date.now,
    sendMessage: requestCrowdsourcingTasks,
    playbackContextManager: contextManager,
  });
  await system.start();
  return system;
}

export { IsolatedEndscreenTasks, startIsolatedEndscreenTasks };
