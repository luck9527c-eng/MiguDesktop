import { describe, expect, it, vi } from 'vitest';
import {
  EVENT_OBJECT_HIDE,
  EVENT_OBJECT_SHOW,
  GWL_EXSTYLE,
  GWLP_HWNDPARENT,
  HWND_TOPMOST,
  SW_SHOWNA,
  SWP_FRAMECHANGED,
  SWP_NOACTIVATE,
  SWP_NOMOVE,
  SWP_NOSIZE,
  WINEVENT_SKIPOWNPROCESS,
  Win32TaskbarIntegration,
  WS_EX_APPWINDOW,
  WS_EX_NOACTIVATE,
  WS_EX_TOOLWINDOW,
  WS_EX_TOPMOST,
  createKoffiWin32Native,
  isFullscreenForegroundWindow,
  isShellCaptureRecoveryClass,
  isShellNonFullscreenClass,
  windowHandleFromBuffer,
  type NativeWinEventHook,
  type PhysicalRect,
  type Win32TaskbarNative,
} from '../src/main/win32-taskbar';
import type { TaskbarTheme } from '../src/shared/types';

const monitorRect: PhysicalRect = {
  x: 0,
  y: 0,
  width: 1920,
  height: 1080,
};

class FakeWin32Native implements Win32TaskbarNative {
  hwnd = 0x10n;
  trayHwnd: bigint | null = 0x20n;
  /** Windows ordered from top-most to bottom-most above `hwnd`. */
  windowsAboveHwnd: bigint[] = [];
  windowAboveHandler: ((hwnd: bigint) => bigint | null) | null = null;
  foreground: bigint | null = null;
  foregroundClass = '';
  foregroundRect: PhysicalRect | null = null;
  foregroundVisible = true;
  foregroundMonitorRect: PhysicalRect | null = monitorRect;
  ownMonitorRect: PhysicalRect | null = null;
  classNames = new Map<bigint, string>();
  trayVisible = new Map<bigint, boolean>();
  owner: bigint | null = null;
  trayNotifyHwnd: bigint | null = 0x25n;
  trayNotifyRect: PhysicalRect | null = {
    x: 1800,
    y: 1032,
    width: 120,
    height: 48,
  };
  theme: TaskbarTheme | null = null;
  renderWidgetResult = false;
  renderWidgetCalls: bigint[] = [];
  findShellTrayCalls = 0;
  findTrayNotifyCalls = 0;
  getWindowAboveCalls = 0;
  getWindowOwnerCalls = 0;
  getWindowRectCalls = 0;
  getClassNameCalls = 0;
  getMonitorRectCalls = 0;
  themeReads = 0;
  ownerSetCalls: Array<{ hwnd: bigint; owner: bigint | null }> = [];
  stylesCalls: bigint[] = [];
  positions: Array<{
    hwnd: bigint;
    after: bigint | null;
    x: number;
    y: number;
    width: number;
    height: number;
    flags: number;
  }> = [];
  hookCallback: ((event: number, hwnd: bigint | null) => void) | null = null;
  objectShowCallback:
    | ((event: number, hwnd: bigint | null) => void)
    | null = null;
  hookDisposed = 0;
  hookCreated = 0;
  objectHookCreated = 0;
  objectHookDisposed = 0;
  objectHookPids: Array<number | undefined> = [];
  windowPids = new Map<bigint, number>();

  constructor() {
    this.classNames.set(0x20n, 'Shell_TrayWnd');
    this.classNames.set(0x25n, 'TrayNotifyWnd');
    this.windowPids.set(0x20n, 4242);
  }

  findShellTrayWindow(): bigint | null {
    this.findShellTrayCalls += 1;
    return this.trayHwnd;
  }

  findTrayNotifyWindow(taskbarHwnd: bigint): bigint | null {
    this.findTrayNotifyCalls += 1;
    if (taskbarHwnd !== this.trayHwnd) return null;
    return this.trayNotifyHwnd;
  }

  getWindowAbove(hwnd: bigint): bigint | null {
    this.getWindowAboveCalls += 1;
    if (this.windowAboveHandler) return this.windowAboveHandler(hwnd);
    if (hwnd === this.hwnd) {
      return this.windowsAboveHwnd.at(-1) ?? null;
    }
    const idx = this.windowsAboveHwnd.indexOf(hwnd);
    if (idx > 0) return this.windowsAboveHwnd[idx - 1] ?? null;
    return null;
  }

  getWindowOwner(hwnd: bigint): bigint | null {
    this.getWindowOwnerCalls += 1;
    if (hwnd !== this.hwnd) return null;
    return this.owner;
  }

  setWindowOwner(hwnd: bigint, ownerHwnd: bigint | null): boolean {
    this.ownerSetCalls.push({ hwnd, owner: ownerHwnd });
    if (hwnd === this.hwnd) this.owner = ownerHwnd;
    return true;
  }

  applyTaskbarWidgetStyles(hwnd: bigint): boolean {
    this.stylesCalls.push(hwnd);
    return true;
  }

  getWindowRect(hwnd: bigint): PhysicalRect | null {
    this.getWindowRectCalls += 1;
    if (hwnd === this.foreground) return this.foregroundRect;
    if (hwnd === this.trayNotifyHwnd) return this.trayNotifyRect;
    return null;
  }

  isWindowVisible(hwnd: bigint): boolean {
    if (hwnd === this.foreground) return this.foregroundVisible;
    const explicit = this.trayVisible.get(hwnd);
    if (explicit !== undefined) return explicit;
    return true;
  }

  ensureRenderWidgetVisible(hwnd: bigint): boolean {
    this.renderWidgetCalls.push(hwnd);
    return this.renderWidgetResult;
  }

  setWindowPos(
    hwnd: bigint,
    after: bigint | null,
    x: number,
    y: number,
    width: number,
    height: number,
    flags: number,
  ): boolean {
    this.positions.push({ hwnd, after, x, y, width, height, flags });
    return true;
  }

  createWinEventHook(
    callback: (event: number, hwnd: bigint | null) => void,
  ): NativeWinEventHook | null {
    this.hookCreated += 1;
    this.hookCallback = callback;
    return {
      dispose: () => {
        this.hookDisposed += 1;
        this.hookCallback = null;
      },
    };
  }

  createObjectShowHook(
    callback: (event: number, hwnd: bigint | null) => void,
    pid?: number,
  ): NativeWinEventHook | null {
    this.objectHookCreated += 1;
    this.objectHookPids.push(pid);
    this.objectShowCallback = callback;
    return {
      dispose: () => {
        this.objectHookDisposed += 1;
        this.objectShowCallback = null;
      },
    };
  }

  getWindowProcessId(hwnd: bigint): number | null {
    return this.windowPids.get(hwnd) ?? null;
  }

  emitEvent(event: number, hwnd: bigint | null = null): void {
    this.hookCallback?.(event, hwnd);
  }

  emitObjectShowEvent(event: number, hwnd: bigint | null = null): void {
    this.objectShowCallback?.(event, hwnd);
  }

  getForegroundWindow(): bigint | null {
    return this.foreground;
  }

  getClassName(hwnd: bigint): string {
    this.getClassNameCalls += 1;
    if (this.classNames.has(hwnd)) return this.classNames.get(hwnd) ?? '';
    return hwnd === this.foreground ? this.foregroundClass : '';
  }

  getMonitorRect(hwnd: bigint): PhysicalRect | null {
    this.getMonitorRectCalls += 1;
    if (hwnd === this.ownHwnd()) return this.ownMonitorRect;
    return hwnd === this.foreground ? this.foregroundMonitorRect : null;
  }

  getTaskbarTheme(): TaskbarTheme | null {
    this.themeReads += 1;
    return this.theme;
  }

  ownHwnd(): bigint {
    return this.hwnd;
  }
}

describe('Win32 taskbar pure helpers', () => {
  it('converts Electron native window handle buffers to BigInt pointers', () => {
    const buffer64 = Buffer.alloc(8);
    buffer64.writeBigUInt64LE(0x1234567890abcdefn, 0);
    expect(windowHandleFromBuffer(buffer64)).toBe(0x1234567890abcdefn);

    const buffer32 = Buffer.alloc(4);
    buffer32.writeUInt32LE(0x1234, 0);
    expect(windowHandleFromBuffer(buffer32)).toBe(0x1234n);
    expect(windowHandleFromBuffer(Buffer.alloc(8))).toBeNull();
    expect(windowHandleFromBuffer(null)).toBeNull();
  });

  it('detects real fullscreen foreground windows but ignores shell/desktop windows', () => {
    const fullscreen: PhysicalRect = { ...monitorRect };
    expect(
      isFullscreenForegroundWindow({
        hwnd: 0x55n,
        ownHwnd: 0x10n,
        className: 'Chrome_WidgetWin_1',
        visible: true,
        windowRect: fullscreen,
        monitorRect,
      }),
    ).toBe(true);
    for (const shellClass of [
      'Progman',
      'WorkerW',
      'Shell_TrayWnd',
      'Shell_SecondaryTrayWnd',
      'Windows.UI.Core.CoreWindow',
      'XamlExplorerHostIslandWindow',
      'TopLevelWindowForOverflowXamlIsland',
      'NotifyIconOverflowWindow',
    ]) {
      expect(
        isFullscreenForegroundWindow({
          hwnd: 0x55n,
          ownHwnd: 0x10n,
          className: shellClass,
          visible: true,
          windowRect: fullscreen,
          monitorRect,
        }),
      ).toBe(false);
    }
    expect(
      isFullscreenForegroundWindow({
        hwnd: 0x10n,
        ownHwnd: 0x10n,
        className: 'Chrome_WidgetWin_1',
        visible: true,
        windowRect: fullscreen,
        monitorRect,
      }),
    ).toBe(false);
    expect(
      isFullscreenForegroundWindow({
        hwnd: 0x55n,
        ownHwnd: 0x10n,
        className: 'Chrome_WidgetWin_1',
        visible: false,
        windowRect: fullscreen,
        monitorRect,
      }),
    ).toBe(false);
    expect(
      isFullscreenForegroundWindow({
        hwnd: 0x55n,
        ownHwnd: 0x10n,
        className: 'Chrome_WidgetWin_1',
        visible: true,
        windowRect: { x: 0, y: 0, width: 1280, height: 800 },
        monitorRect,
      }),
    ).toBe(false);
    // Shifted off the left/top edge: width/height >= monitor size, but right/bottom
    // edge does not actually cover the monitor.
    expect(
      isFullscreenForegroundWindow({
        hwnd: 0x55n,
        ownHwnd: 0x10n,
        className: 'Chrome_WidgetWin_1',
        visible: true,
        windowRect: { x: -500, y: 0, width: 1920, height: 1080 },
        monitorRect,
      }),
    ).toBe(false);
    expect(
      isFullscreenForegroundWindow({
        hwnd: 0x55n,
        ownHwnd: 0x10n,
        className: 'Chrome_WidgetWin_1',
        visible: true,
        windowRect: { x: 0, y: -300, width: 1920, height: 1080 },
        monitorRect,
      }),
    ).toBe(false);
    // Full coverage on a negative-origin secondary monitor still matches.
    const leftMonitor: PhysicalRect = {
      x: -1920,
      y: 0,
      width: 1920,
      height: 1080,
    };
    expect(
      isFullscreenForegroundWindow({
        hwnd: 0x55n,
        ownHwnd: 0x10n,
        className: 'Chrome_WidgetWin_1',
        visible: true,
        windowRect: { x: -1920, y: 0, width: 1920, height: 1080 },
        monitorRect: leftMonitor,
      }),
    ).toBe(true);
  });

  it('only yields for fullscreen windows on the same monitor as the lyrics window', () => {
    const secondaryMonitor: PhysicalRect = {
      x: 1920,
      y: 0,
      width: 1920,
      height: 1080,
    };
    expect(
      isFullscreenForegroundWindow({
        hwnd: 0x55n,
        ownHwnd: 0x10n,
        className: 'Chrome_WidgetWin_1',
        visible: true,
        windowRect: { ...secondaryMonitor },
        monitorRect: secondaryMonitor,
        ownMonitorRect: monitorRect,
      }),
    ).toBe(false);
    expect(
      isFullscreenForegroundWindow({
        hwnd: 0x55n,
        ownHwnd: 0x10n,
        className: 'Chrome_WidgetWin_1',
        visible: true,
        windowRect: { ...monitorRect },
        monitorRect: monitorRect,
        ownMonitorRect: { ...monitorRect },
      }),
    ).toBe(true);
    expect(
      isFullscreenForegroundWindow({
        hwnd: 0x55n,
        ownHwnd: 0x10n,
        className: 'Chrome_WidgetWin_1',
        visible: true,
        windowRect: { ...monitorRect },
        monitorRect: monitorRect,
        ownMonitorRect: null,
      }),
    ).toBe(true);
  });

  it('exposes clear shell class sets for capture gating and fullscreen filtering', () => {
    expect(isShellCaptureRecoveryClass('Shell_TrayWnd')).toBe(true);
    expect(isShellCaptureRecoveryClass('XamlExplorerHostIslandWindow')).toBe(true);
    expect(isShellCaptureRecoveryClass('NotifyIconOverflowWindow')).toBe(true);
    expect(isShellCaptureRecoveryClass('Chrome_WidgetWin_1')).toBe(false);
    expect(isShellNonFullscreenClass('TopLevelWindowForOverflowXamlIsland')).toBe(
      true,
    );
    expect(isShellNonFullscreenClass('Notepad')).toBe(false);
  });
});

describe('Win32TaskbarIntegration (owner + precise Z-order)', () => {
  it('binds owner and applies widget styles on start without SetWindowPos when already above', () => {
    const native = new FakeWin32Native();
    const integration = new Win32TaskbarIntegration({
      native,
      getHwnd: () => 0x10n,
      isEnabled: () => true,
      keepaliveIntervalMs: 60_000,
    });

    expect(integration.start()).toBe(true);
    expect(native.hookCreated).toBe(1);
    expect(native.objectHookCreated).toBe(1);
    expect(native.objectHookPids).toEqual([4242]);
    expect(native.owner).toBe(0x20n);
    expect(native.ownerSetCalls).toEqual([{ hwnd: 0x10n, owner: 0x20n }]);
    expect(native.stylesCalls).toEqual([0x10n]);
    expect(native.positions).toHaveLength(0);

    expect(integration.ensureAttached()).toBe(true);
    expect(native.ownerSetCalls).toHaveLength(1);
    expect(native.stylesCalls).toHaveLength(1);
    expect(native.positions).toHaveLength(0);
    integration.dispose();
  });

  it('self-heals owner after an Explorer restart clears ownership', () => {
    const native = new FakeWin32Native();
    const integration = new Win32TaskbarIntegration({
      native,
      getHwnd: () => 0x10n,
      isEnabled: () => true,
      keepaliveIntervalMs: 60_000,
    });
    expect(integration.start()).toBe(true);
    expect(native.owner).toBe(0x20n);

    // Explorer restarts: old taskbar disappears, new Shell_TrayWnd appears,
    // and Windows has cleared our owner handle.
    const newTray = 0x30n;
    native.trayVisible.set(0x20n, false);
    native.trayVisible.set(newTray, true);
    native.trayHwnd = newTray;
    native.classNames.set(newTray, 'Shell_TrayWnd');
    native.windowPids.set(newTray, 9999);
    native.owner = null;
    native.windowsAboveHwnd = [newTray];
    const findBefore = native.findShellTrayCalls;

    expect(integration.ensureAttached()).toBe(true);
    expect(native.findShellTrayCalls).toBeGreaterThan(findBefore);
    expect(native.objectHookCreated).toBe(2);
    expect(native.objectHookDisposed).toBe(1);
    expect(native.objectHookPids).toEqual([4242, 9999]);
    expect(native.owner).toBe(newTray);
    expect(native.ownerSetCalls.at(-1)).toEqual({
      hwnd: 0x10n,
      owner: newTray,
    });
    expect(native.stylesCalls).toHaveLength(2);
    expect(native.positions.at(-1)).toMatchObject({
      hwnd: 0x10n,
      after: HWND_TOPMOST,
      flags: SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE,
    });
    integration.dispose();
  });

  it('skips render-widget repair on routine ticks and runs it on shell recovery', () => {
    const native = new FakeWin32Native();
    native.owner = 0x20n;
    native.renderWidgetResult = true;
    const integration = new Win32TaskbarIntegration({
      native,
      getHwnd: () => 0x10n,
      isEnabled: () => true,
      keepaliveIntervalMs: 60_000,
    });
    expect(integration.start()).toBe(true);
    native.renderWidgetCalls.length = 0;

    expect(integration.ensureRenderWidgetVisible()).toBe(true);
    expect(native.renderWidgetCalls).toEqual([0x10n]);

    // Routine check when owner is already valid skips render-widget repair.
    native.renderWidgetCalls.length = 0;
    expect(integration.ensureAboveTaskbar(false)).toBe(false);
    expect(native.renderWidgetCalls).toHaveLength(0);

    // Shell capture recovery and owner repair re-run render-widget repair.
    native.emitEvent(0x0008, 0x20n);
    expect(native.renderWidgetCalls).toEqual([0x10n]);

    native.renderWidgetCalls.length = 0;
    native.owner = null;
    expect(integration.ensureAboveTaskbar(false)).toBe(false);
    expect(native.renderWidgetCalls).toEqual([0x10n]);
    integration.dispose();
  });

  it('inserts precisely after the window above Shell_TrayWnd and skips steady-state SetWindowPos', () => {
    const native = new FakeWin32Native();
    native.owner = 0x20n;
    const integration = new Win32TaskbarIntegration({
      native,
      getHwnd: () => 0x10n,
      isEnabled: () => true,
      keepaliveIntervalMs: 60_000,
    });
    expect(integration.start()).toBe(true);
    expect(native.positions).toHaveLength(0);

    // Already above the taskbar: scanning never encounters Shell_TrayWnd.
    native.windowsAboveHwnd = [];
    expect(integration.ensureAboveTaskbar()).toBe(false);
    expect(integration.ensureAboveTaskbar(true)).toBe(false);
    expect(native.positions).toHaveLength(0);

    // Taskbar above us with another window above the taskbar: insert directly
    // after that window, never blindly bouncing to topmost.
    native.windowsAboveHwnd = [0x40n, 0x20n];
    expect(integration.ensureAboveTaskbar()).toBe(true);
    expect(native.positions.at(-1)).toEqual({
      hwnd: 0x10n,
      after: 0x40n,
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      flags: SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE,
    });
    expect(native.positions).toHaveLength(1);

    // Nothing above the taskbar: fall back to HWND_TOPMOST.
    native.positions.length = 0;
    native.windowsAboveHwnd = [0x20n];
    expect(integration.ensureAboveTaskbar()).toBe(true);
    expect(native.positions[0]?.after).toBe(HWND_TOPMOST);

    // If GetWindow(taskbar, GW_HWNDPREV) reports the lyrics window itself,
    // take the predecessor above it and insert after that.
    native.positions.length = 0;
    const sequence: Array<bigint | null> = [0x20n, 0x10n, 0x40n];
    native.windowAboveHandler = () => sequence.shift() ?? null;
    expect(integration.ensureAboveTaskbar()).toBe(true);
    expect(native.positions[0]?.after).toBe(0x40n);
    expect(sequence).toHaveLength(0);
    integration.dispose();
  });

  it('clears the taskbar owner on stop and disposes both WinEvent hooks', () => {
    const native = new FakeWin32Native();
    const integration = new Win32TaskbarIntegration({
      native,
      getHwnd: () => 0x10n,
      isEnabled: () => true,
      keepaliveIntervalMs: 60_000,
    });
    expect(integration.start()).toBe(true);
    expect(native.owner).toBe(0x20n);

    integration.stop();
    expect(native.owner).toBeNull();
    expect(native.ownerSetCalls.at(-1)).toEqual({
      hwnd: 0x10n,
      owner: null,
    });
    expect(native.hookDisposed).toBe(1);
    expect(native.objectHookDisposed).toBe(1);

    // Never clear an unrelated owner (e.g. a non-taskbar owner).
    const native2 = new FakeWin32Native();
    native2.owner = 0x99n;
    native2.classNames.set(0x99n, 'Chrome_WidgetWin_1');
    const integration2 = new Win32TaskbarIntegration({
      native: native2,
      getHwnd: () => 0x10n,
      isEnabled: () => true,
      keepaliveIntervalMs: 60_000,
    });
    integration2.start();
    expect(native2.owner).toBe(0x20n);
    native2.owner = 0x99n;
    native2.ownerSetCalls.length = 0;
    integration2.stop();
    expect(native2.owner).toBe(0x99n);
    expect(
      native2.ownerSetCalls.some((call) => call.owner === null),
    ).toBe(false);
  });

  it('exposes TrayNotifyWnd rect, avoids hot-path theme polling, and refreshes on demand or slow fallback', () => {
    vi.useFakeTimers();
    try {
      const native = new FakeWin32Native();
      native.theme = 'light';
      const onTaskbarThemeChanged = vi.fn();
      const integration = new Win32TaskbarIntegration({
        native,
        getHwnd: () => 0x10n,
        isEnabled: () => true,
        onTaskbarThemeChanged,
        keepaliveIntervalMs: 1500,
      });
      expect(integration.start()).toBe(true);
      expect(integration.getTrayNotifyRect()).toEqual(native.trayNotifyRect);
      expect(native.findTrayNotifyCalls).toBe(1);
      expect(native.themeReads).toBe(1);
      expect(onTaskbarThemeChanged).toHaveBeenCalledTimes(1);
      expect(onTaskbarThemeChanged).toHaveBeenLastCalledWith('light');

      // Routine steady-state ticks do not hit the registry every tick.
      native.theme = 'dark';
      vi.advanceTimersByTime(4500);
      expect(native.themeReads).toBe(1);
      expect(onTaskbarThemeChanged).toHaveBeenCalledTimes(1);

      // Explicit refresh (driven by nativeTheme 'updated') pushes immediately.
      expect(integration.refreshTaskbarTheme()).toBe('dark');
      expect(native.themeReads).toBe(2);
      expect(onTaskbarThemeChanged).toHaveBeenCalledTimes(2);
      expect(onTaskbarThemeChanged).toHaveBeenLastCalledWith('dark');

      // Slow 15s fallback picks up registry changes even without nativeTheme.
      native.theme = 'light';
      vi.advanceTimersByTime(15_000);
      expect(native.themeReads).toBe(3);
      expect(onTaskbarThemeChanged).toHaveBeenCalledTimes(3);
      expect(onTaskbarThemeChanged).toHaveBeenLastCalledWith('light');

      native.trayNotifyHwnd = null;
      expect(integration.getTrayNotifyRect()).toBeNull();
      integration.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips steady-state GW_HWNDPREV walks, caches ownMonitorRect, and avoids duplicate capture work', () => {
    vi.useFakeTimers();
    try {
      const native = new FakeWin32Native();
      native.owner = 0x20n;
      native.ownMonitorRect = { ...monitorRect };
      native.foreground = 0x60n;
      native.foregroundClass = 'Chrome_WidgetWin_1';
      native.foregroundRect = { x: 100, y: 100, width: 900, height: 600 };
      native.foregroundMonitorRect = { ...monitorRect };
      const integration = new Win32TaskbarIntegration({
        native,
        getHwnd: () => 0x10n,
        isEnabled: () => true,
        keepaliveIntervalMs: 1500,
      });
      expect(integration.start()).toBe(true);
      const aboveCallsAfterStart = native.getWindowAboveCalls;
      const monitorCallsAfterStart = native.getMonitorRectCalls;

      // Steady-state ticks with unchanged foreground do not walk GW_HWNDPREV
      // and reuse cached ownMonitorRect (only foreground monitor is queried).
      vi.advanceTimersByTime(3000);
      expect(native.getWindowAboveCalls).toBe(aboveCallsAfterStart);
      expect(native.getMonitorRectCalls).toBe(monitorCallsAfterStart + 2);

      // Invalidating ownMonitorRect causes a fresh lookup on next evaluation.
      integration.invalidateOwnMonitorRect();
      vi.advanceTimersByTime(1500);
      expect(native.getMonitorRectCalls).toBe(monitorCallsAfterStart + 4);

      // Repeated CAPTURESTART on the same foreground window skips evaluateFullscreen
      // and queries getClassName for foreground at most once.
      const rectCallsBeforeCapture = native.getWindowRectCalls;
      const classCallsBeforeCapture = native.getClassNameCalls;
      native.emitEvent(0x0008, 0x60n);
      expect(native.getWindowRectCalls).toBe(rectCallsBeforeCapture);
      expect(native.getClassNameCalls - classCallsBeforeCapture).toBeLessThanOrEqual(
        2,
      );
      integration.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers via foreground/capture/preview events only when actually buried', () => {
    vi.useFakeTimers();
    try {
      const native = new FakeWin32Native();
      native.owner = 0x20n;
      native.classNames.set(0x60n, 'Chrome_WidgetWin_1');
      native.classNames.set(0x44n, 'TaskListThumbnailWnd');
      const integration = new Win32TaskbarIntegration({
        native,
        getHwnd: () => 0x10n,
        isEnabled: () => true,
        keepaliveIntervalMs: 60_000,
      });
      expect(integration.start()).toBe(true);
      expect(native.positions).toHaveLength(0);

      // Ordinary app foreground while already above: no SetWindowPos.
      native.foreground = 0x60n;
      native.foregroundClass = 'Chrome_WidgetWin_1';
      native.foregroundRect = { x: 100, y: 100, width: 900, height: 600 };
      native.emitEvent(0x0003, 0x60n);
      expect(native.positions).toHaveLength(0);

      // Buried behind Shell_TrayWnd: foreground change inserts once at the
      // precise slot; burst callbacks are no-ops once above again.
      native.windowsAboveHwnd = [0x20n];
      native.emitEvent(0x0003, 0x60n);
      expect(native.positions).toHaveLength(1);
      expect(native.positions[0]?.after).toBe(HWND_TOPMOST);
      native.windowsAboveHwnd = [];
      vi.advanceTimersByTime(400);
      expect(native.positions).toHaveLength(1);

      // Events from the lyrics window itself are ignored.
      native.emitEvent(0x0008, 0x10n);
      expect(native.positions).toHaveLength(1);

      // Ordinary capture while above the taskbar is ignored.
      native.emitEvent(0x0008, 0x60n);
      expect(native.positions).toHaveLength(1);

      // Shell/Start Menu capture still invokes the lightweight ensure path,
      // which remains a no-op while the order is already correct.
      native.emitEvent(0x0008, 0x20n);
      vi.advanceTimersByTime(400);
      expect(native.positions).toHaveLength(1);

      // TaskListThumbnailWnd preview show recovers when buried.
      native.windowsAboveHwnd = [0x20n];
      native.emitObjectShowEvent(EVENT_OBJECT_SHOW, 0x44n);
      expect(native.positions).toHaveLength(2);
      expect(native.positions[1]?.after).toBe(HWND_TOPMOST);

      // Non-preview object show/hide events are filtered out by class name.
      native.windowsAboveHwnd = [0x20n];
      native.emitObjectShowEvent(EVENT_OBJECT_SHOW, 0x60n);
      expect(native.positions).toHaveLength(2);
      integration.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('yields for same-monitor fullscreen and restores with owner + above check', () => {
    const native = new FakeWin32Native();
    native.owner = 0x20n;
    native.ownMonitorRect = { ...monitorRect };
    const onFullscreenChanged = vi.fn();
    const integration = new Win32TaskbarIntegration({
      native,
      getHwnd: () => 0x10n,
      isEnabled: () => true,
      onFullscreenChanged,
      keepaliveIntervalMs: 60_000,
    });
    expect(integration.start()).toBe(true);
    expect(native.positions).toHaveLength(0);

    native.foreground = 0x99n;
    native.foregroundClass = 'Chrome_WidgetWin_1';
    native.foregroundRect = { ...monitorRect };
    native.foregroundMonitorRect = { ...monitorRect };
    expect(integration.refreshFullscreenState()).toBe(true);
    expect(integration.isFullscreenYielded()).toBe(true);
    expect(onFullscreenChanged).toHaveBeenLastCalledWith(true);
    expect(integration.ensureAboveTaskbar(true)).toBe(false);
    expect(native.positions).toHaveLength(0);

    // Exit fullscreen to a shell foreground while the taskbar is above us.
    native.windowsAboveHwnd = [0x20n];
    native.foregroundClass = 'Shell_TrayWnd';
    expect(integration.refreshFullscreenState()).toBe(false);
    expect(integration.isFullscreenYielded()).toBe(false);
    expect(onFullscreenChanged).toHaveBeenLastCalledWith(false);
    expect(native.positions).toHaveLength(1);
    expect(native.positions[0]?.after).toBe(HWND_TOPMOST);
    integration.dispose();
  });

  it('does not yield for a fullscreen foreground window on a secondary monitor', () => {
    const secondaryMonitor: PhysicalRect = {
      x: 1920,
      y: 0,
      width: 1920,
      height: 1080,
    };
    const native = new FakeWin32Native();
    native.owner = 0x20n;
    native.ownMonitorRect = { ...monitorRect };
    const onFullscreenChanged = vi.fn();
    const integration = new Win32TaskbarIntegration({
      native,
      getHwnd: () => 0x10n,
      isEnabled: () => true,
      onFullscreenChanged,
      keepaliveIntervalMs: 60_000,
    });
    expect(integration.start()).toBe(true);
    expect(native.positions).toHaveLength(0);

    native.foreground = 0x55n;
    native.foregroundClass = 'Chrome_WidgetWin_1';
    native.foregroundMonitorRect = secondaryMonitor;
    native.foregroundRect = { ...secondaryMonitor };
    expect(integration.refreshFullscreenState()).toBe(false);
    expect(integration.isFullscreenYielded()).toBe(false);
    expect(onFullscreenChanged).not.toHaveBeenCalled();

    native.foregroundMonitorRect = { ...monitorRect };
    native.foregroundRect = { ...monitorRect };
    expect(integration.refreshFullscreenState()).toBe(true);
    expect(integration.isFullscreenYielded()).toBe(true);
    expect(onFullscreenChanged).toHaveBeenLastCalledWith(true);
    integration.dispose();
  });

  it('skips geometry queries for shell foreground ticks while detecting app fullscreen', () => {
    vi.useFakeTimers();
    try {
      const native = new FakeWin32Native();
      native.owner = 0x20n;
      const onFullscreenChanged = vi.fn();
      const integration = new Win32TaskbarIntegration({
        native,
        getHwnd: () => 0x10n,
        isEnabled: () => true,
        onFullscreenChanged,
        keepaliveIntervalMs: 500,
      });
      native.foreground = 0x55n;
      native.foregroundClass = 'Shell_TrayWnd';
      expect(integration.start()).toBe(true);
      expect(native.positions).toHaveLength(0);
      expect(native.getWindowRectCalls).toBe(0);
      expect(native.getMonitorRectCalls).toBe(0);

      const classCallsAfterStart = native.getClassNameCalls;
      vi.advanceTimersByTime(1500);
      expect(native.getWindowRectCalls).toBe(0);
      expect(native.getMonitorRectCalls).toBe(0);
      expect(native.positions).toHaveLength(0);
      expect(native.getClassNameCalls).toBeGreaterThan(classCallsAfterStart);

      native.foreground = 0x66n;
      native.foregroundClass = 'Chrome_WidgetWin_1';
      native.foregroundRect = { x: 100, y: 100, width: 900, height: 600 };
      native.foregroundMonitorRect = { ...monitorRect };
      vi.advanceTimersByTime(500);
      const rectCalls = native.getWindowRectCalls;
      expect(rectCalls).toBeGreaterThan(0);

      native.foregroundRect = { ...monitorRect };
      vi.advanceTimersByTime(500);
      expect(native.getWindowRectCalls).toBeGreaterThan(rectCalls);
      expect(integration.isFullscreenYielded()).toBe(true);
      expect(onFullscreenChanged).toHaveBeenLastCalledWith(true);

      native.foregroundRect = { x: 100, y: 100, width: 900, height: 600 };
      vi.advanceTimersByTime(500);
      expect(integration.isFullscreenYielded()).toBe(false);
      expect(onFullscreenChanged).toHaveBeenLastCalledWith(false);
      integration.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns false safely when koffi/native backend is unavailable', () => {
    const integration = new Win32TaskbarIntegration({
      native: null,
      getHwnd: () => 0x10n,
      isEnabled: () => true,
      keepaliveIntervalMs: 60_000,
    });
    expect(integration.hasNativeBackend()).toBe(false);
    expect(integration.start()).toBe(false);
    expect(integration.ensureAboveTaskbar()).toBe(false);
    expect(integration.reassertTopmostIfNeeded(true)).toBe(false);
    expect(integration.isAboveShellTray(0x10n)).toBeNull();
    expect(integration.getTrayNotifyRect()).toBeNull();
    expect(integration.getTaskbarTheme()).toBeNull();
    expect(integration.ensureRenderWidgetVisible()).toBe(false);
    expect(() => integration.dispose()).not.toThrow();
  });
});

interface FakeKoffiOptions {
  user32?: Record<string, (...args: unknown[]) => unknown>;
  kernel32?: Record<string, (...args: unknown[]) => unknown>;
  advapi32?: Record<string, (...args: unknown[]) => unknown>;
  register?: (callback: (...args: unknown[]) => void) => void;
}

function createFakeKoffiForNative(options: FakeKoffiOptions = {}): {
  module: unknown;
  unregister: ReturnType<typeof vi.fn>;
} {
  const unregister = vi.fn();
  const buildLib = (
    overrides: Record<string, (...args: unknown[]) => unknown>,
  ) => ({
    func(
      definitionOrConvention: string,
      maybeName?: string,
    ): (...args: unknown[]) => unknown {
      const lookup =
        typeof maybeName === 'string' ? maybeName : definitionOrConvention;
      for (const [fragment, handler] of Object.entries(overrides)) {
        if (lookup.includes(fragment)) return handler;
      }
      if (lookup.includes('SetWinEventHook')) return () => 0x1234n;
      if (lookup.includes('UnhookWinEvent')) return () => true;
      return () => null;
    },
  });
  return {
    module: {
      load: (path: string) =>
        path.includes('advapi32')
          ? buildLib(options.advapi32 ?? {})
          : path.includes('kernel32')
            ? buildLib(options.kernel32 ?? {})
            : buildLib(options.user32 ?? {}),
      struct: () => ({}),
      proto: () => ({}),
      pointer: () => ({}),
      out: (type: unknown) => type,
      inout: (type: unknown) => type,
      register: (callback: (...args: unknown[]) => void) => {
        options.register?.(callback);
        return 0x5678n;
      },
      unregister,
    },
    unregister,
  };
}

describe('createKoffiWin32Native Win32 bindings', () => {
  it('unregisters the callback only after a successful UnhookWinEvent', () => {
    if (process.platform !== 'win32') return;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const fake = createFakeKoffiForNative({
        user32: { UnhookWinEvent: () => true },
      });
      const native = createKoffiWin32Native(fake.module);
      expect(native).not.toBeNull();
      const hook = native!.createWinEventHook(() => undefined);
      expect(hook).not.toBeNull();
      hook!.dispose();
      expect(fake.unregister).toHaveBeenCalledWith(0x5678n);
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps the callback registered and warns when UnhookWinEvent fails', () => {
    if (process.platform !== 'win32') return;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const fake = createFakeKoffiForNative({
        user32: { UnhookWinEvent: () => false },
      });
      const native = createKoffiWin32Native(fake.module);
      expect(native).not.toBeNull();
      const hook = native!.createWinEventHook(() => undefined);
      expect(hook).not.toBeNull();
      hook!.dispose();
      expect(fake.unregister).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('keeping WinEvent callback registered'),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('logs a concise warning and returns null when the koffi module cannot initialize', () => {
    if (process.platform !== 'win32') return;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const broken = {
        load: () => {
          throw new Error('koffi native addon missing');
        },
      };
      expect(createKoffiWin32Native(broken)).toBeNull();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Failed to initialize koffi Win32 taskbar backend'),
        'koffi native addon missing',
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('reuses a single 256-byte buffer for GetClassNameA calls', () => {
    if (process.platform !== 'win32') return;
    const buffers: Buffer[] = [];
    const fake = createFakeKoffiForNative({
      user32: {
        GetClassNameA: (hwnd: unknown, buffer: unknown, maxLength: unknown) => {
          const target = buffer as Buffer;
          buffers.push(target);
          const name =
            hwnd === 1n ? 'Shell_TrayWnd' : 'Chrome_WidgetWin_1';
          const encoded = Buffer.from(name, 'ascii');
          const limit = Number(maxLength);
          const length = Math.min(encoded.length, limit - 1);
          encoded.copy(target, 0, 0, length);
          return length;
        },
      },
    });
    const native = createKoffiWin32Native(fake.module);
    expect(native).not.toBeNull();
    expect(native!.getClassName(1n)).toBe('Shell_TrayWnd');
    expect(native!.getClassName(2n)).toBe('Chrome_WidgetWin_1');
    expect(buffers).toHaveLength(2);
    expect(buffers[0]).toBe(buffers[1]);
    expect(buffers[0]?.length).toBe(256);
  });

  it('binds/unbinds owner, finds TrayNotifyWnd and applies widget style bitmask', () => {
    if (process.platform !== 'win32') return;
    const longCalls: Array<{
      hwnd: unknown;
      index: unknown;
      value: unknown;
    }> = [];
    const posCalls: unknown[][] = [];
    const fake = createFakeKoffiForNative({
      kernel32: {
        SetLastError: () => undefined,
        GetLastError: () => 0,
      },
      user32: {
        GetWindowLongPtrW: (_hwnd: unknown, index: unknown) => {
          expect(index).toBe(GWL_EXSTYLE);
          return WS_EX_APPWINDOW | 0x00080000n;
        },
        SetWindowLongPtrW: (hwnd: unknown, index: unknown, value: unknown) => {
          longCalls.push({ hwnd, index, value });
          return 0n;
        },
        SetWindowPos: (...args: unknown[]) => {
          posCalls.push(args);
          return true;
        },
        GetWindow: (_hwnd: unknown, cmd: unknown) =>
          cmd === 4 ? 0x123n : null,
        FindWindowExW: (
          parent: unknown,
          childAfter: unknown,
          cls: unknown,
          title: unknown,
        ) => {
          expect(parent).toBe(0x20n);
          expect(childAfter).toBeNull();
          expect(cls).toBe('TrayNotifyWnd');
          expect(title).toBeNull();
          return 0x777n;
        },
      },
    });
    const native = createKoffiWin32Native(fake.module);
    expect(native).not.toBeNull();

    expect(native!.findTrayNotifyWindow(0x20n)).toBe(0x777n);
    expect(native!.getWindowOwner(0x10n)).toBe(0x123n);

    expect(native!.setWindowOwner(0x10n, 0x20n)).toBe(true);
    expect(native!.setWindowOwner(0x10n, null)).toBe(true);
    expect(longCalls.slice(0, 2)).toEqual([
      { hwnd: 0x10n, index: GWLP_HWNDPARENT, value: 0x20n },
      { hwnd: 0x10n, index: GWLP_HWNDPARENT, value: 0n },
    ]);

    expect(native!.applyTaskbarWidgetStyles(0x10n)).toBe(true);
    expect(longCalls[2]).toEqual({
      hwnd: 0x10n,
      index: GWL_EXSTYLE,
      value:
        WS_EX_TOOLWINDOW |
        WS_EX_TOPMOST |
        WS_EX_NOACTIVATE |
        0x00080000n,
    });
    expect(BigInt(longCalls[2]!.value as bigint) & WS_EX_APPWINDOW).toBe(0n);
    expect(posCalls).toHaveLength(1);
    expect(posCalls[0]).toEqual([
      0x10n,
      HWND_TOPMOST,
      0,
      0,
      0,
      0,
      SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
    ]);
    expect(
      SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE | SWP_FRAMECHANGED,
    ).toBe(0x33);
  });

  it('reads taskbar theme from Personalize registry with ColorPrevalence priority', () => {
    if (process.platform !== 'win32') return;
    let colorStatus = 0;
    let colorValue = 0;
    let lightStatus = 0;
    let lightValue = 1;
    const reads: string[] = [];
    const fake = createFakeKoffiForNative({
      advapi32: {
        RegGetValueW: (
          _hkey: unknown,
          subKey: unknown,
          valueName: unknown,
          _flags: unknown,
          _typeOut: unknown,
          dataOut: unknown,
          sizeOut: unknown,
        ) => {
          expect(subKey).toContain('Themes\\Personalize');
          const name = String(valueName);
          reads.push(name);
          const data = dataOut as number[];
          const size = sizeOut as number[];
          if (name === 'ColorPrevalence') {
            if (colorStatus !== 0) return colorStatus;
            data[0] = colorValue;
            size[0] = 4;
            return 0;
          }
          if (name === 'SystemUsesLightTheme') {
            if (lightStatus !== 0) return lightStatus;
            data[0] = lightValue;
            size[0] = 4;
            return 0;
          }
          return 2;
        },
      },
    });
    const native = createKoffiWin32Native(fake.module);
    expect(native).not.toBeNull();

    colorValue = 1;
    lightValue = 1;
    expect(native!.getTaskbarTheme()).toBe('dark');
    expect(reads).toEqual(['ColorPrevalence']);

    reads.length = 0;
    colorValue = 0;
    lightValue = 0;
    expect(native!.getTaskbarTheme()).toBe('dark');
    expect(reads).toEqual(['ColorPrevalence', 'SystemUsesLightTheme']);

    reads.length = 0;
    colorValue = 0;
    lightValue = 1;
    expect(native!.getTaskbarTheme()).toBe('light');

    colorStatus = 2;
    lightStatus = 2;
    expect(native!.getTaskbarTheme()).toBeNull();
  });

  it('filters object show/hide hook callbacks to OBJID_WINDOW children', () => {
    if (process.platform !== 'win32') return;
    let registered: ((...args: unknown[]) => void) | null = null;
    const hookCalls: unknown[][] = [];
    const fake = createFakeKoffiForNative({
      register: (callback) => {
        registered = callback;
      },
      user32: {
        SetWinEventHook: (...args: unknown[]) => {
          hookCalls.push(args);
          return 0x1234n;
        },
      },
    });
    const native = createKoffiWin32Native(fake.module);
    expect(native).not.toBeNull();
    const listener = vi.fn();
    expect(native!.createObjectShowHook(listener, 7777)).not.toBeNull();
    expect(hookCalls[0]?.slice(0, 2)).toEqual([
      EVENT_OBJECT_SHOW,
      EVENT_OBJECT_HIDE,
    ]);
    expect(hookCalls[0]?.[4]).toBe(7777);
    expect(hookCalls[0]?.[6]).toBe(WINEVENT_SKIPOWNPROCESS);
    expect(registered).not.toBeNull();
    registered!(0x999n, EVENT_OBJECT_SHOW, 0x88n, 1, 0, 0, 0);
    registered!(0x999n, EVENT_OBJECT_SHOW, 0x88n, 0, 1, 0, 0);
    expect(listener).not.toHaveBeenCalled();
    registered!(0x999n, EVENT_OBJECT_SHOW, 0x88n, 0, 0, 0, 0);
    expect(listener).toHaveBeenCalledWith(EVENT_OBJECT_SHOW, 0x88n);
  });

  it('restores only a hidden Chrome_RenderWidgetHostHWND child via ShowWindow(SW_SHOWNA)', () => {
    if (process.platform !== 'win32') return;
    const childHwnd = 0xabcn;
    let child: bigint | null = childHwnd;
    let childVisible = false;
    const findCalls: Array<{
      parent: unknown;
      after: unknown;
      cls: unknown;
      title: unknown;
    }> = [];
    const showCalls: Array<{ hwnd: unknown; cmd: unknown }> = [];
    const fake = createFakeKoffiForNative({
      user32: {
        FindWindowExW: (
          parent: unknown,
          after: unknown,
          cls: unknown,
          title: unknown,
        ) => {
          findCalls.push({ parent, after, cls, title });
          return child;
        },
        IsWindowVisible: (hwnd: unknown) =>
          hwnd === childHwnd ? childVisible : true,
        ShowWindow: (hwnd: unknown, cmd: unknown) => {
          showCalls.push({ hwnd, cmd });
          childVisible = true;
          // ShowWindow returns the previous visibility (false = was hidden).
          return false;
        },
      },
    });
    const native = createKoffiWin32Native(fake.module);
    expect(native).not.toBeNull();

    expect(native!.ensureRenderWidgetVisible(0x10n)).toBe(true);
    expect(findCalls[0]).toEqual({
      parent: 0x10n,
      after: null,
      cls: 'Chrome_RenderWidgetHostHWND',
      title: null,
    });
    expect(showCalls).toEqual([{ hwnd: childHwnd, cmd: SW_SHOWNA }]);
    expect(SW_SHOWNA).toBe(8);

    // Already visible: skip ShowWindow entirely.
    expect(native!.ensureRenderWidgetVisible(0x10n)).toBe(false);
    expect(showCalls).toHaveLength(1);

    // Missing child (e.g. window tearing down): no native show attempt.
    child = null;
    expect(native!.ensureRenderWidgetVisible(0x10n)).toBe(false);
    expect(showCalls).toHaveLength(1);
  });

  it('initializes real koffi Win32 bindings repeatedly without duplicate struct crashes', () => {
    if (process.platform !== 'win32') return;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const native1 = createKoffiWin32Native();
      const native2 = createKoffiWin32Native();
      expect(native1).not.toBeNull();
      expect(native2).not.toBeNull();
      expect(warn).not.toHaveBeenCalled();
      const theme = native2!.getTaskbarTheme();
      expect(theme === 'light' || theme === 'dark' || theme === null).toBe(true);
      const tray = native2!.findShellTrayWindow();
      if (tray) {
        expect(native2!.getClassName(tray).toLowerCase()).toBe('shell_traywnd');
        expect(native2!.getWindowProcessId?.(tray)).toBeGreaterThan(0);
        const rect = native2!.getWindowRect(tray);
        expect(rect).not.toBeNull();
        const monitor = native2!.getMonitorRect(tray);
        expect(monitor).not.toBeNull();
      }
    } finally {
      warn.mockRestore();
    }
  });
});
