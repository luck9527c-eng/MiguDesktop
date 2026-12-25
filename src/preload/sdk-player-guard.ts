/**
 * Self-contained guard for Migu's `@migusdk` web player singleton (`WP`).
 *
 * Why this exists:
 * `@migusdk`'s `next()` / `prev()` / `playIndex()` mutate `player.currentIndex`
 * synchronously BEFORE awaiting `load(song)` (`getSongMedia`), and have no
 * concurrency guard, timeout, or failure rollback:
 * 1. When a track in the queue fails `getSongMedia` (VIP-only, no copyright,
 *    network error), `audioEngine.load()` is never called so the old song keeps
 *    playing, while `statechange` / `timeupdate` immediately report
 *    `currentModel = songList[currentIndex]` (the failed new song), causing
 *    Migu's footer and MiguDesktop's taskbar lyrics to show the new song while
 *    the old song keeps playing.
 * 2. When two track switches overlap (e.g. clicking Next twice quickly) and the
 *    earlier `getSongMedia` resolves after the later one, the stale load
 *    overwrites `audioEngine.load(olderUrl)` + `play()` while `currentIndex`
 *    stays on the later song — permanently desyncing audio from UI/taskbar.
 *
 * IMPORTANT: `installSdkPlayerGuard` is serialized with
 * `Function.prototype.toString()` and injected into the page's main world, so
 * its body MUST stay completely self-contained (zero outer imports/closures).
 */

export interface SdkSongLike {
  id?: string | number;
  songId?: string | number;
  songName?: string;
  name?: string;
  title?: string;
  imgSrc?: string;
  singers?: unknown;
  singerList?: unknown;
  singerName?: unknown;
  copyrightId?: string;
}

export interface SdkMediaLike {
  ok?: boolean;
  audioUrl?: string;
  audioFormatType?: string;
  lrcUrl?: string;
  formatLrcUrl?: string;
  auditionsLength?: number;
  cannotCode?: string | number;
  dialogInfo?: Record<string, unknown> | null;
  song?: SdkSongLike | null;
}

export interface SdkAudioEngineLike {
  load: (url: string) => void;
  setLoop?: (loop: boolean) => void;
  getOriginAudio?: () => HTMLMediaElement | null;
  audio?: HTMLMediaElement | null;
  emit?: (event: string, ...args: unknown[]) => void;
}

export interface SdkPlayerLike {
  songList?: SdkSongLike[];
  currentIndex?: number;
  mode?: number;
  history?: Set<string>;
  error?: unknown;
  currentInfo?: {
    currentModel?: SdkSongLike | null;
    currentMedia?: SdkMediaLike | null;
    currentIndex?: number;
    formatLrcUrl?: string;
  };
  audioEngine?: SdkAudioEngineLike;
  load: (model: unknown) => Promise<unknown>;
  play: () => unknown;
  pause: () => unknown;
  playIndex?: (index: number) => Promise<unknown>;
  next?: () => unknown;
  prev?: () => unknown;
}

export interface SdkPlayerGuardHooks {
  onTrackCommitted?: () => void;
  loadTimeoutMs?: number;
}

type SwitchDirection = -1 | 0 | 1;

interface CommittedSnapshot {
  index: number;
  model: SdkSongLike | null;
  media: SdkMediaLike | null | undefined;
  formatLrcUrl: string | undefined;
}

/**
 * Installs a serialized, latest-wins, timeout-protected, rollback-safe switch
 * guard on Migu's `@migusdk` player instance. Idempotent: calling twice is a
 * no-op.
 *
 * Keep this function 100% self-contained (no imports or outer references) so
 * it can be serialized via `.toString()` into the page's main world.
 */
export function installSdkPlayerGuard(
  player: SdkPlayerLike,
  hooks?: SdkPlayerGuardHooks,
): boolean {
  if (!player || typeof player !== 'object') return false;
  const record = player as unknown as Record<string, unknown>;
  const GUARD_KEY = '__miguDesktopSwitchGuardInstalled';
  const SWITCH_IN_FLIGHT_KEY = '__miguDesktopSwitchInFlight';
  const SWITCH_PENDING_KEY = '__miguDesktopSwitchPending';
  if (record[GUARD_KEY] === true) return true;
  if (
    typeof player.load !== 'function' ||
    typeof player.play !== 'function' ||
    !player.audioEngine ||
    typeof player.audioEngine.load !== 'function'
  ) {
    return false;
  }

  try {
    Object.defineProperty(record, GUARD_KEY, {
      value: true,
      configurable: false,
      enumerable: false,
      writable: false,
    });
  } catch {
    record[GUARD_KEY] = true;
  }

  const MODE_LOOP = 1;
  const MODE_RANDOM = 2;
  const MAX_SKIP_ATTEMPTS = 8;
  const DEFAULT_LOAD_TIMEOUT_MS = 10_000;
  const loadTimeoutMs =
    hooks &&
    typeof hooks.loadTimeoutMs === 'number' &&
    Number.isFinite(hooks.loadTimeoutMs) &&
    hooks.loadTimeoutMs > 0
      ? hooks.loadTimeoutMs
      : DEFAULT_LOAD_TIMEOUT_MS;

  const origLoad = player.load.bind(player);
  const origPlay = player.play.bind(player);
  const origAudioEngineLoad = player.audioEngine.load.bind(player.audioEngine);
  const origSetLoop =
    typeof player.audioEngine.setLoop === 'function'
      ? player.audioEngine.setLoop.bind(player.audioEngine)
      : null;

  const getOriginAudio = (): HTMLMediaElement | null => {
    try {
      if (typeof player.audioEngine?.getOriginAudio === 'function') {
        return player.audioEngine.getOriginAudio();
      }
      return player.audioEngine?.audio ?? null;
    } catch {
      return null;
    }
  };

  const getSongList = (): SdkSongLike[] =>
    Array.isArray(player.songList) ? player.songList : [];

  const toIdString = (value: unknown): string => {
    if (typeof value === 'string') return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return '';
  };

  const normalizeMediaUrl = (raw: unknown): string => {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    try {
      const base =
        typeof location !== 'undefined' && typeof location.href === 'string'
          ? location.href
          : 'https://music.migu.cn/';
      const parsed = new URL(trimmed, base);
      if (parsed.protocol === 'http:') parsed.protocol = 'https:';
      return parsed.href;
    } catch {
      return trimmed.replace(/^http:\/\//i, 'https://');
    }
  };

  const getValidIndex = (raw: unknown, length: number): number => {
    if (length <= 0) return 0;
    const n =
      typeof raw === 'number' && Number.isFinite(raw) ? Math.trunc(raw) : 0;
    if (n < 0) return 0;
    if (n >= length) return length - 1;
    return n;
  };

  const syncCurrentInfo = (index: number, model: SdkSongLike | null): void => {
    player.currentIndex = index;
    if (player.currentInfo && typeof player.currentInfo === 'object') {
      player.currentInfo.currentIndex = index;
      if (model) player.currentInfo.currentModel = model;
    }
  };

  const resolveCommittedIndex = (): number => {
    const list = getSongList();
    if (list.length === 0) return 0;
    const currentIdx = getValidIndex(player.currentIndex, list.length);
    const media = player.currentInfo?.currentMedia;
    const audio = getOriginAudio();
    const audioSrc = normalizeMediaUrl(
      audio ? audio.currentSrc || audio.src || '' : '',
    );
    const mediaAudioUrl = normalizeMediaUrl(media?.audioUrl);
    const mediaSongId = toIdString(media?.song?.id ?? media?.song?.songId);
    const urlsCompatible =
      !audioSrc || !mediaAudioUrl || audioSrc === mediaAudioUrl;

    if (mediaSongId && urlsCompatible) {
      // Preserve the current slot first so duplicate tracks in a playlist never
      // snap back to their first occurrence.
      const atCurrent = list[currentIdx];
      if (
        atCurrent &&
        (toIdString(atCurrent.id) === mediaSongId ||
          toIdString(atCurrent.songId) === mediaSongId)
      ) {
        return currentIdx;
      }
      const idx = list.findIndex(
        (item) =>
          item &&
          (toIdString(item.id) === mediaSongId ||
            toIdString(item.songId) === mediaSongId),
      );
      if (idx >= 0) return idx;
    }
    return currentIdx;
  };

  const captureCommittedSnapshot = (): CommittedSnapshot => {
    const list = getSongList();
    const index = resolveCommittedIndex();
    return {
      index,
      model: list[index] ?? player.currentInfo?.currentModel ?? null,
      media: player.currentInfo?.currentMedia,
      formatLrcUrl: player.currentInfo?.formatLrcUrl,
    };
  };

  const restoreState = (snapshot: CommittedSnapshot): void => {
    try {
      const list = getSongList();
      const safeIndex = getValidIndex(snapshot.index, list.length);
      const model = list[safeIndex] ?? snapshot.model;
      syncCurrentInfo(safeIndex, model);
      if (player.currentInfo && typeof player.currentInfo === 'object') {
        if (snapshot.media !== undefined) {
          player.currentInfo.currentMedia = snapshot.media;
        }
        if (snapshot.formatLrcUrl !== undefined) {
          player.currentInfo.formatLrcUrl = snapshot.formatLrcUrl;
        }
      }
    } catch {
      // Restoring player state must never throw during teardown/recovery.
    }
  };

  const recordRandomHistory = (
    committedIndex: number,
    previousBaseIndex: number,
  ): void => {
    if (player.mode !== MODE_RANDOM) return;
    const history = player.history instanceof Set ? player.history : null;
    if (!history) return;
    const list = getSongList();
    const prevId = toIdString(list[previousBaseIndex]?.id);
    if (prevId) history.add(prevId);
    const chosenId = toIdString(list[committedIndex]?.id);
    if (chosenId) {
      if (history.size >= list.length && !history.has(chosenId)) {
        history.clear();
        if (prevId) history.add(prevId);
      }
      history.add(chosenId);
    }
  };

  // Pure index selector: never mutates `player.history` so failed candidates
  // do not pollute random history before a track actually commits.
  const pickNextIndex = (
    baseIndex: number,
    direction: -1 | 1,
    tried?: Set<number>,
  ): number => {
    const list = getSongList();
    const len = list.length;
    if (len <= 0) return -1;
    if (len === 1) return tried && tried.has(0) ? -1 : 0;

    if (player.mode === MODE_RANDOM) {
      const history = player.history instanceof Set ? player.history : null;
      const untried: number[] = [];
      for (let i = 0; i < len; i += 1) {
        if (tried && tried.has(i)) continue;
        untried.push(i);
      }
      if (untried.length === 0) return -1;
      const nonBaseUntried = untried.filter((i) => i !== baseIndex);
      const candidates = nonBaseUntried.length > 0 ? nonBaseUntried : untried;
      let pool = candidates;
      if (history) {
        const unvisited = candidates.filter((i) => {
          const id = toIdString(list[i]?.id);
          return !id || !history.has(id);
        });
        if (unvisited.length > 0) pool = unvisited;
      }
      return pool[Math.floor(Math.random() * pool.length)] ?? candidates[0]!;
    }

    const step = direction < 0 ? -1 : 1;
    let candidate = (baseIndex + step + len) % len;
    if (!tried) return candidate;
    for (let i = 0; i < len; i += 1) {
      if (!tried.has(candidate)) return candidate;
      candidate = (candidate + step + len) % len;
    }
    return -1;
  };

  const notifyCommitted = (): void => {
    try {
      hooks?.onTrackCommitted?.();
    } catch {
      // Never break playback on bridge hook error.
    }
  };

  let switchInFlight = false;
  let pendingRequest: { index: number; direction: SwitchDirection } | null =
    null;
  let desiredIndex: number | null = null;
  let activeCandidateIndex: number | null = null;
  let loadedThisAttempt = false;
  let activeAttemptTimedOut = false;
  let orphanedLoads = 0;
  let externalLoadDepth = 0;
  let committed: CommittedSnapshot = captureCommittedSnapshot();
  let lastRolledBackEndedSrc = '';
  let drainPromise: Promise<void> | null = null;

  const setSwitchFlags = (inFlight: boolean): void => {
    record[SWITCH_IN_FLIGHT_KEY] = inFlight;
    record[SWITCH_PENDING_KEY] = pendingRequest !== null;
  };

  // Track external `player.load(model)` calls (e.g. audio quality hot-reload)
  // so `guardedAudioEngineLoad` never confuses them with an active switch.
  player.load = async function guardedExternalLoad(
    model: unknown,
  ): Promise<unknown> {
    externalLoadDepth += 1;
    try {
      return await origLoad(model);
    } finally {
      externalLoadDepth = Math.max(0, externalLoadDepth - 1);
    }
  };

  // Intercept audioEngine.load so currentIndex only flips once getSongMedia
  // succeeds with a real audioUrl, and superseded/timed-out loads never
  // overwrite the active audio stream.
  player.audioEngine.load = function guardedAudioEngineLoad(url: string): void {
    if (externalLoadDepth > 0) {
      if (switchInFlight || pendingRequest !== null) {
        // User initiated a track switch while an audio-quality reload was in
        // flight; drop the stale quality reload so it cannot overwrite the new
        // track.
        return;
      }
      origAudioEngineLoad(url);
      return;
    }
    if (activeCandidateIndex !== null) {
      if (pendingRequest !== null || activeAttemptTimedOut) {
        // A newer track switch arrived or this load timed out; drop this stale
        // audio load so it cannot overwrite newer audio.
        return;
      }
      const list = getSongList();
      syncCurrentInfo(activeCandidateIndex, list[activeCandidateIndex] ?? null);
      loadedThisAttempt = true;
      lastRolledBackEndedSrc = '';
      origAudioEngineLoad(url);
      return;
    }
    if (orphanedLoads > 0) {
      // Drop late audio load from a previously timed-out switch attempt.
      return;
    }
    lastRolledBackEndedSrc = '';
    origAudioEngineLoad(url);
  };

  const loadModelWithTimeout = (
    model: SdkSongLike,
  ): Promise<{ timedOut: boolean; error: unknown | null }> =>
    new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        timedOut = true;
        activeAttemptTimedOut = true;
        orphanedLoads += 1;
        resolve({ timedOut: true, error: new Error('switch-load-timeout') });
      }, loadTimeoutMs);

      const loadPromise = Promise.resolve().then(() => origLoad(model));
      loadPromise.then(
        () => {
          if (settled) {
            if (timedOut) {
              orphanedLoads = Math.max(0, orphanedLoads - 1);
              // Undo late `currentInfo.currentMedia` write from the timed-out load.
              if (!switchInFlight) {
                restoreState(committed);
                notifyCommitted();
              }
            }
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve({ timedOut: false, error: null });
        },
        (error: unknown) => {
          if (settled) {
            if (timedOut) {
              orphanedLoads = Math.max(0, orphanedLoads - 1);
            }
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve({ timedOut: false, error });
        },
      );
    });

  const advanceCandidate = (
    candidateIndex: number,
    direction: SwitchDirection,
    tried: Set<number>,
  ): number => {
    if (direction === 0) return -1;
    const nextIdx = pickNextIndex(candidateIndex, direction, tried);
    if (nextIdx >= 0) desiredIndex = nextIdx;
    return nextIdx;
  };

  const drainSwitchQueue = async (): Promise<void> => {
    if (switchInFlight) return;
    switchInFlight = true;
    setSwitchFlags(true);

    committed = captureCommittedSnapshot();
    let needsRestore = false;

    try {
      while (pendingRequest !== null) {
        const req = pendingRequest;
        pendingRequest = null;
        setSwitchFlags(true);

        const list = getSongList();
        if (list.length === 0) break;

        const baseBeforeSwitch = committed.index;
        const tried = new Set<number>();
        let candidateIndex = getValidIndex(req.index, list.length);
        // Never wrap auto-skip back onto the already-playing track (restarting
        // it from 0:00) when every other track in the queue fails to load.
        if (
          req.direction !== 0 &&
          list.length > 1 &&
          candidateIndex !== committed.index
        ) {
          tried.add(committed.index);
        }
        const maxAttempts =
          req.direction === 0
            ? 1
            : Math.min(list.length, MAX_SKIP_ATTEMPTS);

        for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
          if (pendingRequest !== null) break;
          const currentList = getSongList();
          if (
            candidateIndex < 0 ||
            candidateIndex >= currentList.length ||
            tried.has(candidateIndex)
          ) {
            break;
          }
          tried.add(candidateIndex);
          const model = currentList[candidateIndex];
          if (!model) break;

          activeCandidateIndex = candidateIndex;
          loadedThisAttempt = false;
          activeAttemptTimedOut = false;

          const outcome = await loadModelWithTimeout(model);
          activeCandidateIndex = null;

          if (outcome.error !== null) {
            needsRestore = true;
            if (pendingRequest !== null) break;
            const fallbackIdx = advanceCandidate(
              candidateIndex,
              req.direction,
              tried,
            );
            if (fallbackIdx < 0) break;
            candidateIndex = fallbackIdx;
            continue;
          }

          if (pendingRequest !== null) {
            // `origLoad` already wrote `currentInfo.currentMedia` even though
            // `guardedAudioEngineLoad` dropped the audio load; mark dirty so
            // `committed` is restored if the newer switch fails.
            needsRestore = true;
            break;
          }

          if (loadedThisAttempt) {
            committed = {
              index: candidateIndex,
              model,
              media: player.currentInfo?.currentMedia,
              formatLrcUrl: player.currentInfo?.formatLrcUrl,
            };
            needsRestore = false;
            lastRolledBackEndedSrc = '';

            syncCurrentInfo(candidateIndex, model);
            recordRandomHistory(candidateIndex, baseBeforeSwitch);
            try {
              const playRes = origPlay();
              if (
                playRes &&
                typeof (playRes as Promise<unknown>).catch === 'function'
              ) {
                (playRes as Promise<unknown>).catch(() => undefined);
              }
            } catch {
              // Ignore autoplay rejections.
            }
            notifyCommitted();
            break;
          }

          // `origLoad` resolved without calling `audioEngine.load`.
          needsRestore = true;
          const fallbackIdx = advanceCandidate(
            candidateIndex,
            req.direction,
            tried,
          );
          if (fallbackIdx < 0) break;
          candidateIndex = fallbackIdx;
        }
      }

      if (needsRestore) {
        const audio = getOriginAudio();
        if (audio && audio.ended) {
          lastRolledBackEndedSrc = normalizeMediaUrl(
            audio.currentSrc || audio.src || '',
          );
        }
        restoreState(committed);
        notifyCommitted();
      }
    } finally {
      activeCandidateIndex = null;
      activeAttemptTimedOut = false;
      desiredIndex = null;
      switchInFlight = false;
      drainPromise = null;
      setSwitchFlags(false);
      if (pendingRequest !== null) {
        drainPromise = drainSwitchQueue().catch(() => undefined);
      }
    }
  };

  const scheduleSwitch = (
    targetIndex: number,
    direction: SwitchDirection,
  ): Promise<void> => {
    const list = getSongList();
    if (list.length === 0) return Promise.resolve();
    const safeIndex = getValidIndex(targetIndex, list.length);
    desiredIndex = safeIndex;
    pendingRequest = { index: safeIndex, direction };
    setSwitchFlags(switchInFlight);
    if (!switchInFlight) {
      drainPromise = drainSwitchQueue().catch(() => undefined);
    }
    return drainPromise ?? Promise.resolve();
  };

  const stepDirection = (direction: -1 | 1): Promise<void> => {
    const list = getSongList();
    if (list.length === 0) return Promise.resolve();
    const base =
      desiredIndex !== null
        ? desiredIndex
        : switchInFlight
          ? committed.index
          : resolveCommittedIndex();
    const nextIdx = pickNextIndex(base, direction);
    if (nextIdx < 0) return Promise.resolve();
    if (origSetLoop) origSetLoop(player.mode === MODE_LOOP);
    return scheduleSwitch(nextIdx, direction);
  };

  player.playIndex = function guardedPlayIndex(index: number): Promise<void> {
    const list = getSongList();
    if (list.length === 0) return Promise.resolve();
    const audio = getOriginAudio();
    const audioSrc = normalizeMediaUrl(
      audio ? audio.currentSrc || audio.src || '' : '',
    );
    const currentCommitted = switchInFlight
      ? committed.index
      : resolveCommittedIndex();
    if (!switchInFlight) {
      committed = captureCommittedSnapshot();
      player.currentIndex = currentCommitted;
    }
    // If the SDK's own bound `ended` listener called original `next()`, it
    // already incremented `player.currentIndex` before invoking `playIndex`.
    // Only treat `audio.ended` as auto-advance if it has not already rolled
    // back for this same ended audio stream.
    const autoAdvancing = Boolean(
      audio &&
        audio.ended &&
        (!lastRolledBackEndedSrc || audioSrc !== lastRolledBackEndedSrc),
    );
    return scheduleSwitch(index, autoAdvancing ? 1 : 0);
  };

  player.next = function guardedNext(): Promise<void> {
    return stepDirection(1);
  };

  player.prev = function guardedPrev(): Promise<void> {
    return stepDirection(-1);
  };

  return true;
}
