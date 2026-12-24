import { describe, expect, it } from 'vitest';
import {
  diffLyricsSettings,
  planLyricsWindowSync,
} from '../src/main/lyrics-sync';
import type { LyricsSettings } from '../src/shared/types';

function lyrics(overrides: Partial<LyricsSettings> = {}): LyricsSettings {
  return {
    visible: true,
    locked: false,
    surface: 'floating',
    mode: 'double',
    fontSize: 28,
    accentColor: '#f5226d',
    position: { x: 100, y: 200 },
    taskbarAlign: 'left',
    taskbarOffsetX: null,
    ...overrides,
  };
}

describe('diffLyricsSettings', () => {
  it('detects unchanged settings and treats missing previous as initial', () => {
    const current = lyrics();
    expect(diffLyricsSettings(current, { ...current, position: { ...current.position! } }).changed).toBe(false);
    const initial = diffLyricsSettings(null, current);
    expect(initial.changed).toBe(true);
    expect(initial.initial).toBe(true);
    expect(initial.visibleChanged).toBe(true);
    expect(initial.displaySettingsChanged).toBe(true);
  });

  it('classifies layout, display and unrelated fields independently', () => {
    const base = lyrics();
    expect(diffLyricsSettings(base, lyrics({ fontSize: 30 }))).toMatchObject({
      changed: true,
      fontSizeChanged: true,
      displaySettingsChanged: true,
      surfaceChanged: false,
      positionChanged: false,
    });
    expect(diffLyricsSettings(base, lyrics({ locked: true }))).toMatchObject({
      changed: true,
      lockedChanged: true,
      displaySettingsChanged: true,
    });
    expect(diffLyricsSettings(base, lyrics({ taskbarAlign: 'right' }))).toMatchObject({
      changed: true,
      taskbarAlignChanged: true,
      displaySettingsChanged: false,
    });
    expect(
      diffLyricsSettings(base, lyrics({ position: { x: 101, y: 200 } })),
    ).toMatchObject({
      changed: true,
      positionChanged: true,
      displaySettingsChanged: false,
    });
    expect(
      diffLyricsSettings(base, lyrics({ taskbarOffsetX: 44 })),
    ).toMatchObject({
      changed: true,
      taskbarOffsetXChanged: true,
    });
  });
});

describe('planLyricsWindowSync', () => {
  const visibleWindow = {
    windowExists: true,
    windowVisible: true,
  };

  it('skips every controller call when lyrics settings are unchanged', () => {
    const base = lyrics();
    const plan = planLyricsWindowSync({
      previous: base,
      next: lyrics(),
      ...visibleWindow,
    });
    expect(plan).toEqual({
      skip: true,
      updateSyncedSettings: false,
      setLocked: false,
      sendSettings: false,
      layoutAction: 'none',
      resendLyricsState: false,
      resendPlayback: false,
      updateMainVisibility: false,
    });
  });

  it('only pushes lock/settings for fontSize, accentColor, mode and locked changes', () => {
    const base = lyrics();
    for (const next of [
      lyrics({ fontSize: 32 }),
      lyrics({ accentColor: '#38bdf8' }),
      lyrics({ mode: 'single' }),
      lyrics({ locked: true }),
    ]) {
      const plan = planLyricsWindowSync({
        previous: base,
        next,
        ...visibleWindow,
      });
      expect(plan).toMatchObject({
        skip: false,
        updateSyncedSettings: true,
        setLocked: next.locked !== base.locked,
        sendSettings: true,
        layoutAction: 'none',
        resendLyricsState: false,
        resendPlayback: false,
        updateMainVisibility: false,
      });
    }
  });

  it('shows/hides the window and resends large snapshots on visibility transitions', () => {
    const base = lyrics();
    const showPlan = planLyricsWindowSync({
      previous: lyrics({ visible: false }),
      next: base,
      windowExists: true,
      windowVisible: false,
    });
    expect(showPlan).toMatchObject({
      skip: false,
      layoutAction: 'show',
      resendLyricsState: true,
      resendPlayback: true,
      updateMainVisibility: true,
    });
    const hidePlan = planLyricsWindowSync({
      previous: base,
      next: lyrics({ visible: false }),
      ...visibleWindow,
    });
    expect(hidePlan).toMatchObject({
      skip: false,
      layoutAction: 'hide',
      resendLyricsState: false,
      resendPlayback: false,
      updateMainVisibility: true,
    });
  });

  it('recreates/repositions on surface, alignment and external position changes without resending LRC', () => {
    const base = lyrics();
    const surfacePlan = planLyricsWindowSync({
      previous: base,
      next: lyrics({ surface: 'taskbar' }),
      ...visibleWindow,
    });
    expect(surfacePlan).toMatchObject({
      layoutAction: 'sync',
      resendLyricsState: true,
      resendPlayback: true,
      updateMainVisibility: false,
    });

    const alignPlan = planLyricsWindowSync({
      previous: base,
      next: lyrics({ taskbarAlign: 'right' }),
      ...visibleWindow,
    });
    expect(alignPlan).toMatchObject({
      layoutAction: 'sync',
      resendLyricsState: false,
      resendPlayback: false,
    });

    const externalPositionPlan = planLyricsWindowSync({
      previous: base,
      next: lyrics({ position: null }),
      ...visibleWindow,
    });
    expect(externalPositionPlan).toMatchObject({
      layoutAction: 'sync',
      resendLyricsState: false,
      resendPlayback: false,
    });
    expect(
      planLyricsWindowSync({
        previous: base,
        next: lyrics({ taskbarOffsetX: null }),
        ...visibleWindow,
      }),
    ).toMatchObject({ layoutAction: 'none' });
    const offsetBase = lyrics({ taskbarOffsetX: 123 });
    expect(
      planLyricsWindowSync({
        previous: offsetBase,
        next: lyrics({ taskbarOffsetX: null }),
        ...visibleWindow,
      }),
    ).toMatchObject({
      layoutAction: 'sync',
      resendLyricsState: false,
      resendPlayback: false,
    });
  });

  it('treats window-originated position/offset writeback as bookkeeping only', () => {
    const base = lyrics();
    const moved = lyrics({ position: { x: 500, y: 600 } });
    expect(
      planLyricsWindowSync({
        previous: base,
        next: moved,
        ...visibleWindow,
        selfPositionWrite: true,
      }),
    ).toEqual({
      skip: true,
      updateSyncedSettings: true,
      setLocked: false,
      sendSettings: false,
      layoutAction: 'none',
      resendLyricsState: false,
      resendPlayback: false,
      updateMainVisibility: false,
    });
    expect(
      planLyricsWindowSync({
        previous: lyrics({ taskbarOffsetX: 100 }),
        next: lyrics({ taskbarOffsetX: 140 }),
        ...visibleWindow,
        selfPositionWrite: true,
      }),
    ).toMatchObject({ skip: true, updateSyncedSettings: true });
  });

  it('shows and resends on initial sync or when the controller window is hidden', () => {
    expect(
      planLyricsWindowSync({
        previous: null,
        next: lyrics(),
        windowExists: false,
        windowVisible: false,
      }),
    ).toMatchObject({
      skip: false,
      setLocked: true,
      layoutAction: 'show',
      resendLyricsState: true,
      resendPlayback: true,
      updateMainVisibility: true,
    });
    expect(
      planLyricsWindowSync({
        previous: null,
        next: lyrics({ visible: false }),
        windowExists: false,
        windowVisible: false,
      }),
    ).toMatchObject({
      setLocked: true,
      layoutAction: 'hide',
      resendLyricsState: false,
      resendPlayback: false,
      updateMainVisibility: true,
    });
    expect(
      planLyricsWindowSync({
        previous: lyrics(),
        next: lyrics({ fontSize: 30 }),
        windowExists: true,
        windowVisible: false,
      }),
    ).toMatchObject({
      setLocked: false,
      layoutAction: 'show',
      resendLyricsState: true,
      resendPlayback: true,
    });
  });

  it('does not recreate hidden windows on surface changes until they become visible', () => {
    const plan = planLyricsWindowSync({
      previous: lyrics({ visible: false, surface: 'floating' }),
      next: lyrics({ visible: false, surface: 'taskbar' }),
      ...visibleWindow,
    });
    expect(plan).toMatchObject({
      skip: false,
      layoutAction: 'none',
      resendLyricsState: false,
      resendPlayback: false,
      sendSettings: true,
      updateSyncedSettings: true,
    });
  });
});
