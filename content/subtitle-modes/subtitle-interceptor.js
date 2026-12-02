/**
 * 字幕攔截模式 - 重構版字幕攔截器
 * 
 * 設計理念：
 * 1. 模塊化：從原有 subtitle-renderer.js 重構而來
 * 2. 專責化：只負責字幕攔截和數據處理
 * 3. 統一接口：提供標準化的字幕數據格式
 * 4. 雙語支持：保留原有的雙語字幕功能
 */

import { parseSubtitle, findSubtitleByTime, buildTimeIndex, findSubtitleByTimeIndex } from '../utils/subtitle-parser.js';
import { registerInternalEventHandler, dispatchInternalEvent } from '../system/messaging.js';
import { getCurrentTimestamp, getVideoId } from '../core/video-info.js';
import { playbackContextManager } from '../core/playback-context-manager.js';
import { getPlayerAdapter, setRegionConfigs } from '../ui/netflix-player-adapter.js';
import { DOMOverlapMatcher } from './dom-overlap-matcher.js';
import { TtmlAcquisitionIngress, bindTtmlAcquisitionCapture } from '../system/capabilities/ttml-acquisition-ingress.js';
import { selectSecondaryTrack, normalizeSubtitleLanguage, isSameSubtitleSource } from '../../shared/secondary-track-selection.js';
import { normalizeLastManualSecondaryLanguage } from '../../shared/secondary-language-preference.js';

// 同頁重建攔截器仍共用遞增發布序號；isolated owner 不會隨 UI／模式重建。
let secondaryRuntimeStatusSequence = 0;

const NATIVE_SUBTITLE_TEXT_SELECTOR = '.player-timedtext-text-container';
const SECONDARY_DOM_SAMPLE_INTERVAL_MS = 250;
const SECONDARY_DOM_SAMPLE_WINDOW_MS = 3000;
const SECONDARY_DOM_COOLDOWN_MS = 60000;
const MAX_AUTO_SECONDARY_ATTEMPTS = 3;

class SubtitleInterceptor {
  constructor() {
    this.isActive = false;
    this.isInitialized = false;
    this.callback = null;
    
    // 語言設置（默認值）
    this.primaryLanguage = 'zh-Hant';
    this.configuredSecondaryLanguage = 'en';
    this.effectiveSecondaryLanguage = 'en';
    this.secondaryResolution = { status: 'manual', reason: 'configured-language' };
    this.dualSubtitleEnabled = true; // 是否啟用雙語模式
    
    // 字幕數據
    this.primarySubtitles = [];
    this.secondarySubtitles = [];
    this.primaryTimeIndex = null;
    this.secondaryTimeIndex = null;
    this.primarySubtitleMeta = null;
    this.secondarySubtitleMeta = null;
    this.selectedSecondaryTrack = null;
    this._secondaryTrackSelection = null;
    this._secondaryTrackSelectionInFlight = null;
    this._secondaryWasSuppressed = false;
    this._primaryOnlyReload = false;
    this._primaryTrackListRetryKey = null;
    this._originalLanguageResolution = null;
    this._autoSecondaryRetry = null;
    this._autoSecondaryFailureReadinessKey = null;
    this._resolutionGeneration = 0;
    this._secondaryTargetGeneration = 0;
    this._secondaryContextKey = null;
    this._stopped = false;
    this._nativeWorkGeneration = 0;
    this._nativeTrackQueue = Promise.resolve();
    this._secondaryRuntimeStatusPublisherPromise = null;
    this._secondaryRuntimeStatusKey = null;
    this._secondaryRuntimeStatusSequence = 0;
    
    // 攔截的原始字幕數據
    this.interceptedSubtitles = new Map();
    
    // 渲染狀態
    this.currentTimestamp = 0;
    this.lastRenderedSubtitle = null;
    this.nativeFallbackCue = null;
    this.renderInterval = null;
    this._renderGeneration = 0;
    this._internalEventDisposers = [];
    this.ttmlAcquisitionIngress = null;
    this.disposeTtmlAcquisitionCapture = null;
    this.contextReloadTimer = null;
    this.isLoadingInterceptedSubtitles = false;
    this.pendingLoadInterceptedSubtitles = false;
    this.pendingLoadReason = null;
    
    // 調試模式（從 ConfigBridge 讀取）
    this.debug = false;

    // 診斷資料（不影響字幕行為）
    this.debugEvents = [];
    this.maxDebugEvents = 50;
    this.lastProcessedTTMLEvidence = null;
    this.lastSubtitleMissingReasons = {
      primary: null,
      secondary: null
    };
    this.lastAcquisitionResults = {
      primary: null,
      secondary: null
    };
    this.acquisitionWaiters = new Map();
    this.nextAcquisitionWaiterId = 1;

    // Primary Discovery State Machine
    this.primaryDiscovery = {
      state: 'idle',
      startedAt: null,
      sampleCount: 0,
      matchAttemptCount: 0,
      lastSample: null,
      selectedCacheKey: null,
      selectedScore: null,
      lastFailureReason: null
    };

    // DOM Overlap Matcher，在 startPrimaryDiscovery 時 lazy 初始化
    this.domOverlapMatcher = null;

    // Primary discovery 輪詢計時器
    this.primaryDiscoveryTimer = null;

    // Secondary acquisition in-flight tracking（idempotent 用）
    this._secondaryAcquisitionInFlight = null;

    // Secondary DOM recovery cooldown（per playback context + selected track）
    this._secondaryRecoveryCooldown = new Map();
    this._secondaryRecoveryLastResult = null;
    this._secondaryDomRetry = null;
    this._secondaryRawCaptureSequence = 0;
    this._manualSecondaryTrackListRetry = null;

    // Secondary DOM recovery in-flight flag（idempotent 用）
    this._secondaryRecoveryInFlight = false;

    // Sticky flag：SubPal 是否曾成功顯示過字幕（用於控制原生字幕隱藏時機）
    this._hasSubpalEverShownSubtitle = false;

    // 換集量測（只記錄時間與計數，不含字幕內容）
    this._attributedPromotionKeys = new Set();
    this.transitionMetrics = {
      transition: null,
      switchTrackTimeoutCount: 0,
      blockedWrongViewablePromotionCount: 0,
      attributedPromotionCount: 0
    };
  }

  recordDebugEvent(type, data = {}) {
    this.debugEvents.push({
      type,
      timestamp: Date.now(),
      currentVideoId: getVideoId(),
      ...data
    });

    if (this.debugEvents.length > this.maxDebugEvents) {
      this.debugEvents.splice(0, this.debugEvents.length - this.maxDebugEvents);
    }
  }

  beginTransitionMetrics(videoId) {
    const existing = this.transitionMetrics.transition;
    // 同一個目標集可能收到重複的 VIDEO_ID_CHANGED（history + player 確認）；
    // 不可因此抹掉已記錄的就緒時間。
    if (existing && videoId && String(existing.videoId) === String(videoId)) return;
    this._attributedPromotionKeys.clear();
    this.transitionMetrics.transition = {
      videoId: videoId || null,
      startedAt: Date.now(),
      primaryReadyAt: null,
      secondaryReadyAt: null
    };
  }

  noteSlotReady(role) {
    const transition = this.transitionMetrics.transition;
    if (!transition || !transition.videoId) return;
    const context = this.getCurrentPlaybackContext();
    if (!context.videoId || String(context.videoId) !== String(transition.videoId)) return;
    if (role === 'primary' && transition.primaryReadyAt === null) transition.primaryReadyAt = Date.now();
    if (role === 'secondary' && transition.secondaryReadyAt === null) transition.secondaryReadyAt = Date.now();
  }

  noteAttributedPromotion(role, cacheKey, requestInfo) {
    const attribution = this.getRequestAttribution(requestInfo);
    if (!attribution) return;
    const key = `${role}:${cacheKey || ''}:${attribution.viewableId}`;
    if (this._attributedPromotionKeys.has(key)) return;
    this._attributedPromotionKeys.add(key);
    this.transitionMetrics.attributedPromotionCount += 1;
  }

  getTransitionMetrics() {
    const transition = this.transitionMetrics.transition;
    return {
      ...this.transitionMetrics,
      timeToPrimaryAfterTransitionMs: transition?.primaryReadyAt !== null && transition?.primaryReadyAt !== undefined ?
        transition.primaryReadyAt - transition.startedAt : null,
      timeToSecondaryAfterTransitionMs: transition?.secondaryReadyAt !== null && transition?.secondaryReadyAt !== undefined ?
        transition.secondaryReadyAt - transition.startedAt : null
    };
  }

  // 設定套用與 runtime 推導分開；只有 setLanguages 會要求持久化設定。
  applyConfiguredSecondaryLanguage(languageCode) {
    if (this.configuredSecondaryLanguage === languageCode) return;
    this._resolutionGeneration += 1;
    this.clearAcquisitionWaiters('stale-secondary-mode', 'secondary');
    this._originalLanguageResolution = null;
    this._autoSecondaryRetry = null;
    this.configuredSecondaryLanguage = languageCode;
    this.setEffectiveSecondaryLanguage(languageCode, languageCode === 'auto' ?
      { status: 'resolving', reason: 'original-language-not-resolved' } :
      { status: 'manual', reason: 'configured-language' });
  }

  // 只觀察影片身份，不把配音或目前字幕選取當成新工作。
  syncSecondaryContext(context = this.getCurrentPlaybackContext()) {
    const key = JSON.stringify([context.videoId, context.sessionId, context.epoch, context.state === 'ready']);
    if (this._secondaryContextKey === key) return;
    const previous = this._secondaryContextKey;
    this._secondaryContextKey = key;
    if (previous === null) return;
    this._resolutionGeneration += 1;
    this._nativeWorkGeneration += 1;
    this._originalLanguageResolution = null;
    this._autoSecondaryRetry = null;
    this._autoSecondaryFailureReadinessKey = null;
    this._secondaryAcquisitionInFlight = null;
    this._secondaryRecoveryCooldown.clear();
    this._secondaryRecoveryLastResult = null;
    this._secondaryDomRetry = null;
    this._manualSecondaryTrackListRetry = null;
    // 換 context 只撤銷舊等待，不清主要字幕資料；否則舊 primary wait 會卡住共用切軌序列。
    this.clearAcquisitionWaiters('stale-secondary-context');
    // 手動語言也需清除舊影片 identity，但不改使用者設定。
    this.secondarySubtitles = [];
    this.secondaryTimeIndex = null;
    this.secondarySubtitleMeta = null;
    this.selectedSecondaryTrack = null;
    this._secondaryTrackSelection = null;
    this._secondaryTrackSelectionInFlight = null;
    this._secondaryWasSuppressed = false;
    // effective 的 publication hook 只觀察清理完成後的狀態，不管理世代或 queue。
    this.setEffectiveSecondaryLanguage(null, { status: 'resolving', reason: 'playback-context-changed' });
  }

  captureSecondaryWork(targetBound = false) {
    this.syncSecondaryContext();
    const { videoId, sessionId, epoch, state } = this.getCurrentPlaybackContext();
    return Object.freeze({ generation: this._resolutionGeneration, configured: this.configuredSecondaryLanguage,
      ...(targetBound ? { targetGeneration: this._secondaryTargetGeneration } : {}),
      context: Object.freeze({ videoId, sessionId, epoch, state }) });
  }

  isSecondaryWorkCurrent(work) {
    const current = this.getCurrentPlaybackContext();
    return !this._stopped && this.dualSubtitleEnabled && work.generation === this._resolutionGeneration &&
      (work.targetGeneration === undefined || work.targetGeneration === this._secondaryTargetGeneration) &&
      work.configured === this.configuredSecondaryLanguage && current.state === 'ready' &&
      current.videoId === work.context.videoId && current.sessionId === work.context.sessionId &&
      current.epoch === work.context.epoch;
  }

  isNativeContextCurrent(work) {
    const current = this.getCurrentPlaybackContext();
    return !work.cancelled && !this._stopped && work.generation === this._nativeWorkGeneration &&
      current.state === 'ready' && current.videoId === work.context.videoId &&
      current.sessionId === work.context.sessionId && current.epoch === work.context.epoch;
  }

  isNativeWorkCurrent(work) {
    return this.isNativeContextCurrent(work) &&
      (work.role !== 'secondary' || (this.isSecondaryWorkCurrent(work.secondaryWork) &&
        work.language === this.effectiveSecondaryLanguage && work.selectedTrack === this.selectedSecondaryTrack));
  }

  isNativeRestoreCurrent(work) {
    // 關雙語撤銷取得／promotion，不撤銷同 context 仍 owned 的 finally cleanup。
    // 模式、target ABA、停止與 context 邊界仍須 fail closed；current native identity 另於讀取後驗證。
    return this.isNativeContextCurrent(work) && (work.role !== 'secondary' ||
      (work.secondaryWork.configured === this.configuredSecondaryLanguage &&
        work.secondaryWork.targetGeneration === this._secondaryTargetGeneration &&
        work.language === this.effectiveSecondaryLanguage && work.selectedTrack === this.selectedSecondaryTrack));
  }

  sameNetflixTrack(left, right) {
    if (!left || !right) return false;
    const leftHasId = left.trackId !== null && left.trackId !== undefined;
    const rightHasId = right.trackId !== null && right.trackId !== undefined;
    if (leftHasId || rightHasId) {
      return leftHasId && rightHasId && left.trackId === right.trackId;
    }
    return normalizeSubtitleLanguage(left.code) !== null &&
      normalizeSubtitleLanguage(left.code) === normalizeSubtitleLanguage(right.code);
  }

  // 整段取得（包含 wait/recovery/finally）持有序列，不只序列化單次 setter。
  // token 由呼叫鏈明確傳遞，舊 finally 絕不能借用 mutable current/in-flight 的新 owner。
  runNativeTrackWork(role, operation, restore = true) {
    const secondaryWork = this.captureSecondaryWork(true);
    const context = this.getCurrentPlaybackContext();
    const work = { role, context: Object.freeze({ videoId: context.videoId, sessionId: context.sessionId, epoch: context.epoch }),
      generation: this._nativeWorkGeneration, secondaryWork,
      language: this.effectiveSecondaryLanguage, selectedTrack: this.selectedSecondaryTrack,
      startTrack: null, ownedTarget: null, subtitleBeforeSwitch: null, cancelled: false };
    const run = this._nativeTrackQueue.then(async () => {
      if (!this.isNativeWorkCurrent(work)) return { success: false, ready: false, reason: 'stale-native-work' };
      try {
        return await operation(work);
      } finally {
        if (restore && work.ownedTarget) {
          await this.restoreNetflixTrack(work.startTrack, null, 'native-work-finally', work);
        }
      }
    });
    this._nativeTrackQueue = run.catch(error => {
      this.recordDebugEvent('NATIVE_TRACK_WORK_FAILED', { error: error.message });
    });
    return run;
  }

  async switchOwnedNetflixTrack(work, variant, payload, restoring = false) {
    const stale = () => ({ ok: false, error: { kind: 'stale-context', code: 'stale-native-work', retryable: false } });
    const isCurrent = () => restoring ? this.isNativeRestoreCurrent(work) : this.isNativeWorkCurrent(work);
    if (!isCurrent()) return stale();
    const current = await this.performPlayback('current-language', {}, work.context);
    if (!isCurrent()) return stale();
    if (!work.startTrack && !work.ownedTarget && current?.ok && current.value.language) {
      work.startTrack = Object.freeze({ ...current.value.language });
    }
    const expectedTrack = work.ownedTarget || work.startTrack;
    if (!current?.ok || (expectedTrack && !this.sameNetflixTrack(current.value.language, expectedTrack))) {
      work.cancelled = true;
      this.recordDebugEvent('NATIVE_TRACK_OWNERSHIP_LOST', { role: work.role });
      return stale();
    }
    const subtitleNode = work.role === 'secondary' && !restoring ? document.querySelector(NATIVE_SUBTITLE_TEXT_SELECTOR) : null;
    const subtitleBeforeSwitch = subtitleNode ? {
      node: subtitleNode, firstChild: subtitleNode.firstChild, text: subtitleNode.textContent?.trim()
    } : null;
    const result = await this.performPlayback(variant, payload, work.context);
    if (result?.ok) {
      const target = result.value.language;
      // Producer 的 language 契約是 setter 前的 actual target；認領前仍驗本次請求，不能信任晚到 current。
      const matches = target && (variant === 'switch-track' ? target.trackId === payload.trackId :
        variant === 'switch-secondary-language' ? this.sameNetflixTrack(target, work.selectedTrack) &&
          !payload.excludedTrackIds.includes(target.trackId) && !target.isNoneTrack && !target.isForcedNarrative :
        normalizeSubtitleLanguage(target.code) !== null &&
          normalizeSubtitleLanguage(target.code) === normalizeSubtitleLanguage(payload.languageCode));
      if (!matches) {
        work.cancelled = true;
        this.recordDebugEvent('NATIVE_TRACK_OWNERSHIP_LOST', { role: work.role, reason: 'setter-target-mismatch' });
        return stale();
      }
      // setter 確認目標軌不代表 Netflix 已替換螢幕上的上一軌字幕。
      if (work.role === 'secondary' && !restoring && !this.sameNetflixTrack(current.value.language, target)) {
        work.subtitleBeforeSwitch = subtitleBeforeSwitch;
      }
      work.ownedTarget = Object.freeze({ ...target });
    }
    return result;
  }

  setEffectiveSecondaryLanguage(languageCode, resolution) {
    // auto 是模式，不是語言；尚未解析時必須 fail closed。
    const effectiveLanguage = normalizeSubtitleLanguage(languageCode) ? languageCode : null;
    if (this.effectiveSecondaryLanguage !== effectiveLanguage) {
      this._secondaryTargetGeneration += 1;
      this.clearAcquisitionWaiters('stale-secondary-target', 'secondary');
      this._secondaryTrackSelectionInFlight = null;
      this.secondarySubtitles = [];
      this.secondaryTimeIndex = null;
      this.secondarySubtitleMeta = null;
      this.selectedSecondaryTrack = null;
      this._secondaryWasSuppressed = false;
      this._secondaryTrackSelection = null;
      this.lastSubtitleMissingReasons.secondary = null;
      this.lastAcquisitionResults.secondary = null;
      this.lastRenderedSubtitle = null;
    }
    this.effectiveSecondaryLanguage = effectiveLanguage;
    this.secondaryResolution = { ...resolution };
    void this.publishSecondaryRuntimeStatus();
  }

  // MAIN 只產生最小 runtime 投影；chrome.storage 的單鍵寫入由 isolated owner 負責。
  async publishSecondaryRuntimeStatus() {
    if (!this.isInitialized && !this.isActive) return;
    const current = this.getCurrentPlaybackContext();
    if (current.state !== 'ready' || !current.videoId || !current.sessionId) return;
    const context = { videoId: current.videoId, sessionId: current.sessionId, epoch: current.epoch };
    const configured = this.configuredSecondaryLanguage;
    const generation = this._resolutionGeneration;
    const targetGeneration = this._secondaryTargetGeneration;
    const auto = configured === 'auto';
    const record = this._originalLanguageResolution;
    const resolvedContext = auto && record && this.isOriginalLanguageResolutionCurrent(record);
    // context 已換但 runtime slot 尚未重建時，不將舊語言／ready 標成新影片的結果。
    const resolution = !auto ? { status: 'manual', reason: 'configured-language' } :
      !this.isActive ? { status: 'unavailable', reason: 'interceptor-inactive' } :
      !resolvedContext ? { status: 'resolving', reason: 'original-language-not-resolved' } : this.secondaryResolution;
    const track = (!auto || resolvedContext) ? this.selectedSecondaryTrack : null;
    const snapshot = {
      videoId: context.videoId,
      effectiveLanguage: auto ? (resolvedContext ? this.effectiveSecondaryLanguage : null) : configured,
      quality: { isCC: track?.isCC === true, degraded: track?.degraded === true },
      status: resolution.status,
      reason: resolution.reason,
      // suppressed 仍是 ready/same-primary-track，另外保留 fallback 來源以免假報原作解析成功。
      isManualFallback: !!(resolvedContext && record.fallbackLanguage),
      updatedAt: Date.now()
    };
    const key = JSON.stringify([context, { ...snapshot, updatedAt: 0 }]);
    if (key === this._secondaryRuntimeStatusKey) return;
    this._secondaryRuntimeStatusKey = key;
    const sequence = ++secondaryRuntimeStatusSequence;
    this._secondaryRuntimeStatusSequence = sequence;
    try {
      if (!this._secondaryRuntimeStatusPublisherPromise) {
        this._secondaryRuntimeStatusPublisherPromise = import('../system/capabilities/secondary-runtime-status.js')
          .then(({ createPageSecondaryRuntimeStatus }) => createPageSecondaryRuntimeStatus({ window }));
      }
      const publisher = await this._secondaryRuntimeStatusPublisherPromise;
      const latest = this.getCurrentPlaybackContext();
      if (sequence !== this._secondaryRuntimeStatusSequence || configured !== this.configuredSecondaryLanguage ||
          generation !== this._resolutionGeneration || targetGeneration !== this._secondaryTargetGeneration ||
          latest.state !== 'ready' || latest.videoId !== context.videoId || latest.sessionId !== context.sessionId ||
          latest.epoch !== context.epoch) {
        if (sequence === this._secondaryRuntimeStatusSequence) this._secondaryRuntimeStatusKey = null;
        return;
      }
      const result = await publisher.publish({ context, sequence, snapshot });
      if (!result.ok && sequence === this._secondaryRuntimeStatusSequence) this._secondaryRuntimeStatusKey = null;
    } catch (error) {
      // best effort：不得阻擋字幕、耗用 acquisition retry 或觸發設定／失敗提示。
      if (sequence === this._secondaryRuntimeStatusSequence) this._secondaryRuntimeStatusKey = null;
      this._secondaryRuntimeStatusPublisherPromise = null;
      this.log('次要字幕 runtime 狀態發佈失敗:', error.message);
    }
  }

  isOriginalLanguageResolutionCurrent(record) {
    const context = this.getCurrentPlaybackContext();
    return this.configuredSecondaryLanguage === 'auto' && this._originalLanguageResolution === record &&
      this.isSecondaryWorkCurrent(record.work) &&
      context.state === 'ready' && context.videoId === record.context.videoId &&
      context.sessionId === record.context.sessionId && context.epoch === record.context.epoch;
  }

  // 每個 watch context 共用一次唯讀解析；配音與目前字幕軌不是 cache identity。
  async resolveAutoSecondaryLanguage() {
    this.syncSecondaryContext();
    if (this._stopped || !this.dualSubtitleEnabled || this.configuredSecondaryLanguage !== 'auto') return null;
    const context = this.getCurrentPlaybackContext();
    const invocation = this.captureSecondaryWork();
    if (context.state !== 'ready' || !context.videoId || !context.sessionId) return null;
    let record = this._originalLanguageResolution;
    if (!record || record.context.videoId !== context.videoId || record.context.sessionId !== context.sessionId ||
        record.context.epoch !== context.epoch) {
      record = { context: { ...context }, work: this.captureSecondaryWork(), result: null, promise: null, pending: true };
      this._originalLanguageResolution = record;
      this.setEffectiveSecondaryLanguage(null, { status: 'resolving', reason: 'original-language-not-resolved' });
      this.recordDebugEvent('ORIGINAL_LANGUAGE_RESOLUTION_STARTED', { context });
      record.promise = this.performPlayback('original-language', {}).then(async result => {
        const reason = this.getPlaybackFailureCode(result, 'original-language-unavailable');
        record.result = result?.ok ? result.value.originalLanguage : {
          status: reason === 'audio-track-list-not-ready' ? 'resolving' : 'unavailable',
          reason
        };
        // 只有音軌讀取本身失敗才回退；timeout／斷線／stale／格式錯誤不是此授權。
        if (result?.error?.kind === 'domain-rejected' && result.error.code === 'original-language-unavailable' && result.error.retryable === false) {
          if (!this.isOriginalLanguageResolutionCurrent(record)) return;
          const playback = await this.performPlayback('available-languages', {});
          if (!playback?.ok || !this.isOriginalLanguageResolutionCurrent(record)) return;
          let language = 'en';
          try {
            language = await this.configBridge?.readLastManualSecondaryLanguage?.();
          } catch (error) {
            this.log('最後手動次要語言不可讀，使用 en:', error.message);
          }
          if (!this.isOriginalLanguageResolutionCurrent(record)) return;
          record.fallbackLanguage = normalizeLastManualSecondaryLanguage(language);
        }
      }).finally(() => { record.pending = false; });
    } else if (!record.pending) {
      // 已完成的解析是 context cache，不是仍持有切軌權的工作；雙語重開可沿用資料。
      record.work = this.captureSecondaryWork();
    }
    await record.promise;
    if (!this.isSecondaryWorkCurrent(invocation) || !this.isOriginalLanguageResolutionCurrent(record)) return null;
    const resolution = record.result;
    if (resolution.status === 'resolved') {
      if (!this.effectiveSecondaryLanguage) {
        this.setEffectiveSecondaryLanguage(resolution.languages[0], {
          status: 'resolving', reason: 'secondary-track-not-selected'
        });
        this.recordDebugEvent('ORIGINAL_LANGUAGE_RESOLVED', resolution);
      }
    } else if (record.fallbackLanguage) {
      if (!this.effectiveSecondaryLanguage) {
        this.setEffectiveSecondaryLanguage(record.fallbackLanguage, {
          status: 'unavailable', reason: 'original-language-unavailable-fallback'
        });
        this.recordDebugEvent('ORIGINAL_LANGUAGE_MANUAL_FALLBACK', { language: record.fallbackLanguage });
      }
    } else {
      this.setEffectiveSecondaryLanguage(null, { status: resolution.status, reason: resolution.reason });
      this.recordDebugEvent('ORIGINAL_LANGUAGE_RESOLUTION_FAILED', resolution);
    }
    return resolution;
  }

  async initialize() {
    this.log('字幕攔截模式初始化中...');

    try {
      // 獲取 ConfigBridge（專為 Page Context 設計）
      const { configBridge } = await import('../system/config/config-bridge.js');
      this.configBridge = configBridge;

      // 一次性獲取所有需要的配置（從本地緩存，無需 chrome API）
      this.debug = configBridge.get('debugMode');
      this.dualSubtitleEnabled = configBridge.get('subtitle.dualModeEnabled');
      this.primaryLanguage = configBridge.get('subtitle.primaryLanguage');
      this.applyConfiguredSecondaryLanguage(configBridge.get('subtitle.secondaryLanguage'));

      this.log(`配置已載入: debug=${this.debug}, dualMode=${this.dualSubtitleEnabled}, primary=${this.primaryLanguage}, secondary=${this.effectiveSecondaryLanguage}`);

      // 訂閱配置變更（通過 messaging 接收通知）
      configBridge.subscribe('debugMode', (newValue) => {
        this.debug = newValue;
        this.log('調試模式已更新:', newValue);
      });

      configBridge.subscribe('subtitle.dualModeEnabled', (newValue) => {
        this.applyDualSubtitleEnabled(newValue);
        this.log('雙語字幕開關已更新:', newValue);
        if (this.isActive) {
          this.loadInterceptedSubtitles(); // 重新載入字幕
        }
      });

      configBridge.subscribe('subtitle.primaryLanguage', (newValue) => {
        this.log('主要語言已更新:', newValue);
        this.updatePrimaryLanguage(newValue).catch(error => {
          console.error('更新主要語言字幕失敗:', error);
        });
      });

      configBridge.subscribe('subtitle.secondaryLanguage', (newValue) => {
        this.applyConfiguredSecondaryLanguage(newValue);
        this.log('次要語言已更新:', newValue);
        if (this.isActive) {
          this.loadInterceptedSubtitles();
        }
      });

      this.bindTtmlAcquisitionIngress();

      // 設置事件處理器
      this.setupEventHandlers();

      // 播放器與字幕語言列表在 Netflix SPA 換片時可能暫時不可讀。
      // 初始化攔截器只需要完成事件與設定綁定；字幕資料交給後續 reload/retry 補齊。
      await this.waitForPlayerReady();

      this.isInitialized = true;
      this.log('字幕攔截模式初始化完成');

    } catch (error) {
      console.error('字幕攔截模式初始化失敗:', error);
      throw error;
    }
  }

  start() {
    if (this.isActive) {
      this.log('字幕攔截已經啟動，跳過');
      return;
    }
    
    if (!this.isInitialized) {
      console.error('字幕攔截模式未初始化，無法啟動');
      return;
    }

    this.bindTtmlAcquisitionIngress();
    this.setupEventHandlers();
    
    this.log('啟動字幕攔截模式...');
    this.isActive = true;
    this._stopped = false;
    this.dispatchSubtitleReadinessChanged('interceptor-started-primary-not-ready');
    
    // ★ A: interceptor 啟動後立即嘗試啟動 primary discovery（不等 loadInterceptedSubtitles 完成）
    this.tryStartPrimaryDiscovery('interceptor-start');

    // 載入攔截的字幕數據
    this.loadInterceptedSubtitles();
    this.scheduleReloadAfterContextReady('interceptor-start', this.getCurrentPlaybackContext());
    
    // 開始渲染循環
    this.startRenderLoop();
    
    this.log('字幕攔截模式已啟動');
  }

  stop() {
    this._stopped = true;
    this._resolutionGeneration += 1;
    this._nativeWorkGeneration += 1;
    this._originalLanguageResolution = null;
    this._autoSecondaryRetry = null;
    this._secondaryAcquisitionInFlight = null;
    this._secondaryTrackSelectionInFlight = null;
    this._secondaryRecoveryCooldown.clear();
    this._secondaryRecoveryLastResult = null;
    this._secondaryDomRetry = null;
    this._manualSecondaryTrackListRetry = null;
    this.clearAcquisitionWaiters('interceptor-stopped');
    this.setEffectiveSecondaryLanguage(null, { status: 'unavailable', reason: 'interceptor-stopped' });
    this.disposeInternalEventHandlers();
    this.disposeTtmlAcquisitionIngress();

    if (!this.isActive) {
      this.log('字幕攔截已經停止，跳過');
      return;
    }
    
    this.log('停止字幕攔截模式...');
    this.isActive = false;
    this._renderGeneration += 1;
    dispatchInternalEvent({
      type: 'SUBTITLE_RENDER_RESET',
      renderGeneration: this._renderGeneration,
      videoId: getVideoId(),
      reason: 'interceptor-stopped'
    });
    
    // 停止渲染循環
    this.stopRenderLoop();
    this.clearAcquisitionWaiters('interceptor-stopped');
    this.abortPrimaryDiscovery('interceptor-stopped');

    if (this.contextReloadTimer) {
      clearTimeout(this.contextReloadTimer);
      this.contextReloadTimer = null;
    }
    
    // 清理狀態
    this.currentTimestamp = 0;
    this.lastRenderedSubtitle = null;
    this.nativeFallbackCue = null;
    this._secondaryAcquisitionInFlight = null;
    this._hasSubpalEverShownSubtitle = false;
    this.dispatchSubtitleReadinessChanged('interceptor-stopped');
    
    this.log('字幕攔截模式已停止');
  }

  onSubtitleDetected(callback) {
    this.callback = callback;
    this.log('字幕檢測回調已註冊');
  }

  getTtmlAcquisitionIngress() {
    if (!this.ttmlAcquisitionIngress) {
      this.ttmlAcquisitionIngress = new TtmlAcquisitionIngress(this);
    }
    return this.ttmlAcquisitionIngress;
  }

  bindTtmlAcquisitionIngress() {
    const ingress = this.getTtmlAcquisitionIngress();
    if (!this.disposeTtmlAcquisitionCapture && typeof window !== 'undefined') {
      this.disposeTtmlAcquisitionCapture = bindTtmlAcquisitionCapture(window, this.ttmlAcquisitionIngress);
    }
    return ingress;
  }

  disposeTtmlAcquisitionIngress() {
    this.disposeTtmlAcquisitionCapture?.();
    this.disposeTtmlAcquisitionCapture = null;
    const ingress = this.ttmlAcquisitionIngress;
    this.ttmlAcquisitionIngress = null;
    ingress?.dispose();
  }

  captureRawTTMLEvidence(evidence, options) {
    const normalized = {
      cacheKey: evidence.cacheKey,
      rawContent: evidence.rawContent,
      language: evidence.language,
      requestInfo: evidence.requestInfo,
      source: 'netflix-page-script'
    };
    if (evidence.rawMetadata !== undefined) normalized.rawMetadata = evidence.rawMetadata;
    if (evidence.metadata !== undefined) normalized.metadata = evidence.metadata;
    return this.getTtmlAcquisitionIngress().capture(normalized, options);
  }

  getReadyPlaybackRequest() {
    try {
      const context = playbackContextManager.getCurrentContext();
      if (context?.state !== 'ready' || !context.videoId || !context.sessionId?.startsWith('watch-') ||
          !Number.isInteger(context.epoch) || context.epoch < 0) {
        return null;
      }

      const playback = playbackContextManager.getPlayback();
      if (!playback || typeof playback.perform !== 'function') {
        return null;
      }

      return {
        playback,
        expected: {
          videoId: context.videoId,
          sessionId: context.sessionId,
          epoch: context.epoch
        }
      };
    } catch (error) {
      return null;
    }
  }

  async performPlayback(variant, payload, expected = null) {
    const request = this.getReadyPlaybackRequest();
    if (!request) {
      return {
        ok: false,
        error: { kind: 'stale-context', code: 'playback-context-not-ready', retryable: true }
      };
    }

    try {
      const result = await request.playback.perform({ variant, payload, expected: expected || request.expected });
      if (result?.ok && result.value?.variant === variant) {
        return result;
      }
      return result?.ok ? {
        ok: false,
        error: { kind: 'domain-rejected', code: 'invalid-playback-response', retryable: false }
      } : result;
    } catch (error) {
      return {
        ok: false,
        error: { kind: 'domain-rejected', code: 'invalid-playback-response', retryable: false }
      };
    }
  }

  getPlaybackFailureCode(result, fallback) {
    return result?.error?.code || fallback;
  }

  captureActivePlayerTtml({ track, rawContent }, context) {
    const language = track.code;
    this.getTtmlAcquisitionIngress().capture({
      source: 'netflix-page-script',
      cacheKey: `${language}_${context.videoId}_active=${encodeURIComponent(track.trackId)}`,
      language, rawContent,
      requestInfo: {
        source: 'active-player-track',
        sessionIdAtRequest: context.sessionId,
        currentTrackAtRequest: track,
        derivedSubtitleVideo: { videoId: context.videoId, confidence: 'high', reason: 'active-player-only' }
      }
    });
  }

  // 等待播放器準備就緒（簡化版本，假設播放器助手已在 initialization-manager 中初始化）
  async waitForPlayerReady() {
    this.log('檢查播放器準備狀態...');
    const result = await this.performPlayback('available-languages', {});
    const languages = result?.ok ? result.value.languages : [];
    if (Array.isArray(languages) && languages.length > 0) {
      this.log('播放器已準備就緒，可用語言:', languages.map(language => language.code));
      return true;
    }

    const reason = this.getPlaybackFailureCode(result, 'player-not-ready');
    this.log('播放器暫時未準備就緒:', reason);
    this.recordDebugEvent('PLAYER_SOFT_NOT_READY', {
      reason,
      languagesCount: languages.length
    });
    return false;
  }

  // 載入攔截的字幕數據（優化流程：緩存檢查優先 -> 智能語言切換 -> 恢復設定）
  async loadInterceptedSubtitles({ primaryOnly = false } = {}) {
    if (this._stopped) return;
    this.syncSecondaryContext();
    const context = this.getCurrentPlaybackContext();
    const generation = this._nativeWorkGeneration;
    const isCurrent = () => {
      const current = this.getCurrentPlaybackContext();
      return !this._stopped && generation === this._nativeWorkGeneration && current.videoId === context.videoId &&
        current.sessionId === context.sessionId && current.epoch === context.epoch;
    };
    // ★ A: 在 acquisition 前嘗試啟動 primary discovery，避免太晚接管
    // 此時 context 可能已 ready，primary slot 尚未 ready → 適合提早啟動 DOM match
    this.tryStartPrimaryDiscovery('early-load-intercepted');

    if (this.isLoadingInterceptedSubtitles) {
      this.log('字幕數據載入中，跳過重複請求');
      this.pendingLoadInterceptedSubtitles = true;
      this.pendingLoadReason = 'load-request-during-active-load';
      this.recordDebugEvent('LOAD_INTERCEPTED_SUBTITLES_DEFERRED', {
        reason: this.pendingLoadReason
      });
      return;
    }

    this.isLoadingInterceptedSubtitles = true;
    this.log('載入攔截的字幕數據...');
    
    try {
      // 階段1: 緩存檢查與分析
      await this.checkExistingCache(isCurrent);
      if (!isCurrent()) return;
      
      // 階段2: 記錄 Netflix 預設語言
      const defaultLanguage = await this.recordDefaultLanguage();
      if (!isCurrent()) return;
      
      // 階段3: 逐一確保目標語言存在有效 watch-session TTML。
      // ensureLanguageAvailable 會先用 parsed/raw cache，再必要時切換或 refresh Netflix 字幕軌。
      await this.ensureLanguageAvailable(this.primaryLanguage, 'primary', { defaultLanguage });
      if (isCurrent() && this.dualSubtitleEnabled && !primaryOnly) {
        await this.ensureSecondaryLanguageAvailableOnce('load-intercepted-subtitles', {
          defaultLanguage,
          retryAudioListOnPrimaryReady: this.isPrimarySubtitleSlotReady()
        });
      }

      // 每個取得工作只在仍擁有自己的 target 時還原；不可在這裡再盲切預設語言。
      
      this.log('字幕數據載入完成，已恢復用戶原始設定');
      
    } catch (error) {
      console.error('載入字幕數據失敗:', error);
      throw error;
    } finally {
      this.isLoadingInterceptedSubtitles = false;
      // 載入完成後檢查是否需啟動 primary discovery
      this.tryStartPrimaryDiscovery();
      if (this.pendingLoadInterceptedSubtitles && this.isActive) {
        const pendingReason = this.pendingLoadReason;
        this.pendingLoadInterceptedSubtitles = false;
        this.pendingLoadReason = null;
        this.recordDebugEvent('LOAD_INTERCEPTED_SUBTITLES_PENDING_RETRY', {
          reason: pendingReason
        });
        setTimeout(() => {
          this.loadInterceptedSubtitles().catch(error => {
            console.error('延遲重跑字幕載入失敗:', error);
          });
        }, 0);
      }
    }
  }

  /**
   * 檢查已緩存的 TTML 數據 - 增加 videoID 驗證
   */
  async checkExistingCache(isCurrent = () => true, rawPoolSnapshot = null) {
    const rawPoolResult = rawPoolSnapshot || await this.getTtmlAcquisitionIngress().readRawPool();
    if (!isCurrent()) return new Map();
    if (rawPoolResult?.ok) {
      const existingTTMLs = rawPoolResult.value.entries;
      this.log('發現已緩存的TTML數據，開始驗證和處理...');
      
      // 獲取當前影片 ID 用於驗證
      const currentVideoId = this.getCurrentPlaybackContext().videoId || getVideoId();
      if (!currentVideoId) {
        this.log('無法獲取當前影片 ID，跳過緩存檢查');
        return new Map();
      }
      
      const needsProcessing = [];
      const validCacheData = new Map();
      let skippedWrongVideo = 0;
      let skippedAlreadyProcessed = 0;
      let reprocessedStale = 0;
      
      Object.entries(existingTTMLs).forEach(([cacheKey, ttmlData]) => {
        // 步驟1: 解析緩存鍵驗證 videoID  
        const parsedKey = this.parseCacheKey(cacheKey);
        if (!parsedKey) {
          this.log(`跳過無效緩存鍵: ${cacheKey}`);
          return;
        }
        
        // 步驟2: 檢查是否屬於目前 PlaybackContext
        const gate = this.evaluateSubtitleGate(cacheKey, ttmlData.requestInfo);
        if (!gate.accepted) {
          this.log(`跳過不符合目前 PlaybackContext 的緩存: ${cacheKey}`, gate);
          this.recordDebugEvent('CACHE_SKIPPED_BY_GATE', {
            cacheKey,
            language: ttmlData.language,
            gate
          });
          if (gate.reason === 'playback-context-transitioning') {
            this.scheduleReloadAfterContextReady('cache-gate-transitioning', this.getCurrentPlaybackContext());
          }
          skippedWrongVideo++;
          return;
        }
        
        // 步驟3: 檢查是否已經處理過；Netflix 可能重用同一 cache key，
        // 因此已解析資料若屬於舊 PlaybackContext，必須重新 parse raw TTML。
        if (this.interceptedSubtitles.has(cacheKey)) {
          const existingData = this.interceptedSubtitles.get(cacheKey);
          const hasParsedSubtitleData = Array.isArray(existingData?.subtitles) &&
            existingData.subtitles.length > 0 &&
            existingData.timeIndex &&
            existingData.playbackContext;

          if (!hasParsedSubtitleData || !this.isSubtitleEntryCurrent(cacheKey, existingData)) {
            this.log(`已處理緩存已過期，重新處理 raw TTML: ${cacheKey}`);
            this.recordDebugEvent('CACHE_REPROCESS_STALE_ENTRY', {
              cacheKey,
              language: ttmlData.language,
              hasParsedSubtitleData,
              existingPlaybackContext: existingData?.playbackContext || null,
              currentPlaybackContext: this.getCurrentPlaybackContext()
            });
            needsProcessing.push({ cacheKey, ttmlData });
            validCacheData.set(ttmlData.language, ttmlData);
            reprocessedStale++;
            return;
          }

          this.log(`跳過已處理的緩存: ${cacheKey}`);
          skippedAlreadyProcessed++;
          // 但仍要加入 validCacheData 用於狀態分析
          validCacheData.set(ttmlData.language, ttmlData);
          return;
        }
        
        // 步驟4: 標記需要處理的數據
        needsProcessing.push({ cacheKey, ttmlData });
        validCacheData.set(ttmlData.language, ttmlData);
      });
      
      // 處理有效的新數據
      needsProcessing.forEach(({ cacheKey, ttmlData }) => {
        this.captureRawTTMLEvidence({
          cacheKey: cacheKey,
          rawContent: ttmlData.rawContent,
          requestInfo: ttmlData.requestInfo,
          rawMetadata: ttmlData.rawMetadata || ttmlData.metadata || ttmlData.requestInfo?.rawTtmlMetadata || null,
          metadata: ttmlData.metadata || ttmlData.rawMetadata || null,
          language: ttmlData.language
        });
      });
      
      this.log(`✅ 緩存檢查完成:`, {
        處理新數據: needsProcessing.length,
        跳過已處理: skippedAlreadyProcessed,
        重新處理過期: reprocessedStale,
        跳過其他影片: skippedWrongVideo,
        當前影片ID: currentVideoId,
        有效語言: Array.from(validCacheData.keys())
      });
      
      return validCacheData;
    }

    this.recordDebugEvent('RAW_TTML_CACHE_READ_FAILED', {
      reason: this.getPlaybackFailureCode(rawPoolResult, 'ttml-raw-pool-unavailable')
    });
    return new Map();
  }

  /**
   * 診斷 page script raw TTML cache：逐筆檢查 gate 與 parse 結果。
   * 可在 Netflix console 執行：
   * await window.subpalApp?.components?.subtitleCoordinator?.interceptor?.debugRawTTMLCache()
   */
  async debugRawTTMLCache() {
    const rawPoolResult = await this.getTtmlAcquisitionIngress().readRawPool();
    if (!rawPoolResult?.ok) {
      const result = {
        success: false,
        error: 'page-raw-cache-unavailable'
      };
      this.recordDebugEvent('RAW_TTML_CACHE_DIAGNOSTIC_FAILED', result);
      return result;
    }

    const context = this.getCurrentPlaybackContext();
    const entries = Object.entries(rawPoolResult.value.entries).map(([cacheKey, data]) => {
      const rawContent = data?.rawContent || '';
      const gate = this.evaluateSubtitleGate(cacheKey, data?.requestInfo);
      const requestInfo = data?.requestInfo || {};
      let parse = {
        ok: false,
        subtitleCount: 0,
        regionCount: 0,
        firstSubtitle: null,
        lastSubtitle: null,
        error: null
      };

      try {
        const parseResult = parseSubtitle(rawContent);
        const subtitles = parseResult?.subtitles || [];
        parse = {
          ok: true,
          subtitleCount: subtitles.length,
          regionCount: Object.keys(parseResult?.regionConfigs || {}).length,
          firstSubtitle: subtitles[0] ? {
            startTime: subtitles[0].startTime,
            endTime: subtitles[0].endTime
          } : null,
          lastSubtitle: subtitles.length > 0 ? {
            startTime: subtitles[subtitles.length - 1].startTime,
            endTime: subtitles[subtitles.length - 1].endTime
          } : null,
          error: null
        };
      } catch (error) {
        parse = {
          ...parse,
          error: 'parse-error'
        };
      }

      return {
        cacheKey,
        language: data?.language || null,
        rawMetadata: data?.rawMetadata || data?.metadata || data?.requestInfo?.rawTtmlMetadata || null,
        rawLength: rawContent.length,
        hasXmlDeclaration: rawContent.includes('<?xml'),
        hasTTElement: rawContent.includes('<tt'),
        paragraphTagCount: (rawContent.match(/<p[\s>]/g) || []).length,
        gate,
        parse,
        requestInfo: {
          source: requestInfo.source || requestInfo.type || null,
          requestUrl: requestInfo.requestUrl || requestInfo.url || null,
          manifestVideoIdAtRequest: requestInfo.manifestVideoIdAtRequest || requestInfo.manifestVideoId || null,
          activePlayerVideoIdAtRequest: requestInfo.activePlayerVideoIdAtRequest || null,
          pageUrlVideoIdAtRequest: requestInfo.pageUrlVideoIdAtRequest || null,
          currentTrackAtRequest: requestInfo.currentTrackAtRequest || null,
          sessionIdAtRequest: requestInfo.sessionIdAtRequest || null,
          derivedSubtitleVideo: requestInfo.derivedSubtitleVideo || null,
          // attribution 診斷欄位
          attributionReason: requestInfo.attributionReason || null,
          attributedVideoId: requestInfo.attributedVideoId || null,
          attributedViewableId: requestInfo.attributedViewableId || null,
          attributionSource: requestInfo.attributionSource || null,
          overlapScore: requestInfo.overlapScore || null
        }
      };
    });

    const result = {
      success: true,
      context,
      primaryLanguage: this.primaryLanguage,
      secondaryLanguage: this.effectiveSecondaryLanguage,
      activeSubtitleCounts: {
        primary: this.primarySubtitles.length,
        secondary: this.secondarySubtitles.length
      },
      interceptedSubtitleCacheKeys: Array.from(this.interceptedSubtitles.keys()),
      rawEntryCount: entries.length,
      entries
    };

    this.recordDebugEvent('RAW_TTML_CACHE_DIAGNOSTIC', {
      rawEntryCount: entries.length,
      summary: entries.map(entry => ({
        cacheKey: entry.cacheKey,
        language: entry.language,
        rawLength: entry.rawLength,
        gateAccepted: entry.gate.accepted,
        gateReason: entry.gate.reason,
        subtitleCount: entry.parse.subtitleCount,
        parseError: entry.parse.error
      }))
    });

    return result;
  }

  /**
   * 分析緩存狀態
   */
  analyzeCacheStatus(existingCache) {
    // 使用 base-code fallback 檢查緩存（如 "zh" 匹配 "zh-Hant"）
    const hasPrimary = Array.from(existingCache.keys()).some(k => this.matchesLanguageForAcquisition(k, this.primaryLanguage));
    const hasSecondary = Array.from(existingCache.keys()).some(k => this.matchesLanguageForAcquisition(k, this.effectiveSecondaryLanguage));
    
    const status = {
      hasPrimary,
      hasSecondary,
      availableLanguages: Array.from(existingCache.keys()),
      needsPrimary: !hasPrimary,
      needsSecondary: this.dualSubtitleEnabled && !!this.effectiveSecondaryLanguage && !hasSecondary
    };
    
    this.log('緩存狀態分析:', {
      主要語言: `${this.primaryLanguage} (${hasPrimary ? '已緩存' : '需要獲取'})`,
      次要語言: `${this.effectiveSecondaryLanguage} (${hasSecondary ? '已緩存' : this.dualSubtitleEnabled ? '需要獲取' : '不需要'})`,
      可用語言: status.availableLanguages
    });
    
    return status;
  }

  /**
   * 記錄 Netflix 預設語言
   */
  async recordDefaultLanguage() {
    const result = await this.performPlayback('current-language', {});
    const defaultLanguage = result?.ok ? result.value.language?.code : undefined;
    if (!result?.ok) {
      this.recordDebugEvent('LANGUAGE_ACQUISITION_CURRENT_LANGUAGE_FAILED', {
        error: this.getPlaybackFailureCode(result, 'current-language-unavailable')
      });
    }
    this.log('記錄Netflix預設語言:', defaultLanguage);
    return defaultLanguage;
  }

  /**
   * 根據緩存狀態決定策略
   */
  determineStrategy(cacheStatus) {
    if (!cacheStatus.needsPrimary && !cacheStatus.needsSecondary) {
      return 'USE_CACHE_ONLY';  // 所有需要的都有了
    }
    
    if (cacheStatus.needsPrimary && cacheStatus.needsSecondary) {
      return 'FETCH_BOTH';  // 需要獲取兩種語言
    }
    
    if (cacheStatus.needsPrimary) {
      return 'FETCH_PRIMARY';  // 只需要主要語言
    }
    
    if (cacheStatus.needsSecondary) {
      return 'FETCH_SECONDARY';  // 只需要次要語言
    }
    
    return 'USE_CACHE_ONLY';  // 預設策略
  }

  /**
   * 執行字幕獲取策略
   */
  async executeStrategy(strategy, defaultLanguage) {
    switch (strategy) {
      case 'USE_CACHE_ONLY':
        this.log('使用緩存數據，無需語言切換');
        break;
        
      case 'FETCH_PRIMARY':
        this.log('只需要獲取主要語言');
        await this.fetchLanguageIfNeeded(this.primaryLanguage, defaultLanguage);
        break;
        
      case 'FETCH_SECONDARY':
        this.log('只需要獲取次要語言');
        await this.fetchLanguageIfNeeded(this.effectiveSecondaryLanguage, defaultLanguage);
        break;
        
      case 'FETCH_BOTH':
        this.log('需要獲取兩種語言');
        await this.fetchLanguageIfNeeded(this.primaryLanguage, defaultLanguage);
        await this.fetchLanguageIfNeeded(this.effectiveSecondaryLanguage, defaultLanguage);
        break;
    }
  }

  /**
   * 智能語言切換：只在需要時切換
   */
  async fetchLanguageIfNeeded(languageCode, defaultLanguage) {
    if (!normalizeSubtitleLanguage(languageCode)) {
      return { success: false, reason: 'missing-target-language' };
    }
    if (this.resolveLanguageRole(languageCode, 'auto') === 'secondary') {
      return this.ensureLanguageAvailable(languageCode, 'secondary', { defaultLanguage });
    }
    // 檢查是否已經是目標語言
    if (defaultLanguage === languageCode) {
      this.log(`已經是 ${languageCode}，無需切換`);
      // 但仍要等待可能的攔截事件
      await this.waitForInterception(languageCode);
      // 重要：等待後需要從緩存載入字幕數據到對應的屬性
      const type = this.resolveLanguageRole(languageCode, 'auto');
      await this.loadLanguageDataFromCache(languageCode, type);
    } else {
      this.log(`切換到 ${languageCode}`);
      await this.loadSubtitleForLanguage(languageCode, 'auto');
    }
  }

  /**
   * 同一語言可能同時存在 Netflix 預載/短片段/完整影片 TTML。
   * 優先選目前時間能命中的資料，避免第一筆短片段 cache 讓字幕被誤判為空。
   */
  selectBestLanguageCacheEntry(languageCode, role = 'primary') {
    if (role === 'secondary') {
      languageCode = this.effectiveSecondaryLanguage;
      if (!normalizeSubtitleLanguage(languageCode)) return null;
    }
    const currentTime = getCurrentTimestamp();
    const candidates = [];

    for (const [cacheKey, data] of this.interceptedSubtitles.entries()) {
      const keyLang = cacheKey.split('_')[0];
      if ((role === 'primary' && !this.matchesLanguageForAcquisition(keyLang, languageCode)) || !this.isSubtitleEntryCurrent(cacheKey, data)) {
        continue;
      }
      if (role === 'secondary' && !this.matchesSelectedSecondaryTrack(keyLang, data)) continue;

      const subtitles = Array.isArray(data?.subtitles) ? data.subtitles : [];
      let subtitleAtCurrentTime = null;
      if (typeof currentTime === 'number' && Number.isFinite(currentTime)) {
        try {
          subtitleAtCurrentTime = data.timeIndex ?
            findSubtitleByTimeIndex(data.timeIndex, currentTime) :
            findSubtitleByTime(subtitles, currentTime);
        } catch (error) {
          this.log(`評估 ${cacheKey} 當前時間字幕失敗:`, error);
        }
      }

      const requestInfo = data?.requestInfo || {};
      const attributionReason = requestInfo.attributionReason || null;
      const overlapScore = requestInfo.overlapScore || 0;

      candidates.push({
        cacheKey,
        data,
        hasCurrentSubtitle: !!subtitleAtCurrentTime,
        subtitleCount: subtitles.length,
        requestTime: data?.requestInfo?.requestTime || data?.timestamp || 0,
        // DOM match 排序資訊
        attributionReason,
        overlapScore,
        gateReason: data?.gate?.reason || null,
        parsedVideoId: data?.gate?.parsedVideoId || null,
        attributedVideoId: requestInfo.attributedVideoId || null
      });
    }

    if (candidates.length === 0) {
      return null;
    }

    candidates.sort((a, b) => {
      // DOM match 優先，次依 overlapScore
      const aDomMatch = a.attributionReason === 'native-dom-match' ? 1 : 0;
      const bDomMatch = b.attributionReason === 'native-dom-match' ? 1 : 0;
      if (aDomMatch !== bDomMatch) {
        return bDomMatch - aDomMatch;
      }
      if (aDomMatch && bDomMatch && a.overlapScore !== b.overlapScore) {
        return b.overlapScore - a.overlapScore;
      }
      // 既有排序條件
      if (a.hasCurrentSubtitle !== b.hasCurrentSubtitle) {
        return a.hasCurrentSubtitle ? -1 : 1;
      }
      if (a.subtitleCount !== b.subtitleCount) {
        return b.subtitleCount - a.subtitleCount;
      }
      return b.requestTime - a.requestTime;
    });

    const selected = candidates[0];
    this.recordDebugEvent('LANGUAGE_CACHE_SELECTED', {
      languageCode,
      selectedCacheKey: selected.cacheKey,
      currentTime,
      selectedAttributionReason: selected.attributionReason,
      selectedOverlapScore: selected.overlapScore,
      selectedGateReason: selected.gateReason,
      selectedParsedVideoId: selected.parsedVideoId,
      selectedAttributedVideoId: selected.attributedVideoId,
      candidates: candidates.map(candidate => ({
        cacheKey: candidate.cacheKey,
        hasCurrentSubtitle: candidate.hasCurrentSubtitle,
        subtitleCount: candidate.subtitleCount,
        requestTime: candidate.requestTime,
        attributionReason: candidate.attributionReason,
        overlapScore: candidate.overlapScore,
        gateReason: candidate.gateReason,
        parsedVideoId: candidate.parsedVideoId,
        attributedVideoId: candidate.attributedVideoId
      })).slice(0, 10)
    });

    return selected;
  }

  /**
   * 從緩存載入語言數據（不觸發語言切換）
   */
  async loadLanguageDataFromCache(languageCode, type) {
    if (type === 'secondary') {
      languageCode = this.effectiveSecondaryLanguage;
      if (!normalizeSubtitleLanguage(languageCode) || this.isSecondarySuppressed()) return;
    }
    try {
      this.log(`從緩存載入 ${languageCode} (${type}) 字幕數據...`);

      const selectedEntry = this.selectBestLanguageCacheEntry(languageCode, type);
      const matchedKey = selectedEntry?.cacheKey || null;
      
      if (!matchedKey) {
        this.log(`未找到 ${languageCode} 的緩存數據，可用鍵:`, Array.from(this.interceptedSubtitles.keys()));
        this.lastSubtitleMissingReasons[type] = 'no-parsed-language-cache';
        this.recordDebugEvent('LANGUAGE_CACHE_MISSING', {
          slot: type,
          languageCode,
          reason: this.lastSubtitleMissingReasons[type],
          availableCacheKeys: Array.from(this.interceptedSubtitles.keys())
        });
        this.dispatchSubtitleReadinessChanged('language-cache-missing', { slot: type, languageCode });
        return;
      }
      
      const languageData = selectedEntry.data;
      if (!languageData || !languageData.subtitles) {
        this.log(`${languageCode} 緩存數據無效`);
        this.lastSubtitleMissingReasons[type] = 'invalid-parsed-language-cache';
        this.dispatchSubtitleReadinessChanged('invalid-language-cache', { slot: type, languageCode });
        return;
      }
      
      const subtitles = languageData.subtitles;
      this.log(`從緩存載入 ${languageCode} 的 ${subtitles.length} 個字幕條目`);
      
      if (subtitles.length > 0) {
        const timeIndex = languageData.timeIndex;
        
        // 儲存到對應的屬性
        if (type === 'primary') {
          this.noteAttributedPromotion('primary', matchedKey, languageData.requestInfo);
          this.primarySubtitles = subtitles;
          this.primaryTimeIndex = timeIndex;
          this.primarySubtitleMeta = this.createSubtitleSlotMeta(matchedKey, languageData);
          this.reevaluateSecondarySuppression();
          this.lastSubtitleMissingReasons.primary = null;
          this.noteSlotReady('primary');
          this.dispatchSubtitleReadinessChanged('primary-cache-loaded', { slot: type, languageCode, cacheKey: matchedKey });
        } else if (type === 'secondary') {
          this.noteAttributedPromotion('secondary', matchedKey, languageData.requestInfo);
          this.secondarySubtitles = subtitles;
          this.secondaryTimeIndex = timeIndex;
          this.secondarySubtitleMeta = this.createSubtitleSlotMeta(matchedKey, languageData);
          this.secondarySubtitleMeta.isCC = this.selectedSecondaryTrack?.isCC || false;
          this.secondarySubtitleMeta.degraded = this.selectedSecondaryTrack?.degraded || false;
          this.lastSubtitleMissingReasons.secondary = null;
          this.noteSlotReady('secondary');
          this.dispatchSubtitleReadinessChanged('secondary-cache-loaded', { slot: type, languageCode, cacheKey: matchedKey });
        }
        
        this.log(`${languageCode} (${type}) 字幕從緩存載入完成`);
      }
    } catch (error) {
      console.error(`從緩存載入 ${languageCode} 字幕時出錯:`, error);
    }
  }

  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  isLanguageSlotReady(languageCode, role) {
    this.ensureActiveSubtitleSlotsCurrent();
    if (role === 'primary') return this.isPrimarySubtitleSlotReady(languageCode);
    if (role === 'secondary' && this.isSecondarySuppressed()) return false;

    const subtitles = this.secondarySubtitles;
    const meta = this.secondarySubtitleMeta;
    if (!Array.isArray(subtitles) || subtitles.length === 0 || !meta) {
      return false;
    }

    if (!this.isSubtitleSlotMetaCurrent(meta)) {
      return false;
    }

    const parsedLanguage = this.parseCacheKey(meta.cacheKey || '')?.language;
    if (role === 'secondary') {
      const target = normalizeSubtitleLanguage(languageCode);
      if (!target || (target !== normalizeSubtitleLanguage(this.selectedSecondaryTrack?.code) &&
        target !== normalizeSubtitleLanguage(this._secondaryTrackSelection?.languageCode))) return false;
      return this.matchesSelectedSecondaryTrack(parsedLanguage, meta);
    }
    return this.matchesLanguageForAcquisition(parsedLanguage, languageCode);
  }

  isPrimarySubtitleSlotReady(languageCode = this.primaryLanguage, context = this.getCurrentPlaybackContext()) {
    const meta = this.primarySubtitleMeta;
    if (!this.primarySubtitles.length || !this.isSubtitleSlotMetaCurrent(meta, context)) return false;

    // 原生 DOM 驗證只對當時的播放情境與主要目標語言有效；請求時的 session 可能屬於預載。
    const allowGenericFallback = meta.gate?.reason === 'accepted-native-dom-match' &&
      context.state === 'ready' && meta.gate.contextSessionId === (context.sessionId || null) &&
      this.matchesLanguageForAcquisition(meta.targetLanguage, languageCode);
    const parsedLanguage = this.parseCacheKey(meta.cacheKey || '')?.language;
    return this.matchesLanguageForAcquisition(parsedLanguage, languageCode, { allowGenericFallback });
  }

  matchesSelectedSecondaryTrack(languageCode, evidence) {
    const selected = this.selectedSecondaryTrack;
    const effective = normalizeSubtitleLanguage(this.effectiveSecondaryLanguage);
    if (!effective || (effective !== normalizeSubtitleLanguage(selected?.code) &&
      effective !== normalizeSubtitleLanguage(this._secondaryTrackSelection?.languageCode))) return false;
    const track = evidence?.requestInfo?.attributedTrack ?? evidence?.requestInfo?.currentTrackAtRequest;
    const sourceLanguage = track?.code || evidence?.sourceLanguage || languageCode;
    if (!selected || normalizeSubtitleLanguage(sourceLanguage) !== normalizeSubtitleLanguage(selected.code)) return false;
    const trackId = track?.trackId ?? evidence?.trackId ?? null;
    return selected.trackId === null || selected.trackId === undefined || trackId === selected.trackId;
  }

  isSecondarySuppressed() {
    const meta = this.primarySubtitleMeta;
    const primary = meta && this.isSubtitleSlotMetaCurrent(meta) ?
      { trackId: meta.trackId, code: meta.sourceLanguage || this.parseCacheKey(meta.cacheKey || '')?.language } :
      { trackId: null, code: this.primaryLanguage };
    return isSameSubtitleSource(primary, this.selectedSecondaryTrack);
  }

  reevaluateSecondarySuppression() {
    if (this.isSecondarySuppressed()) {
      // parsed cache 保留，主要來源改變後可直接還原，不重新取得。
      this.secondarySubtitles = [];
      this.secondaryTimeIndex = null;
      this.secondarySubtitleMeta = null;
      if (this.configuredSecondaryLanguage === 'auto') {
        this.secondaryResolution = { status: 'ready', reason: 'same-primary-track' };
      }
      if (!this._secondaryWasSuppressed) {
        this.recordDebugEvent('SECONDARY_SAME_TRACK_SUPPRESSED', {
          primaryTrackId: this.primarySubtitleMeta?.trackId ?? null,
          secondaryTrackId: this.selectedSecondaryTrack?.trackId ?? null
        });
      }
      this._secondaryWasSuppressed = true;
      void this.publishSecondaryRuntimeStatus();
      return true;
    }
    const wasSuppressed = this._secondaryWasSuppressed;
    this._secondaryWasSuppressed = false;
    if (wasSuppressed && this.dualSubtitleEnabled && this.selectedSecondaryTrack && !this.secondarySubtitles.length) {
      this.loadLanguageDataFromCache(this.effectiveSecondaryLanguage, 'secondary');
    }
    if (wasSuppressed && this.configuredSecondaryLanguage === 'auto') {
      this.secondaryResolution = this.isLanguageSlotReady(this.effectiveSecondaryLanguage, 'secondary') ?
        { status: 'ready', reason: this._originalLanguageResolution?.fallbackLanguage ?
          'last-manual-subtitles-ready' : 'original-language-subtitles-ready' } :
        { status: 'resolving', reason: 'secondary-subtitles-not-acquired' };
    }
    if (wasSuppressed) void this.publishSecondaryRuntimeStatus();
    return false;
  }

  async prepareSecondaryTrack() {
    this.syncSecondaryContext();
    if (this._stopped) return { status: 'unavailable', track: null, candidates: [], reason: 'stale-secondary-selection' };
    if (this.configuredSecondaryLanguage !== 'auto' && !this.effectiveSecondaryLanguage) {
      this.setEffectiveSecondaryLanguage(this.configuredSecondaryLanguage, { status: 'manual', reason: 'configured-language' });
    }
    const languageCode = this.effectiveSecondaryLanguage;
    if (!normalizeSubtitleLanguage(languageCode)) {
      return { status: 'unavailable', track: null, candidates: [], reason: 'missing-secondary-language' };
    }
    const context = this.getCurrentPlaybackContext();
    const work = this.captureSecondaryWork(true);
    const cached = this._secondaryTrackSelection;
    if (cached?.languageCode === languageCode && cached.context.videoId === context.videoId &&
        cached.context.sessionId === context.sessionId && cached.context.epoch === context.epoch &&
        (context.trackListRevision == null || cached.context.trackListRevision === context.trackListRevision)) return cached;
    const pending = this._secondaryTrackSelectionInFlight;
    if (pending && pending.languageCode === languageCode && pending.work.generation === work.generation &&
        pending.work.targetGeneration === work.targetGeneration && this.isSecondaryWorkCurrent(pending.work)) {
      return pending.promise;
    }
    const record = { languageCode, work, promise: null };
    this._secondaryTrackSelectionInFlight = record;
    record.promise = this.selectSecondaryTrackForWork(languageCode, context, work);
    try {
      return await record.promise;
    } finally {
      if (this._secondaryTrackSelectionInFlight === record) this._secondaryTrackSelectionInFlight = null;
    }
  }

  async selectSecondaryTrackForWork(languageCode, context, work) {
    const trackList = await this.readAvailableNetflixLanguages();
    const current = this.getCurrentPlaybackContext();
    if (!this.isSecondaryWorkCurrent(work) || current.videoId !== context.videoId || current.sessionId !== context.sessionId || current.epoch !== context.epoch ||
      this.effectiveSecondaryLanguage !== languageCode) {
      return { status: 'unavailable', track: null, candidates: [], reason: 'stale-secondary-selection' };
    }
    if (!trackList?.ok || !Array.isArray(trackList.value.languages)) {
      const failure = { status: 'unavailable', track: null, candidates: [], reason: 'subtitle-track-list-unavailable' };
      const pending = this._manualSecondaryTrackListRetry;
      if (this.configuredSecondaryLanguage === 'auto') {
        this.secondaryResolution = { status: failure.status, reason: failure.reason, failureKind: 'acquisition-failed' };
      } else if (trackList?.error?.retryable &&
          (!pending || !this.isSecondaryWorkCurrent(pending.work))) {
        // transport 失敗不是「沒有合格軌」，不寫入選軌快取。手動模式由既有 poll 補讀一次。
        this._manualSecondaryTrackListRetry = { work, revision: current.trackListRevision, used: false };
      }
      return failure;
    }
    this._manualSecondaryTrackListRetry = null;
    const original = this._originalLanguageResolution?.result;
    const targetLanguages = this.configuredSecondaryLanguage === 'auto' && original?.status === 'resolved' ?
      original.languages : [languageCode];
    const selection = { ...selectSecondaryTrack(targetLanguages, trackList.value.languages), languageCode, context };
    if (this.configuredSecondaryLanguage === 'auto' && selection.track) {
      // 使用實際字幕語言，而非 native audio 的標籤，讓 cache／render 與 selected identity 一致。
      this.setEffectiveSecondaryLanguage(selection.track.code, this.secondaryResolution);
      selection.languageCode = this.effectiveSecondaryLanguage;
    }
    this._secondaryTrackSelection = selection;
    this.selectedSecondaryTrack = selection.track;
    this.reevaluateSecondarySuppression();
    if (this.configuredSecondaryLanguage === 'auto' && !selection.track) {
      this.secondaryResolution = { status: selection.status, reason: selection.reason };
    }
    this.recordDebugEvent('SECONDARY_TRACK_SELECTED', { ...selection.track, status: selection.status, reason: selection.reason });
    void this.publishSecondaryRuntimeStatus();
    return selection;
  }

  setLanguageAcquisitionResult(role, result) {
    const normalized = {
      role,
      timestamp: Date.now(),
      ...result
    };
    this.lastAcquisitionResults[role] = normalized;
    if (role === 'secondary' && this.configuredSecondaryLanguage === 'auto' && normalized.success) {
      this.secondaryResolution = { status: 'ready', reason: normalized.source === 'suppressed' ?
        'same-primary-track' : (this._originalLanguageResolution?.fallbackLanguage ?
          'last-manual-subtitles-ready' : 'original-language-subtitles-ready') };
    }
    if (role === 'secondary' && this.configuredSecondaryLanguage === 'auto' && !normalized.success &&
        this.selectedSecondaryTrack && normalized.reason !== 'deferred-primary-not-ready' &&
        !normalized.reason?.startsWith('stale-')) {
      this.secondaryResolution = { status: 'unavailable', reason: normalized.reason, failureKind: 'acquisition-failed' };
    }
    if (role === 'secondary') void this.publishSecondaryRuntimeStatus();

    if (!normalized.success && normalized.reason) {
      this.lastSubtitleMissingReasons[role] = normalized.reason;
      if (role === 'secondary' && this.configuredSecondaryLanguage === 'auto') {
        const context = this.getCurrentPlaybackContext();
        const key = JSON.stringify([context.videoId, context.sessionId, context.epoch,
          this.secondaryResolution.status, this.secondaryResolution.failureKind, normalized.reason]);
        if (this._autoSecondaryFailureReadinessKey === key) return normalized;
        this._autoSecondaryFailureReadinessKey = key;
      }
      this.dispatchSubtitleReadinessChanged('language-acquisition-failed', {
        slot: role,
        languageCode: normalized.languageCode,
        failureReason: normalized.reason
      });
    }

    return normalized;
  }

  async tryLoadLanguageFromCaches(languageCode, role, reason, isCurrent = () => true, rawPoolSnapshot = null) {
    if (role === 'secondary') languageCode = this.effectiveSecondaryLanguage;
    await this.checkExistingCache(isCurrent, rawPoolSnapshot);
    if (!isCurrent()) return false;
    await this.loadLanguageDataFromCache(languageCode, role);
    if (!isCurrent()) return false;

    const ready = this.isLanguageSlotReady(languageCode, role);
    this.recordDebugEvent('LANGUAGE_ACQUISITION_CACHE_CHECK', {
      role,
      languageCode,
      reason,
      ready,
      subtitleCount: role === 'primary' ? this.primarySubtitles.length : this.secondarySubtitles.length
    });

    return ready;
  }

  /**
   * Idempotent secondary acquisition helper。
   * 確保同 videoId/epoch/language 下只進行一次 secondary track switching，
   * 避免重複切換造成 flicker/卡頓。
   *
   * @param {string} reason - 觸發原因（用於 debug event）
   * @param {Object} [options] - 傳給 ensureLanguageAvailable 的選項
   * @returns {Promise<Object>} { success, reason, ... }
   */
  async ensureSecondaryLanguageAvailableOnce(reason, options = {}) {
    this.syncSecondaryContext();
    if (this._stopped) return { success: false, reason: 'stale-secondary-work' };
    if (!this.dualSubtitleEnabled || this.configuredSecondaryLanguage !== 'auto') {
      return this.acquireSecondaryLanguageOnce(reason, options);
    }
    const context = this.getCurrentPlaybackContext();
    if (context.state !== 'ready' || !context.videoId || !context.sessionId) {
      return { success: false, reason: 'invalid-context' };
    }
    let record = this._autoSecondaryRetry;
    const revision = context.trackListRevision ?? record?.revision ?? null;
    if (!record || record.context.videoId !== context.videoId || record.context.sessionId !== context.sessionId ||
        record.context.epoch !== context.epoch || record.revision !== revision) {
      if (record && record.revision !== revision) {
        this._resolutionGeneration += 1;
        this.clearAcquisitionWaiters('stale-secondary-track-list', 'secondary');
        this.setEffectiveSecondaryLanguage(null, { status: 'resolving', reason: 'track-list-changed' });
      }
      // 清單 revision 不含目前音軌／字幕軌選取，不能被 SubPal 自己的切軌重置。
      record = {
        context, revision, attempts: 0, result: null, promise: null,
        // 同一播放情境即使清單 revision 改變，也只提早補讀一次。
        retriedAudioListOnPrimaryReady: record?.retriedAudioListOnPrimaryReady ?? false
      };
      this._autoSecondaryRetry = record;
      this._originalLanguageResolution = null;
      this._secondaryTrackSelection = null;
    }
    // 主要字幕可能先於第一次原音查詢回應；等同一筆工作結束再判斷是否需補試。
    if (record.promise && options.retryAudioListOnPrimaryReady && !record.retriedAudioListOnPrimaryReady) {
      const work = this.captureSecondaryWork();
      await record.promise;
      if (this._autoSecondaryRetry !== record || !this.isSecondaryWorkCurrent(work)) {
        return { success: false, reason: 'stale-secondary-work' };
      }
    }
    if (record.promise) return record.promise;
    const currentResolution = this._originalLanguageResolution;
    if (record.result && !record.result.success && currentResolution &&
        this.isOriginalLanguageResolutionCurrent(currentResolution) &&
        this.isLanguageSlotReady(this.effectiveSecondaryLanguage, 'secondary')) {
      // 訊號可能在前一次取得結束後才抵達；已通過 slot 驗證就不再沿用舊負結果。
      record.result = this.setLanguageAcquisitionResult('secondary', {
        success: true, languageCode: this.effectiveSecondaryLanguage, source: 'already-ready', reason
      });
      return record.result;
    }
    // Primary 就緒時重讀一次先前空白的音軌清單；其他失敗維持由 context poll 補試。
    const retryAudioList = options.retryAudioListOnPrimaryReady && !record.retriedAudioListOnPrimaryReady &&
      record.result?.reason === 'audio-track-list-not-ready' && this.isPrimarySubtitleSlotReady(this.primaryLanguage, context);
    if (record.result && (record.result.success || (!options.retryAuto && !retryAudioList) ||
        record.attempts >= MAX_AUTO_SECONDARY_ATTEMPTS)) {
      const resolution = this._originalLanguageResolution;
      if (resolution && !resolution.pending && !this.isOriginalLanguageResolutionCurrent(resolution)) {
        // 新 invocation 才能重新授權同 context 的完成資料；publisher／舊 pending snapshot 不可代勞。
        const invocation = this.captureSecondaryWork();
        await this.resolveAutoSecondaryLanguage();
        if (this._autoSecondaryRetry !== record || !this.isSecondaryWorkCurrent(invocation) ||
            !this.isOriginalLanguageResolutionCurrent(resolution)) {
          return { success: false, reason: 'stale-secondary-cache' };
        }
      }
      void this.publishSecondaryRuntimeStatus();
      return record.result;
    }
    if (retryAudioList) record.retriedAudioListOnPrimaryReady = true;
    if (record.result) {
      if (this._originalLanguageResolution?.result?.status !== 'resolved') this._originalLanguageResolution = null;
      this._secondaryTrackSelection = null;
    }
    record.attempts += 1;
    this.recordDebugEvent('AUTO_SECONDARY_ATTEMPT', { attempt: record.attempts, maxAttempts: MAX_AUTO_SECONDARY_ATTEMPTS, reason, context });
    const run = async () => {
      const result = await this.acquireSecondaryLanguageOnce(reason, options);
      if (this._autoSecondaryRetry !== record || !this.dualSubtitleEnabled ||
          this.configuredSecondaryLanguage !== 'auto') return result;
      const latest = this.getCurrentPlaybackContext();
      if (latest.videoId !== context.videoId || latest.sessionId !== context.sessionId || latest.epoch !== context.epoch) return result;
      if (result.reason === 'audio-track-list-not-ready') {
        // 清單尚未載入不消耗失敗額度；可由主要字幕就緒或下一輪 context poll 再讀。
        record.result = result;
        record.attempts -= 1;
        return result;
      }
      if (result.reason === 'deferred-primary-not-ready' || result.reason === 'dual-subtitle-disabled' ||
          result.reason?.startsWith('stale-') || result.reason === 'invalid-context') {
        record.attempts -= 1;
        return result;
      }
      record.result = result;
      if (!result.success) {
        this.setLanguageAcquisitionResult('secondary', result);
        const exhausted = record.attempts >= MAX_AUTO_SECONDARY_ATTEMPTS;
        this.recordDebugEvent('AUTO_SECONDARY_ATTEMPT_FAILED', {
          attempt: record.attempts, exhausted, failureReason: result.reason
        });
        // 初次播放器快照可能還沒有原音軌或字幕清單，等既有補試都失敗才提醒。
        if (exhausted) this.dispatchSubtitleReadinessChanged('auto-secondary-retries-exhausted', {
          slot: 'secondary',
          failureReason: result.reason
        });
      }
      return result;
    };
    record.promise = run();
    try {
      return await record.promise;
    } finally {
      record.promise = null;
    }
  }

  async acquireSecondaryLanguageOnce(reason, options = {}) {
    const work = this.captureSecondaryWork();
    // 1. Dual subtitle disabled → skip
    if (!this.dualSubtitleEnabled) {
      this.recordDebugEvent('SECONDARY_ACQUISITION_SKIPPED_DISABLED', { reason });
      return { success: false, reason: 'dual-subtitle-disabled' };
    }

    if (this.configuredSecondaryLanguage === 'auto') {
      const resolution = await this.resolveAutoSecondaryLanguage();
      if (!this.dualSubtitleEnabled) return { success: false, reason: 'dual-subtitle-disabled' };
      if (!resolution) return { success: false, reason: 'stale-original-language-resolution' };
    } else if (!this.effectiveSecondaryLanguage) {
      this.setEffectiveSecondaryLanguage(this.configuredSecondaryLanguage, { status: 'manual', reason: 'configured-language' });
    }

    // 2. Secondary language 未設定 → skip
    if (!this.effectiveSecondaryLanguage) {
      this.recordDebugEvent('SECONDARY_ACQUISITION_SKIPPED_INVALID_CONTEXT', {
        reason,
        missingField: 'effectiveSecondaryLanguage'
      });
      return this.configuredSecondaryLanguage === 'auto' ? this.setLanguageAcquisitionResult('secondary', {
        success: false, languageCode: null, reason: this.secondaryResolution.reason
      }) : { success: false, reason: 'missing-secondary-language' };
    }

    const context = this.getCurrentPlaybackContext();

    const selection = await this.prepareSecondaryTrack();
    if (!this.isSecondaryWorkCurrent(work)) return { success: false, reason: 'stale-secondary-acquisition' };
    if (selection.track && this._secondaryTrackSelection !== selection) {
      return { success: false, reason: 'stale-secondary-selection' };
    }
    if (!selection.track) return this.setLanguageAcquisitionResult('secondary', {
      success: false, languageCode: this.effectiveSecondaryLanguage, reason: selection.reason
    });
    if (this.reevaluateSecondarySuppression()) {
      return { success: true, reason: 'same-primary-track', source: 'suppressed' };
    }

    // 3. Secondary slot already ready for current context → 不回傳 success 以外的資訊，不切 track
    if (this.isLanguageSlotReady(this.effectiveSecondaryLanguage, 'secondary')) {
      this.recordDebugEvent('SECONDARY_ACQUISITION_SKIPPED_READY', { reason, context });
      // 換集時 TTML 可能先於取得入口就緒；成功快取前仍須完成解析狀態與發布。
      return this.setLanguageAcquisitionResult('secondary', {
        success: true, languageCode: this.effectiveSecondaryLanguage, source: 'already-ready', reason
      });
    }

    // 4. Primary 未 ready → 禁止 secondary track switching
    // 避免 primary 接管畫面前切換 track 造成 native subtitle 閃爍或空窗
    if (!this.isLanguageSlotReady(this.primaryLanguage, 'primary')) {
      this.recordDebugEvent('SECONDARY_ACQUISITION_DEFERRED_PRIMARY_NOT_READY', {
        reason,
        primaryLanguage: this.primaryLanguage,
        secondaryLanguage: this.effectiveSecondaryLanguage
      });
      return { success: false, reason: 'deferred-primary-not-ready' };
    }

    // 5. Context 無效 → skip
    if (!context.videoId || context.videoId === 'unknown' || context.state === 'transitioning') {
      this.recordDebugEvent('SECONDARY_ACQUISITION_SKIPPED_INVALID_CONTEXT', {
        reason,
        contextState: context.state,
        videoId: context.videoId
      });
      return { success: false, reason: 'invalid-context' };
    }

    // 6. In-flight key 檢查（videoId + epoch + language）
    const inFlightKey = JSON.stringify([work.generation, this._secondaryTargetGeneration,
      context.videoId, context.sessionId, context.epoch, this.effectiveSecondaryLanguage, selection.track.trackId ?? null]);

    this.recordDebugEvent('SECONDARY_ACQUISITION_REQUESTED', { reason, inFlightKey, context });

    if (this._secondaryAcquisitionInFlight &&
        this._secondaryAcquisitionInFlight.key === inFlightKey) {
      // 同一 key 已有 in-flight → reuse
      this.recordDebugEvent('SECONDARY_ACQUISITION_REUSED_IN_FLIGHT', {
        reason,
        inFlightKey,
        context
      });
      return await this._secondaryAcquisitionInFlight.promise;
    }

    // 6. 建立新的 in-flight record
    const inFlightRecord = {
      key: inFlightKey,
      language: this.effectiveSecondaryLanguage,
      promise: null
    };
    this._secondaryAcquisitionInFlight = inFlightRecord;

    this.recordDebugEvent('SECONDARY_ACQUISITION_STARTED', { reason, inFlightKey, context });

    const acquisitionPromise = this.runNativeTrackWork('secondary', async nativeWork => {
      try {
        const result = await this.ensureLanguageAvailable(inFlightRecord.language, 'secondary', { ...options, nativeWork });
        this.recordDebugEvent('SECONDARY_ACQUISITION_COMPLETED', {
          ...result,
          reason,
          inFlightKey
        });

        // ★ 若 acquisition 失敗，嘗試 secondary DOM recovery（fallback-only）
        if (!result.success && this.isNativeWorkCurrent(nativeWork)) {
          const failureReason = result.reason || '';
          const diagnosis = result.diagnosis;
          const gateCounts = diagnosis?.gateReasonCounts || {};
          const isEligibleForRecovery =
            failureReason === 'switch-track-timeout' ||
            (gateCounts['evidence-video-mismatch'] || 0) > 0 ||
            (gateCounts['cache-key-video-mismatch'] || 0) > 0;

          if (isEligibleForRecovery) {
            try {
              const recovered = await this.trySecondaryDomRecovery('post-acquisition-failure', {
                ...options,
                nativeWork
              });
              // Recovery 已經過共同成功 handler；不可再把前一次 timeout 寫回 auto retry cache。
              if (recovered && this.isNativeWorkCurrent(nativeWork)) return this.lastAcquisitionResults.secondary;
            } catch (recoveryError) {
              this.log('Secondary DOM recovery error:', recoveryError.message);
            }
          }
        }

        return result;
      } catch (error) {
        this.recordDebugEvent('SECONDARY_ACQUISITION_COMPLETED', {
          success: false,
          error: error.message,
          reason,
          inFlightKey
        });
        return { success: false, error: error.message, reason: 'exception' };
      }
    });

    inFlightRecord.promise = acquisitionPromise;
    try {
      return await acquisitionPromise;
    } finally {
      // promise 包含真正 native owner 的 restore，不能提早開放同 key 重複取得。
      if (this._secondaryAcquisitionInFlight === inFlightRecord) this._secondaryAcquisitionInFlight = null;
    }
  }

  async ensureSecondaryTrackAvailable(options = {}) {
    if (!options.nativeWork) {
      const selection = await this.prepareSecondaryTrack();
      if (!selection.track) return { success: false, reason: selection.reason };
      return this.runNativeTrackWork('secondary', nativeWork =>
        this.ensureSecondaryTrackAvailable({ ...options, nativeWork }));
    }
    const nativeWork = options.nativeWork;
    const languageCode = this.effectiveSecondaryLanguage;
    const selection = await this.prepareSecondaryTrack();
    if (!this.isNativeWorkCurrent(nativeWork)) return { success: false, reason: 'stale-secondary-acquisition' };
    if (!selection.track) return this.setLanguageAcquisitionResult('secondary', {
      success: false, languageCode, reason: selection.reason
    });
    const context = selection.context;
    const isCurrent = () => {
      const current = this.getCurrentPlaybackContext();
      return this.isNativeWorkCurrent(nativeWork) && current.state === 'ready' && current.videoId === context.videoId &&
        current.sessionId === context.sessionId && current.epoch === context.epoch;
    };
    const excludedTrackIds = [];
    for (const [index, candidate] of selection.candidates.entries()) {
      if (!isCurrent()) return { success: false, reason: 'stale-secondary-acquisition' };
      const selected = { ...candidate, degraded: index > 0 };
      this.selectedSecondaryTrack = selected;
      nativeWork.selectedTrack = selected;
      if (this.reevaluateSecondarySuppression()) {
        return { success: true, reason: 'same-primary-track', source: 'suppressed' };
      }
      const isSelectedCurrent = () => isCurrent() && this.selectedSecondaryTrack === selected;
      const rawPoolSnapshot = await this.getTtmlAcquisitionIngress().readRawPool();
      if (!isSelectedCurrent()) return { success: false, reason: 'stale-secondary-acquisition' };
      const cached = await this.tryLoadLanguageFromCaches(
        selected.code, 'secondary', 'selected-track-cache', isSelectedCurrent, rawPoolSnapshot
      );
      if (!isSelectedCurrent()) return { success: false, reason: 'stale-secondary-acquisition' };
      if (cached) {
        if (selected.degraded) this.recordDebugEvent('SECONDARY_TRACK_DEGRADED', selected);
        return this.setLanguageAcquisitionResult('secondary', {
          success: true, languageCode: selected.code, source: 'cache', selectedTrack: selected
        });
      }
      if (!isCurrent()) return { success: false, reason: 'stale-secondary-acquisition' };
      if (!this.isLanguageSlotReady(this.primaryLanguage, 'primary')) {
        return this.setLanguageAcquisitionResult('secondary', {
          success: false, languageCode, reason: 'deferred-primary-not-ready'
        });
      }
      // 池裡已有候選時，Netflix 可能只更新原生字幕而不重發請求。
      // 若 primary 是由 manifest attribution 就緒，且此語言的池內資料明確屬於其他集，
      // 就不要浪費 DOM 採樣窗，直接走切軌取得目前集資料。
      const primaryAttributionTrusted = this.isLanguageSlotReady(this.primaryLanguage, 'primary') &&
        this.primarySubtitleMeta?.attributionSource === 'manifest-prefetch' &&
        String(this.primarySubtitleMeta?.attributedViewableId) === String(context.videoId);
      const foreignOnlyRaw = primaryAttributionTrusted &&
        this.hasForeignOnlyRawTTMLCandidate(rawPoolSnapshot, selected.code, context.videoId);
      const hasRawCandidate = this.isPrimarySlotLockedToCurrentVideo() &&
        !foreignOnlyRaw &&
        this.hasRawTTMLCandidate(rawPoolSnapshot, selected.code);
      const current = await this.getCurrentNetflixLanguage();
      if (!isSelectedCurrent()) return { success: false, reason: 'stale-secondary-acquisition' };
      const alreadyOnCandidateTrack = hasRawCandidate && this.sameNetflixTrack(current, selected);
      if (alreadyOnCandidateTrack && !nativeWork.startTrack) {
        // 已在目標軌時不呼叫 setter，但仍須記住起始軌，避免採樣前覆蓋使用者的新選擇。
        nativeWork.startTrack = Object.freeze({ ...current });
      }
      // 池內沒有可比對的資料時，才嘗試切離已在播放的目標軌來觸發攔截。
      if (!hasRawCandidate && current?.trackId !== null && current?.trackId !== undefined && current.trackId === selected.trackId) {
        const alternate = (await this.getAvailableNetflixLanguages()).find(track => track.trackId !== null &&
          track.trackId !== selected.trackId && !track.isNoneTrack && !track.isForcedNarrative);
        if (alternate && isCurrent()) {
          await this.switchOwnedNetflixTrack(nativeWork, 'switch-track', { trackId: alternate.trackId });
        }
      }
      if (!isCurrent()) return { success: false, reason: 'stale-secondary-acquisition' };
      const wait = this.waitForInterception(selected.code, options.timeoutMs || 10000, selected.trackId, 'secondary');
      try {
        if (!alreadyOnCandidateTrack) {
          const result = selected.trackId !== null && selected.trackId !== undefined && index === 0 ?
            await this.switchOwnedNetflixTrack(nativeWork, 'switch-track', { trackId: selected.trackId }) :
            await this.switchOwnedNetflixTrack(nativeWork, 'switch-secondary-language', { languageCode: selected.code, excludedTrackIds: [...excludedTrackIds] });
          if (!isSelectedCurrent()) return { success: false, reason: 'stale-secondary-acquisition' };
          if (!result?.ok || !this.sameNetflixTrack(result.value.language, selected)) continue;
          const loaded = await this.tryLoadActiveSecondaryTtml(selected, nativeWork, isSelectedCurrent);
          if (!isSelectedCurrent()) return { success: false, reason: 'stale-secondary-acquisition' };
          if (loaded) {
            if (selected.degraded) this.recordDebugEvent('SECONDARY_TRACK_DEGRADED', selected);
            return this.setLanguageAcquisitionResult('secondary', {
              success: true, languageCode: selected.code, source: 'active-player-track', selectedTrack: selected
            });
          }
        }
        if (hasRawCandidate && await this.trySecondaryDomRecovery('cached-ttml', { nativeWork, hasRawCandidate })) {
          if (!isSelectedCurrent()) return { success: false, reason: 'stale-secondary-acquisition' };
          if (selected.degraded) this.recordDebugEvent('SECONDARY_TRACK_DEGRADED', selected);
          return this.lastAcquisitionResults.secondary;
        }
        if (!isSelectedCurrent()) return { success: false, reason: 'stale-secondary-acquisition' };
        await wait;
        const loaded = isSelectedCurrent() && await this.tryLoadLanguageFromCaches(selected.code, 'secondary', 'selected-track-switch', isSelectedCurrent);
        if (!isSelectedCurrent()) return { success: false, reason: 'stale-secondary-acquisition' };
        if (loaded) {
          if (selected.degraded) this.recordDebugEvent('SECONDARY_TRACK_DEGRADED', selected);
          return this.setLanguageAcquisitionResult('secondary', {
            success: true, languageCode: selected.code, source: 'track-switch', selectedTrack: selected
          });
        }
      } finally {
        this.clearAcquisitionWaiters('secondary-track-attempt-finished', 'secondary');
        if (selected.trackId !== null && selected.trackId !== undefined) excludedTrackIds.push(selected.trackId);
      }
    }
    if (!isCurrent()) return { success: false, reason: 'stale-secondary-acquisition' };
    this.transitionMetrics.switchTrackTimeoutCount += 1;
    return this.setLanguageAcquisitionResult('secondary', {
      success: false, languageCode, reason: 'switch-track-timeout', selectedTrack: this.selectedSecondaryTrack
    });
  }

  async tryLoadActiveSecondaryTtml(selected, nativeWork, isCurrent) {
    const { context } = nativeWork;
    const { code: languageCode, trackId } = selected;
    if (trackId == null || this.isLanguageSlotReady(languageCode, 'secondary')) return false;

    const active = await this.performPlayback('active-secondary-ttml', { languageCode, trackId }, context);
    if (!isCurrent() || !active?.ok || active.value.track.code !== languageCode ||
        active.value.track.trackId !== trackId) return false;

    // 跨訊息回應期間使用者可能換軌，即使影片和播放世代未變也須再核對。
    const current = await this.performPlayback('current-language', {}, context);
    // 一旦觀察到使用者換軌，即使之後又選回目標軌，也不能再還原。
    if (current?.ok && nativeWork.ownedTarget && this.isNativeRestoreCurrent(nativeWork) &&
        !this.sameNetflixTrack(current.value.language, nativeWork.ownedTarget)) {
      nativeWork.cancelled = true;
      this.recordDebugEvent('NATIVE_TRACK_OWNERSHIP_LOST', { role: 'secondary' });
      return false;
    }
    if (!isCurrent() || !current?.ok || current.value.language?.code !== languageCode ||
        current.value.language.trackId !== trackId || this.isLanguageSlotReady(languageCode, 'secondary')) return false;

    // 直接讀取若無法解析出可用字幕，不應喚醒網路攔截 waiter。
    this.captureActivePlayerTtml(active.value, context);
    return this.isLanguageSlotReady(languageCode, 'secondary');
  }

  async ensureLanguageAvailable(languageCode, role, options = {}) {
    if (role === 'secondary') return this.ensureSecondaryTrackAvailable(options);
    if (!options.nativeWork) return this.runNativeTrackWork('primary', nativeWork =>
      this.ensureLanguageAvailable(languageCode, role, { ...options, nativeWork }));
    const isCurrent = () => this.isNativeWorkCurrent(options.nativeWork) &&
      (!options.expectedNativeTrack || this.primaryLanguage === languageCode);
    if (!isCurrent()) return { success: false, reason: 'stale-native-work' };
    const startedAt = Date.now();
    const context = this.getCurrentPlaybackContext();

    this.recordDebugEvent('LANGUAGE_ACQUISITION_STARTED', {
      role,
      languageCode,
      context,
      defaultLanguage: options.defaultLanguage || null
    });

    if (context.state === 'transitioning') {
      this.scheduleReloadAfterContextReady('language-acquisition-context-transitioning', context);
      return this.setLanguageAcquisitionResult(role, {
        success: false,
        languageCode,
        reason: 'playback-context-transitioning',
        context,
        durationMs: Date.now() - startedAt
      });
    }

    if (!context.videoId || context.videoId === 'unknown') {
      return this.setLanguageAcquisitionResult(role, {
        success: false,
        languageCode,
        reason: 'missing-current-video-id',
        context,
        durationMs: Date.now() - startedAt
      });
    }

    const rawPool = await this.getTtmlAcquisitionIngress().readRawPool();
    if (!isCurrent()) return { success: false, reason: 'stale-native-work' };
    const cached = await this.tryLoadLanguageFromCaches(languageCode, role, 'initial-cache-check', isCurrent, rawPool);
    if (!isCurrent()) return { success: false, reason: 'stale-native-work' };
    if (cached) {
      return this.setLanguageAcquisitionResult(role, {
        success: true,
        languageCode,
        source: 'cache',
        durationMs: Date.now() - startedAt
      });
    }

    if (role === 'secondary' && !this.isLanguageSlotReady(this.primaryLanguage, 'primary')) {
      this.recordDebugEvent('SECONDARY_TRACK_SWITCH_BLOCKED_PRIMARY_NOT_READY', {
        languageCode,
        context,
        primaryLanguage: this.primaryLanguage
      });
      return this.setLanguageAcquisitionResult(role, {
        success: false,
        languageCode,
        reason: 'deferred-primary-not-ready',
        context,
        durationMs: Date.now() - startedAt
      });
    }

    if (this.isActive && this.primaryLanguage === languageCode) {
      const active = await this.performPlayback('active-primary-ttml', { languageCode }, options.nativeWork.context);
      if (!isCurrent()) return { success: false, reason: 'stale-native-work' };
      if (active?.ok && this.primaryLanguage === languageCode && active.value.track.code === languageCode &&
          (!options.expectedNativeTrack || this.sameNetflixTrack(active.value.track, options.expectedNativeTrack))) {
        this.captureActivePlayerTtml(active.value, context);
        if (this.isPrimarySubtitleSlotReady(languageCode, context)) {
          return this.setLanguageAcquisitionResult(role, {
            success: true, languageCode, source: 'active-player-track', durationMs: Date.now() - startedAt
          });
        }
      }
    }

    const currentLanguage = await this.getCurrentNetflixLanguage();
    if (!isCurrent()) return { success: false, reason: 'stale-native-work' };
    if (options.expectedNativeTrack) {
      if (!this.sameNetflixTrack(currentLanguage, options.expectedNativeTrack) ||
          !this.matchesLanguageForAcquisition(currentLanguage?.code, languageCode)) {
        return { success: false, reason: 'stale-primary-refresh' };
      }
      options.nativeWork.startTrack = options.expectedNativeTrack;
    }
    if (this.isLanguageSlotReady(languageCode, 'primary')) {
      return this.setLanguageAcquisitionResult(role, { success: true, languageCode, source: 'already-ready' });
    }

    const currentMatchesTarget = this.matchesLanguageForAcquisition(currentLanguage?.code, languageCode);
    if (this.isActive && currentMatchesTarget && !currentLanguage.isNoneTrack && !currentLanguage.isForcedNarrative &&
        this.hasRawTTMLCandidate(rawPool, languageCode, { allowGenericFallback: true })) {
      this.tryStartPrimaryDiscovery('early-load-intercepted');
      const discovery = this.primaryDiscovery;
      if (discovery.state === 'started' || discovery.state === 'collecting') {
        // Netflix 正顯示目標原生軌，讓預載候選先通過原有 DOM 證據，避免刷新暫切到其他語言。
        discovery.deferredRefresh = { languageCode, track: Object.freeze({ ...currentLanguage }) };
        return { success: false, reason: 'deferred-primary-dom-confirmation' };
      }
    }
    const trackAcquisition = currentMatchesTarget ?
      await this.refreshLanguageTrack(languageCode, role, currentLanguage, options) :
      await this.switchLanguageAndWait(languageCode, role, {
        ...options,
        reason: 'target-language-not-current',
        timeoutMs: 10000
      });

    if (!isCurrent()) return { success: false, reason: 'stale-native-work' };
    const ready = trackAcquisition.ready || await this.tryLoadLanguageFromCaches(languageCode, role, 'post-track-acquisition-cache-check', isCurrent);
    if (!isCurrent()) return { success: false, reason: 'stale-native-work' };
    if (ready) {
      return this.setLanguageAcquisitionResult(role, {
        success: true,
        languageCode,
        source: currentMatchesTarget ? 'track-refresh' : 'track-switch',
        currentLanguage,
        durationMs: Date.now() - startedAt
      });
    }

    const diagnosis = await this.diagnoseLanguageAvailability(languageCode, role);
    if (!isCurrent()) return { success: false, reason: 'stale-native-work' };
    const directReason = trackAcquisition.reason && trackAcquisition.reason !== 'not-ready' ?
      trackAcquisition.reason :
      null;
    return this.setLanguageAcquisitionResult(role, {
      success: false,
      languageCode,
      reason: directReason || diagnosis.reason,
      currentLanguage,
      diagnosis,
      trackAcquisition,
      durationMs: Date.now() - startedAt
    });
  }

  async getCurrentNetflixLanguage() {
    const result = await this.performPlayback('current-language', {});
    if (!result?.ok) {
      this.recordDebugEvent('LANGUAGE_ACQUISITION_CURRENT_LANGUAGE_FAILED', {
        error: this.getPlaybackFailureCode(result, 'current-language-unavailable')
      });
      return null;
    }
    return result.value.language || null;
  }

  async readAvailableNetflixLanguages() {
    const result = await this.performPlayback('available-languages', {});
    if (!result?.ok) {
      this.recordDebugEvent('LANGUAGE_ACQUISITION_AVAILABLE_LANGUAGES_FAILED', {
        error: this.getPlaybackFailureCode(result, 'available-languages-unavailable')
      });
    }
    return result;
  }

  async getAvailableNetflixLanguages() {
    const result = await this.readAvailableNetflixLanguages();
    return result?.ok && Array.isArray(result.value.languages) ? result.value.languages : [];
  }

  /**
   * 擷取目前 Netflix active track（含完整欄位：code, trackId, trackType, rawTrackType, name）
   * @returns {Promise<Object|null>}
   */
  async captureCurrentNetflixTrack() {
    const result = await this.performPlayback('current-language', {});
    const track = result?.ok ? result.value.language : null;
    if (track?.code) {
      this.recordDebugEvent('SECONDARY_TRACK_CAPTURED', {
        code: track.code,
        trackId: track.trackId,
        trackType: track.trackType,
        rawTrackType: track.rawTrackType
      });
      return track;
    }
    if (!result?.ok) {
      this.recordDebugEvent('SECONDARY_TRACK_CAPTURE_FAILED', {
        error: this.getPlaybackFailureCode(result, 'current-language-unavailable')
      });
    }
    return null;
  }

  /**
   * 恢復 Netflix active track。
   * 優先使用 trackId 精確恢復；若失敗或 unsupported，降級為 language code 切換。
   * @param {Object|null} startTrack - 欲恢復的軌道（含 code, trackId 等）
   * @param {string|null} fallbackLanguage - 降級語言代碼
   * @param {string} reason - 診斷用原因
   */
  async restoreNetflixTrack(startTrack, fallbackLanguage, reason, nativeWork = null) {
    if (!nativeWork) return this.runNativeTrackWork('primary', work =>
      this.restoreNetflixTrack(startTrack, fallbackLanguage, reason, work), false);
    if (!this.isNativeRestoreCurrent(nativeWork)) return;
    // 只有真的切過軌的工作可在 finally 還原；獨立 legacy 呼叫則以擷取的起始軌為 ownership。
    const current = await this.performPlayback('current-language', {}, nativeWork.context);
    if (!nativeWork.startTrack && !nativeWork.ownedTarget && current?.ok && current.value.language) {
      nativeWork.startTrack = Object.freeze({ ...current.value.language });
    }
    const owned = nativeWork.ownedTarget || nativeWork.startTrack;
    if (!this.isNativeRestoreCurrent(nativeWork) || !current?.ok || !owned ||
        !this.sameNetflixTrack(current.value.language, owned)) return;
    // 若無 startTrack，跳過 restore（null 可能代表字幕關閉或 track 不可用）
    if (!startTrack) {
      this.recordDebugEvent('SECONDARY_TRACK_RESTORE_SKIPPED_NO_START_TRACK', {
        reason,
        fallbackLanguage
      });
      return;
    }

    if (startTrack.trackId !== null && startTrack.trackId !== undefined) {
      this.recordDebugEvent('SECONDARY_TRACK_RESTORE_STARTED', {
        reason,
        method: 'trackId',
        trackId: startTrack.trackId,
        code: startTrack.code
      });
      try {
        const result = await this.switchOwnedNetflixTrack(nativeWork, 'switch-track', { trackId: startTrack.trackId }, true);
        if (!result?.ok) throw new Error(this.getPlaybackFailureCode(result, 'switch-track-failed'));
        this.recordDebugEvent('SECONDARY_TRACK_RESTORE_COMPLETED', {
          reason,
          method: 'trackId',
          trackId: startTrack.trackId
        });
        return;
      } catch (error) {
        this.recordDebugEvent('SECONDARY_TRACK_RESTORE_FAILED', {
          reason: 'trackId-switch-failed',
          error: error.message,
          startTrackCode: startTrack.code,
          fallbackLanguage
        });
        // 降級到 language code
      }
    }

    // 降級：使用 language code 或 fallbackLanguage
    const targetCode = startTrack?.code || fallbackLanguage;
    if (!targetCode) return;

    this.recordDebugEvent('SECONDARY_TRACK_RESTORE_STARTED', {
      reason,
      method: 'languageCode',
      code: targetCode
    });

    try {
      const result = await this.switchOwnedNetflixTrack(nativeWork, 'switch-language', { languageCode: targetCode }, true);
      if (!result?.ok) throw new Error(this.getPlaybackFailureCode(result, 'switch-language-failed'));
      this.recordDebugEvent('SECONDARY_TRACK_RESTORE_COMPLETED', {
        reason,
        method: 'languageCode',
        code: targetCode
      });
    } catch (error) {
      this.recordDebugEvent('SECONDARY_TRACK_RESTORE_FAILED', {
        reason: 'language-switch-fallback-failed',
        error: error.message,
        targetCode
      });
    }
  }

  /**
   * 檢查 Netflix track list 是否包含指定語言
   * @param {string} languageCode
   * @returns {Promise<boolean>}
   */
  async hasAvailableNetflixLanguage(languageCode) {
    const languages = await this.getAvailableNetflixLanguages();
    return languages.some(lang => this.matchesLanguageForAcquisition(lang.code, languageCode));
  }

  /**
   * 檢查 raw TTML pool 是否有至少一筆候選符合指定語言
   * @param {string} languageCode
   * @returns {Promise<boolean>}
   */
  async hasRawTTMLCandidateForLanguage(languageCode) {
    const result = await this.getTtmlAcquisitionIngress().readRawPool();
    if (!result?.ok) {
      this.recordDebugEvent('RAW_TTML_CANDIDATE_CHECK_FAILED', {
        error: this.getPlaybackFailureCode(result, 'ttml-raw-pool-unavailable'),
        languageCode
      });
      return false;
    }
    return this.hasRawTTMLCandidate(result, languageCode);
  }

  hasRawTTMLCandidate(result, languageCode, languageMatchOptions) {
    if (!result?.ok) return false;
    return Object.values(result.value.entries).some(data => {
      const sessionId = data?.requestInfo?.sessionIdAtRequest || data?.requestInfo?.playbackSnapshot?.sessionId;
      return (!sessionId || (typeof sessionId === 'string' && sessionId.startsWith('watch-'))) &&
        this.matchesLanguageForAcquisition(data?.language, languageCode, languageMatchOptions);
    });
  }

  /**
   * 目標語言在 raw pool 只有「明確屬於其他 viewable」的 entry 時，DOM recovery 不可能
   * 命中目前集，直接走切軌可省下固定 3 秒採樣。
   */
  hasForeignOnlyRawTTMLCandidate(result, languageCode, viewableId) {
    if (!result?.ok || !viewableId) return false;
    let matched = 0;
    let belongsToCurrent = false;
    for (const [cacheKey, data] of Object.entries(result.value.entries)) {
      const sessionId = data?.requestInfo?.sessionIdAtRequest || data?.requestInfo?.playbackSnapshot?.sessionId;
      if (sessionId && !(typeof sessionId === 'string' && sessionId.startsWith('watch-'))) continue;
      if (!this.matchesLanguageForAcquisition(data?.language, languageCode)) continue;
      matched += 1;
      const attribution = this.getRequestAttribution(data?.requestInfo);
      const parsedKey = this.parseCacheKey(cacheKey);
      const candidateViewableId = attribution?.viewableId ??
        (data.requestInfo?.prefetchPending ? data.requestInfo.prefetchTargetViewableId : parsedKey?.videoId);
      if (!candidateViewableId || candidateViewableId === String(viewableId)) {
        belongsToCurrent = true;
        break;
      }
    }
    return matched > 0 && !belongsToCurrent;
  }

  findAlternateLanguage(targetLanguage, availableLanguages, preferredLanguage = null) {
    const candidates = (availableLanguages || [])
      .filter(language => language?.code && !language.isNoneTrack && !this.matchesLanguageForAcquisition(language.code, targetLanguage));

    if (preferredLanguage) {
      const preferred = candidates.find(language => this.matchesLanguageForAcquisition(language.code, preferredLanguage));
      if (preferred) {
        return preferred;
      }
    }

    return candidates[0] || null;
  }

  resolveLanguageRole(languageCode, requestedRole = 'auto') {
    if (requestedRole === 'primary' || requestedRole === 'secondary') {
      return requestedRole;
    }

    if (this.matchesLanguageForAcquisition(languageCode, this.primaryLanguage)) {
      return 'primary';
    }

    if (this.matchesLanguageForAcquisition(languageCode, this.effectiveSecondaryLanguage)) {
      return 'secondary';
    }

    return 'primary';
  }

  async switchNetflixLanguage(languageCode, reason, nativeWork = null, primaryInterception = null) {
    if (!nativeWork) return this.runNativeTrackWork('primary', work =>
      this.switchNetflixLanguage(languageCode, reason, work, primaryInterception), false);
    this.recordDebugEvent('LANGUAGE_ACQUISITION_SWITCH_LANGUAGE', {
      languageCode,
      reason
    });

    const switchResult = await this.switchOwnedNetflixTrack(nativeWork, 'switch-language', { languageCode });

    if (!switchResult?.ok) {
      throw new Error(this.getPlaybackFailureCode(switchResult, `switch-language-failed-${languageCode}`));
    }

    if (!primaryInterception) {
      // 刷新時暫切離目標軌，仍須留時間讓 Netflix 套用切換。
      await this.sleep(600);
    } else if (!this.isPrimarySubtitleSlotReady(languageCode)) {
      const settle = this.sleep(600);
      await Promise.race([settle, primaryInterception]);
      // 攔截事件本身不代表 TTML 已通過解析並進入目前的主要字幕槽。
      if (this.isNativeWorkCurrent(nativeWork) && !this.isPrimarySubtitleSlotReady(languageCode)) await settle;
    }
    return switchResult;
  }

  async switchLanguageAndWait(languageCode, role, options = {}) {
    if (role === 'secondary') {
      const result = await this.ensureSecondaryTrackAvailable(options);
      return { ...result, ready: result.success };
    }
    if (!options.nativeWork) return this.runNativeTrackWork('primary', nativeWork =>
      this.switchLanguageAndWait(languageCode, role, { ...options, nativeWork }));
    const isCurrent = () => this.isNativeWorkCurrent(options.nativeWork);
    if (!isCurrent()) return { ready: false, reason: 'stale-native-work' };
    const timeoutMs = options.timeoutMs || 10000;
    const reason = options.reason || 'switch-language';

    const waitPromise = this.waitForInterception(languageCode, timeoutMs, null, role);
    try {
      await this.switchNetflixLanguage(languageCode, reason, options.nativeWork, waitPromise);
    } catch (error) {
      this.clearAcquisitionWaiters('switch-language-failed', role);
      if (!isCurrent()) return { ready: false, reason: 'stale-native-work' };
      this.recordDebugEvent('LANGUAGE_ACQUISITION_SWITCH_FAILED', {
        role,
        languageCode,
        reason,
        error: error.message
      });
      const failureReason = error.message === 'timed-text-track-list-not-ready' ? error.message : 'switch-track-timeout';
      this.lastSubtitleMissingReasons[role] = failureReason;
      return {
        ready: false,
        reason: failureReason,
        error: error.message
      };
    }

    const interception = await waitPromise;
    if (!isCurrent()) return { ready: false, reason: 'stale-native-work' };
    await this.tryLoadLanguageFromCaches(languageCode, role, `after-${reason}`, isCurrent);
    if (!isCurrent()) return { ready: false, reason: 'stale-native-work' };

    const ready = this.isLanguageSlotReady(languageCode, role);
    this.recordDebugEvent('LANGUAGE_ACQUISITION_SWITCH_RESULT', {
      role,
      languageCode,
      reason,
      ready,
      interception
    });

    if (!ready && interception?.reason === 'timeout') {
      this.lastSubtitleMissingReasons[role] = 'switch-track-timeout';
    }

    return {
      ready,
      reason: ready ? null : (interception?.reason === 'timeout' ? 'switch-track-timeout' : (interception?.reason || 'not-ready')),
      interception
    };
  }

  async refreshLanguageTrack(languageCode, role, currentLanguage, options = {}) {
    if (role === 'secondary') {
      const result = await this.ensureSecondaryTrackAvailable(options);
      return { ...result, ready: result.success };
    }
    if (!options.nativeWork) return this.runNativeTrackWork('primary', nativeWork =>
      this.refreshLanguageTrack(languageCode, role, currentLanguage, { ...options, nativeWork }));
    const availableLanguages = await this.getAvailableNetflixLanguages();
    if (!this.isNativeWorkCurrent(options.nativeWork)) return { ready: false, reason: 'stale-native-work' };
    const alternateLanguage = this.findAlternateLanguage(
      languageCode,
      availableLanguages,
      options.defaultLanguage
    );

    this.recordDebugEvent('LANGUAGE_ACQUISITION_REFRESH_STARTED', {
      role,
      languageCode,
      currentLanguage,
      alternateLanguage,
      availableLanguageCodes: availableLanguages.map(language => language.code)
    });

    if (alternateLanguage?.code) {
      try {
        await this.switchNetflixLanguage(alternateLanguage.code, 'refresh-away-from-target-language', options.nativeWork);
      } catch (error) {
        this.recordDebugEvent('LANGUAGE_ACQUISITION_REFRESH_AWAY_FAILED', {
          role,
          languageCode,
          alternateLanguage,
          error: error.message
        });
      }
    }

    return await this.switchLanguageAndWait(languageCode, role, {
      ...options,
      reason: alternateLanguage?.code ? 'refresh-back-to-target-language' : 'refresh-target-language-no-alternate',
      timeoutMs: 10000
    });
  }

  async diagnoseLanguageAvailability(languageCode, role = null) {
    if (role === 'secondary') languageCode = this.effectiveSecondaryLanguage;
    const context = this.getCurrentPlaybackContext();
    const matchingParsedEntries = Array.from(this.interceptedSubtitles.entries())
      .filter(([, data]) => this.matchesLanguageForAcquisition(data?.language, languageCode));

    let rawEntries = [];
    let rawError = null;
    const rawPoolResult = await this.getTtmlAcquisitionIngress().readRawPool();
    if (rawPoolResult?.ok) {
      rawEntries = Object.entries(rawPoolResult.value.entries)
        .filter(([cacheKey, data]) => {
          const parsedKey = this.parseCacheKey(cacheKey);
          return this.matchesLanguageForAcquisition(data?.language || parsedKey?.language, languageCode);
        })
        .map(([cacheKey, data]) => ({
          cacheKey,
          language: data?.language || null,
          gate: this.evaluateSubtitleGate(cacheKey, data?.requestInfo)
        }));
    } else {
      rawError = this.getPlaybackFailureCode(rawPoolResult, 'ttml-raw-pool-unavailable');
    }

    let recentNonTTMLCandidateCount = 0;
    const diagnosticResult = await this.getTtmlAcquisitionIngress().readDiagnosticSummary();
    if (diagnosticResult?.ok) {
      recentNonTTMLCandidateCount = diagnosticResult.value.recentNonTtmlCandidateCount;
    }

    const gateReasonCounts = rawEntries.reduce((counts, entry) => {
      const reason = entry.gate?.reason || 'unknown';
      counts[reason] = (counts[reason] || 0) + 1;
      return counts;
    }, {});

    let reason = 'no-watch-session-ttml';
    if (context.state === 'transitioning') {
      reason = 'playback-context-transitioning';
    } else if (role && this.lastSubtitleMissingReasons[role] === 'parse-error') {
      reason = 'parse-error';
    } else if (matchingParsedEntries.some(([, data]) => Array.isArray(data?.subtitles) && data.subtitles.length === 0)) {
      reason = 'parse-empty';
    } else if (rawEntries.length === 0 && recentNonTTMLCandidateCount > 0) {
      reason = 'response-not-ttml';
    } else if (rawEntries.length > 0 && rawEntries.every(entry => entry.gate?.reason === 'request-session-not-watch')) {
      reason = 'only-billboard-ttml';
    } else if (rawEntries.length > 0 && rawEntries.some(entry => entry.gate?.accepted)) {
      reason = 'parse-empty';
    }

    return {
      reason,
      context,
      rawEntryCount: rawEntries.length,
      parsedEntryCount: matchingParsedEntries.length,
      gateReasonCounts,
      recentNonTTMLCandidateCount,
      rawError,
      rawEntries: rawEntries.slice(0, 10)
    };
  }

  /**
   * 等待攔截事件
   */
  async waitForInterception(languageCode, timeoutMs = 3000, trackId = null, role = null) {
    return new Promise((resolve) => {
      const waiterId = this.nextAcquisitionWaiterId++;
      const timeout = setTimeout(() => {
        this.acquisitionWaiters.delete(waiterId);
        this.log(`等待 ${languageCode} 攔截事件超時`);
        resolve({
          matched: false,
          reason: 'timeout'
        });
      }, timeoutMs);

      this.acquisitionWaiters.set(waiterId, {
        languageCode,
        role,
        trackId,
        timeout,
        resolve,
        createdAt: Date.now()
      });
    });
  }

  resolveAcquisitionWaiters(event) {
    if (!this.acquisitionWaiters.size) {
      return;
    }

    const gate = this.evaluateSubtitleGate(event.cacheKey, event.requestInfo);
    for (const [waiterId, waiter] of this.acquisitionWaiters.entries()) {
      if (!this.matchesLanguageForAcquisition(event.language, waiter.languageCode)) {
        continue;
      }
      const track = event.requestInfo?.attributedTrack ?? event.requestInfo?.currentTrackAtRequest;
      if (waiter.trackId != null && track?.trackId !== waiter.trackId) continue;

      if (!gate.accepted) {
        this.log(`忽略不符合目前 PlaybackContext 的 ${waiter.languageCode} 攔截事件:`, gate);
        continue;
      }

      clearTimeout(waiter.timeout);
      this.acquisitionWaiters.delete(waiterId);
      this.log(`收到 ${waiter.languageCode} 攔截事件 (TTML lang: ${event.language})`);
      waiter.resolve({
        matched: true,
        cacheKey: event.cacheKey,
        language: event.language,
        gate
      });
    }
  }

  clearAcquisitionWaiters(reason = 'cleared', role = null) {
    for (const [id, waiter] of this.acquisitionWaiters.entries()) {
      if (role && waiter.role !== role) continue;
      clearTimeout(waiter.timeout);
      waiter.resolve({
        matched: false,
        reason
      });
      this.acquisitionWaiters.delete(id);
    }
  }

  /**
   * 恢復預設語言
   */
  async restoreDefaultLanguage(defaultLanguage) {
    // 無持有原切軌工作便無權盲切語言；取得入口已在自己的 finally 精確還原。
    this.recordDebugEvent('DEFAULT_LANGUAGE_RESTORE_SKIPPED_NO_OWNER', { defaultLanguage });
  }

  // 為特定語言載入字幕（使用事件通知的攔截邏輯）
  async loadSubtitleForLanguage(languageCode, type) {
    const role = this.resolveLanguageRole(languageCode, type);
    if (role === 'secondary') languageCode = this.effectiveSecondaryLanguage;
    if (!normalizeSubtitleLanguage(languageCode)) return;
    this.log(`載入 ${role} 語言字幕: ${languageCode}`);
    const result = await this.switchLanguageAndWait(languageCode, role, {
      reason: 'legacy-load-subtitle-for-language',
      timeoutMs: 10000
    });

    if (!result.ready) {
      this.lastSubtitleMissingReasons[role] = result.reason || 'switch-track-timeout';
      this.dispatchSubtitleReadinessChanged('language-cache-missing-after-switch', {
        slot: role,
        languageCode,
        failureReason: this.lastSubtitleMissingReasons[role]
      });
    }
  }

  // 開始渲染循環（保留原有邏輯）
  startRenderLoop() {
    if (this.renderInterval) {
      clearInterval(this.renderInterval);
    }
    
    this.log('開始字幕渲染循環');
    
    this.renderInterval = setInterval(() => {
      if (!this.isActive) return;
      
      try {
        this.updateSubtitleDisplay();
      } catch (error) {
        console.error('字幕渲染循環出錯:', error);
      }
    }, 100); // 每100ms更新一次
  }

  // 停止渲染循環
  stopRenderLoop() {
    if (this.renderInterval) {
      clearInterval(this.renderInterval);
      this.renderInterval = null;
      this.log('字幕渲染循環已停止');
    }
  }

  getNativeFallbackNode() {
    const [node, otherNode] = document.querySelectorAll(NATIVE_SUBTITLE_TEXT_SELECTOR);
    // 多區域字幕保留 Netflix 排版，不能只複製第一個區域後隱藏整組。
    if (!node || otherNode || node.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) return null;
    return node;
  }

  updateNativeFallbackCue(context, currentTime) {
    const node = this.getNativeFallbackNode();
    const rawText = node?.textContent?.trim();
    if (!rawText || context.state !== 'ready' || window.location.pathname !== `/watch/${context.videoId}` ||
        document.querySelector('video')?.seeking) return false;

    const previous = this.nativeFallbackCue;
    if (previous && this.isNativeFallbackCueCurrent(previous, context, node)) {
      previous.observedTrack = context.currentTrack;
      this.emitNativeFallbackCue(previous, currentTime);
      return true;
    }

    const language = this.primaryLanguage;
    const cue = {
      node, rawText, generation: this._renderGeneration, language,
      text: node.innerText?.trim() || rawText,
      videoId: context.videoId, epoch: context.epoch, sessionId: context.sessionId,
      observedTrack: context.currentTrack,
      position: this.calculateNativeFallbackPosition(node),
      isCurrent: () => this.isNativeFallbackCueCurrent(cue),
      verifiedTrack: null
    };
    this.nativeFallbackCue = cue;
    this.emitNativeFallbackCue(cue, currentTime);

    // 每個新原生 cue 讀一次即時軌道；不能把上次 PlaybackContext poll 的軌道當成當下語言。
    void this.performPlayback('current-language', {}).then(result => {
      const track = result?.ok ? result.value.language : null;
      if (this.nativeFallbackCue !== cue || !cue.isCurrent() || this.isPrimarySubtitleSlotReady(language) ||
          track?.isNoneTrack || track?.isForcedNarrative ||
          !this.matchesLanguageForAcquisition(track?.code, language)) return;

      cue.verifiedTrack = track;
      this.emitNativeFallbackCue(cue, this.currentTimestamp);
    }).catch(error => {
      this.log('原生字幕單句確認失敗:', error);
    });
    return true;
  }

  isNativeFallbackCueCurrent(cue, context = this.getCurrentPlaybackContext(), node = this.getNativeFallbackNode()) {
    const { rawText, videoId, sessionId, epoch, observedTrack, verifiedTrack, generation, language } = cue;
    const track = context.currentTrack;
    const sameObservedTrack = track?.trackId === observedTrack?.trackId && track?.code === observedTrack?.code;
    // poll 追上已確認的即時選軌時，可以沿用顯示；其他選軌變更須重新確認。
    const alignedWithVerifiedTrack = track?.code === verifiedTrack?.code && this.sameNetflixTrack(track, verifiedTrack);
    // Netflix 會在同一句內重建節點；單句只顯示原生文字，相同文字可沿用顯示。
    return this.isActive && this._renderGeneration === generation && this.primaryLanguage === language &&
      context.state === 'ready' && context.videoId === videoId && context.sessionId === sessionId &&
      context.epoch === epoch && (sameObservedTrack || alignedWithVerifiedTrack) &&
      window.location.pathname === `/watch/${videoId}` && !document.querySelector('video')?.seeking &&
      node?.textContent?.trim() === rawText;
  }

  emitNativeFallbackCue(cue, timestamp) {
    dispatchInternalEvent({
      type: 'PRIMARY_NATIVE_CUE',
      cue,
      timestamp,
      dualSubtitleEnabled: this.dualSubtitleEnabled
    });
  }

  // 更新字幕顯示（保留原有邏輯，但移除 UI 操作）
  updateSubtitleDisplay() {
    try {
      if (!this.ensureActiveSubtitleSlotsCurrent()) {
        return;
      }

      // 獲取當前播放時間
      const currentTime = getCurrentTimestamp();
      if (currentTime === null || currentTime === undefined) {
        return;
      }
      
      this.currentTimestamp = currentTime;

      const readiness = this.getSubtitleReadinessSnapshot();
      if (this.isActive && !readiness.primary.ready && this.updateNativeFallbackCue(readiness.context, currentTime)) {
        // 不從未確認的 TTML 取文字、時間軸或第二行。留待原有 discovery 確認後再交給整軌。
        this.lastRenderedSubtitle = null;
        return;
      }
      this.nativeFallbackCue = null;
      
      // 查找當前時間的字幕
      let primarySubtitle = null;
      let secondarySubtitle = null;
      
      // 使用時間索引查找字幕（優先），降級到線性查找
      try {
        primarySubtitle = this.primaryTimeIndex ? 
          findSubtitleByTimeIndex(this.primaryTimeIndex, currentTime) :
          findSubtitleByTime(this.primarySubtitles, currentTime);
      } catch (error) {
        this.log('主要字幕時間索引查找失敗，使用線性查找:', error);
        primarySubtitle = findSubtitleByTime(this.primarySubtitles, currentTime);
      }
      
      try {
        secondarySubtitle = this.secondaryTimeIndex ? 
          findSubtitleByTimeIndex(this.secondaryTimeIndex, currentTime) :
          findSubtitleByTime(this.secondarySubtitles, currentTime);
      } catch (error) {
        this.log('次要字幕時間索引查找失敗，使用線性查找:', error);
        secondarySubtitle = findSubtitleByTime(this.secondarySubtitles, currentTime);
      }
      
      // 主要字幕接手前保留原生備援；接手後兩條軌各自遵守自己的 cue 結束時間。
      if (!this.dualSubtitleEnabled || this.isSecondarySuppressed() ||
          (!primarySubtitle?.text && !readiness.renderReadiness.canHideNativeSubtitles)) {
        secondarySubtitle = null;
      }
      const dualSubtitleData = {
        primaryText: primarySubtitle?.text || '',
        secondaryText: secondarySubtitle?.text || '',
        primaryLanguage: this.primaryLanguage,
        secondaryLanguage: this.effectiveSecondaryLanguage,
        timestamp: primarySubtitle?.startTime ?? currentTime,
        primarySubtitle: primarySubtitle,
        secondarySubtitle,
        isDualModeEnabled: this.dualSubtitleEnabled,
        renderReadiness: readiness.renderReadiness
      };
      
      // 檢查是否需要更新（避免重複渲染）
      if (this.shouldUpdateSubtitle(dualSubtitleData)) {
        this.lastRenderedSubtitle = dualSubtitleData;
        
        // 通過回調發送字幕數據（不再直接操作UI）
        if (this.callback) {
          const subtitleData = this.convertToStandardFormat(dualSubtitleData);
          this.recordDebugEvent('UI_RENDER', {
            primaryTextLength: subtitleData.dualSubtitle?.primaryText?.length || 0,
            secondaryTextLength: subtitleData.dualSubtitle?.secondaryText?.length || 0,
            subtitleTimestamp: subtitleData.timestamp,
            isEmpty: subtitleData.isEmpty
          });
          this.callback(subtitleData);
        }
      }
      
    } catch (error) {
      console.error('更新字幕顯示時出錯:', error);
    }
  }

  // 檢查是否需要更新字幕
  shouldUpdateSubtitle(newData) {
    if (!this.lastRenderedSubtitle) {
      return true; // 首次渲染
    }
    
    return (
      this.lastRenderedSubtitle.primaryText !== newData.primaryText ||
      this.lastRenderedSubtitle.secondaryText !== newData.secondaryText
    );
  }

  // 轉換為標準字幕數據格式
  convertToStandardFormat(dualSubtitleData) {
    let position = null;
    let region = null;
    
    // 優先使用 netflix-player-adapter 進行精確的位置計算
    if (dualSubtitleData.primarySubtitle?.region) {
      try {
        const playerAdapter = getPlayerAdapter();
        region = dualSubtitleData.primarySubtitle.region;
        position = playerAdapter.calculatePosition(region);
        
        if (position) {
          this.log(`使用 PlayerAdapter 計算位置: region=${region}`, position);
        }
      } catch (error) {
        console.warn('使用 PlayerAdapter 計算位置失敗:', error);
      }
    }
    
    // 回退到現有的簡化位置計算
    if (!position) {
      position = this.calculatePosition();
      this.log('使用回退位置計算方法');
    }
    
    return {
      text: dualSubtitleData.primaryText,
      htmlContent: dualSubtitleData.primaryText,
      position: position,
      region: region, // 保留 region 資訊供調試和後續使用
      timestamp: dualSubtitleData.timestamp,
      renderGeneration: this._renderGeneration,
      mode: 'intercept',
      dualSubtitle: dualSubtitleData, // 保留完整的雙語字幕信息
      renderReadiness: dualSubtitleData.renderReadiness || this.getSubtitleReadinessSnapshot().renderReadiness,
      isDualSubtitle: true,
      isEmpty: !dualSubtitleData.primaryText && !dualSubtitleData.secondaryText
    };
  }

  calculateNativeFallbackPosition(node) {
    const rect = node.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return this.calculatePosition();

    // 原生字幕可以出現在畫面頂端。沿用當句位置，並留出較大字型所需的橫向空間。
    const center = rect.left + rect.width / 2;
    const viewportWidth = window.innerWidth || rect.right;
    const width = Math.max(rect.width, 2 * Math.min(center, viewportWidth - center));
    return { top: rect.top, left: center - width / 2, width, height: rect.height, displayAlign: 'before' };
  }

  // 計算字幕位置（簡化版本）
  calculatePosition() {
    // 返回 Netflix 原生字幕的大致位置
    const videoPlayer = document.querySelector('.VideoContainer');
    if (videoPlayer) {
      const rect = videoPlayer.getBoundingClientRect();
      return {
        top: rect.bottom - 120, // 距離底部120px
        left: rect.left + rect.width / 2, // 水平居中
        width: rect.width * 0.8, // 80% 寬度
        height: 60 // 固定高度
      };
    }
    
    return { top: 0, left: 0, width: 0, height: 0 };
  }

  // 設置語言配置
  async updatePrimaryLanguage(languageCode) {
    if (languageCode !== this.primaryLanguage) {
      this.primarySubtitles = [];
      this.primaryTimeIndex = null;
      this.primarySubtitleMeta = null;
    }
    this.primaryLanguage = languageCode;
    await this.loadLanguageDataFromCache(languageCode, 'primary');
    this.reevaluateSecondarySuppression();
    // 只更新主要字幕；次要來源已取得的 parsed cache 足以重評估顯示。
    if (this.isActive && !this.isLanguageSlotReady(languageCode, 'primary')) {
      this._primaryOnlyReload = true;
      try {
        await this.loadInterceptedSubtitles({ primaryOnly: true });
      } finally {
        this._primaryOnlyReload = false;
      }
    }
    this.dispatchSubtitleReadinessChanged('primary-language-changed');
    this.updateSubtitleDisplay();
  }

  async setLanguages(primaryLanguage, secondaryLanguage) {
    this.log(`設置語言配置: 主要=${primaryLanguage}, 次要=${secondaryLanguage}`);
    const primaryOnly = primaryLanguage !== this.primaryLanguage && secondaryLanguage === this.configuredSecondaryLanguage;

    try {
      await this.configBridge.setSubtitleLanguages(primaryLanguage, secondaryLanguage);

      // 本地設置會通過訂閱機制自動更新
      // 但為了避免訂閱回調觸發 loadInterceptedSubtitles 之前就返回，也手動更新
      if (primaryOnly) {
        await this.updatePrimaryLanguage(primaryLanguage);
        return;
      }
      this.primaryLanguage = primaryLanguage;
      this.applyConfiguredSecondaryLanguage(secondaryLanguage);

      // 如果已經初始化，重新載入字幕
      if (this.isInitialized && this.isActive) {
        this.loadInterceptedSubtitles();
      }
    } catch (error) {
      console.error('設置語言配置失敗:', error);
      throw error;
    }
  }

  // 設置雙語字幕開關
  applyDualSubtitleEnabled(enabled) {
    if (this.dualSubtitleEnabled === enabled) return;
    this.dualSubtitleEnabled = enabled;
    if (!enabled) {
      this._resolutionGeneration += 1;
      this.clearAcquisitionWaiters('dual-subtitle-disabled', 'secondary');
      this._secondaryAcquisitionInFlight = null;
      if (this._originalLanguageResolution?.pending) this._originalLanguageResolution = null;
      if (this._autoSecondaryRetry?.promise) this._autoSecondaryRetry = null;
    }
  }

  async setDualSubtitleEnabled(enabled) {
    this.log(`設置雙語字幕開關: ${enabled}`);

    try {
      await this.configBridge.setDualSubtitleEnabled(enabled);

      // 本地設置會通過訂閱機制自動更新
      // 但為了避免訂閱回調觸發 loadInterceptedSubtitles 之前就返回，也手動更新
      this.applyDualSubtitleEnabled(enabled);

      // 如果已經初始化，重新載入字幕
      if (this.isInitialized && this.isActive) {
        this.loadInterceptedSubtitles();
      }
    } catch (error) {
      console.error('設置雙語字幕開關失敗:', error);
      throw error;
    }
  }

  // 獲取攔截狀態
  getStatus() {
    const subtitleReadiness = this.getSubtitleReadinessSnapshot();

    return {
      isActive: this.isActive,
      isInitialized: this.isInitialized,
      dualSubtitleEnabled: this.dualSubtitleEnabled,
      primaryLanguage: this.primaryLanguage,
      secondaryLanguage: this.effectiveSecondaryLanguage,
      currentTimestamp: this.currentTimestamp,
      configuredSecondaryLanguage: this.configuredSecondaryLanguage,
      effectiveSecondaryLanguage: this.effectiveSecondaryLanguage,
      selectedSecondaryTrack: this.selectedSecondaryTrack,
      secondaryResolution: { ...this.secondaryResolution },
      primarySubtitleCount: this.primarySubtitles.length,
      secondarySubtitleCount: this.secondarySubtitles.length,
      currentVideoId: getVideoId(),
      playbackContext: this.getCurrentPlaybackContext(),
      interceptedSubtitleCacheKeys: Array.from(this.interceptedSubtitles.keys()),
      lastProcessedTTMLEvidence: this.lastProcessedTTMLEvidence,
      primaryMissingReason: subtitleReadiness.primary.missingReason,
      secondaryMissingReason: subtitleReadiness.secondary.missingReason,
      subtitleReadiness,
      lastAcquisitionResults: this.lastAcquisitionResults,
      pendingAcquisitionWaiters: this.acquisitionWaiters.size,
      transitionMetrics: this.getTransitionMetrics(),
      nativeSubtitleVisibility: subtitleReadiness.nativeSubtitle,
      // DOM overlap matcher 除錯資訊（僅在有 active matcher 時提供）
      domOverlapMatcher: this.domOverlapMatcher?.getDebugInfo() || null,
      // primary discovery 狀態
      primaryDiscovery: {
        state: this.primaryDiscovery.state,
        startedAt: this.primaryDiscovery.startedAt,
        sampleCount: this.primaryDiscovery.sampleCount,
        matchAttemptCount: this.primaryDiscovery.matchAttemptCount,
        lastSample: this.primaryDiscovery.lastSample,
        selectedCacheKey: this.primaryDiscovery.selectedCacheKey,
        selectedScore: this.primaryDiscovery.selectedScore,
        lastFailureReason: this.primaryDiscovery.lastFailureReason
      },
      // secondary DOM recovery 狀態
      secondaryRecovery: {
        lastResult: this._secondaryRecoveryLastResult,
        inFlight: this._secondaryRecoveryInFlight,
        cooldownEntries: this._secondaryRecoveryCooldown?.size || 0
      },
      rawTTMLMetadata: Array.from(this.interceptedSubtitles.entries()).map(([cacheKey, data]) => {
        const requestInfo = data?.requestInfo || {};
        return {
          cacheKey,
          language: data?.language || null,
          rawMetadata: data?.rawMetadata || data?.metadata || requestInfo?.rawTtmlMetadata || null,
          gate: data?.gate || null,
          subtitleCount: Array.isArray(data?.subtitles) ? data.subtitles.length : 0,
          playbackContext: data?.playbackContext || null,
          // attribution 診斷欄位
          attributionReason: requestInfo.attributionReason || null,
          attributedVideoId: requestInfo.attributedVideoId || null,
          attributedViewableId: requestInfo.attributedViewableId || null,
          attributionSource: requestInfo.attributionSource || null,
          overlapScore: requestInfo.overlapScore || null
        };
      }),
      recentEvents: this.debugEvents.slice(-20),
      hasTimeIndex: {
        primary: !!this.primaryTimeIndex,
        secondary: !!this.secondaryTimeIndex
      },
      subtitleMeta: {
        primary: this.primarySubtitleMeta,
        secondary: this.secondarySubtitleMeta
      },
      lastSubtitle: this.lastRenderedSubtitle ? {
        primaryText: this.lastRenderedSubtitle.primaryText.substring(0, 50) + '...',
        secondaryText: this.lastRenderedSubtitle.secondaryText.substring(0, 50) + '...',
        timestamp: this.lastRenderedSubtitle.timestamp
      } : null
    };
  }

  getNativeSubtitleVisibilitySnapshot() {
    const hideStyle = document.getElementById('subpal-hide-native-subtitles');
    return {
      hidden: !!hideStyle,
      nativeSubtitleHidden: !!hideStyle,
      nativeHideReason: hideStyle ?
        'subpal-hide-native-subtitles-style-present-existing-behavior' :
        'native-hide-style-not-present'
    };
  }

  getSubtitleReadinessSnapshot() {
    const context = this.getCurrentPlaybackContext();
    const nativeSubtitle = this.getNativeSubtitleVisibilitySnapshot();
    const playbackContextReady = context.state === 'ready' && !!context.videoId && context.videoId !== 'unknown';
    const primaryMetaCurrent = this.isSubtitleSlotMetaCurrent(this.primarySubtitleMeta, context);
    const secondaryMetaCurrent = this.secondarySubtitleMeta ? this.isSubtitleSlotMetaCurrent(this.secondarySubtitleMeta) : false;
    const primaryReady = this.isPrimarySubtitleSlotReady(this.primaryLanguage, context);
    const secondaryReady = !this.isSecondarySuppressed() && this.secondarySubtitles.length > 0 && secondaryMetaCurrent &&
      this.matchesSelectedSecondaryTrack(this.parseCacheKey(this.secondarySubtitleMeta?.cacheKey || '')?.language, this.secondarySubtitleMeta);
    // 使用 sticky flag：一旦 SubPal 成功顯示過字幕就保持 true，避免 cue 間隙時原生字幕閃爍
    const canHideNativeSubtitles = this.isActive && playbackContextReady && primaryReady && this._hasSubpalEverShownSubtitle;
    let nativeHideReason = 'intercept-primary-ready';
    if (!canHideNativeSubtitles) {
      if (!this.isActive) {
        nativeHideReason = 'intercept-mode-inactive';
      } else if (!playbackContextReady) {
        nativeHideReason = 'playback-context-not-ready';
      } else if (!this._hasSubpalEverShownSubtitle) {
        nativeHideReason = 'subpal-has-never-shown-subtitle';
      } else {
        nativeHideReason = this.computeSubtitleMissingReason('primary', this.primaryLanguage, context);
      }
    }

    return {
      primary: {
        language: this.primaryLanguage,
        ready: primaryReady,
        count: this.primarySubtitles.length,
        cacheKey: this.primarySubtitleMeta?.cacheKey || null,
        trackId: this.primarySubtitleMeta?.trackId ?? null,
        metaCurrent: primaryMetaCurrent,
        missingReason: primaryReady ? null : this.computeSubtitleMissingReason('primary', this.primaryLanguage, context)
      },
      secondary: {
        language: this.effectiveSecondaryLanguage,
        configuredLanguage: this.configuredSecondaryLanguage,
        dualEnabled: this.dualSubtitleEnabled,
        resolution: { ...this.secondaryResolution },
        originalLanguages: this._originalLanguageResolution?.result?.languages || [],
        ready: secondaryReady,
        count: this.secondarySubtitles.length,
        cacheKey: this.secondarySubtitleMeta?.cacheKey || null,
        metaCurrent: secondaryMetaCurrent,
        trackId: this.secondarySubtitleMeta?.trackId ?? null,
        selectedTrack: this.selectedSecondaryTrack,
        missingReason: secondaryReady ? null : this.computeSubtitleMissingReason('secondary', this.effectiveSecondaryLanguage, context)
      },
      renderReadiness: {
        interceptModeActive: this.isActive,
        playbackContextReady,
        primarySubtitleSlotReady: primaryReady,
        primarySubtitleMetaCurrent: primaryMetaCurrent,
        primarySubtitleCount: this.primarySubtitles.length,
        canHideNativeSubtitles,
        nativeHideReason
      },
      canHideNativeSubtitles,
      nativeSubtitleHidden: nativeSubtitle.hidden,
      nativeHideReason,
      nativeSubtitle,
      context
    };
  }

  dispatchSubtitleReadinessChanged(reason, extra = {}) {
    void this.publishSecondaryRuntimeStatus();
    const readiness = this.getSubtitleReadinessSnapshot();
    this.recordDebugEvent('SUBTITLE_READINESS_CHANGED', {
      reason,
      renderReadiness: readiness.renderReadiness,
      primary: readiness.primary,
      secondary: readiness.secondary
    });

    dispatchInternalEvent({
      type: 'SUBTITLE_READINESS_CHANGED',
      source: 'subtitle-interceptor',
      renderGeneration: this._renderGeneration,
      reason,
      readiness,
      ...extra,
      timestamp: Date.now()
    });
  }

  computeSubtitleMissingReason(slot, languageCode, context = this.getCurrentPlaybackContext()) {
    if (slot === 'secondary' && this.isSecondarySuppressed()) return 'same-primary-track';
    if (slot === 'secondary') languageCode = this.effectiveSecondaryLanguage;
    if (!languageCode) {
      return slot === 'secondary' && this.configuredSecondaryLanguage === 'auto' ?
        this.secondaryResolution.reason : 'missing-target-language';
    }

    if (!context.videoId || context.videoId === 'unknown') {
      return 'missing-current-video-id';
    }

    if (context.state === 'transitioning') {
      return 'playback-context-transitioning';
    }

    const matchingEntries = Array.from(this.interceptedSubtitles.entries())
      .filter(([, data]) => this.matchesLanguageForAcquisition(data?.language, languageCode));

    if (matchingEntries.length === 0) {
      return this.lastSubtitleMissingReasons[slot] || 'no-parsed-language-cache';
    }

    const gateResults = matchingEntries.map(([cacheKey, data]) => {
      const gate = this.evaluateSubtitleGate(cacheKey, data?.requestInfo);
      const epochMatches = data?.playbackContext?.epoch === undefined ||
        context.epoch === null ||
        data.playbackContext.epoch === context.epoch;
      return {
        cacheKey,
        gate,
        epochMatches,
        subtitleCount: Array.isArray(data?.subtitles) ? data.subtitles.length : 0
      };
    });

    const currentEntries = gateResults.filter(result => result.gate.accepted && result.epochMatches);
    if (currentEntries.length === 0) {
      const rejected = gateResults.find(result => !result.gate.accepted);
      if (rejected?.gate?.reason) {
        return `parsed-language-cache-gate-${rejected.gate.reason}`;
      }

      if (gateResults.some(result => !result.epochMatches)) {
        return 'parsed-language-cache-epoch-mismatch';
      }

      return 'parsed-language-cache-not-current';
    }

    if (!currentEntries.some(result => result.subtitleCount > 0)) {
      return 'parse-empty';
    }

    return 'slot-not-assigned';
  }

  // 清理資源
  cleanup() {
    this.log('清理字幕攔截器資源...');
    
    this.abortPrimaryDiscovery('interceptor-cleanup');
    this.domOverlapMatcher?.stopWatching();
    this.stop();
    this.callback = null;
    this.isInitialized = false;
    
    // 清理字幕數據
    this.primarySubtitles = [];
    this.secondarySubtitles = [];
    this.primaryTimeIndex = null;
    this.secondaryTimeIndex = null;
    this.primarySubtitleMeta = null;
    this.secondarySubtitleMeta = null;
    this.interceptedSubtitles.clear();
    this.clearAcquisitionWaiters('interceptor-cleanup');
    this.lastSubtitleMissingReasons = {
      primary: null,
      secondary: null
    };
    this.lastAcquisitionResults = {
      primary: null,
      secondary: null
    };
    this.pendingLoadInterceptedSubtitles = false;
    this.pendingLoadReason = null;
    this._secondaryAcquisitionInFlight = null;
    this._secondaryRecoveryCooldown?.clear();
    this._secondaryRecoveryInFlight = false;
    this._secondaryRecoveryLastResult = null;
    if (this.contextReloadTimer) {
      clearTimeout(this.contextReloadTimer);
      this.contextReloadTimer = null;
    }
    
    this.log('字幕攔截器資源清理完成');
  }


  /**
   * 語言匹配：支援 base-code fallback
   * 例如 "zh" 可匹配 "zh-Hant"，"zh-Hant" 可匹配 "zh"
   * 解決 Netflix TTML xml:lang 標記不精確的問題（如 "zh" 代替 "zh-Hant"）
   */
  matchesLanguage(langA, langB) {
    if (!langA || !langB) return false;
    // 精確匹配（大小寫不敏感）
    if (langA.toLowerCase() === langB.toLowerCase()) return true;
    // base-code fallback：比較第一段（如 zh-Hant → zh）
    const baseA = langA.split('-')[0].toLowerCase();
    const baseB = langB.split('-')[0].toLowerCase();
    return baseA === baseB;
  }

  normalizeLanguageCode(languageCode) {
    return (languageCode || '').trim().toLowerCase();
  }

  /**
   * acquisition 使用嚴格語言匹配，避免 zh-Hant / zh-Hans / generic zh 互相污染。
   * 若未來需要 generic fallback，必須在呼叫端明確傳入 allowGenericFallback。
   */
  matchesLanguageForAcquisition(actualLanguage, targetLanguage, options = {}) {
    const actual = this.normalizeLanguageCode(actualLanguage);
    const target = this.normalizeLanguageCode(targetLanguage);
    if (!actual || !target) {
      return false;
    }

    if (actual === target) {
      return true;
    }

    if (!options.allowGenericFallback) {
      return false;
    }

    const [actualBase, actualScript] = actual.split('-');
    const [targetBase, targetScript] = target.split('-');
    return actualBase === targetBase && (!actualScript || !targetScript);
  }

  /**
   * 解析緩存鍵，提取語言和 videoID 等信息
   */
  parseCacheKey(cacheKey) {
    try {
      const parts = cacheKey.split('_');
      if (parts.length < 2) {
        this.log(`緩存鍵格式不正確，至少需要 language_videoID: ${cacheKey}`);
        return null;
      }
      
      return {
        language: parts[0],
        videoId: parts[1],
        // 保留其他參數用於完整性檢查
        otherParams: parts.slice(2)
      };
    } catch (error) {
      this.log('解析緩存鍵失敗:', error);
      return null;
    }
  }

  /**
   * 取得目前播放 context。若 manager 尚未 ready，降級使用 video-info 的 videoId。
   */
  getCurrentPlaybackContext() {
    try {
      const context = playbackContextManager.getCurrentContext();
      if (context?.videoId) {
        return context;
      }
    } catch (error) {
      this.log('取得 PlaybackContext 失敗，使用 video-info fallback:', error);
    }

    return {
      epoch: null,
      videoId: getVideoId(),
      sessionId: null,
      currentTrack: null,
      state: 'fallback',
      source: 'video-info-fallback'
    };
  }

  isWatchSession(sessionId) {
    return typeof sessionId === 'string' && sessionId.startsWith('watch-');
  }

  /**
   * 讀取 page script 記錄的 prefetch 歸屬。request-time evidence 仍是原始快照，
   * attribution 只說明這份內容實際屬於哪一個 viewable。
   */
  getRequestAttribution(requestInfo) {
    if (!requestInfo || requestInfo.attributionSource !== 'manifest-prefetch') return null;
    const viewableId = requestInfo.attributedViewableId == null ? null : String(requestInfo.attributedViewableId);
    if (!viewableId) return null;
    return {
      source: requestInfo.attributionSource,
      viewableId,
      evidence: requestInfo.attributionEvidence || null,
      candidateGeneration: requestInfo.attributionCandidateGeneration ?? null
    };
  }

  /**
   * 判斷 requestInfo 是否為有效的 native-dom-match 歸屬。
   * 只有通過此檢查的 entry 才能在 evaluateSubtitleGate 中豁免特定 mismatch 拒絕。
   */
  isNativeDomMatchedRequest(requestInfo, context = this.getCurrentPlaybackContext()) {
    if (!requestInfo) return false;

    // 1. attributionReason 必須為 'native-dom-match'
    if (requestInfo.attributionReason !== 'native-dom-match') return false;

    // 2. attributedVideoId 必須等於目前 context videoId
    if (requestInfo.attributedVideoId !== context.videoId) return false;

    // 3. overlapScore 須達安全最低門檻（與 DOM overlap matcher 短文字 >= 6 chars 的 0.75 門檻一致）
    if (!requestInfo.overlapScore || requestInfo.overlapScore < 0.75) return false;

    // 4. context state 必須為 ready
    if (context.state !== 'ready') return false;

    // 5. request session 若存在，不可為 non-watch（request-session-not-watch 永不免責）
    const sessionId = requestInfo.sessionIdAtRequest ||
      requestInfo.playbackSnapshot?.sessionId || null;
    if (sessionId && !this.isWatchSession(sessionId)) return false;

    return true;
  }

  /**
   * 依 PlaybackContext 與 request-time evidence 判斷字幕是否可進入 content 端處理流程。
   */
  evaluateSubtitleGate(cacheKey, requestInfo = null) {
    const parsedKey = this.parseCacheKey(cacheKey);
    const context = this.getCurrentPlaybackContext();
    const currentVideoId = context.videoId;
    const derived = requestInfo?.derivedSubtitleVideo || null;
    const derivedVideoId = derived?.videoId ? String(derived.videoId) : null;
    const parsedVideoId = parsedKey?.videoId ? String(parsedKey.videoId) : null;
    const snapshotSessionConfidence = requestInfo?.sessionSelectionConfidenceAtRequest ||
      requestInfo?.playbackSnapshot?.sessionSelectionConfidence ||
      null;
    const canUseSnapshotSession = !snapshotSessionConfidence ||
      ['high', 'medium'].includes(snapshotSessionConfidence);
    const requestSessionId = requestInfo?.sessionIdAtRequest ||
      (canUseSnapshotSession ? requestInfo?.playbackSnapshot?.sessionId : null) ||
      null;
    const contextSessionId = context.sessionId || null;
    const requestTrack = requestInfo?.currentTrackAtRequest ||
      requestInfo?.playbackSnapshot?.currentTrack ||
      null;
    const attribution = this.getRequestAttribution(requestInfo);

    const baseResult = {
      accepted: false,
      reason: null,
      cacheKey,
      parsedVideoId,
      currentVideoId,
      contextEpoch: context.epoch,
      contextState: context.state,
      evidenceVideoId: derivedVideoId,
      evidenceConfidence: derived?.confidence || null,
      evidenceReason: derived?.reason || null,
      attribution,
      requestSessionId,
      contextSessionId,
      requestTrack: requestTrack ? {
        code: requestTrack.code || null,
        trackId: requestTrack.trackId || null,
        trackType: requestTrack.trackType || null,
        rawTrackType: requestTrack.rawTrackType || null
      } : null,
      contextTrack: context.currentTrack ? {
        code: context.currentTrack.code || null,
        trackId: context.currentTrack.trackId || null,
        trackType: context.currentTrack.trackType || null,
        rawTrackType: context.currentTrack.rawTrackType || null
      } : null
    };

    if (!parsedKey) {
      return { ...baseResult, reason: 'invalid-cache-key' };
    }

    if (!currentVideoId || currentVideoId === 'unknown') {
      return { ...baseResult, reason: 'missing-current-video-id' };
    }

    if (context.state === 'transitioning') {
      return { ...baseResult, reason: 'playback-context-transitioning' };
    }

    // Netflix 首頁 billboard / preview 也可能請求字幕。即使 manifest videoId 看起來正確，
    // 非 watch session 的 TTML 不能進入目前播放器顯示池，否則會污染同語言 cache。
    if (requestSessionId && !this.isWatchSession(requestSessionId)) {
      return { ...baseResult, reason: 'request-session-not-watch' };
    }

    // prefetch 內容只屬於 manifest 指出的集數；這是不可豁免的硬性檢查，
    // 即使 DOM 文字剛好相符，也不能把下一集內容放進目前 slot。
    const attributionIsCurrent = !!attribution && attribution.viewableId === String(currentVideoId);
    if (attribution && !attributionIsCurrent) {
      return { ...baseResult, reason: 'attributed-viewable-mismatch' };
    }

    // 檢查是否為 native-dom-match 歸屬，可豁免特定 video/session mismatch
    // 未確認的 prefetch 可在目標集使用既有 DOM 復原，但不得在來源集靠相似台詞取得歸屬。
    const isDomMatch = !attribution &&
      (!requestInfo?.prefetchPending ||
        (requestInfo.prefetchTargetViewableId === currentVideoId && contextSessionId === requestSessionId)) &&
      this.isNativeDomMatchedRequest(requestInfo, context);
    if (!isDomMatch && (requestInfo?.prefetchPending ||
        (attribution && (context.state !== 'ready' || !requestSessionId || !contextSessionId ||
          attribution.evidence !== 'track-directory-url' || requestInfo.attributedTrack?.trackId == null)))) {
      return { ...baseResult, reason: 'prefetch-attribution-unverified' };
    }

    // Exemptible: watch-to-watch request-session-mismatch
    if (!isDomMatch &&
        contextSessionId &&
        requestSessionId &&
        this.isWatchSession(contextSessionId) &&
        this.isWatchSession(requestSessionId) &&
        requestSessionId !== contextSessionId) {
      return { ...baseResult, reason: 'request-session-mismatch' };
    }

    // 非豁免：evidence-none（DOM match 可豁免 confidence=none 的證據不足）
    if (!isDomMatch && !attributionIsCurrent && derived?.confidence === 'none') {
      return { ...baseResult, reason: `evidence-${derived.confidence}` };
    }

    // Exemptible: evidence-video-mismatch。prefetch attribution 指向目前 viewable 時，
    // request-time snapshot 仍是上一集，屬預期行為。
    if (!isDomMatch && !attributionIsCurrent && derivedVideoId && derivedVideoId !== currentVideoId) {
      return { ...baseResult, reason: 'evidence-video-mismatch' };
    }

    // Exemptible: cache-key-video-mismatch
    if (!isDomMatch && !attributionIsCurrent && parsedVideoId !== currentVideoId) {
      return { ...baseResult, reason: 'cache-key-video-mismatch' };
    }

    if (attributionIsCurrent) {
      return {
        ...baseResult,
        accepted: true,
        reason: 'accepted-manifest-prefetch-attribution',
        attribution,
        attributedViewableId: attribution.viewableId
      };
    }

    // 若為 DOM match 歸屬，回傳 accepted-native-dom-match
    if (isDomMatch) {
      return {
        ...baseResult,
        accepted: true,
        reason: 'accepted-native-dom-match',
        attributionReason: 'native-dom-match',
        attributedVideoId: requestInfo.attributedVideoId,
        overlapScore: requestInfo.overlapScore
      };
    }

    return {
      ...baseResult,
      accepted: true,
      reason: 'accepted'
    };
  }

  /**
   * 已解析字幕 cache 的二次 gate，用於避免舊 epoch 或舊影片資料被重新載入。
   */
  isSubtitleEntryCurrent(cacheKey, data) {
    const gate = this.evaluateSubtitleGate(cacheKey, data?.requestInfo);
    if (!gate.accepted) {
      return false;
    }

    const context = this.getCurrentPlaybackContext();
    if (data?.playbackContext?.epoch !== undefined &&
        context.epoch !== null &&
        data.playbackContext.epoch !== context.epoch) {
      this.recordDebugEvent('CACHE_SKIPPED_BY_EPOCH', {
        cacheKey,
        cacheEpoch: data.playbackContext.epoch,
        contextEpoch: context.epoch
      });
      return false;
    }

    return true;
  }

  createSubtitleSlotMeta(cacheKey, data) {
    const gate = this.evaluateSubtitleGate(cacheKey, data?.requestInfo);
    const context = this.getCurrentPlaybackContext();
    const requestInfo = data?.requestInfo || {};
    const attribution = this.getRequestAttribution(requestInfo);
    const isAttributionEntry = !!attribution && attribution.viewableId === String(context.videoId);
    const parsedLanguage = this.parseCacheKey(cacheKey)?.language || null;
    const requestTrack = requestInfo.attributedTrack ?? requestInfo.currentTrackAtRequest;
    const isDomMatch = requestInfo.attributionReason === 'native-dom-match' &&
      requestInfo.attributedVideoId === context.videoId;

    const meta = {
      cacheKey,
      videoId: gate.currentVideoId,
      parsedVideoId: gate.parsedVideoId,
      contextEpoch: context.epoch,
      contextState: context.state,
      gate,
      rawMetadata: data?.rawMetadata || data?.metadata || requestInfo?.rawTtmlMetadata || null,
      trackId: requestTrack?.trackId ?? null,
      sourceLanguage: requestTrack?.code ?? (isAttributionEntry ? parsedLanguage : null),
      assignedAt: Date.now()
    };

    if (isAttributionEntry) {
      meta.attributionSource = attribution.source;
      meta.attributedViewableId = attribution.viewableId;
      meta.attributionEvidence = attribution.evidence;
    }

    // DOM matched entry 加入 attribution 欄位
    if (isDomMatch) {
      meta.attributionReason = 'native-dom-match';
      meta.attributedVideoId = context.videoId;
      meta.overlapScore = requestInfo.overlapScore;
    }

    // 加入 slot lock-in metadata，防止短暫 PlaybackContext 轉換時閃爍
    if (isAttributionEntry) {
      // 播放器的軌道清單已確認內容屬於目前 viewable。
      meta.lockedVideoId = context.videoId;
      meta.lockConfidence = 'high';
      meta.lockReason = 'manifest-prefetch-attribution';
      meta.isProvisional = false;
    } else if (isDomMatch) {
      // DOM match：高信賴鎖定到 attributedVideoId
      meta.lockedVideoId = context.videoId;
      meta.lockConfidence = 'high';
      meta.lockReason = 'native-dom-match';
      meta.isProvisional = false;
    } else {
      // 一般 accepted entry（gate 已確保 parsedVideoId === currentVideoId）
      const evidenceConfidence = gate.evidenceConfidence;
      const isProvisional = !evidenceConfidence || evidenceConfidence === 'low' || evidenceConfidence === 'none';
      meta.lockedVideoId = gate.currentVideoId;
      meta.lockConfidence = isProvisional ? 'medium' : 'high';
      meta.lockReason = 'gate-accepted';
      meta.isProvisional = isProvisional;
    }

    return meta;
  }

  isSubtitleSlotMetaCurrent(meta, context = this.getCurrentPlaybackContext()) {
    if (!meta) {
      return false;
    }

    if (!context.videoId || context.videoId === 'unknown') {
      return false;
    }

    // 若 lock 指向不同影片，立即拒絕
    if (meta.lockedVideoId && meta.lockedVideoId !== context.videoId) {
      return false;
    }

    // prefetch 歸屬只能套用到它指向的 viewable；E2 片尾的 E3 內容不可留在 E2 slot。
    if (meta.attributedViewableId &&
        (context.state !== 'ready' || String(meta.attributedViewableId) !== String(context.videoId))) {
      return false;
    }

    // transitioning 時若 lockedVideoId 與目前相同，允許通過（防止同影片短暫轉換閃爍）
    if (context.state === 'transitioning') {
      if (meta.lockedVideoId === context.videoId) {
        // 仍須 epoch 檢查
        if (meta.contextEpoch !== null &&
            meta.contextEpoch !== undefined &&
            context.epoch !== null &&
            meta.contextEpoch !== context.epoch) {
          return false;
        }
        return true;
      }
      return false;
    }

    // DOM matched slot — 允許 parsedVideoId 與 context.videoId 不符
    if (meta.attributionReason === 'native-dom-match' && meta.attributedVideoId === context.videoId) {
      if (meta.contextEpoch !== null &&
          meta.contextEpoch !== undefined &&
          context.epoch !== null &&
          meta.contextEpoch !== context.epoch) {
        return false;
      }
      return true;
    }

    // 非 provisional 的 lock 足以證明影片歸屬，跳過 parsedVideoId 嚴格檢查
    if (!meta.isProvisional && meta.lockedVideoId === context.videoId) {
      if (meta.contextEpoch !== null &&
          meta.contextEpoch !== undefined &&
          context.epoch !== null &&
          meta.contextEpoch !== context.epoch) {
        return false;
      }
      return true;
    }

    // 一般 slot 或 provisional entry：嚴格檢查 parsedVideoId（現有行為）
    if (meta.videoId !== context.videoId || meta.parsedVideoId !== context.videoId) {
      return false;
    }

    if (meta.contextEpoch !== null &&
        meta.contextEpoch !== undefined &&
        context.epoch !== null &&
        meta.contextEpoch !== context.epoch) {
      return false;
    }

    return true;
  }

  ensureActiveSubtitleSlotsCurrent() {
    let changed = false;

    if (this.primarySubtitles.length > 0 && !this.isSubtitleSlotMetaCurrent(this.primarySubtitleMeta)) {
      this.recordDebugEvent('ACTIVE_SLOT_CLEARED_BY_GATE', {
        slot: 'primary',
        meta: this.primarySubtitleMeta,
        context: this.getCurrentPlaybackContext()
      });
      this.primarySubtitles = [];
      this.primaryTimeIndex = null;
      this.primarySubtitleMeta = null;
      this.lastSubtitleMissingReasons.primary = 'active-slot-cleared-by-gate';
      changed = true;
    }

    if (this.secondarySubtitles.length > 0 && (!this.isSubtitleSlotMetaCurrent(this.secondarySubtitleMeta) ||
      !this.matchesSelectedSecondaryTrack(this.parseCacheKey(this.secondarySubtitleMeta?.cacheKey || '')?.language, this.secondarySubtitleMeta))) {
      this.recordDebugEvent('ACTIVE_SLOT_CLEARED_BY_GATE', {
        slot: 'secondary',
        meta: this.secondarySubtitleMeta,
        context: this.getCurrentPlaybackContext()
      });
      this.secondarySubtitles = [];
      this.secondaryTimeIndex = null;
      this.secondarySubtitleMeta = null;
      this.lastSubtitleMissingReasons.secondary = 'active-slot-cleared-by-gate';
      changed = true;
    }

    if (changed) {
      this.dispatchSubtitleReadinessChanged('active-slot-cleared-by-gate');
    }

    return !changed;
  }

  scheduleReloadAfterContextReady(reason, context = this.getCurrentPlaybackContext(), attempt = 0) {
    if (!this.isActive) {
      return;
    }

    if (this.contextReloadTimer) {
      clearTimeout(this.contextReloadTimer);
    }

    this.contextReloadTimer = setTimeout(() => {
      this.contextReloadTimer = null;

      const latestContext = this.getCurrentPlaybackContext();
      if (latestContext?.state !== 'ready' || !latestContext.videoId) {
        this.recordDebugEvent('RELOAD_AFTER_PLAYBACK_CONTEXT_READY_SKIPPED', {
          reason,
          attempt,
          originalContext: context,
          latestContext
        });
        if (attempt < 5) {
          this.scheduleReloadAfterContextReady(reason, latestContext, attempt + 1);
        }
        return;
      }

      this.recordDebugEvent('RELOAD_AFTER_PLAYBACK_CONTEXT_READY', {
        reason,
        attempt,
        originalContext: context,
        context: latestContext
      });

      this.loadInterceptedSubtitles().catch(error => {
        console.error('PlaybackContext ready 後重新載入字幕失敗:', error);
      });
    }, context?.state === 'ready' ? 300 : 1000);
  }

  // ==================== Primary Discovery State Machine ====================

  /**
   * 嘗試啟動 primary discovery。檢查所有 start condition，符合則開始 DOM overlap match 流程。
   * @param {string} [initiator] - 可指定觸發來源，如 'video-id-changed' 可繞過 missing reason 檢查
   */
  tryStartPrimaryDiscovery(initiator) {
    // 若 discovery 處於終止狀態（aborted/timed-out/matched）且 context 已改變，
    // 重置為 idle 以允許新的影片開始 discovery。相同 context 的進行中狀態不受影響。
    if (this.primaryDiscovery.state !== 'idle') {
      const currentContext = this.getCurrentPlaybackContext();
      const startedContext = this.primaryDiscovery._startedContext;
      if (startedContext && currentContext.videoId &&
          (startedContext.videoId !== currentContext.videoId || startedContext.epoch !== currentContext.epoch)) {
        // 完整清理 stale discovery 資源（timer、observer、isMatching），
        // 避免舊資源使 startWatching() 回傳 false 或 timer 在 state idle 後仍觸發
        this.cleanupPrimaryDiscoveryRuntimeResources('context-changed-reset');
        this.primaryDiscovery.state = 'idle';
        this.primaryDiscovery.startedAt = null;
        this.recordDebugEvent('PRIMARY_DISCOVERY_CONTEXT_RESET_CLEANUP', {
          startedVideoId: startedContext.videoId,
          startedEpoch: startedContext.epoch,
          currentVideoId: currentContext.videoId,
          currentEpoch: currentContext.epoch
        });
        // _startedContext 留供除錯，但 state 已 idle，不影響後續流程
      }
    }

    // 已在 discovery 中或 idle 狀態不適用
    if (this.primaryDiscovery.state !== 'idle') return;
    if (!this.isActive) return;

    const context = this.getCurrentPlaybackContext();
    if (context.state === 'transitioning' || !context.videoId || context.videoId === 'unknown') return;

    // 若 primary 已就緒，無需啟動 discovery
    if (this.isLanguageSlotReady(this.primaryLanguage, 'primary')) return;

    // Condition 1: 由 VIDEO_ID_CHANGED 或早期窗口 initiator 明確觸發
    // 'interceptor-start' / 'early-context-ready' / 'early-load-intercepted' 在安全條件下
    // 繞過 missing reason 檢查，使 discovery 在 B 集 context ready 時更早啟動
    if (initiator === 'video-id-changed' ||
        initiator === 'interceptor-start' ||
        initiator === 'early-context-ready' ||
        initiator === 'early-load-intercepted') {
      this.startPrimaryDiscovery();
      return;
    }

    // Condition 3: 檢查 missing reason 是否符合特定模式
    const missingReason = this.computeSubtitleMissingReason('primary', this.primaryLanguage, context);
    const lastMissing = this.lastSubtitleMissingReasons.primary;
    const discoveryReasons = [
      'parsed-language-cache-gate-cache-key-video-mismatch',
      'raw-ttml-gate-cache-key-video-mismatch',
      'switch-track-timeout',
      'no-parsed-language-cache'
    ];

    if (discoveryReasons.includes(missingReason) || discoveryReasons.includes(lastMissing)) {
      this.startPrimaryDiscovery();
      return;
    }

    // Condition 2: ensureLanguageAvailable 失敗且診斷顯示 video mismatch
    const lastResult = this.lastAcquisitionResults.primary;
    if (lastResult && !lastResult.success && lastResult.diagnosis?.gateReasonCounts) {
      const counts = lastResult.diagnosis.gateReasonCounts;
      if ((counts['cache-key-video-mismatch'] || 0) > 0 ||
          (counts['evidence-video-mismatch'] || 0) > 0) {
        this.startPrimaryDiscovery();
      }
    }
  }

  /**
   * 正式啟動 primary discovery 狀態機
   */
  startPrimaryDiscovery() {
    // 防禦性清理：確保替換 primaryDiscovery 前沒有殘留的 timer/observer，
    // 避免舊資源在 replacement 後持續運作造成干擾
    this.cleanupPrimaryDiscoveryRuntimeResources('start-primary-discovery');

    const context = this.getCurrentPlaybackContext();
    this.primaryDiscovery = {
      state: 'started',
      startedAt: Date.now(),
      sampleCount: 0,
      matchAttemptCount: 0,
      lastSample: null,
      selectedCacheKey: null,
      selectedScore: null,
      lastFailureReason: null,
      _startedContext: { videoId: context.videoId, epoch: context.epoch }
    };

    this.recordDebugEvent('PRIMARY_DISCOVERY_STARTED', {
      videoId: context.videoId,
      epoch: context.epoch,
      missingReason: this.lastSubtitleMissingReasons.primary ||
        this.computeSubtitleMissingReason('primary', this.primaryLanguage, context)
    });

    // lazy 初始化 matcher
    if (!this.domOverlapMatcher) {
      this.domOverlapMatcher = new DOMOverlapMatcher({
        debug: this.debug,
        readRawPool: (...args) => this.getTtmlAcquisitionIngress().readRawPool(...args)
      });
    }

    // 啟動 MutationObserver 反應式比對（若尚未啟動）
    const watchingStarted = this.domOverlapMatcher.startWatching(
      this.primaryLanguage,
      (result) => this.handleDomMatchResult(result)
    );
    if (!watchingStarted) {
      this.log('DOM overlap matcher already watching, skip startWatching');
    }

    // 立即嘗試第一次 match
    this.tryPrimaryDiscoveryMatch().catch(error => {
      this.log('Primary discovery initial match error:', error.message);
    });
  }

  /**
   * 中止 discovery，清理計時器
   */
  abortPrimaryDiscovery(reason) {
    if (this.primaryDiscovery.state === 'idle' || this.primaryDiscovery.state === 'aborted' || this.primaryDiscovery.state === 'timed-out') {
      return;
    }

    const previousState = this.primaryDiscovery.state;

    if (this.primaryDiscoveryTimer) {
      clearTimeout(this.primaryDiscoveryTimer);
      this.primaryDiscoveryTimer = null;
    }

    // 停止 DOM 反應式比對 observer
    this.domOverlapMatcher?.stopWatching();

    // 記錄中止或超時事件
    if (reason === 'timeout') {
      this.primaryDiscovery.state = 'timed-out';
      this.recordDebugEvent('PRIMARY_DISCOVERY_TIMEOUT', {
        durationMs: Date.now() - (this.primaryDiscovery.startedAt || Date.now()),
        sampleCount: this.primaryDiscovery.sampleCount,
        matchAttemptCount: this.primaryDiscovery.matchAttemptCount,
        lastFailureReason: this.primaryDiscovery.lastFailureReason
      });
      const refresh = this.primaryDiscovery.deferredRefresh;
      if (refresh && this.isActive && refresh.languageCode === this.primaryLanguage) {
        // 沿用 discovery 本身的逾時，只在相同播放世代與原生軌仍有效時重試取得。
        delete this.primaryDiscovery.deferredRefresh;
        this.ensureLanguageAvailable(refresh.languageCode, 'primary', { expectedNativeTrack: refresh.track }).catch(error => {
          this.log('等待原生字幕比對逾時後，重新取得主要字幕失敗:', error);
        });
      }
    } else if (reason === 'primary-ready') {
      this.primaryDiscovery.state = 'aborted';
      this.recordDebugEvent('PRIMARY_READY', {
        source: 'discovery-abort',
        previousState,
        sampleCount: this.primaryDiscovery.sampleCount
      });
    } else {
      this.primaryDiscovery.state = 'aborted';
      this.recordDebugEvent('PRIMARY_DISCOVERY_ABORTED', {
        reason,
        previousState,
        sampleCount: this.primaryDiscovery.sampleCount,
        matchAttemptCount: this.primaryDiscovery.matchAttemptCount
      });
    }
  }

  /**
   * 清理 primary discovery 的執行時期資源（計時器、DOM observer），
   * 不修改 primaryDiscovery state（由呼叫端負責）。
   * 用於 context-change reset 或 startPrimaryDiscovery 前的防禦性清理。
   */
  cleanupPrimaryDiscoveryRuntimeResources(reason) {
    if (this.primaryDiscoveryTimer) {
      clearTimeout(this.primaryDiscoveryTimer);
      this.primaryDiscoveryTimer = null;
    }
    this.domOverlapMatcher?.stopWatching();
    this.recordDebugEvent('PRIMARY_DISCOVERY_RUNTIME_CLEANUP', { reason });
  }

  /**
   * 安排下一次 DOM sample 收集
   */
  scheduleNextDiscoverySample() {
    // 清除舊計時器
    if (this.primaryDiscoveryTimer) {
      clearTimeout(this.primaryDiscoveryTimer);
      this.primaryDiscoveryTimer = null;
    }

    // 檢查 stop condition
    if (this.checkDiscoveryStopConditions()) {
      return;
    }

    // 間隔 1 秒後再取樣（作為 observer 的 fallback）
    this.primaryDiscoveryTimer = setTimeout(() => {
      this.primaryDiscoveryTimer = null;
      this.tryPrimaryDiscoveryMatch().catch(error => {
        this.log('Primary discovery match error:', error.message);
      });
    }, 1000);
  }

  /**
   * ★ B: 判斷 primary discovery 是否處於早期窗口（前幾秒）。
   * 若 primary slot 未就緒且 discovery 剛啟動，應暫緩 secondary track switching 避免閃爍。
   * @returns {boolean}
   */
  isPrimaryDiscoveryEarlyWindowActive() {
    if (this.isLanguageSlotReady(this.primaryLanguage, 'primary')) return false;

    const ds = this.primaryDiscovery;
    if (ds.state !== 'started' && ds.state !== 'collecting') return false;
    if (!ds.startedAt) return false;

    const earlyWindowMs = 3000; // 3 秒 early window
    return (Date.now() - ds.startedAt) < earlyWindowMs;
  }

  /**
   * 檢查 primary slot 是否已可靠 lock-in 到目前 videoId。
   * 當 lock-in 達成時，可以安全停止 DOM observer，不需要再 reactive match。
   */
  isPrimarySlotLockedToCurrentVideo() {
    const meta = this.primarySubtitleMeta;
    const context = this.getCurrentPlaybackContext();
    if (!meta || !context?.videoId) return false;
    return meta.lockedVideoId === context.videoId
      && meta.lockConfidence === 'high'
      && !meta.isProvisional;
  }

  /**
   * 檢查 discovery 是否應停止（ready / context change / timeout）
   * @returns {boolean} true 表示已停止
   */
  checkDiscoveryStopConditions() {
    if (this.primaryDiscovery.state === 'idle' || this.primaryDiscovery.state === 'aborted' || this.primaryDiscovery.state === 'timed-out') {
      return true;
    }

    // Stop condition: primary slot locked-in to current video → can stop observer
    if (this.isPrimarySlotLockedToCurrentVideo()) {
      this.domOverlapMatcher?.stopWatching();
      this.abortPrimaryDiscovery('primary-ready');
      return true;
    }

    // Stop condition 1: primary slot ready
    if (this.isLanguageSlotReady(this.primaryLanguage, 'primary')) {
      this.abortPrimaryDiscovery('primary-ready');
      return true;
    }

    // Stop condition 2: PlaybackContext videoId 或 epoch 改變（但 transitioning 不終止 discovery）
    const context = this.getCurrentPlaybackContext();
    if (context.state === 'transitioning') {
      this.primaryDiscovery.lastFailureReason = 'playback-context-transitioning';
      this.recordDebugEvent('PRIMARY_DISCOVERY_TRANSITIONING', {
        state: this.primaryDiscovery.state,
        sampleCount: this.primaryDiscovery.sampleCount,
        matchAttemptCount: this.primaryDiscovery.matchAttemptCount,
        videoId: context.videoId,
        epoch: context.epoch
      });
      // Keep discovery alive; retry on next cycle when context becomes ready
      return false;
    }
    if (!context.videoId || context.videoId === 'unknown') {
      this.abortPrimaryDiscovery('missing-video-id');
      return true;
    }

    const startedContext = this.primaryDiscovery._startedContext;
    if (startedContext && (startedContext.videoId !== context.videoId || startedContext.epoch !== context.epoch)) {
      this.abortPrimaryDiscovery('context-changed');
      return true;
    }

    // Stop condition 3: 超過 240 秒
    if (this.primaryDiscovery.startedAt && (Date.now() - this.primaryDiscovery.startedAt) > 240000) {
      this.abortPrimaryDiscovery('timeout');
      return true;
    }

    return false;
  }

  /**
   * 執行一次 DOM sample 收集與 match 嘗試
   */
  async tryPrimaryDiscoveryMatch() {
    if (this.primaryDiscovery.state !== 'started' && this.primaryDiscovery.state !== 'collecting') {
      return;
    }

    // 先檢查 stop condition（避免已 ready 還繼續收集）
    if (this.checkDiscoveryStopConditions()) {
      return;
    }

    // runMatchOnce() 內部已有 isMatching lock，此處不再重複檢查；
    // 由 runMatchOnce 作為 lock 單一權威，避免同時多路徑重複比對。

    // 若 context 仍在 transitioning，gate 會拒絕 DOM match，跳過此輪並等待 ready
    const discoveryContext = this.getCurrentPlaybackContext();
    if (discoveryContext.state === 'transitioning') {
      this.primaryDiscovery.lastFailureReason = 'playback-context-transitioning';
      this.recordDebugEvent('PRIMARY_DISCOVERY_TRANSITIONING', {
        state: this.primaryDiscovery.state,
        sampleCount: this.primaryDiscovery.sampleCount,
        matchAttemptCount: this.primaryDiscovery.matchAttemptCount,
        videoId: discoveryContext.videoId,
        epoch: discoveryContext.epoch
      });
      this.scheduleNextDiscoverySample();
      return;
    }

    this.primaryDiscovery.state = 'collecting';

    // 確保 matcher 已初始化
    if (!this.domOverlapMatcher) {
      this.domOverlapMatcher = new DOMOverlapMatcher({
        debug: this.debug,
        readRawPool: (...args) => this.getTtmlAcquisitionIngress().readRawPool(...args)
      });
    }

    // 收集 DOM sample（只收集一次，傳給 findBestMatch 避免重複 collect）
    const sample = this.domOverlapMatcher.collectDOMSample();
    if (sample) {
      this.primaryDiscovery.lastSample = sample;
      this.primaryDiscovery.sampleCount++;

      this.recordDebugEvent('PRIMARY_DISCOVERY_DOM_SAMPLE', {
        sampleCount: this.primaryDiscovery.sampleCount,
        textLength: sample.text.length,
        normalizedLength: sample.normalizedText.length,
        timestamp: sample.timestamp
      });
    }

    // 執行 match
    this.primaryDiscovery.matchAttemptCount++;
    this.recordDebugEvent('PRIMARY_DISCOVERY_MATCH_ATTEMPT', {
      attempt: this.primaryDiscovery.matchAttemptCount,
      sampleCount: this.primaryDiscovery.sampleCount
    });

    // 使用 runMatchOnce 並傳入已收集的 sample，避免 findBestMatch 內部重複 collect
    const discovery = this.primaryDiscovery;
    const primaryLanguage = this.primaryLanguage;
    const result = await this.domOverlapMatcher.runMatchOnce(primaryLanguage, {
      domSample: sample,
      source: 'polling'
    });
    const context = this.getCurrentPlaybackContext();
    if (this.primaryDiscovery !== discovery || discovery.state !== 'collecting') return;
    if (this.primaryLanguage !== primaryLanguage ||
        context.videoId !== discoveryContext.videoId || context.sessionId !== discoveryContext.sessionId ||
        context.epoch !== discoveryContext.epoch || context.state !== discoveryContext.state) {
      this.scheduleNextDiscoverySample();
      return;
    }

    if (result.matched) {
      const matchResult = result.result;
      const parsedKey = this.parseCacheKey(matchResult.cacheKey);

      // 1. 記錄 MATCHED event（含 attribution 欄位供除錯）
      this.recordDebugEvent('PRIMARY_DISCOVERY_MATCHED', {
        cacheKey: matchResult.cacheKey,
        score: Math.round(matchResult.score * 1000) / 1000,
        matchedUnits: matchResult.matchedUnits,
        totalDomUnits: matchResult.totalDomUnits,
        attributedVideoId: context.videoId,
        originalParsedVideoId: parsedKey?.videoId || null,
        domTextPreview: (matchResult.domText || '').substring(0, 80),
        cueTextPreview: (matchResult.cueText || '').substring(0, 80)
      });

      // 2. 建立 enriched requestInfo（native-dom-match attribution）
      const enrichedRequestInfo = {
        ...matchResult.requestInfo,
        attributionReason: 'native-dom-match',
        attributedVideoId: context.videoId,
        originalCacheKey: matchResult.cacheKey,
        originalParsedVideoId: parsedKey?.videoId || null,
        overlapScore: matchResult.score,
        overlapSample: {
          domText: matchResult.domText || '',
          ttmlText: matchResult.cueText || '',
          timestamp: this.primaryDiscovery.lastSample?.timestamp ?? getCurrentTimestamp()
        },
        matchedAt: Date.now()
      };

      try {
        this.captureRawTTMLEvidence({
          cacheKey: matchResult.cacheKey,
          rawContent: matchResult.rawContent,
          requestInfo: enrichedRequestInfo,
          language: matchResult.language,
          rawMetadata: matchResult.rawMetadata
        });

        // 4. 確認此次比對已實際提升為就緒的主要 slot。
        const primaryMeta = this.primarySubtitleMeta;
        const recoveryApplied = primaryMeta?.cacheKey === matchResult.cacheKey && this.isPrimarySubtitleSlotReady();

        if (recoveryApplied) {
          this.primaryDiscovery.state = 'matched';
          this.primaryDiscovery.selectedCacheKey = matchResult.cacheKey;
          this.primaryDiscovery.selectedScore = matchResult.score;
          this.primaryDiscovery.lastFailureReason = null;

          this.recordDebugEvent('PRIMARY_READY', {
            source: 'recovery',
            cacheKey: matchResult.cacheKey,
            score: Math.round(matchResult.score * 1000) / 1000,
            attributedVideoId: context.videoId,
            originalParsedVideoId: parsedKey?.videoId || null
          });

          // ★ C: primary recovery 成功後立即觸發 secondary acquisition（idempotent，不 await）
          if (this.dualSubtitleEnabled && !this.isLanguageSlotReady(this.effectiveSecondaryLanguage, 'secondary')) {
            this.ensureSecondaryLanguageAvailableOnce('primary-dom-recovery-ready').catch(error => {
              this.log('Secondary acquisition triggered by primary recovery failed:', error.message);
            });
          }
        } else {
          // Recovery 執行但 slot 未就緒（gate/promotion 拒絕，或語言不符）
          this.primaryDiscovery.selectedCacheKey = matchResult.cacheKey;
          this.primaryDiscovery.selectedScore = matchResult.score;
          this.primaryDiscovery.lastFailureReason = 'recovery-not-ready';

          this.recordDebugEvent('PRIMARY_DISCOVERY_RECOVERY_FAILED', {
            cacheKey: matchResult.cacheKey,
            score: Math.round(matchResult.score * 1000) / 1000,
            reason: 'primary-not-ready-after-handle',
            primarySubtitleCount: this.primarySubtitles.length,
            hasMeta: !!this.primarySubtitleMeta,
            activeCacheKey: this.primarySubtitleMeta?.cacheKey || null,
            cacheKeyMatches: this.primarySubtitleMeta?.cacheKey === matchResult.cacheKey,
            metaCurrent: this.primarySubtitleMeta ? this.isSubtitleSlotMetaCurrent(this.primarySubtitleMeta) : false,
            gateResult: this.evaluateSubtitleGate(matchResult.cacheKey, enrichedRequestInfo)
          });

          // Recovery 未成功時保持 discovery 可重試狀態，交由既有 stop condition / sampling cadence 控制下一輪
          if (this.primaryDiscovery.state === 'started' || this.primaryDiscovery.state === 'collecting') {
            this.scheduleNextDiscoverySample();
          }
        }
      } catch (error) {
        this.primaryDiscovery.lastFailureReason = 'recovery-error';
        this.recordDebugEvent('PRIMARY_DISCOVERY_RECOVERY_FAILED', {
          cacheKey: matchResult.cacheKey,
          error: error.message,
          reason: 'recovery-exception'
        });
        if (this.primaryDiscovery.state === 'started' || this.primaryDiscovery.state === 'collecting') {
          this.scheduleNextDiscoverySample();
        }
      }
      return;
    }

    // Match 失敗，記錄原因並安排下一次
    const failureReason = result.failureReason || 'match-failed';
    this.primaryDiscovery.lastFailureReason = failureReason;

    this.recordDebugEvent('PRIMARY_DISCOVERY_MATCH_FAILED', {
      attempt: this.primaryDiscovery.matchAttemptCount,
      failureReason,
      sampleCount: this.primaryDiscovery.sampleCount,
      candidateCount: result.allResults?.length || 0
    });

    // 若狀態仍是 collecting/started，繼續輪詢
    if (this.primaryDiscovery.state === 'started' || this.primaryDiscovery.state === 'collecting') {
      this.scheduleNextDiscoverySample();
    }
  }

  /**
   * 處理 DOM overlap matcher 的 match 結果（來自 MutationObserver 路徑）。
   * 邏輯與 tryPrimaryDiscoveryMatch 中的 recovery 區段相似，
   * 但省略輪詢排程（observer 會持續觸發），並加入 lock-in 停止條件檢查。
   */
  handleDomMatchResult(result) {
    // 先檢查 lock-in 條件，若已鎖定則停止 observer
    if (this.isPrimarySlotLockedToCurrentVideo()) {
      this.domOverlapMatcher?.stopWatching();
      return;
    }

    // ★ E: 累計 observer 路徑的 match 嘗試與 sample 資訊（source 為 mutation-observer）
    this.primaryDiscovery.matchAttemptCount++;
    if (result.result?.domText) {
      this.primaryDiscovery.lastSample = {
        text: result.result.domText,
        timestamp: getCurrentTimestamp(),
        source: 'mutation-observer'
      };
      this.primaryDiscovery.sampleCount++;
    }

    if (result.matched) {
      const matchResult = result.result;
      const context = this.getCurrentPlaybackContext();
      const parsedKey = this.parseCacheKey(matchResult.cacheKey);

      this.recordDebugEvent('PRIMARY_DISCOVERY_MATCHED', {
        cacheKey: matchResult.cacheKey,
        score: Math.round(matchResult.score * 1000) / 1000,
        matchedUnits: matchResult.matchedUnits,
        totalDomUnits: matchResult.totalDomUnits,
        attributedVideoId: context.videoId,
        originalParsedVideoId: parsedKey?.videoId || null,
        domTextPreview: (matchResult.domText || '').substring(0, 80),
        cueTextPreview: (matchResult.cueText || '').substring(0, 80),
        source: 'mutation-observer'
      });

      // 建立 enriched requestInfo（native-dom-match attribution）
      const enrichedRequestInfo = {
        ...matchResult.requestInfo,
        attributionReason: 'native-dom-match',
        attributedVideoId: context.videoId,
        originalCacheKey: matchResult.cacheKey,
        originalParsedVideoId: parsedKey?.videoId || null,
        overlapScore: matchResult.score,
        overlapSample: {
          domText: matchResult.domText || '',
          ttmlText: matchResult.cueText || '',
          timestamp: getCurrentTimestamp()
        },
        matchedAt: Date.now()
      };

      try {
        this.captureRawTTMLEvidence({
          cacheKey: matchResult.cacheKey,
          rawContent: matchResult.rawContent,
          requestInfo: enrichedRequestInfo,
          language: matchResult.language,
          rawMetadata: matchResult.rawMetadata
        });

        // 檢查 recovery 是否成功
        const primaryMeta = this.primarySubtitleMeta;
        const recoveryApplied = primaryMeta?.cacheKey === matchResult.cacheKey && this.isPrimarySubtitleSlotReady();

        if (recoveryApplied) {
          this.primaryDiscovery.state = 'matched';
          this.primaryDiscovery.selectedCacheKey = matchResult.cacheKey;
          this.primaryDiscovery.selectedScore = matchResult.score;
          this.primaryDiscovery.lastFailureReason = null;

          this.recordDebugEvent('PRIMARY_READY', {
            source: 'mutation-observer-recovery',
            cacheKey: matchResult.cacheKey,
            score: Math.round(matchResult.score * 1000) / 1000,
            attributedVideoId: context.videoId,
            originalParsedVideoId: parsedKey?.videoId || null
          });

          // Recovery 成功後檢查 lock-in → 停止 observer
          if (this.isPrimarySlotLockedToCurrentVideo()) {
            this.domOverlapMatcher?.stopWatching();
          }

          // ★ C: primary recovery 成功後立即觸發 secondary acquisition（idempotent，不 await）
          if (this.dualSubtitleEnabled && !this.isLanguageSlotReady(this.effectiveSecondaryLanguage, 'secondary')) {
            this.ensureSecondaryLanguageAvailableOnce('primary-dom-recovery-ready').catch(error => {
              this.log('Secondary acquisition triggered by primary recovery failed:', error.message);
            });
          }
        } else {
          this.primaryDiscovery.selectedCacheKey = matchResult.cacheKey;
          this.primaryDiscovery.selectedScore = matchResult.score;
          this.primaryDiscovery.lastFailureReason = 'recovery-not-ready';

          this.recordDebugEvent('PRIMARY_DISCOVERY_RECOVERY_FAILED', {
            cacheKey: matchResult.cacheKey,
            score: Math.round(matchResult.score * 1000) / 1000,
            reason: 'primary-not-ready-after-handle',
            source: 'mutation-observer',
            primarySubtitleCount: this.primarySubtitles.length,
            hasMeta: !!this.primarySubtitleMeta,
            activeCacheKey: this.primarySubtitleMeta?.cacheKey || null,
            cacheKeyMatches: this.primarySubtitleMeta?.cacheKey === matchResult.cacheKey,
            metaCurrent: this.primarySubtitleMeta ? this.isSubtitleSlotMetaCurrent(this.primarySubtitleMeta) : false,
            gateResult: this.evaluateSubtitleGate(matchResult.cacheKey, enrichedRequestInfo)
          });

          // Recovery 未成功但 observer 仍在作用中，下次 DOM 變更會自動重試
        }
      } catch (error) {
        this.primaryDiscovery.lastFailureReason = 'recovery-error';
        this.recordDebugEvent('PRIMARY_DISCOVERY_RECOVERY_FAILED', {
          cacheKey: matchResult.cacheKey,
          error: error.message,
          reason: 'recovery-exception',
          source: 'mutation-observer'
        });
      }
    } else {
      const failureReason = result.failureReason || 'match-failed';
      this.primaryDiscovery.lastFailureReason = failureReason;

      this.recordDebugEvent('PRIMARY_DISCOVERY_MATCH_FAILED', {
        failureReason,
        source: 'mutation-observer',
        candidateCount: result.allResults?.length || 0
      });
    }
  }

  /**
   * 取得 primary discovery 相關 missing reason 摘要（供 debug event payload 使用）
   */
  getPrimaryMissingReasonsSummary() {
    return {
      computedMissingReason: this.computeSubtitleMissingReason('primary', this.primaryLanguage, this.getCurrentPlaybackContext()),
      lastAssignedMissingReason: this.lastSubtitleMissingReasons.primary,
      lastAcquisitionReason: this.lastAcquisitionResults.primary?.reason || null
    };
  }

  /**
   * 清理過期的 secondary recovery cooldown entries（超過 5 分鐘）
   */
  _cleanupSecondaryRecoveryCooldown() {
    if (!this._secondaryRecoveryCooldown || this._secondaryRecoveryCooldown.size === 0) return;
    const now = Date.now();
    const maxAge = 5 * 60 * 1000;
    for (const [key, ts] of this._secondaryRecoveryCooldown) {
      if (now - ts > maxAge) {
        this._secondaryRecoveryCooldown.delete(key);
      }
    }
  }

  deferSecondaryDomRecovery(retryAt, waitingForRaw = false) {
    const pending = this._secondaryDomRetry;
    if (this.isSecondaryDomRetryCurrent(pending)) {
      if (!pending.used) {
        pending.retryAt = retryAt;
        pending.waitingForRaw = waitingForRaw;
      }
      return;
    }
    this._secondaryDomRetry = {
      work: this.captureSecondaryWork(true), revision: this.getCurrentPlaybackContext().trackListRevision,
      retryAt, waitingForRaw, waitingForTrackList: false, used: false, running: false
    };
  }

  isSecondaryDomRetryCurrent(pending) {
    if (!pending || pending !== this._secondaryDomRetry || !this.isSecondaryWorkCurrent(pending.work)) return false;
    const revision = this.getCurrentPlaybackContext().trackListRevision;
    return revision == null || pending.revision === revision;
  }

  async retryDeferredSecondaryDomRecovery() {
    const pending = this._secondaryDomRetry;
    if (!this.isSecondaryDomRetryCurrent(pending) ||
        this.isLanguageSlotReady(this.effectiveSecondaryLanguage, 'secondary') || this.isSecondarySuppressed()) return false;
    if (pending.running) return true;
    if (pending.used || pending.waitingForRaw ||
        (pending.waitingForTrackList && !this._secondaryTrackSelection?.track)) return false;
    // primary ready 但還未鎖定時，DOM 復原不能接管，不阻擋一般快取／取得路徑。
    if (!this.isPrimarySlotLockedToCurrentVideo() || this.domOverlapMatcher?.isWatching()) return false;
    // 等待沒有切軌，也不消耗 auto 的一般取得額度。
    if (Date.now() < pending.retryAt || this._secondaryAcquisitionInFlight || this._secondaryRecoveryInFlight ||
        this._autoSecondaryRetry?.promise || document.querySelector('video')?.paused) return true;

    pending.running = true;
    try {
      if (await this.trySecondaryDomRecovery('deferred-context-poll', { deferredRetry: pending }) &&
          this.isSecondaryDomRetryCurrent(pending)) {
        const autoRetry = this._autoSecondaryRetry;
        if (autoRetry && !autoRetry.promise) autoRetry.result = this.lastAcquisitionResults.secondary;
      }
    } finally {
      pending.running = false;
    }
    return this.isSecondaryDomRetryCurrent(pending) && !pending.waitingForRaw && !pending.waitingForTrackList;
  }

  /**
   * 次要語言 DOM recovery（fallback-only）。
   * 當 secondary acquisition 因 polluted request evidence 失敗時，
   * 嘗試暫時切換 Netflix active track 到 effectiveSecondaryLanguage，
   * 收集 DOM sample 並使用 DOMOverlapMatcher 比對 raw TTML pool 中的候選，
   *
   * 設計原則：
   * - 僅在 primary slot ready/locked、context ready、secondary slot 缺失時觸發
   * - 不強制顯示 Netflix 原生字幕（DOM sample 在 hide CSS 下可能不可取得）
   * - 依播放情境與選定軌冷卻，避免重複切換而不影響同語言的其他軌
   * - 還原 starting track（若此 recovery 有切換 track）
   *
   * @param {string} reason - 觸發原因（用於 debug event）
   * @param {Object} [options] - 選項
   * @returns {Promise<boolean>} true 表示 recovery 成功
   */
  async trySecondaryDomRecovery(reason, options = {}) {
    if (!this.dualSubtitleEnabled || !this.effectiveSecondaryLanguage || this._stopped) return false;
    const pending = options.deferredRetry;
    if (!options.nativeWork) {
      const selection = await this.prepareSecondaryTrack();
      if (pending && !this.isSecondaryDomRetryCurrent(pending)) return false;
      if (!selection.track) {
        // 軌清單的失敗交給一般取得重試；DOM poll 不反覆讀取不可用的清單。
        if (pending) pending.waitingForTrackList = true;
        return false;
      }
      if (pending) pending.waitingForTrackList = false;
      const result = await this.runNativeTrackWork('secondary', nativeWork =>
        this.trySecondaryDomRecovery(reason, { ...options, nativeWork }));
      return result === true;
    }
    const nativeWork = options.nativeWork;
    const isCurrent = () => this.isNativeWorkCurrent(nativeWork) &&
      (!pending || this.isSecondaryDomRetryCurrent(pending));
    if (!isCurrent()) return false;
    // Idempotent guard
    if (this._secondaryRecoveryInFlight) {
      this.recordDebugEvent('SECONDARY_DOM_RECOVERY_SKIPPED', {
        reason,
        detail: 'already-in-flight'
      });
      return false;
    }

    this.recordDebugEvent('SECONDARY_DOM_RECOVERY_REQUESTED', { reason });

    // 清理過期 cooldown entries
    this._cleanupSecondaryRecoveryCooldown();

    // === Guard checks ===
    if (!this.dualSubtitleEnabled || !this.effectiveSecondaryLanguage) {
      this.recordDebugEvent('SECONDARY_DOM_RECOVERY_SKIPPED', {
        reason,
        detail: !this.dualSubtitleEnabled ? 'dual-disabled' : 'no-secondary-language'
      });
      return false;
    }

    // Primary must be ready and locked to current video
    if (!this.isLanguageSlotReady(this.primaryLanguage, 'primary') || !this.isPrimarySlotLockedToCurrentVideo()) {
      this.recordDebugEvent('SECONDARY_DOM_RECOVERY_SKIPPED', {
        reason,
        detail: 'primary-not-ready-or-locked'
      });
      return false;
    }

    // Secondary slot must still be missing
    if (this.isLanguageSlotReady(this.effectiveSecondaryLanguage, 'secondary')) {
      this.recordDebugEvent('SECONDARY_DOM_RECOVERY_SKIPPED', {
        reason,
        detail: 'secondary-already-ready'
      });
      return false;
    }

    const context = this.getCurrentPlaybackContext();
    if (context.state !== 'ready' || !context.videoId || context.videoId === 'unknown') {
      this.recordDebugEvent('SECONDARY_DOM_RECOVERY_SKIPPED', {
        reason,
        detail: 'context-not-ready'
      });
      return false;
    }

    // Recovery 也只可取得結構化選中的軌道，不可回到名稱／語言猜測。
    const selection = await this.prepareSecondaryTrack();
    if (!isCurrent()) return false;
    const selected = this.selectedSecondaryTrack;
    if (!selection.track || !selected) {
      this.recordDebugEvent('SECONDARY_DOM_RECOVERY_SKIPPED_NO_TRACK', {
        reason,
        secondaryLanguage: this.effectiveSecondaryLanguage
      });
      return false;
    }
    if (this.reevaluateSecondarySuppression()) return false;

    const cooldownKey = JSON.stringify([context.videoId, context.sessionId, context.epoch, selected.code, selected.trackId ?? null]);
    const cooldownTs = this._secondaryRecoveryCooldown.get(cooldownKey);
    if (cooldownTs && (Date.now() - cooldownTs) < SECONDARY_DOM_COOLDOWN_MS) {
      if (options.hasRawCandidate) this.deferSecondaryDomRecovery(cooldownTs + SECONDARY_DOM_COOLDOWN_MS);
      this.recordDebugEvent('SECONDARY_DOM_RECOVERY_SKIPPED', {
        reason,
        detail: 'cooldown-active',
        cooldownKey,
        remainingMs: SECONDARY_DOM_COOLDOWN_MS - (Date.now() - cooldownTs)
      });
      return false;
    }

    // Raw TTML pool must have at least one candidate matching effectiveSecondaryLanguage
    const captureSequence = this._secondaryRawCaptureSequence;
    const hasRaw = options.hasRawCandidate || await this.hasRawTTMLCandidateForLanguage(selected.code);
    if (!isCurrent() || this.selectedSecondaryTrack !== selected) return false;
    if (!hasRaw) {
      // pool 的空快照在傳回前，新的 physical capture 可能已到達。
      this.deferSecondaryDomRecovery(0, captureSequence === this._secondaryRawCaptureSequence);
      this.recordDebugEvent('SECONDARY_DOM_RECOVERY_SKIPPED_NO_RAW_CANDIDATE', {
        reason,
        secondaryLanguage: this.effectiveSecondaryLanguage
      });
      return false;
    }
    if (document.querySelector('video')?.paused) {
      this.deferSecondaryDomRecovery(0);
      return false;
    }

    // DOM overlap matcher 不可在 primary watching 中（保守跳過）
    if (this.domOverlapMatcher?.isWatching()) {
      this.deferSecondaryDomRecovery(0);
      this.recordDebugEvent('SECONDARY_DOM_RECOVERY_SKIPPED', {
        reason,
        detail: 'dom-overlap-matcher-busy'
      });
      return false;
    }

    // 先完成可被換片中止的讀取，再取得 recovery flag；不能在 try/finally 外留下 owner。
    const startTrack = await this.captureCurrentNetflixTrack();
    if (!isCurrent() || this.selectedSecondaryTrack !== selected) return false;

    // === Start recovery ===
    // 建構子已初始化 _secondaryRecoveryCooldown，此處直接使用
    // Set cooldown BEFORE attempting, to prevent repeated retry
    const recoveryStartedAt = Date.now();
    this._secondaryRecoveryCooldown.set(cooldownKey, recoveryStartedAt);
    if (pending) pending.used = true;

    this._secondaryRecoveryInFlight = true;
    this.recordDebugEvent('SECONDARY_DOM_RECOVERY_STARTED', {
      reason,
      cooldownKey,
      secondaryLanguage: this.effectiveSecondaryLanguage,
      context: { videoId: context.videoId, epoch: context.epoch }
    });

    try {
      // If not already on the effective track, switch to it to let Netflix DOM update
      if (!startTrack || (selected.trackId !== null && selected.trackId !== undefined ?
        startTrack.trackId !== selected.trackId :
        normalizeSubtitleLanguage(startTrack.code) !== normalizeSubtitleLanguage(selected.code))) {
        try {
          const result = selected.trackId !== null && selected.trackId !== undefined ?
            await this.switchOwnedNetflixTrack(nativeWork, 'switch-track', { trackId: selected.trackId }) :
            await this.switchOwnedNetflixTrack(nativeWork, 'switch-secondary-language', { languageCode: selected.code, excludedTrackIds: [] });
          if (!result.ok) throw new Error(this.getPlaybackFailureCode(result, 'secondary-track-unavailable'));
          if (!isCurrent() || this.selectedSecondaryTrack !== selected) return false;
        } catch (error) {
          if (!isCurrent()) return false;
          this.recordDebugEvent('SECONDARY_DOM_RECOVERY_FAILED', {
            reason: 'switch-failed',
            error: error.message
          });
          this._secondaryRecoveryLastResult = { success: false, reason: 'switch-failed', error: error.message };
          return false;
        }
      }

      // 不啟動 primary discovery 的 observer，僅在同一個切軌工作內短暫採樣。
      if (!this.domOverlapMatcher) {
        this.domOverlapMatcher = new DOMOverlapMatcher({
          debug: this.debug,
          readRawPool: (...args) => this.getTtmlAcquisitionIngress().readRawPool(...args)
        });
      }

      const expectedTrack = nativeWork.ownedTarget || startTrack;
      const verifyRecoveryTrack = async () => {
        const result = await this.performPlayback('current-language', {}, nativeWork.context);
        if (!isCurrent() || !result?.ok) return false;
        if (this.sameNetflixTrack(result.value.language, expectedTrack)) return true;
        // 已觀察到別條軌就永久放棄 ownership；使用者隨後切回目標軌也不能被 finally 蓋掉。
        nativeWork.cancelled = true;
        return false;
      };
      // 跨集比對的兩筆樣本必須屬於同一次切軌工作。
      const confirmation = {};
      let matchSample = null;
      let matchResult = null;
      let paused = false;
      let previousSubtitle = nativeWork.subtitleBeforeSwitch;
      const sampleDeadline = Date.now() + SECONDARY_DOM_SAMPLE_WINDOW_MS;
      for (let elapsed = 0; elapsed <= SECONDARY_DOM_SAMPLE_WINDOW_MS; elapsed += SECONDARY_DOM_SAMPLE_INTERVAL_MS) {
        if (elapsed > 0) await this.sleep(SECONDARY_DOM_SAMPLE_INTERVAL_MS);
        if (!isCurrent()) return false;
        if (this.isLanguageSlotReady(this.effectiveSecondaryLanguage, 'secondary')) {
          this.setLanguageAcquisitionResult('secondary', {
            success: true, languageCode: this.effectiveSecondaryLanguage, source: 'already-ready', reason
          });
          return true;
        }
        paused = document.querySelector('video')?.paused === true;
        if (Date.now() > sampleDeadline) break;
        if (previousSubtitle?.text) {
          const currentNode = document.querySelector(NATIVE_SUBTITLE_TEXT_SELECTOR);
          if (currentNode === previousSubtitle.node && currentNode.firstChild === previousSubtitle.firstChild &&
              currentNode.textContent?.trim() === previousSubtitle.text) {
            if (paused) break;
            continue;
          }
          previousSubtitle = null;
        }
        const sample = this.domOverlapMatcher.collectDOMSample();
        if (!sample) {
          if (paused) break;
          continue;
        }
        if (!await verifyRecoveryTrack()) return false;

        matchSample = sample;
        matchResult = await this.domOverlapMatcher.runMatchOnce(selected.code, {
          domSample: sample,
          source: 'secondary-dom-recovery',
          targetTrack: selected,
          confirmation
        });
        if (!isCurrent() || this.selectedSecondaryTrack !== selected) return false;
        if (matchResult.failureReason !== 'confirmation-pending' || paused) break;
      }
      if (!matchResult || matchResult.failureReason === 'confirmation-pending') {
        const failureReason = matchResult ? 'confirmation-pending' : 'no-dom-sample';
        if (paused) {
          this._secondaryRecoveryCooldown.delete(cooldownKey);
          if (pending) pending.used = false;
        }
        this.deferSecondaryDomRecovery(paused ? 0 : recoveryStartedAt + SECONDARY_DOM_COOLDOWN_MS);
        this.recordDebugEvent('SECONDARY_DOM_RECOVERY_FAILED', {
          reason: failureReason,
          detail: matchResult ? 'second cue not confirmed within the sample window' : 'DOM sample unavailable under existing hide CSS'
        });
        this._secondaryRecoveryLastResult = { success: false, reason: failureReason };
        return false;
      }

      if (!matchResult.matched) {
        this.recordDebugEvent('SECONDARY_DOM_RECOVERY_FAILED', {
          reason: 'match-failed',
          failureReason: matchResult.failureReason,
          candidateCount: matchResult.allResults?.length || 0
        });
        this._secondaryRecoveryLastResult = {
          success: false,
          reason: 'match-failed',
          failureReason: matchResult.failureReason
        };
        return false;
      }

      // 比對與載入候選可跨 await；如果使用者已經換軌，樣本不可再授權提升。
      if (!await verifyRecoveryTrack()) return false;

      const match = matchResult.result;
      const parsedKey = this.parseCacheKey(match.cacheKey);

      this.recordDebugEvent('SECONDARY_DOM_RECOVERY_MATCHED', {
        cacheKey: match.cacheKey,
        score: Math.round(match.score * 1000) / 1000,
        matchedUnits: match.matchedUnits,
        totalDomUnits: match.totalDomUnits,
        secondaryLanguage: this.effectiveSecondaryLanguage,
        videoId: context.videoId
      });

      // Build enriched requestInfo mirroring primary recovery
      const enrichedRequestInfo = {
        ...match.requestInfo,
        attributionReason: 'native-dom-match',
        attributedVideoId: context.videoId,
        originalCacheKey: match.cacheKey,
        originalParsedVideoId: parsedKey?.videoId || null,
        overlapScore: match.score,
        overlapSample: {
          domText: match.domText || '',
          ttmlText: match.cueText || '',
          timestamp: matchSample.timestamp
        },
        matchedAt: Date.now()
      };

      try {
        this.captureRawTTMLEvidence({
          cacheKey: match.cacheKey,
          rawContent: match.rawContent,
          requestInfo: enrichedRequestInfo,
          language: match.language,
          rawMetadata: match.rawMetadata
        });

        // Verify secondary slot became ready/current
        const secondaryReady = this.isLanguageSlotReady(this.effectiveSecondaryLanguage, 'secondary');
        if (secondaryReady) {
          this._secondaryRecoveryLastResult = {
            success: true,
            cacheKey: match.cacheKey,
            score: Math.round(match.score * 1000) / 1000,
            timestamp: Date.now()
          };
          this.recordDebugEvent('SECONDARY_DOM_RECOVERY_SUCCEEDED', {
            cacheKey: match.cacheKey,
            score: Math.round(match.score * 1000) / 1000
          });
          this.setLanguageAcquisitionResult('secondary', {
            success: true, languageCode: this.effectiveSecondaryLanguage,
            source: 'dom-recovery', selectedTrack: selected
          });
          return true;
        } else {
          this.recordDebugEvent('SECONDARY_DOM_RECOVERY_FAILED', {
            reason: 'secondary-not-ready-after-handle',
            cacheKey: match.cacheKey,
            secondarySubtitleCount: this.secondarySubtitles.length,
            hasMeta: !!this.secondarySubtitleMeta
          });
          this._secondaryRecoveryLastResult = {
            success: false,
            reason: 'secondary-not-ready-after-handle',
            cacheKey: match.cacheKey
          };
          return false;
        }
      } catch (error) {
        if (!isCurrent()) return false;
        this.recordDebugEvent('SECONDARY_DOM_RECOVERY_FAILED', {
          reason: 'handle-raw-ttml-error',
          error: error.message
        });
        this._secondaryRecoveryLastResult = {
          success: false,
          reason: 'handle-raw-ttml-error',
          error: error.message
        };
        return false;
      }
    } catch (error) {
      if (!isCurrent()) return false;
      this.recordDebugEvent('SECONDARY_DOM_RECOVERY_FAILED', {
        reason: 'unexpected-error',
        error: error.message
      });
      this._secondaryRecoveryLastResult = {
        success: false,
        reason: 'unexpected-error',
        error: error.message
      };
      return false;
    } finally {
      this._secondaryRecoveryInFlight = false;
      // 還原由同一 nativeWork 的最外層 finally 處理，避免巢狀 recovery 重複切軌。
    }
  }

  /**
   * Promotion Guard：判斷已解析的 TTML 是否應 promotion 到 active slot。
   * 避免 A 集末段 prefetch B 集字幕時覆蓋 A 集的 active slot。
   * 被拒絕的 TTML 仍保留在 interceptedSubtitles 中以供日後復原。
   *
   * @param {string} language - 語言代碼
   * @param {Array} subtitles - 解析後的字幕陣列
   * @param {Object} metadata - 包含 cacheKey、requestInfo、gate、playbackContext
   * @param {string} [role] - 'primary' 或 'secondary'，未指定時從 language 推導
   * @returns {{ promote: boolean, reason: string, existingSlotCacheKey: string|null }}
   */
  shouldPromoteParsedTTMLToActiveSlot(language, subtitles, metadata, role) {
    const currentContext = this.getCurrentPlaybackContext();

    // 若未指定 role，從 language 推導
    if (!role) {
      role = this.resolveLanguageRole(language);
    }

    // 硬性 invariant：任何帶 prefetch 歸屬的內容只能進到它指向的 viewable。
    const attribution = this.getRequestAttribution(metadata?.requestInfo);
    if (attribution && (!currentContext.videoId || attribution.viewableId !== String(currentContext.videoId))) {
      this.transitionMetrics.blockedWrongViewablePromotionCount += 1;
      this.recordDebugEvent('PROMOTION_BLOCKED_WRONG_VIEWABLE', {
        role,
        language,
        cacheKey: metadata?.cacheKey || null,
        attributedViewableId: attribution.viewableId,
        currentVideoId: currentContext.videoId || null
      });
      return { promote: false, reason: 'attributed-viewable-mismatch', existingSlotCacheKey: null };
    }

    const existingSubtitles = role === 'primary' ? this.primarySubtitles : this.secondarySubtitles;
    const existingMeta = role === 'primary' ? this.primarySubtitleMeta : this.secondarySubtitleMeta;

    const targetSlotReady = Array.isArray(existingSubtitles) && existingSubtitles.length > 0 && !!existingMeta;

    // 規則 1：若目標 slot 目前無 ready subtitle，允許 promotion
    if (!targetSlotReady) {
      return { promote: true, reason: 'slot-empty', existingSlotCacheKey: null };
    }

    const incomingCacheKey = metadata?.cacheKey;
    const existingCacheKey = existingMeta?.cacheKey || null;

    // 規則 2：若 target slot 已 ready，且 incoming cacheKey 等於現有 slot cacheKey，允許更新
    if (incomingCacheKey && existingCacheKey && incomingCacheKey === existingCacheKey) {
      return { promote: true, reason: 'same-cache-key-update', existingSlotCacheKey: existingCacheKey };
    }

    // 規則 4：允許 native-dom-match 歸屬的 entry 覆蓋已 ready slot
    if (metadata?.requestInfo?.attributionReason === 'native-dom-match' &&
        metadata?.requestInfo?.attributedVideoId === currentContext.videoId) {
      return { promote: true, reason: 'native-dom-match-attribution', existingSlotCacheKey: existingCacheKey };
    }

    // 規則 3：預設拒絕 promotion，保留 parsed cache
    return {
      promote: false,
      reason: 'active-slot-already-current',
      existingSlotCacheKey: existingCacheKey
    };
  }

  /**
   * 處理接收到的 raw TTML 數據 - 增加 videoID 驗證
   */
  captureTtmlEvidence(event, { resolveWaiters = false } = {}) {
    const { cacheKey, rawContent, requestInfo, language } = event;
    const rawMetadata = event.rawMetadata || event.metadata || requestInfo?.rawTtmlMetadata || null;
    const finish = (outcome) => {
      if (resolveWaiters) this.resolveAcquisitionWaiters(event);
      // 此處只喚醒復原：request 時的原生軌可能已還原到 primary，不能拿它排除候選。
      if (outcome.reason !== 'request-session-not-watch' && outcome.reason !== 'invalid-cache-key' &&
          this.matchesLanguageForAcquisition(language, this.effectiveSecondaryLanguage)) {
        this._secondaryRawCaptureSequence += 1;
        const pending = this._secondaryDomRetry;
        if (pending?.waitingForRaw && this.isSecondaryDomRetryCurrent(pending)) pending.waitingForRaw = false;
      }
      return outcome;
    };
    
    this.log(`接收到 raw TTML: ${language}, 緩存鍵: ${cacheKey}`);
    
    // 步驟1: 解析緩存鍵獲取 videoID
    const parsedKey = this.parseCacheKey(cacheKey);
    if (!parsedKey) {
      this.log(`無效的緩存鍵格式，跳過處理: ${cacheKey}`);
      return finish({ status: 'domain-rejected', category: 'gate', reason: 'invalid-cache-key' });
    }
    
    // 步驟2: 使用 PlaybackContext 與 request-time evidence 驗證字幕歸屬
    const gate = this.evaluateSubtitleGate(cacheKey, requestInfo);
    const currentVideoId = gate.currentVideoId;
    if (!currentVideoId) {
      this.log('無法獲取當前影片 ID，可能不在觀看頁面，跳過處理');
      this.recordDebugEvent('RAW_TTML_SKIPPED', {
        reason: 'missing-current-video-id',
        cacheKey,
        language
      });
      return finish({ status: 'domain-rejected', category: 'gate', reason: 'missing-current-video-id' });
    }

    if (!gate.accepted) {
      this.log('RAW TTML 不符合目前 PlaybackContext，丟棄避免覆蓋 UI:', gate);
      if (this.matchesLanguageForAcquisition(language, this.primaryLanguage)) {
        this.lastSubtitleMissingReasons.primary = `raw-ttml-gate-${gate.reason}`;
      }
      if (this.matchesLanguageForAcquisition(language, this.effectiveSecondaryLanguage)) {
        this.lastSubtitleMissingReasons.secondary = `raw-ttml-gate-${gate.reason}`;
      }
      this.recordDebugEvent('RAW_TTML_REJECTED_BY_GATE', {
        cacheKey,
        language,
        rawMetadata,
        gate
      });
      this.dispatchSubtitleReadinessChanged('raw-ttml-rejected-by-gate', { cacheKey, language, gate });
      if (gate.reason === 'playback-context-transitioning') {
        this.scheduleReloadAfterContextReady('raw-ttml-gate-transitioning', this.getCurrentPlaybackContext());
        return finish({ status: 'stale-context', reason: 'playback-context-transitioning' });
      }
      return finish({ status: 'domain-rejected', category: 'gate', reason: gate.reason });
    }
    
    // 步驟3: 驗證是否為當前影片的字幕
    // DOM match 歸屬與 manifest-prefetch attribution 即使 cacheKey videoId 不符，
    // 只要歸屬指向目前 viewable，仍視為當前影片。
    const isCurrentVideo = (parsedKey.videoId === currentVideoId) ||
      (gate.reason === 'accepted-native-dom-match') ||
      (gate.reason === 'accepted-manifest-prefetch-attribution');

    if (!isCurrentVideo) {
      this.log(`字幕屬於其他影片（可能是預載），僅緩存不立即處理:`, {
        緩存中的videoID: parsedKey.videoId,
        當前影片ID: currentVideoId,
        語言: language
      });
    } else {
      this.log(`✅ VideoID 驗證通過，處理當前影片字幕:`, {
        語言: language,
        videoID: currentVideoId,
        緩存鍵: cacheKey
      });
    }

    this.lastProcessedTTMLEvidence = {
      cacheKey,
      language,
      parsedVideoId: parsedKey.videoId,
      currentVideoId,
      isCurrentVideo,
      rawMetadata,
      playbackContext: this.getCurrentPlaybackContext(),
      gate,
      handledAt: Date.now()
    };

    this.recordDebugEvent('RAW_TTML_RECEIVED', this.lastProcessedTTMLEvidence);

    // 解析和儲存（無論是否為當前影片）
    try {
      const parseResult = parseSubtitle(rawContent);
      const { subtitles, regionConfigs } = parseResult;

      if (subtitles.length > 0) {
        const timeIndex = buildTimeIndex(subtitles);

        this.interceptedSubtitles.set(cacheKey, {
          subtitles: subtitles,
          requestInfo: requestInfo,
          rawMetadata,
          metadata: rawMetadata,
          language: language,
          timeIndex: timeIndex,
          regionConfigs: regionConfigs,
          playbackContext: this.getCurrentPlaybackContext(),
          gate,
          timestamp: Date.now()
        });

        if (resolveWaiters && !this.matchesLanguageForAcquisition(language, this.primaryLanguage)) {
          this.retryPrimaryAfterLiveTtml(gate);
        }

        this.log(`TTML解析完成: ${language}, 共 ${subtitles.length} 條字幕, ${Object.keys(regionConfigs).length} 個 region 配置`);

        // 只有當前影片才觸發即時處理
        if (isCurrentVideo) {
          // native-dom-match entries 允許 base-code language fallback（如 zh 匹配 zh-Hant）
          const domMatchLangOpts = (requestInfo?.attributionReason === 'native-dom-match' &&
            requestInfo?.attributedVideoId === currentVideoId) ?
            { allowGenericFallback: true } : {};

          if (this.matchesLanguageForAcquisition(language, this.primaryLanguage, domMatchLangOpts) && Object.keys(regionConfigs).length > 0) {
            this.log(`更新 netflix-player-adapter 的 region 配置 (主要語言: ${language})`);
            setRegionConfigs(regionConfigs);
          }

          // Promotion Guard：避免非當前影片的 TTML 覆蓋已 ready 的 active slot
          // 僅針對目標語言（primary/secondary）執行 guard；非目標語言不應產生誤判事件
          if (this.matchesLanguageForAcquisition(language, this.primaryLanguage, domMatchLangOpts) ||
              (this.matchesLanguageForAcquisition(language, this.effectiveSecondaryLanguage, domMatchLangOpts) && this.dualSubtitleEnabled)) {
            const promotionRole = this.resolveLanguageRole(language);
            const promotion = this.shouldPromoteParsedTTMLToActiveSlot(language, subtitles, {
              cacheKey,
              requestInfo,
              gate,
              playbackContext: this.getCurrentPlaybackContext(),
              rawMetadata
            }, promotionRole);

            if (!promotion.promote && !(this.dualSubtitleEnabled && !this.isSecondarySuppressed() &&
              this.matchesSelectedSecondaryTrack(language, { requestInfo }))) {
              this.recordDebugEvent('RAW_TTML_STORED_NOT_PROMOTED', {
                cacheKey,
                language,
                role: promotionRole,
                existingSlotCacheKey: promotion.existingSlotCacheKey,
                reason: promotion.reason,
                gate,
                currentTime: getCurrentTimestamp(),
                playbackContext: this.getCurrentPlaybackContext()
              });
              // 保留 parsed cache 在 interceptedSubtitles 中供日後復原用
              return finish({ status: 'retained', role: promotionRole });
            }

            this.checkAndProcessLanguage(language, subtitles, {
              cacheKey,
              timeIndex,
              playbackContext: this.getCurrentPlaybackContext(),
              gate,
              requestInfo,
              rawMetadata
            });
            return finish({ status: 'promoted', role: promotionRole });
          }
        }
        return finish({ status: 'retained' });
      } else {
        if (this.matchesLanguageForAcquisition(language, this.primaryLanguage)) {
          this.lastSubtitleMissingReasons.primary = 'parse-empty';
        }
        if (this.matchesLanguageForAcquisition(language, this.effectiveSecondaryLanguage)) {
          this.lastSubtitleMissingReasons.secondary = 'parse-empty';
        }
        this.dispatchSubtitleReadinessChanged('raw-ttml-parse-empty', { cacheKey, language });
        this.recordDebugEvent('RAW_TTML_PARSE_EMPTY', {
          cacheKey,
          language,
          rawMetadata,
          rawLength: rawContent?.length || 0,
          gate
        });
        return finish({ status: 'domain-rejected', category: 'parse', reason: 'empty' });
      }
    } catch (error) {
      console.error('解析 TTML 失敗');
      if (this.matchesLanguageForAcquisition(language, this.primaryLanguage)) {
        this.lastSubtitleMissingReasons.primary = 'parse-error';
      }
      if (this.matchesLanguageForAcquisition(language, this.effectiveSecondaryLanguage)) {
        this.lastSubtitleMissingReasons.secondary = 'parse-error';
      }
      this.dispatchSubtitleReadinessChanged('raw-ttml-parse-error', { cacheKey, language, reason: 'parse-error' });
      this.recordDebugEvent('RAW_TTML_PARSE_ERROR', {
        cacheKey,
        language,
        rawMetadata,
        rawLength: rawContent?.length || 0,
        reason: 'parse-error',
        gate
      });
      return finish({ status: 'domain-rejected', category: 'parse', reason: 'error' });
    }
  }

  retryPrimaryAfterLiveTtml(gate) {
    const lastPrimary = this.lastAcquisitionResults.primary;
    const context = lastPrimary?.diagnosis?.context;
    if (!this.isActive || lastPrimary?.reason !== 'timed-text-track-list-not-ready' ||
        lastPrimary.languageCode !== this.primaryLanguage || !context ||
        gate.reason !== 'accepted' || gate.contextState !== 'ready' ||
        !gate.requestSessionId || gate.requestSessionId !== gate.contextSessionId ||
        gate.evidenceConfidence !== 'high' || gate.evidenceVideoId !== gate.currentVideoId ||
        context.videoId !== gate.currentVideoId || context.sessionId !== gate.contextSessionId ||
        context.epoch !== gate.contextEpoch || this.isPrimarySubtitleSlotReady()) return;

    // 冷開時原生軌的字幕已到，但主要軌首次切換曾因清單為空而失敗：提前補試一次。
    const key = JSON.stringify([context.videoId, context.sessionId, context.epoch, this.primaryLanguage]);
    if (this._primaryTrackListRetryKey === key) return;
    this._primaryTrackListRetryKey = key;
    this.recordDebugEvent('PRIMARY_TRACK_LIST_RETRY_AFTER_LIVE_TTML');
    this.loadInterceptedSubtitles({ primaryOnly: true }).catch(error => {
      this.recordDebugEvent('PRIMARY_TRACK_LIST_RETRY_FAILED', { error: error.message });
    });
  }

  /**
   * 檢查並處理語言數據
   */
  checkAndProcessLanguage(language, subtitles, metadata = {}) {
    // native-dom-match entries 允許 base-code language fallback（如 zh 匹配 zh-Hant）
    const isDomMatchEntry = metadata?.requestInfo?.attributionReason === 'native-dom-match' &&
      metadata?.requestInfo?.attributedVideoId === this.getCurrentPlaybackContext()?.videoId;
    const langMatchOpts = isDomMatchEntry ? { allowGenericFallback: true } : {};

    // 每個 slot 各自做 promotion guard，主要 slot 拒絕不可吞掉同語言的不同次要軌。
    const canPromote = (role) => {
      const promotion = this.shouldPromoteParsedTTMLToActiveSlot(language, subtitles, metadata, role);
      if (!promotion.promote) {
        this.recordDebugEvent('RAW_TTML_STORED_NOT_PROMOTED', {
          cacheKey: metadata.cacheKey,
          language,
          role,
          existingSlotCacheKey: promotion.existingSlotCacheKey,
          reason: promotion.reason,
          gate: metadata.gate,
          currentTime: getCurrentTimestamp(),
          playbackContext: metadata.playbackContext || this.getCurrentPlaybackContext()
        });
      }
      return promotion.promote;
    };

    // 檢查是否是我們需要的語言（支援 base-code fallback）
    if (this.matchesLanguageForAcquisition(language, this.primaryLanguage, langMatchOpts) && canPromote('primary')) {
      this.noteAttributedPromotion('primary', metadata.cacheKey, metadata.requestInfo);
      this.primarySubtitles = subtitles;
      this.primaryTimeIndex = metadata.timeIndex || this.primaryTimeIndex;
      // 改用 createSubtitleSlotMeta 確保 attribution 欄位被記錄
      this.primarySubtitleMeta = this.createSubtitleSlotMeta(metadata.cacheKey, {
        requestInfo: metadata.requestInfo,
        rawMetadata: metadata.rawMetadata
      });
      this.primarySubtitleMeta.targetLanguage = this.primaryLanguage;
      this.reevaluateSecondarySuppression();
      this.lastSubtitleMissingReasons.primary = null;
      this.noteSlotReady('primary');
      this.dispatchSubtitleReadinessChanged('primary-slot-updated', {
        cacheKey: metadata.cacheKey || null,
        language
      });
      this.log(`主要語言字幕已更新: ${language} (目標: ${this.primaryLanguage})`);

      if (this.dualSubtitleEnabled && !this._primaryOnlyReload && !this.isSecondarySuppressed() &&
        !this.isLanguageSlotReady(this.effectiveSecondaryLanguage, 'secondary')) {
        this.recordDebugEvent('SECONDARY_ACQUISITION_TRIGGERED_AFTER_PRIMARY_READY', {
          language: this.effectiveSecondaryLanguage,
          primaryLanguage: this.primaryLanguage
        });
        this.ensureSecondaryLanguageAvailableOnce('primary-ready-trigger', {
          defaultLanguage: this.primaryLanguage,
          retryAudioListOnPrimaryReady: true
        }).catch(error => {
          this.log('Secondary acquisition triggered after primary ready failed:', error.message);
        });
      }
    }
    if (this.matchesSelectedSecondaryTrack(language, metadata) && this.dualSubtitleEnabled &&
      !this.isSecondarySuppressed() && canPromote('secondary')) {
      this.noteAttributedPromotion('secondary', metadata.cacheKey, metadata.requestInfo);
      this.secondarySubtitles = subtitles;
      this.secondaryTimeIndex = metadata.timeIndex || this.secondaryTimeIndex;
      // 改用 createSubtitleSlotMeta 確保 attribution 欄位被記錄
      this.secondarySubtitleMeta = this.createSubtitleSlotMeta(metadata.cacheKey, {
        requestInfo: metadata.requestInfo,
        rawMetadata: metadata.rawMetadata
      });
      this.secondarySubtitleMeta.isCC = this.selectedSecondaryTrack?.isCC || false;
      this.secondarySubtitleMeta.degraded = this.selectedSecondaryTrack?.degraded || false;
      this.lastSubtitleMissingReasons.secondary = null;
      this.noteSlotReady('secondary');
      this.dispatchSubtitleReadinessChanged('secondary-slot-updated', {
        cacheKey: metadata.cacheKey || null,
        language
      });
      this.log(`次要語言字幕已更新: ${language} (目標: ${this.effectiveSecondaryLanguage})`);
    } else if (isDomMatchEntry && !this.matchesLanguageForAcquisition(language, this.primaryLanguage, langMatchOpts)) {
      // DOM match entry 但語言仍無法匹配 — 記錄診斷事件以利除錯
      this.primaryDiscovery.lastFailureReason = 'language-mismatch';
      this.recordDebugEvent('PRIMARY_DISCOVERY_LANGUAGE_MISMATCH', {
        language,
        primaryLanguage: this.primaryLanguage,
        secondaryLanguage: this.effectiveSecondaryLanguage,
        cacheKey: metadata.cacheKey
      });
    }
  }

  /**
   * 清理舊影片的緩存數據
   */
  cleanupOldVideoCache(currentVideoId) {
    if (!currentVideoId) {
      this.log('無法清理緩存：當前影片 ID 為空');
      return;
    }
    
    let cleanedCount = 0;
    let preservedDomMatchCount = 0;
    let preservedAttributionCount = 0;
    const keysToDelete = [];
    
    // 遍歷所有緩存，找出不屬於當前影片的數據
    for (const [cacheKey, data] of this.interceptedSubtitles) {
      const parsedKey = this.parseCacheKey(cacheKey);
      if (parsedKey && parsedKey.videoId !== currentVideoId) {
        const requestInfo = data?.requestInfo || {};
        // 換集時，預載資料的 key 仍是上一集；attribution 指向新集時必須保留。
        const attribution = this.getRequestAttribution(requestInfo);
        if (attribution && attribution.viewableId === String(currentVideoId)) {
          preservedAttributionCount++;
          this.recordDebugEvent('CACHE_PREFETCH_ATTRIBUTION_PRESERVED', {
            cacheKey,
            attributedViewableId: attribution.viewableId,
            cacheKeyVideoId: parsedKey.videoId,
            currentVideoId,
            language: data?.language || null
          });
          continue; // 保留此 entry
        }
        // DOM match 歸屬且 attributedVideoId 為目前影片者應保留
        if (requestInfo.attributionReason === 'native-dom-match' &&
            requestInfo.attributedVideoId === currentVideoId) {
          preservedDomMatchCount++;
          this.recordDebugEvent('CACHE_DOM_MATCH_PRESERVED', {
            cacheKey,
            attributedVideoId: requestInfo.attributedVideoId,
            cacheKeyVideoId: parsedKey.videoId,
            currentVideoId,
            language: data?.language || null
          });
          continue; // 保留此 entry
        }
        keysToDelete.push(cacheKey);
        cleanedCount++;
      }
    }
    
    // 刪除舊數據
    keysToDelete.forEach(key => {
      this.interceptedSubtitles.delete(key);
      this.log(`清理舊影片緩存: ${key}`);
    });
    
    if (cleanedCount > 0 || preservedDomMatchCount > 0 || preservedAttributionCount > 0) {
      this.log(`✅ 已清理 ${cleanedCount} 個舊影片的緩存數據，保留了 ${preservedDomMatchCount} 個 DOM match、${preservedAttributionCount} 個 prefetch attribution 歸屬的緩存`);
      
      // 清理後重置當前字幕數據（如果它們不屬於當前影片）
      this.validateCurrentSubtitles(currentVideoId);
    } else {
      this.log('無需清理緩存，所有數據都屬於當前影片');
    }
  }

  /**
   * 驗證當前字幕數據是否屬於當前影片
   */
  validateCurrentSubtitles(currentVideoId) {
    // 檢查主要語言字幕
    if (this.primarySubtitles.length > 0) {
      const isValid = this.isSubtitlesValidForVideo(this.primaryLanguage, currentVideoId);
      if (!isValid) {
        this.log(`主要語言字幕不屬於當前影片，清空: ${this.primaryLanguage}`);
        this.primarySubtitles = [];
        this.primaryTimeIndex = null;
        this.primarySubtitleMeta = null;
      }
    }
    
    // 檢查次要語言字幕
    if (this.secondarySubtitles.length > 0) {
      const isValid = this.isSubtitlesValidForVideo(this.effectiveSecondaryLanguage, currentVideoId);
      if (!isValid) {
        this.log(`次要語言字幕不屬於當前影片，清空: ${this.effectiveSecondaryLanguage}`);
        this.secondarySubtitles = [];
        this.secondaryTimeIndex = null;
        this.secondarySubtitleMeta = null;
      }
    }
  }

  /**
   * 檢查指定語言的字幕是否屬於當前影片
   */
  isSubtitlesValidForVideo(language, currentVideoId) {
    for (const [cacheKey, data] of this.interceptedSubtitles) {
      const parsedKey = this.parseCacheKey(cacheKey);
      if (!parsedKey) continue;

      // DOM match 歸屬的 entry 即使 cacheKey videoId 不同仍視為有效
      const requestInfo = data?.requestInfo || {};
      const isDomMatch = requestInfo.attributionReason === 'native-dom-match' &&
        requestInfo.attributedVideoId === currentVideoId;
      const attribution = this.getRequestAttribution(requestInfo);
      const isAttributed = !!attribution && attribution.viewableId === String(currentVideoId);
      const videoIdMatch = parsedKey.videoId === currentVideoId || isDomMatch || isAttributed;

      if (videoIdMatch &&
          this.matchesLanguageForAcquisition(parsedKey.language, language) &&
          this.isSubtitleEntryCurrent(cacheKey, data)) {
        return true;
      }
    }
    return false;
  }

  // 設置事件處理器
  setupEventHandlers() {
    this.disposeInternalEventHandlers();

    this._internalEventDisposers.push(registerInternalEventHandler('SUBTITLE_RENDERED', (event) => {
      const context = this.getCurrentPlaybackContext();
      if (!this.isActive || event.source !== 'ui-manager' || event.mode !== 'intercept' ||
          event.renderGeneration !== this._renderGeneration || !event.hasPrimaryText || this._hasSubpalEverShownSubtitle) {
        return;
      }
      if (event.videoId !== context.videoId) {
        this.recordDebugEvent('UI_RENDER_ACK_REJECTED', {
          reason: 'video-id-mismatch',
          renderedVideoId: event.videoId,
          contextVideoId: context.videoId,
          renderGeneration: event.renderGeneration
        });
        return;
      }
      if (!this.getSubtitleReadinessSnapshot().primary.ready) {
        return;
      }
      this._hasSubpalEverShownSubtitle = true;
      this.dispatchSubtitleReadinessChanged('first-subtitle-rendered');
    }));

    // 監聽影片 ID 變化事件
    this._internalEventDisposers.push(registerInternalEventHandler('VIDEO_ID_CHANGED', async (event) => {
      const newVideoId = event.newVideoId || event.videoId;
      const oldVideoId = event.oldVideoId;

      // 換片先撤銷舊影片的 pending render；成功顯示旗標不可跨影片沿用。
      this._renderGeneration += 1;
      this._hasSubpalEverShownSubtitle = false;
      this.lastRenderedSubtitle = null;
      this.beginTransitionMetrics(newVideoId);
      dispatchInternalEvent({
        type: 'SUBTITLE_RENDER_RESET',
        renderGeneration: this._renderGeneration,
        videoId: newVideoId,
        reason: 'video-id-changed'
      });

      this.log(`檢測到影片切換: ${oldVideoId} -> ${newVideoId}`);

      // 步驟1: 清理舊影片的緩存數據
      this.cleanupOldVideoCache(newVideoId);
      this.clearAcquisitionWaiters('video-id-changed');
      this._secondaryAcquisitionInFlight = null;
      this.lastSubtitleMissingReasons.primary = 'video-id-changed-primary-not-ready';
      this.lastSubtitleMissingReasons.secondary = 'video-id-changed-secondary-not-ready';
      this.dispatchSubtitleReadinessChanged('video-id-changed', { oldVideoId, newVideoId });

      // 步驟2: 重新載入字幕數據（覆用現有邏輯）
      // loadInterceptedSubtitles() 已包含完整的緩存檢查、分析和載入流程
      if (this.isActive) {
        this.log('重新載入字幕數據以確保使用正確的字幕檔...');
        await this.loadInterceptedSubtitles();

        // VIDEO_ID_CHANGED 後 primary 仍未就緒，嘗試啟動 discovery
        if (!this.isLanguageSlotReady(this.primaryLanguage, 'primary')) {
          this.tryStartPrimaryDiscovery('video-id-changed');
        }
      }
    }));

    // PlaybackContext 可能在 TTML 回來後才從 transitioning 變成 ready。
    // ready 後重新掃 page script raw TTML cache，避免已攔到的字幕被早期 gate 永久錯過。
    this._internalEventDisposers.push(registerInternalEventHandler('PLAYBACK_CONTEXT_CHANGED', (event) => {
      const context = event.context;
      if (context) this.syncSecondaryContext(context);
      void this.publishSecondaryRuntimeStatus();
      if (!this.isActive || context?.state !== 'ready' || !context.videoId) {
        return;
      }

      // ★ A: context ready 時立即嘗試啟動 primary discovery，不等 scheduleReload 的漫長流程
      this.tryStartPrimaryDiscovery('early-context-ready');

      this.scheduleReloadAfterContextReady(event.reason, context);
    }));

    // CHANGED 在 context 沒變時不發事件；有限 retry 必須接真正的 3 秒 poll。
    this._internalEventDisposers.push(registerInternalEventHandler('PLAYBACK_CONTEXT_POLLED', async () => {
      void this.publishSecondaryRuntimeStatus();
      if (!this.isActive || !this.dualSubtitleEnabled) return;
      try {
        if (await this.retryDeferredSecondaryDomRecovery()) return;
        if (this.configuredSecondaryLanguage === 'auto') {
          await this.ensureSecondaryLanguageAvailableOnce('context-poll', { retryAuto: true });
        } else {
          const pending = this._manualSecondaryTrackListRetry;
          if (!pending || !this.isSecondaryWorkCurrent(pending.work) || document.querySelector('video')?.paused) return;
          const revision = this.getCurrentPlaybackContext().trackListRevision;
          if (pending.used && (revision == null || pending.revision === revision)) return;
          pending.revision = revision ?? pending.revision;
          pending.used = true;
          await this.ensureSecondaryLanguageAvailableOnce('track-list-retry');
        }
      } catch (error) {
        this.recordDebugEvent('SECONDARY_POLL_FAILED', { error: error.message });
      }
    }));

    this._internalEventDisposers.push(registerInternalEventHandler('PLAYER_STATE_CHANGED', (event) => {
      const currentVideoId = getVideoId();
      if (!this.isActive || event.state !== 'seeked' || event.videoId !== currentVideoId) {
        return;
      }

      this._renderGeneration += 1;
      dispatchInternalEvent({
        type: 'SUBTITLE_RENDER_RESET',
        renderGeneration: this._renderGeneration,
        videoId: currentVideoId,
        targetTimestamp: event.timestamp,
        reason: 'seeked'
      });
      this.lastRenderedSubtitle = null;
      this.updateSubtitleDisplay();
    }));
  }

  disposeInternalEventHandlers() {
    for (const dispose of this._internalEventDisposers) {
      dispose();
    }
    this._internalEventDisposers = [];
  }

  log(message, ...args) {
    if (this.debug) {
      console.log(`[SubtitleInterceptor] ${message}`, ...args);
    }
  }
}

export { SubtitleInterceptor };
