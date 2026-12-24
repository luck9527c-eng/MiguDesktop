import type { LyricsSettings } from '../shared/types';

export interface LyricsSettingsDiff {
  readonly changed: boolean;
  readonly initial: boolean;
  readonly visibleChanged: boolean;
  readonly surfaceChanged: boolean;
  readonly taskbarAlignChanged: boolean;
  readonly positionChanged: boolean;
  readonly taskbarOffsetXChanged: boolean;
  readonly lockedChanged: boolean;
  readonly modeChanged: boolean;
  readonly fontSizeChanged: boolean;
  readonly accentColorChanged: boolean;
  readonly displaySettingsChanged: boolean;
}

export type LyricsWindowLayoutAction = 'none' | 'show' | 'sync' | 'hide';

export interface LyricsWindowSyncPlanInput {
  readonly previous: LyricsSettings | null;
  readonly next: LyricsSettings;
  readonly windowExists: boolean;
  readonly windowVisible: boolean;
  readonly selfPositionWrite?: boolean;
}

export interface LyricsWindowSyncPlan {
  /** True when no controller/settings work is required. */
  readonly skip: boolean;
  readonly updateSyncedSettings: boolean;
  readonly setLocked: boolean;
  readonly sendSettings: boolean;
  readonly layoutAction: LyricsWindowLayoutAction;
  readonly resendLyricsState: boolean;
  readonly resendPlayback: boolean;
  readonly updateMainVisibility: boolean;
}

function samePosition(
  a: LyricsSettings['position'],
  b: LyricsSettings['position'],
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y;
}

export function diffLyricsSettings(
  previous: LyricsSettings | null,
  next: LyricsSettings,
): LyricsSettingsDiff {
  if (!previous) {
    return {
      changed: true,
      initial: true,
      visibleChanged: true,
      surfaceChanged: true,
      taskbarAlignChanged: true,
      positionChanged: true,
      taskbarOffsetXChanged: true,
      lockedChanged: true,
      modeChanged: true,
      fontSizeChanged: true,
      accentColorChanged: true,
      displaySettingsChanged: true,
    };
  }
  const visibleChanged = previous.visible !== next.visible;
  const surfaceChanged = previous.surface !== next.surface;
  const taskbarAlignChanged = previous.taskbarAlign !== next.taskbarAlign;
  const positionChanged = !samePosition(previous.position, next.position);
  const taskbarOffsetXChanged =
    previous.taskbarOffsetX !== next.taskbarOffsetX;
  const lockedChanged = previous.locked !== next.locked;
  const modeChanged = previous.mode !== next.mode;
  const fontSizeChanged = previous.fontSize !== next.fontSize;
  const accentColorChanged = previous.accentColor !== next.accentColor;
  const displaySettingsChanged =
    lockedChanged ||
    modeChanged ||
    fontSizeChanged ||
    accentColorChanged;
  return {
    changed:
      visibleChanged ||
      surfaceChanged ||
      taskbarAlignChanged ||
      positionChanged ||
      taskbarOffsetXChanged ||
      displaySettingsChanged,
    initial: false,
    visibleChanged,
    surfaceChanged,
    taskbarAlignChanged,
    positionChanged,
    taskbarOffsetXChanged,
    lockedChanged,
    modeChanged,
    fontSizeChanged,
    accentColorChanged,
    displaySettingsChanged,
  };
}

const NOOP_PLAN: LyricsWindowSyncPlan = {
  skip: true,
  updateSyncedSettings: false,
  setLocked: false,
  sendSettings: false,
  layoutAction: 'none',
  resendLyricsState: false,
  resendPlayback: false,
  updateMainVisibility: false,
};

/**
 * Decide the minimal lyrics-window work for a settings change.
 *
 * - Unchanged lyrics settings: no controller traffic at all.
 * - Window-originated position/taskbarOffsetX writeback: bookkeeping only.
 * - Show/hide, surface changes, alignment/external position changes: layout
 *   work only; large lyrics/playback snapshots are resent only when the window
 *   becomes visible (or is recreated by a surface switch).
 * - fontSize/accentColor/mode/locked: settings push + lock state only.
 */
export function planLyricsWindowSync(
  input: LyricsWindowSyncPlanInput,
): LyricsWindowSyncPlan {
  const diff = diffLyricsSettings(input.previous, input.next);
  if (!diff.changed) return NOOP_PLAN;

  const selfPositionWrite = input.selfPositionWrite === true;
  const onlySelfPositionChange =
    selfPositionWrite &&
    !diff.initial &&
    (diff.positionChanged || diff.taskbarOffsetXChanged) &&
    !diff.visibleChanged &&
    !diff.surfaceChanged &&
    !diff.taskbarAlignChanged &&
    !diff.displaySettingsChanged;
  if (onlySelfPositionChange) {
    return {
      skip: true,
      updateSyncedSettings: true,
      setLocked: false,
      sendSettings: false,
      layoutAction: 'none',
      resendLyricsState: false,
      resendPlayback: false,
      updateMainVisibility: false,
    };
  }

  const effectivePositionChanged =
    !selfPositionWrite &&
    (diff.positionChanged || diff.taskbarOffsetXChanged);
  const wasVisible = input.previous?.visible === true;
  let layoutAction: LyricsWindowLayoutAction = 'none';
  let resendLyricsState = false;
  let resendPlayback = false;

  if (!input.next.visible) {
    if (diff.initial || diff.visibleChanged) layoutAction = 'hide';
  } else {
    const needsShow =
      diff.initial ||
      !wasVisible ||
      !input.windowVisible ||
      !input.windowExists;
    if (needsShow) {
      layoutAction = 'show';
    } else if (
      diff.surfaceChanged ||
      diff.taskbarAlignChanged ||
      effectivePositionChanged
    ) {
      layoutAction = 'sync';
    }
    const transitionedToVisible =
      diff.initial || !wasVisible || !input.windowVisible || !input.windowExists;
    const surfaceRecreated =
      diff.surfaceChanged &&
      (layoutAction === 'sync' || layoutAction === 'show');
    resendLyricsState = transitionedToVisible || surfaceRecreated;
    resendPlayback = resendLyricsState;
  }

  return {
    skip: false,
    updateSyncedSettings: true,
    setLocked: diff.initial || diff.lockedChanged,
    sendSettings: true,
    layoutAction,
    resendLyricsState,
    resendPlayback,
    updateMainVisibility: diff.initial || diff.visibleChanged,
  };
}
