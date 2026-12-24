import type { MiniPlayerApi } from '../../shared/ipc';
import type { PlaybackState } from '../../shared/types';

declare global {
  interface Window {
    miguMiniPlayer: MiniPlayerApi;
  }
}

const api = window.miguMiniPlayer;

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing Mini Player element: #${id}`);
  return element as T;
}

const cover = byId<HTMLDivElement>('cover');
const coverImg = byId<HTMLImageElement>('cover-img');
const titleEl = byId<HTMLDivElement>('title');
const artistEl = byId<HTMLDivElement>('artist');
const playBtn = byId<HTMLButtonElement>('play-btn');
const playIcon = playBtn.querySelector<SVGElement>('.ico-play');
const pauseIcon = playBtn.querySelector<SVGElement>('.ico-pause');
const prevBtn = byId<HTMLButtonElement>('prev-btn');
const nextBtn = byId<HTMLButtonElement>('next-btn');
const restoreBtn = byId<HTMLButtonElement>('restore-btn');
const hideBtn = byId<HTMLButtonElement>('hide-btn');
const progress = byId<HTMLDivElement>('progress');
const progressFill = byId<HTMLDivElement>('progress-fill');

let currentState: PlaybackState = {
  title: '',
  artist: '',
  coverUrl: '',
  isPlaying: false,
  currentTime: 0,
  duration: 0,
  canControl: false,
  updatedAt: 0,
};
let receivedEvent = false;
let loadedCoverUrl = '';
let failedCoverUrl = '';
let scrubbingPointerId: number | null = null;
let scrubTargetTime: number | null = null;

let lastTitle: string | null = null;
let lastArtist: string | null = null;
let lastPlaying: boolean | null = null;
let lastControllable: boolean | null = null;
let lastProgressScale: string | null = null;
let lastProgressNow: string | null = null;
let lastProgressText: string | null = null;
let lastSeekable: boolean | null = null;

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function run(action: () => Promise<void>): void {
  void action().catch((error: unknown) => {
    console.warn('[MiguDesktop Mini Player] IPC action failed:', formatError(error));
  });
}

function isSeekable(state: PlaybackState = currentState): boolean {
  return (
    state.canControl === true &&
    Number.isFinite(state.duration) &&
    state.duration > 0
  );
}

function renderCover(url: string): void {
  const desired = url.trim();
  if (!desired) {
    if (loadedCoverUrl || failedCoverUrl || coverImg.hasAttribute('src')) {
      loadedCoverUrl = '';
      failedCoverUrl = '';
      cover.classList.remove('has-image');
      coverImg.removeAttribute('src');
    }
    return;
  }

  if (desired === failedCoverUrl) {
    cover.classList.remove('has-image');
    return;
  }

  if (desired !== loadedCoverUrl) {
    failedCoverUrl = '';
    cover.classList.remove('has-image');
    loadedCoverUrl = desired;
    coverImg.src = desired;
  }
}

coverImg.addEventListener('load', () => {
  if (loadedCoverUrl && coverImg.getAttribute('src') === loadedCoverUrl) {
    cover.classList.add('has-image');
  }
});

coverImg.addEventListener('error', () => {
  if (loadedCoverUrl && coverImg.getAttribute('src') === loadedCoverUrl) {
    failedCoverUrl = loadedCoverUrl;
    loadedCoverUrl = '';
    cover.classList.remove('has-image');
    coverImg.removeAttribute('src');
  }
});

function renderProgress(
  currentTime: number,
  duration: number,
  seekable: boolean,
): void {
  const validDuration = Number.isFinite(duration) && duration > 0;
  const safeCurrentTime = Number.isFinite(currentTime) ? currentTime : 0;
  const ratio = validDuration
    ? Math.min(1, Math.max(0, safeCurrentTime / duration))
    : 0;
  const percent = Math.round(ratio * 1000) / 10;

  const scaleValue = `scaleX(${ratio})`;
  if (scaleValue !== lastProgressScale) {
    lastProgressScale = scaleValue;
    progressFill.style.transform = scaleValue;
  }

  const percentText = String(percent);
  if (percentText !== lastProgressNow) {
    lastProgressNow = percentText;
    progress.setAttribute('aria-valuenow', percentText);
  }

  const valueText = validDuration
    ? `${formatTime(safeCurrentTime)} / ${formatTime(duration)}`
    : '播放进度';
  if (valueText !== lastProgressText) {
    lastProgressText = valueText;
    progress.setAttribute('aria-valuetext', valueText);
    progress.title = valueText;
  }

  if (seekable !== lastSeekable) {
    lastSeekable = seekable;
    progress.classList.toggle('is-seekable', seekable);
    progress.setAttribute('aria-disabled', seekable ? 'false' : 'true');
  }
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '00:00';
  const total = Math.floor(seconds);
  const minutes = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function render(state: PlaybackState): void {
  currentState = state;

  const hasTitle = state.title.trim().length > 0;
  const nextTitle = hasTitle ? state.title : 'MiguDesktop';
  if (nextTitle !== lastTitle) {
    lastTitle = nextTitle;
    titleEl.textContent = nextTitle;
  }

  const nextArtist = hasTitle
    ? state.artist.trim() || '未知歌手'
    : '等待播放';
  if (nextArtist !== lastArtist) {
    lastArtist = nextArtist;
    artistEl.textContent = nextArtist;
  }

  renderCover(hasTitle ? state.coverUrl : '');

  const seekable = isSeekable(state);
  if (scrubbingPointerId !== null && !seekable) {
    cancelScrub(false);
  }
  if (scrubbingPointerId === null) {
    renderProgress(state.currentTime, state.duration, seekable);
  }

  const playing = state.isPlaying === true;
  if (playing !== lastPlaying) {
    lastPlaying = playing;
    playBtn.dataset.playing = playing ? 'true' : 'false';
    playIcon?.toggleAttribute('hidden', playing);
    pauseIcon?.toggleAttribute('hidden', !playing);
    const playLabel = playing ? '暂停' : '播放';
    playBtn.title = playLabel;
    playBtn.setAttribute('aria-label', playLabel);
  }

  const controllable = state.canControl === true;
  if (controllable !== lastControllable) {
    lastControllable = controllable;
    playBtn.disabled = !controllable;
    prevBtn.disabled = !controllable;
    nextBtn.disabled = !controllable;
  }
}

playBtn.addEventListener('click', () => {
  if (!currentState.canControl) return;
  const previousPlaying = currentState.isPlaying;
  const optimisticState: PlaybackState = {
    ...currentState,
    isPlaying: !previousPlaying,
  };
  render(optimisticState);
  void api.playPause().catch((error: unknown) => {
    console.warn('[MiguDesktop Mini Player] IPC action failed:', formatError(error));
    if (currentState === optimisticState) {
      render({ ...currentState, isPlaying: previousPlaying });
    }
  });
});

prevBtn.addEventListener('click', () => {
  run(() => api.previous());
});

nextBtn.addEventListener('click', () => {
  run(() => api.next());
});

restoreBtn.addEventListener('click', () => {
  run(() => api.restoreMain());
});

hideBtn.addEventListener('click', () => {
  run(() => api.hideToTray());
});

function timeFromClientX(clientX: number): number | null {
  if (!isSeekable()) return null;
  const rect = progress.getBoundingClientRect();
  if (rect.width <= 0) return null;
  const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
  return ratio * currentState.duration;
}

function cancelScrub(rerender = true): void {
  if (scrubbingPointerId === null) return;
  const pointerId = scrubbingPointerId;
  scrubbingPointerId = null;
  scrubTargetTime = null;
  progress.classList.remove('is-scrubbing');
  try {
    if (progress.hasPointerCapture(pointerId)) {
      progress.releasePointerCapture(pointerId);
    }
  } catch {
    // Ignore pointer capture release errors.
  }
  if (rerender) {
    renderProgress(currentState.currentTime, currentState.duration, isSeekable());
  }
}

progress.addEventListener('pointerdown', (event: PointerEvent) => {
  if (event.button !== 0 || scrubbingPointerId !== null || !isSeekable()) return;
  const target = timeFromClientX(event.clientX);
  if (target === null) return;
  event.preventDefault();
  scrubbingPointerId = event.pointerId;
  scrubTargetTime = target;
  progress.classList.add('is-scrubbing');
  try {
    progress.setPointerCapture(event.pointerId);
  } catch {
    // Ignore if pointer capture is unavailable.
  }
  renderProgress(target, currentState.duration, true);
});

progress.addEventListener('pointermove', (event: PointerEvent) => {
  if (scrubbingPointerId !== event.pointerId) return;
  if (event.pointerType === 'mouse' && (event.buttons & 1) === 0) {
    finishScrub(event, true);
    return;
  }
  const target = timeFromClientX(event.clientX);
  if (target === null) return;
  scrubTargetTime = target;
  renderProgress(target, currentState.duration, true);
});

function finishScrub(event: PointerEvent, commit: boolean): void {
  if (scrubbingPointerId !== event.pointerId) return;
  const target = commit
    ? (timeFromClientX(event.clientX) ?? scrubTargetTime)
    : null;
  scrubbingPointerId = null;
  scrubTargetTime = null;
  progress.classList.remove('is-scrubbing');
  try {
    if (progress.hasPointerCapture(event.pointerId)) {
      progress.releasePointerCapture(event.pointerId);
    }
  } catch {
    // Ignore pointer capture release errors.
  }
  if (target !== null && isSeekable()) {
    render({ ...currentState, currentTime: target });
    run(() => api.seek(target));
  } else {
    renderProgress(currentState.currentTime, currentState.duration, isSeekable());
  }
}

progress.addEventListener('pointerup', (event: PointerEvent) => {
  finishScrub(event, true);
});

progress.addEventListener('pointercancel', (event: PointerEvent) => {
  finishScrub(event, false);
});

progress.addEventListener('lostpointercapture', () => {
  cancelScrub(true);
});

const handleWindowBlur = (): void => {
  cancelScrub(true);
};
const handleVisibilityChange = (): void => {
  if (document.hidden) cancelScrub(true);
};
window.addEventListener('blur', handleWindowBlur);
document.addEventListener('visibilitychange', handleVisibilityChange);

progress.addEventListener('keydown', (event: KeyboardEvent) => {
  if (!isSeekable()) return;
  const safeCurrentTime = Number.isFinite(currentState.currentTime)
    ? currentState.currentTime
    : 0;
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault();
    const delta = event.key === 'ArrowLeft' ? -5 : 5;
    const target = Math.min(
      currentState.duration,
      Math.max(0, safeCurrentTime + delta),
    );
    render({ ...currentState, currentTime: target });
    run(() => api.seek(target));
  } else if (event.key === 'Home' || event.key === 'End') {
    event.preventDefault();
    const target = event.key === 'Home' ? 0 : currentState.duration;
    render({ ...currentState, currentTime: target });
    run(() => api.seek(target));
  }
});

window.addEventListener('keydown', (event: KeyboardEvent) => {
  if (
    event.code === 'Space' &&
    !event.repeat &&
    !(event.target instanceof HTMLButtonElement) &&
    !playBtn.disabled
  ) {
    event.preventDefault();
    playBtn.click();
  }
});

render(currentState);

const unsubscribePlayback = api.onPlaybackChanged((state) => {
  receivedEvent = true;
  render(state);
});

window.addEventListener('beforeunload', () => {
  cancelScrub(false);
  window.removeEventListener('blur', handleWindowBlur);
  document.removeEventListener('visibilitychange', handleVisibilityChange);
  unsubscribePlayback();
});

api
  .getPlayback()
  .then((state) => {
    if (!receivedEvent && state.updatedAt >= currentState.updatedAt) {
      render(state);
    }
  })
  .catch((error: unknown) => {
    console.warn(
      '[MiguDesktop Mini Player] Failed to load playback state:',
      formatError(error),
    );
  });
