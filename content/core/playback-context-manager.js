/**
 * PlaybackContextManager
 *
 * 統一管理目前 Netflix 播放 session / videoId / track 狀態。
 * 目前先作為診斷與後續 gate 的狀態來源，不直接改變字幕顯示行為。
 */

import { registerInternalEventHandler, dispatchInternalEvent } from '../system/messaging.js';
import { createPagePlayback } from '../system/capabilities/playback.js';

class PlaybackContextManager {
  constructor({ playback } = {}) {
    this.isInitialized = false;
    this.context = this.createInitialContext();
    this.debugEvents = [];
    this.maxDebugEvents = 50;
    this.pollInterval = null;
    this.pollIntervalMs = 3000;
    this.videoChangedDisposer = null;
    this.videoChangeTimeout = null;
    this.playback = playback || null;
    this.ownsPlayback = !playback;
    this.refreshGeneration = 0;
    this.pendingRefreshAbortController = null;
  }

  createInitialContext() {
    return {
      epoch: 0,
      videoId: null,
      sessionId: null,
      currentTrack: null,
      state: 'transitioning',
      startedAt: Date.now(),
      updatedAt: Date.now(),
      source: 'initial',
      snapshot: null,
      selectedSessionReason: null,
      sessionSelectionConfidence: 'none'
    };
  }

  async initialize() {
    if (this.isInitialized) {
      return true;
    }

    this.setupEventHandlers();
    try {
      await this.refreshContext('initialize');
      this.startPolling();
      this.isInitialized = true;
      return true;
    } catch (error) {
      this.disposeEventHandlers();
      this.disposeOwnedPlayback();
      throw error;
    }
  }

  setupEventHandlers() {
    if (this.videoChangedDisposer) return;
    this.videoChangedDisposer = registerInternalEventHandler('VIDEO_ID_CHANGED', (event) => {
      this.handleVideoChanged(event);
    });
  }

  disposeEventHandlers() {
    const dispose = this.videoChangedDisposer;
    this.videoChangedDisposer = null;
    dispose?.();
  }

  startPolling() {
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
    }

    this.pollInterval = setInterval(() => {
      this.refreshContext('poll').catch(error => {
        this.recordDebugEvent('REFRESH_FAILED', {
          reason: 'poll',
          error: error.message
        });
      });
    }, this.pollIntervalMs);
  }

  async handleVideoChanged(event) {
    const newVideoId = event.newVideoId || event.videoId || null;
    const oldVideoId = event.oldVideoId || this.context.videoId;

    this.invalidatePendingRefresh();
    this.context = {
      ...this.context,
      epoch: this.context.epoch + 1,
      videoId: newVideoId,
      sessionId: null,
      currentTrack: null,
      state: 'transitioning',
      updatedAt: Date.now(),
      source: 'VIDEO_ID_CHANGED',
      snapshot: null,
      trackListRevision: null,
      selectedSessionReason: null,
      sessionSelectionConfidence: 'none'
    };

    this.recordDebugEvent('VIDEO_ID_CHANGED', {
      oldVideoId,
      newVideoId,
      epoch: this.context.epoch
    });

    this.dispatchContextChanged('VIDEO_ID_CHANGED');

    // Netflix SPA 切換時 player session 可能稍晚才 ready，延遲刷新一次。
    if (this.videoChangeTimeout) {
      clearTimeout(this.videoChangeTimeout);
    }
    const timeoutId = setTimeout(() => {
      if (this.videoChangeTimeout !== timeoutId || !this.isInitialized) return;
      this.videoChangeTimeout = null;
      this.refreshContext('video-change-delay').catch(error => {
        this.recordDebugEvent('REFRESH_FAILED', {
          reason: 'video-change-delay',
          error: error.message
        });
      });
    }, 1000);
    this.videoChangeTimeout = timeoutId;
  }

  async refreshContext(reason = 'manual') {
    const { generation, controller } = this.startRefresh();
    try {
      const result = await this.getPlayback().perform({
        variant: 'context-snapshot',
        payload: {}
      }, controller.signal);

      if (generation !== this.refreshGeneration) return this.getCurrentContext();
      if (!result?.ok) throw new Error(result?.error?.code || 'playback-context-snapshot-failed');
      if (result.value?.variant !== 'context-snapshot' || !result.value.playback) {
        throw new Error('invalid-playback-context-snapshot');
      }

      const playback = result.value.playback;
      const nextContext = this.deriveContextFromPlayback(playback, reason);
      const changed = this.hasContextChanged(this.context, nextContext);

      if (changed) {
        const shouldAdvanceEpoch =
          this.context.videoId !== nextContext.videoId ||
          this.context.sessionId !== nextContext.sessionId;

        nextContext.epoch = shouldAdvanceEpoch ? this.context.epoch + 1 : this.context.epoch;
        nextContext.startedAt = shouldAdvanceEpoch ? Date.now() : this.context.startedAt;
        this.context = nextContext;

        this.recordDebugEvent('CONTEXT_REFRESHED', {
          reason,
          epoch: this.context.epoch,
          videoId: this.context.videoId,
          sessionId: this.context.sessionId,
          state: this.context.state,
          selectedSessionReason: this.context.selectedSessionReason,
          sessionSelectionConfidence: this.context.sessionSelectionConfidence,
          currentTrack: this.context.currentTrack
        });

        this.dispatchContextChanged(reason);
      } else {
        this.context = {
          ...this.context,
          snapshot: playback,
          trackListRevision: nextContext.trackListRevision ?? this.context.trackListRevision ?? null,
          updatedAt: Date.now(),
          source: reason
        };
      }

      if (reason === 'poll') {
        dispatchInternalEvent({ type: 'PLAYBACK_CONTEXT_POLLED', reason, context: this.getCurrentContext() });
      }
      return this.context;
    } finally {
      if (this.pendingRefreshAbortController === controller) {
        this.pendingRefreshAbortController = null;
      }
    }
  }

  getPlayback() {
    if (!this.playback && this.ownsPlayback) {
      this.playback = createPagePlayback({
        getCurrentContext: () => this.getCurrentContext()
      });
    }
    return this.playback;
  }

  startRefresh() {
    this.invalidatePendingRefresh();
    const controller = new AbortController();
    this.pendingRefreshAbortController = controller;
    return { generation: this.refreshGeneration, controller };
  }

  invalidatePendingRefresh() {
    this.refreshGeneration += 1;
    this.pendingRefreshAbortController?.abort();
    this.pendingRefreshAbortController = null;
  }

  disposeOwnedPlayback() {
    if (!this.ownsPlayback || !this.playback) return;
    this.playback.dispose();
    this.playback = null;
  }

  deriveContextFromPlayback(playback, source) {
    const routeVideoId = playback?.pageUrlVideoId ? String(playback.pageUrlVideoId) : null;
    const playerVideoIds = [playback?.playerApiVideoId, playback?.movieId].filter(Boolean);
    // 自動接續時網址可能已更新，但舊集的 watch session 仍可讀到。
    const routeMatchesPlayer = routeVideoId !== null && playerVideoIds.length > 0 &&
      playerVideoIds.every(id => String(id) === routeVideoId);
    const selectedSessionId = routeMatchesPlayer ? playback.selectedSessionId || playback.sessionId : null;
    const selectedSessionIdString = selectedSessionId ? String(selectedSessionId) : null;
    const selectedSessionReason = routeMatchesPlayer ? playback.selectedSessionReason || null : null;
    const sessionSelectionConfidence = routeMatchesPlayer ? playback.sessionSelectionConfidence || 'none' : 'none';
    const hasTrustedWatchSession =
      selectedSessionIdString &&
      selectedSessionIdString.startsWith('watch-') &&
      ['high', 'medium'].includes(sessionSelectionConfidence) &&
      selectedSessionReason !== 'player-helper-session-fallback' &&
      selectedSessionReason !== 'first-open-session-fallback';

    const currentTrack = routeMatchesPlayer && playback.currentTrack ? {
      code: playback.currentTrack.code || null,
      name: playback.currentTrack.name || null,
      trackId: playback.currentTrack.trackId ?? null,
      trackType: playback.currentTrack.trackType || null,
      rawTrackType: playback.currentTrack.rawTrackType || null,
      isNoneTrack: playback.currentTrack.isNoneTrack,
      isForcedNarrative: playback.currentTrack.isForcedNarrative
    } : null;

    return {
      epoch: this.context.epoch,
      videoId: routeVideoId,
      sessionId: selectedSessionIdString,
      currentTrack,
      state: hasTrustedWatchSession ? 'ready' : 'transitioning',
      startedAt: this.context.startedAt,
      updatedAt: Date.now(),
      source,
      snapshot: playback,
      trackListRevision: routeMatchesPlayer ? playback.trackListRevision ?? null : null,
      selectedSessionReason,
      sessionSelectionConfidence
    };
  }

  hasContextChanged(current, next) {
    return (
      current.videoId !== next.videoId ||
      current.sessionId !== next.sessionId ||
      current.state !== next.state ||
      current.selectedSessionReason !== next.selectedSessionReason ||
      current.sessionSelectionConfidence !== next.sessionSelectionConfidence ||
      this.getTrackKey(current.currentTrack) !== this.getTrackKey(next.currentTrack)
    );
  }

  getTrackKey(track) {
    if (!track) return '';
    return [
      track.code || '',
      track.trackId || '',
      track.trackType || '',
      track.rawTrackType || ''
    ].join('|');
  }

  dispatchContextChanged(reason) {
    dispatchInternalEvent({
      type: 'PLAYBACK_CONTEXT_CHANGED',
      reason,
      context: this.getCurrentContext()
    });
  }

  recordDebugEvent(type, data = {}) {
    this.debugEvents.push({
      type,
      timestamp: Date.now(),
      ...data
    });

    if (this.debugEvents.length > this.maxDebugEvents) {
      this.debugEvents.splice(0, this.debugEvents.length - this.maxDebugEvents);
    }
  }

  getCurrentContext() {
    return {
      ...this.context,
      currentTrack: this.context.currentTrack ? { ...this.context.currentTrack } : null
    };
  }

  isCurrentEpoch(epoch) {
    return this.context.epoch === epoch;
  }

  getStatus() {
    return {
      isInitialized: this.isInitialized,
      context: this.getCurrentContext(),
      recentEvents: this.debugEvents.slice(-20)
    };
  }

  cleanup() {
    this.invalidatePendingRefresh();
    if (this.videoChangeTimeout) {
      clearTimeout(this.videoChangeTimeout);
      this.videoChangeTimeout = null;
    }

    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }

    this.disposeEventHandlers();
    this.disposeOwnedPlayback();
    this.isInitialized = false;
  }
}

const playbackContextManager = new PlaybackContextManager();

export { PlaybackContextManager, playbackContextManager };
