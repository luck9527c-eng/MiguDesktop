import type { TaskbarTheme } from '../shared/types';

export interface PhysicalRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const HWND_TOPMOST = 0xffffffffffffffffn;
export const HWND_NOTOPMOST = 0xfffffffffffffffen;
export const SWP_NOSIZE = 0x0001;
export const SWP_NOMOVE = 0x0002;
export const SWP_NOACTIVATE = 0x0010;
export const SWP_FRAMECHANGED = 0x0020;

export const GWL_EXSTYLE = -20;
export const GWLP_HWNDPARENT = -8;
export const WS_EX_TOPMOST = 0x00000008n;
export const WS_EX_TOOLWINDOW = 0x00000080n;
export const WS_EX_APPWINDOW = 0x00040000n;
export const WS_EX_NOACTIVATE = 0x08000000n;

export const EVENT_OBJECT_SHOW = 0x8002;
export const EVENT_OBJECT_HIDE = 0x8003;
export const OBJID_WINDOW = 0;
export const SW_SHOWNA = 8;

const GW_HWNDPREV = 3;
const GW_OWNER = 4;
const EVENTS_FOREGROUND_CAPTURE_MIN = 0x0003;
const EVENTS_FOREGROUND_CAPTURE_MAX = 0x0008;
const EVENT_SYSTEM_FOREGROUND = 0x0003;
const EVENT_SYSTEM_CAPTURESTART = 0x0008;
const WINEVENT_OUTOFCONTEXT = 0x0000;
export const WINEVENT_SKIPOWNPROCESS = 0x0002;
const MONITOR_DEFAULTTONEAREST = 2;
const TOPMOST_KEEPALIVE_INTERVAL_MS = 1500;
const THEME_FALLBACK_POLL_INTERVAL_MS = 15_000;
const TOPMOST_BURST_DELAYS_MS = [40, 140, 320] as const;
const HKEY_CURRENT_USER = 0x80000001n;
const RRF_RT_REG_DWORD = 0x00000010;
const PERSONALIZE_REG_PATH =
  'Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize';

export const SHELL_NON_FULLSCREEN_CLASS_NAMES = [
  'progman',
  'workerw',
  'shell_traywnd',
  'shell_secondarytraywnd',
  'windows.ui.core.corewindow',
  'xamlexplorerhostislandwindow',
  'applicationmanager_immersiveshellwindow',
  'toplevelwindowforoverflowxamlisland',
  'multitaskingviewframe',
  'tasklistthumbnailwnd',
  'notifyiconoverflowwindow',
  'foregroundstaging',
  'shell_inputswitchtoplevelwindow',
  'nativehwndhost',
  'tooltips_class32',
  'msctfime ui',
] as const;

const SHELL_NON_FULLSCREEN_CLASSES = new Set<string>(
  SHELL_NON_FULLSCREEN_CLASS_NAMES,
);

/**
 * Shell / taskbar / Start Menu / tray-overflow windows whose capture or
 * foreground transition can cover the taskbar lyrics strip and require an
 * explicit Z-order recovery. Ordinary application windows are intentionally
 * excluded so normal clicks never trigger blind topmost bounces.
 */
export const SHELL_CAPTURE_RECOVERY_CLASS_NAMES = [
  'shell_traywnd',
  'shell_secondarytraywnd',
  'windows.ui.core.corewindow',
  'xamlexplorerhostislandwindow',
  'applicationmanager_immersiveshellwindow',
  'toplevelwindowforoverflowxamlisland',
  'tasklistthumbnailwnd',
  'multitaskingviewframe',
  'notifyiconoverflowwindow',
  'startmenuexperiencehost',
  'searchhost',
  'searchapp',
  'foregroundstaging',
  'shell_inputswitchtoplevelwindow',
] as const;

const SHELL_CAPTURE_RECOVERY_CLASSES = new Set<string>(
  SHELL_CAPTURE_RECOVERY_CLASS_NAMES,
);

export function isShellNonFullscreenClass(className: string): boolean {
  return SHELL_NON_FULLSCREEN_CLASSES.has(className.trim().toLowerCase());
}

export function isShellCaptureRecoveryClass(className: string): boolean {
  return SHELL_CAPTURE_RECOVERY_CLASSES.has(className.trim().toLowerCase());
}

/**
 * Convert a 64-bit native window handle (Electron's getNativeWindowHandle
 * Buffer) into the BigInt representation used by Koffi 3 pointers.
 */
export function windowHandleFromBuffer(
  buffer: Buffer | null | undefined,
): bigint | null {
  if (!buffer || buffer.length < 4) return null;
  try {
    if (buffer.length >= 8) {
      const value = buffer.readBigUInt64LE(0);
      return value === 0n ? null : value;
    }
    const value = buffer.readUInt32LE(0);
    return value === 0 ? null : BigInt(value);
  } catch {
    return null;
  }
}

export interface FullscreenCandidate {
  hwnd: bigint | null;
  ownHwnd: bigint | null;
  className: string;
  visible?: boolean;
  windowRect: PhysicalRect | null;
  monitorRect: PhysicalRect | null;
  /** Monitor containing the lyrics window. Missing/null preserves legacy yield. */
  ownMonitorRect?: PhysicalRect | null;
}

function sameMonitorRect(a: PhysicalRect, b: PhysicalRect): boolean {
  const tolerance = 2;
  return (
    Math.abs(a.x - b.x) <= tolerance &&
    Math.abs(a.y - b.y) <= tolerance &&
    Math.abs(a.width - b.width) <= tolerance &&
    Math.abs(a.height - b.height) <= tolerance
  );
}

export function isFullscreenForegroundWindow(
  candidate: FullscreenCandidate,
): boolean {
  if (!candidate.hwnd) return false;
  if (candidate.ownHwnd && candidate.hwnd === candidate.ownHwnd) return false;
  if (candidate.visible === false) return false;
  const className = candidate.className.trim().toLowerCase();
  if (!className || SHELL_NON_FULLSCREEN_CLASSES.has(className)) return false;
  if (!candidate.windowRect || !candidate.monitorRect) return false;
  const tolerance = 2;
  const w = candidate.windowRect;
  const m = candidate.monitorRect;
  const coversMonitor =
    w.x <= m.x + tolerance &&
    w.y <= m.y + tolerance &&
    w.x + w.width >= m.x + m.width - tolerance &&
    w.y + w.height >= m.y + m.height - tolerance;
  if (!coversMonitor) return false;
  if (!candidate.ownMonitorRect) return true;
  return sameMonitorRect(m, candidate.ownMonitorRect);
}

export interface NativeWinEventHook {
  dispose(): void;
}

/** Injectable seam isolating every Koffi/Win32 call from lifecycle logic. */
export interface Win32TaskbarNative {
  findShellTrayWindow(): bigint | null;
  findTrayNotifyWindow(taskbarHwnd: bigint): bigint | null;
  getWindowAbove(hwnd: bigint): bigint | null;
  getWindowOwner(hwnd: bigint): bigint | null;
  setWindowOwner(hwnd: bigint, ownerHwnd: bigint | null): boolean;
  applyTaskbarWidgetStyles(hwnd: bigint): boolean;
  getWindowRect(hwnd: bigint): PhysicalRect | null;
  isWindowVisible(hwnd: bigint): boolean;
  ensureRenderWidgetVisible(hwnd: bigint): boolean;
  setWindowPos(
    hwnd: bigint,
    insertAfter: bigint | null,
    x: number,
    y: number,
    width: number,
    height: number,
    flags: number,
  ): boolean;
  createWinEventHook(
    callback: (event: number, hwnd: bigint | null) => void,
  ): NativeWinEventHook | null;
  createObjectShowHook(
    callback: (event: number, hwnd: bigint | null) => void,
    pid?: number,
  ): NativeWinEventHook | null;
  getWindowProcessId?(hwnd: bigint): number | null;
  getForegroundWindow(): bigint | null;
  getClassName(hwnd: bigint): string;
  getMonitorRect(hwnd: bigint): PhysicalRect | null;
  getTaskbarTheme(): TaskbarTheme | null;
}

interface KoffiFunction {
  (...args: unknown[]): unknown;
}

interface KoffiLibrary {
  func(definition: string): KoffiFunction;
  func(
    convention: string,
    name: string,
    result: unknown,
    args: unknown[],
  ): KoffiFunction;
}

interface KoffiModule {
  load(path: string): KoffiLibrary;
  struct(fields: Record<string, unknown>): unknown;
  proto(convention: string, result: unknown, args: unknown[]): unknown;
  pointer(type: unknown): unknown;
  out?(type: unknown): unknown;
  inout?(type: unknown): unknown;
  register(callback: (...args: unknown[]) => void, type: unknown): bigint;
  unregister(pointerValue: bigint): void;
}

interface RawRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface RawMonitorInfo {
  cbSize: number;
  rcMonitor: RawRect;
  rcWork: RawRect;
  dwFlags: number;
}

function toBigIntPointer(value: unknown): bigint | null {
  if (typeof value === 'bigint') return value === 0n ? null : value;
  if (typeof value === 'number' && Number.isFinite(value) && value !== 0) {
    return BigInt(Math.trunc(value));
  }
  return null;
}

function toInteger(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  return 0;
}

function toBigIntValue(value: unknown): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return BigInt(Math.trunc(value));
  }
  return 0n;
}

/**
 * Koffi-backed Win32 implementation for Route A taskbar overlay keepalive.
 * Loaded lazily and wrapped so a missing/incompatible native addon never
 * crashes the app.
 */
export function createKoffiWin32Native(
  koffiOverride?: unknown,
): Win32TaskbarNative | null {
  if (process.platform !== 'win32') return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const koffi = (koffiOverride ?? require('koffi')) as KoffiModule;
    const user32 = koffi.load('user32.dll');
    const kernel32 = koffi.load('kernel32.dll');
    const advapi32 = koffi.load('advapi32.dll');
    const RECT = koffi.struct({
      left: 'long',
      top: 'long',
      right: 'long',
      bottom: 'long',
    });
    const MONITORINFO = koffi.struct({
      cbSize: 'uint32_t',
      rcMonitor: RECT,
      rcWork: RECT,
      dwFlags: 'uint32_t',
    });
    const WinEventProc = koffi.proto('__stdcall', 'void', [
      'void*',
      'uint32_t',
      'void*',
      'int32_t',
      'int32_t',
      'uint32_t',
      'uint32_t',
    ]);
    const outType = (type: unknown): unknown =>
      typeof koffi.out === 'function' ? koffi.out(type) : type;
    const inoutType = (type: unknown): unknown =>
      typeof koffi.inout === 'function' ? koffi.inout(type) : type;

    const FindWindowW = user32.func(
      'void* __stdcall FindWindowW(str16 cls, str16 title)',
    );
    const FindWindowExW = user32.func(
      'void* __stdcall FindWindowExW(void* parent, void* childAfter, str16 cls, str16 title)',
    );
    const GetWindow = user32.func(
      'void* __stdcall GetWindow(void* hwnd, uint32_t cmd)',
    );
    const GetWindowLongPtrW = user32.func(
      'intptr_t __stdcall GetWindowLongPtrW(void* hwnd, int nIndex)',
    );
    const SetWindowLongPtrW = user32.func(
      'intptr_t __stdcall SetWindowLongPtrW(void* hwnd, int nIndex, intptr_t newLong)',
    );
    const GetLastError = kernel32.func('uint32_t __stdcall GetLastError()');
    const SetLastError = kernel32.func(
      'void __stdcall SetLastError(uint32_t error)',
    );
    const GetWindowRect = user32.func('__stdcall', 'GetWindowRect', 'bool', [
      'void*',
      outType(koffi.pointer(RECT)),
    ]);
    const SetWindowPos = user32.func(
      'bool __stdcall SetWindowPos(void* hwnd, void* after, int x, int y, int cx, int cy, uint32_t flags)',
    );
    const IsWindowVisible = user32.func(
      'bool __stdcall IsWindowVisible(void* hwnd)',
    );
    const ShowWindow = user32.func(
      'bool __stdcall ShowWindow(void* hwnd, int nCmdShow)',
    );
    const GetForegroundWindow = user32.func(
      'void* __stdcall GetForegroundWindow()',
    );
    const GetClassNameA = user32.func(
      'int __stdcall GetClassNameA(void* hwnd, _Out_ uint8_t* buf, int maxcount)',
    );
    const GetWindowThreadProcessId = user32.func(
      'uint32_t __stdcall GetWindowThreadProcessId(void* hwnd, _Out_ uint32_t* pid)',
    );
    const MonitorFromWindow = user32.func(
      'void* __stdcall MonitorFromWindow(void* hwnd, uint32_t flags)',
    );
    const GetMonitorInfoW = user32.func(
      '__stdcall',
      'GetMonitorInfoW',
      'bool',
      ['void*', inoutType(koffi.pointer(MONITORINFO))],
    );
    const SetWinEventHook = user32.func(
      '__stdcall',
      'SetWinEventHook',
      'void*',
      [
        'uint32_t',
        'uint32_t',
        'void*',
        koffi.pointer(WinEventProc),
        'uint32_t',
        'uint32_t',
        'uint32_t',
      ],
    );
    const UnhookWinEvent = user32.func(
      'bool __stdcall UnhookWinEvent(void* hook)',
    );
    const RegGetValueW = advapi32.func(
      'int32_t __stdcall RegGetValueW(uintptr_t hkey, str16 lpSubKey, str16 lpValue, uint32_t dwFlags, _Out_ uint32_t* pdwType, _Out_ uint32_t* pvData, _Inout_ uint32_t* pcbData)',
    );

    // Reuse one buffer for every GetClassNameA call to avoid per-poll
    // 256-byte allocations on the keepalive hot path.
    const classNameBuffer = Buffer.alloc(256);

    const createHookRange = (
      eventMin: number,
      eventMax: number,
      callback: (event: number, hwnd: bigint | null) => void,
      windowObjectOnly: boolean,
      pid = 0,
    ): NativeWinEventHook | null => {
      try {
        const callbackPtr = koffi.register(
          (...args: unknown[]) => {
            try {
              if (windowObjectOnly) {
                if (
                  toInteger(args[3]) !== OBJID_WINDOW ||
                  toInteger(args[4]) !== 0
                ) {
                  return;
                }
              }
              callback(toInteger(args[1]), toBigIntPointer(args[2]));
            } catch {
              // Never allow a hook exception to escape into user32.
            }
          },
          koffi.pointer(WinEventProc),
        );
        const hook = SetWinEventHook(
          eventMin,
          eventMax,
          null,
          callbackPtr,
          pid,
          0,
          WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
        );
        if (!hook) {
          try {
            koffi.unregister(callbackPtr);
          } catch {
            // Ignore callback cleanup failure.
          }
          return null;
        }
        return {
          dispose: () => {
            let unhooked = false;
            try {
              unhooked = Boolean(UnhookWinEvent(hook));
            } catch (error) {
              console.warn(
                '[MiguDesktop] Failed to unhook WinEvent callback:',
                error instanceof Error ? error.message : error,
              );
            }
            if (!unhooked) {
              console.warn(
                '[MiguDesktop] UnhookWinEvent failed; keeping WinEvent callback registered to avoid a dangling native callback pointer.',
              );
              return;
            }
            try {
              koffi.unregister(callbackPtr);
            } catch {
              // Ignore callback unregister failure.
            }
          },
        };
      } catch {
        return null;
      }
    };

    const readPersonalizeDword = (valueName: string): number | null => {
      try {
        const typeOut = [0];
        const dataOut = [0];
        const sizeOut = [4];
        const status = RegGetValueW(
          HKEY_CURRENT_USER,
          PERSONALIZE_REG_PATH,
          valueName,
          RRF_RT_REG_DWORD,
          typeOut,
          dataOut,
          sizeOut,
        );
        if (status !== 0 && status !== 0n) return null;
        if (toInteger(sizeOut[0]) !== 4) return null;
        return toInteger(dataOut[0]);
      } catch {
        return null;
      }
    };

    const native: Win32TaskbarNative = {
      findShellTrayWindow() {
        try {
          return toBigIntPointer(FindWindowW('Shell_TrayWnd', null));
        } catch {
          return null;
        }
      },
      findTrayNotifyWindow(taskbarHwnd) {
        try {
          return toBigIntPointer(
            FindWindowExW(taskbarHwnd, null, 'TrayNotifyWnd', null),
          );
        } catch {
          return null;
        }
      },
      getWindowAbove(hwnd) {
        try {
          return toBigIntPointer(GetWindow(hwnd, GW_HWNDPREV));
        } catch {
          return null;
        }
      },
      getWindowOwner(hwnd) {
        try {
          return toBigIntPointer(GetWindow(hwnd, GW_OWNER));
        } catch {
          return null;
        }
      },
      setWindowOwner(hwnd, ownerHwnd) {
        try {
          SetLastError(0);
          const previous = SetWindowLongPtrW(
            hwnd,
            GWLP_HWNDPARENT,
            ownerHwnd ?? 0n,
          );
          if (previous === 0 || previous === 0n) {
            return toInteger(GetLastError()) === 0;
          }
          return true;
        } catch {
          return false;
        }
      },
      applyTaskbarWidgetStyles(hwnd) {
        try {
          const exRaw = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
          const ex = toBigIntValue(exRaw);
          const nextEx =
            (ex & ~WS_EX_APPWINDOW) |
            WS_EX_TOOLWINDOW |
            WS_EX_TOPMOST |
            WS_EX_NOACTIVATE;
          SetWindowLongPtrW(hwnd, GWL_EXSTYLE, nextEx);
          return Boolean(
            SetWindowPos(
              hwnd,
              HWND_TOPMOST,
              0,
              0,
              0,
              0,
              SWP_NOSIZE |
                SWP_NOMOVE |
                SWP_NOACTIVATE |
                SWP_FRAMECHANGED,
            ),
          );
        } catch {
          return false;
        }
      },
      getWindowRect(hwnd) {
        try {
          const rect: RawRect = { left: 0, top: 0, right: 0, bottom: 0 };
          if (!GetWindowRect(hwnd, rect)) return null;
          return {
            x: toInteger(rect.left),
            y: toInteger(rect.top),
            width: toInteger(rect.right) - toInteger(rect.left),
            height: toInteger(rect.bottom) - toInteger(rect.top),
          };
        } catch {
          return null;
        }
      },
      isWindowVisible(hwnd) {
        try {
          return Boolean(IsWindowVisible(hwnd));
        } catch {
          return false;
        }
      },
      ensureRenderWidgetVisible(hwnd) {
        try {
          const child = toBigIntPointer(
            FindWindowExW(
              hwnd,
              null,
              'Chrome_RenderWidgetHostHWND',
              null,
            ),
          );
          if (!child) return false;
          if (Boolean(IsWindowVisible(child))) return false;
          ShowWindow(child, SW_SHOWNA);
          return true;
        } catch {
          return false;
        }
      },
      setWindowPos(hwnd, insertAfter, x, y, width, height, flags) {
        try {
          return Boolean(
            SetWindowPos(
              hwnd,
              insertAfter ?? null,
              Math.round(x),
              Math.round(y),
              Math.round(width),
              Math.round(height),
              flags,
            ),
          );
        } catch {
          return false;
        }
      },
      createWinEventHook(callback) {
        return createHookRange(
          EVENTS_FOREGROUND_CAPTURE_MIN,
          EVENTS_FOREGROUND_CAPTURE_MAX,
          callback,
          false,
        );
      },
      createObjectShowHook(callback, pid) {
        const targetPid =
          typeof pid === 'number' && Number.isFinite(pid) && pid > 0
            ? Math.trunc(pid)
            : 0;
        return createHookRange(
          EVENT_OBJECT_SHOW,
          EVENT_OBJECT_HIDE,
          callback,
          true,
          targetPid,
        );
      },
      getWindowProcessId(hwnd) {
        try {
          const pidOut = [0];
          const tid = toInteger(GetWindowThreadProcessId(hwnd, pidOut));
          if (tid === 0) return null;
          const pid = toInteger(pidOut[0]);
          return pid > 0 ? pid : null;
        } catch {
          return null;
        }
      },
      getForegroundWindow() {
        try {
          return toBigIntPointer(GetForegroundWindow());
        } catch {
          return null;
        }
      },
      getClassName(hwnd) {
        try {
          const length = toInteger(
            GetClassNameA(hwnd, classNameBuffer, classNameBuffer.length),
          );
          if (length <= 0) return '';
          return classNameBuffer
            .subarray(0, Math.min(length, classNameBuffer.length - 1))
            .toString('ascii');
        } catch {
          return '';
        }
      },
      getMonitorRect(hwnd) {
        try {
          const monitor = toBigIntPointer(
            MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST),
          );
          if (!monitor) return null;
          const info: RawMonitorInfo = {
            cbSize: 40,
            rcMonitor: { left: 0, top: 0, right: 0, bottom: 0 },
            rcWork: { left: 0, top: 0, right: 0, bottom: 0 },
            dwFlags: 0,
          };
          if (!GetMonitorInfoW(monitor, info)) return null;
          const rect = info.rcMonitor;
          return {
            x: toInteger(rect.left),
            y: toInteger(rect.top),
            width: toInteger(rect.right) - toInteger(rect.left),
            height: toInteger(rect.bottom) - toInteger(rect.top),
          };
        } catch {
          return null;
        }
      },
      getTaskbarTheme() {
        try {
          const colorPrevalence = readPersonalizeDword('ColorPrevalence');
          if (colorPrevalence !== null && colorPrevalence !== 0) {
            return 'dark';
          }
          const systemUsesLightTheme =
            readPersonalizeDword('SystemUsesLightTheme');
          if (systemUsesLightTheme !== null) {
            return systemUsesLightTheme === 0 ? 'dark' : 'light';
          }
          return colorPrevalence !== null ? 'light' : null;
        } catch {
          return null;
        }
      },
    };
    return native;
  } catch (error) {
    console.warn(
      '[MiguDesktop] Failed to initialize koffi Win32 taskbar backend:',
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}

export interface Win32TaskbarIntegrationOptions {
  getHwnd: () => bigint | null;
  isEnabled: () => boolean;
  isDragging?: () => boolean;
  onFullscreenChanged?: (yielded: boolean) => void;
  onTaskbarThemeChanged?: (theme: TaskbarTheme | null) => void;
  native?: Win32TaskbarNative | null;
  keepaliveIntervalMs?: number;
  themePollIntervalMs?: number;
}

/**
 * Taskbar overlay manager modelled on the TaskbarWidget native helper:
 * - Binds the lyrics window as an owned top-level window of Shell_TrayWnd
 *   (GWLP_HWNDPARENT) and applies the TOOLWINDOW/TOPMOST/NOACTIVATE styles.
 * - Keeps the window precisely inserted above Shell_TrayWnd in the topmost
 *   Z-order band: scans GW_HWNDPREV from the lyrics window, does nothing while
 *   already above the taskbar (zero SetWindowPos churn in steady state), and
 *   otherwise inserts it after the window directly above Shell_TrayWnd.
 * - Monitors foreground/capture transitions, TaskListThumbnailWnd preview
 *   show/hide events (scoped to Shell_TrayWnd's PID) and a lightweight
 *   1500ms keepalive.
 * - Yields (opacity/topmost off) when a real fullscreen non-shell app owns the
 *   foreground on the same monitor and restores afterwards.
 */
export class Win32TaskbarIntegration {
  private readonly native: Win32TaskbarNative | null;
  private readonly keepaliveIntervalMs: number;
  private readonly themePollIntervalMs: number;

  private active = false;
  private fullscreenYielded = false;
  private lastForegroundHwnd: bigint | null = null;
  private cachedShellTrayHwnd: bigint | null = null;
  private cachedOwnMonitorRect: {
    hwnd: bigint;
    rect: PhysicalRect | null;
  } | null = null;
  private confirmedAboveTaskbar = false;
  private eventHook: NativeWinEventHook | null = null;
  private previewHook: NativeWinEventHook | null = null;
  private previewHookPid: number | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private burstTimers: Array<ReturnType<typeof setTimeout>> = [];
  private lastTaskbarTheme: TaskbarTheme | null | undefined = undefined;
  private lastThemePollAt = 0;

  constructor(private readonly options: Win32TaskbarIntegrationOptions) {
    this.native =
      options.native !== undefined ? options.native : createKoffiWin32Native();
    this.keepaliveIntervalMs =
      options.keepaliveIntervalMs ?? TOPMOST_KEEPALIVE_INTERVAL_MS;
    this.themePollIntervalMs =
      options.themePollIntervalMs ?? THEME_FALLBACK_POLL_INTERVAL_MS;
  }

  hasNativeBackend(): boolean {
    return this.native !== null;
  }

  isActive(): boolean {
    return this.active;
  }

  isFullscreenYielded(): boolean {
    return this.fullscreenYielded;
  }

  /**
   * Returns whether `hwnd` currently sits above `Shell_TrayWnd` in the Z-order.
   * Returns `null` when `Shell_TrayWnd` cannot be queried (e.g. explorer
   * restart) so callers can still assert topmost directly.
   */
  isAboveShellTray(hwnd: bigint): boolean | null {
    if (!this.native) return null;
    const tray = this.getShellTrayWindow();
    if (!tray) return null;
    if (hwnd === tray) return false;
    let cur = this.native.getWindowAbove(hwnd);
    let steps = 0;
    while (cur && steps < 512) {
      if (cur === tray) return false;
      cur = this.native.getWindowAbove(cur);
      steps += 1;
    }
    return true;
  }

  invalidateOwnMonitorRect(): void {
    this.cachedOwnMonitorRect = null;
  }

  private getOwnMonitorRect(ownHwnd: bigint | null): PhysicalRect | null {
    if (!this.native || !ownHwnd) return null;
    if (
      this.cachedOwnMonitorRect &&
      this.cachedOwnMonitorRect.hwnd === ownHwnd
    ) {
      return this.cachedOwnMonitorRect.rect;
    }
    const rect = this.native.getMonitorRect(ownHwnd);
    this.cachedOwnMonitorRect = { hwnd: ownHwnd, rect };
    return rect;
  }

  private ensurePreviewHook(trayHwnd: bigint | null): void {
    if (!this.native || typeof this.native.createObjectShowHook !== 'function') {
      return;
    }
    let resolvedPid = 0;
    if (trayHwnd && typeof this.native.getWindowProcessId === 'function') {
      try {
        const pid = this.native.getWindowProcessId(trayHwnd);
        if (typeof pid === 'number' && Number.isFinite(pid) && pid > 0) {
          resolvedPid = Math.trunc(pid);
        }
      } catch {
        resolvedPid = 0;
      }
    }
    if (this.previewHook !== null && this.previewHookPid === resolvedPid) {
      return;
    }
    if (this.previewHook) {
      try {
        this.previewHook.dispose();
      } catch {
        // Ignore hook cleanup failures.
      }
      this.previewHook = null;
      this.previewHookPid = null;
    }
    try {
      const hook = this.native.createObjectShowHook(
        (event, eventHwnd) => {
          this.handlePreviewWindowEvent(event, eventHwnd);
        },
        resolvedPid > 0 ? resolvedPid : undefined,
      );
      this.previewHook = hook;
      this.previewHookPid = hook ? resolvedPid : null;
    } catch {
      this.previewHook = null;
      this.previewHookPid = null;
    }
  }

  private getShellTrayWindow(): bigint | null {
    if (!this.native) return null;
    const cached = this.cachedShellTrayHwnd;
    if (
      cached &&
      this.native.isWindowVisible(cached) &&
      this.native.getClassName(cached).trim().toLowerCase() ===
        'shell_traywnd'
    ) {
      return cached;
    }
    const tray = this.native.findShellTrayWindow();
    if (
      !tray ||
      this.native.getClassName(tray).trim().toLowerCase() !== 'shell_traywnd'
    ) {
      this.cachedShellTrayHwnd = null;
      this.confirmedAboveTaskbar = false;
      return null;
    }
    const changed = tray !== this.cachedShellTrayHwnd;
    this.cachedShellTrayHwnd = tray;
    if (changed) {
      this.confirmedAboveTaskbar = false;
      if (this.active) this.ensurePreviewHook(tray);
    }
    return tray;
  }

  private isShellCaptureWindow(hwnd: bigint | null): boolean {
    if (!hwnd) return false;
    return isShellCaptureRecoveryClass(this.native?.getClassName(hwnd) ?? '');
  }

  start(): boolean {
    if (this.active) return true;
    if (!this.native || !this.options.isEnabled() || !this.options.getHwnd()) {
      return false;
    }
    const hook = this.native.createWinEventHook((event, eventHwnd) => {
      this.handleWindowEvent(event, eventHwnd);
    });
    if (!hook) return false;
    this.eventHook = hook;
    this.active = true;
    this.cachedShellTrayHwnd = null;
    this.cachedOwnMonitorRect = null;
    this.confirmedAboveTaskbar = false;
    this.lastTaskbarTheme = undefined;
    this.lastThemePollAt = 0;
    const initialTray = this.getShellTrayWindow();
    this.ensurePreviewHook(initialTray);
    this.keepaliveTimer = setInterval(() => {
      this.topmostTick(false);
    }, this.keepaliveIntervalMs);
    this.topmostTick(true);
    return true;
  }

  stop(): void {
    this.active = false;
    if (this.keepaliveTimer !== null) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    for (const timer of this.burstTimers) clearTimeout(timer);
    this.burstTimers = [];
    if (this.eventHook) {
      try {
        this.eventHook.dispose();
      } catch {
        // Ignore hook cleanup failures.
      }
      this.eventHook = null;
    }
    if (this.previewHook) {
      try {
        this.previewHook.dispose();
      } catch {
        // Ignore hook cleanup failures.
      }
      this.previewHook = null;
    }
    this.previewHookPid = null;
    if (this.fullscreenYielded) {
      this.fullscreenYielded = false;
      this.options.onFullscreenChanged?.(false);
    }
    this.releaseOwnerIfNeeded();
    this.lastForegroundHwnd = null;
    this.cachedShellTrayHwnd = null;
    this.cachedOwnMonitorRect = null;
    this.confirmedAboveTaskbar = false;
  }

  private releaseOwnerIfNeeded(): void {
    if (!this.native) return;
    const ownHwnd = this.options.getHwnd();
    if (!ownHwnd) return;
    try {
      const owner = this.native.getWindowOwner(ownHwnd);
      if (!owner) return;
      const ownerClass = this.native
        .getClassName(owner)
        .trim()
        .toLowerCase();
      if (owner === this.cachedShellTrayHwnd || ownerClass === 'shell_traywnd') {
        this.native.setWindowOwner(ownHwnd, null);
      }
    } catch {
      // Best-effort cleanup when switching back to the floating surface.
    }
  }

  private handleWindowEvent(event: number, eventHwnd: bigint | null): void {
    if (!this.active) return;
    if (
      event !== EVENT_SYSTEM_FOREGROUND &&
      event !== EVENT_SYSTEM_CAPTURESTART
    ) {
      return;
    }
    const ownHwnd = this.options.getHwnd();
    if (ownHwnd && eventHwnd === ownHwnd) return;
    if (this.options.isDragging?.()) return;
    const previousForeground = this.lastForegroundHwnd;
    const foreground = this.native?.getForegroundWindow() ?? null;
    const fgChanged = foreground !== previousForeground;
    this.lastForegroundHwnd = foreground;

    let foregroundClass: string | undefined;
    const getForegroundClass = (): string => {
      if (foregroundClass === undefined) {
        foregroundClass = foreground
          ? (this.native?.getClassName(foreground) ?? '')
          : '';
      }
      return foregroundClass;
    };

    if (event === EVENT_SYSTEM_FOREGROUND || fgChanged) {
      this.evaluateFullscreen(foreground, getForegroundClass());
    }
    if (this.fullscreenYielded) return;

    if (event === EVENT_SYSTEM_FOREGROUND) {
      const eventIsForeground = eventHwnd !== null && eventHwnd === foreground;
      const shellRecovery =
        (eventIsForeground
          ? isShellCaptureRecoveryClass(getForegroundClass())
          : this.isShellCaptureWindow(eventHwnd)) ||
        isShellCaptureRecoveryClass(getForegroundClass()) ||
        this.isShellCaptureWindow(previousForeground);
      if (shellRecovery) this.ensureRenderWidgetVisible();
      this.ensureOwnerAndAboveTaskbar(true);
      this.scheduleBurst(shellRecovery);
      return;
    }

    // EVENT_SYSTEM_CAPTURESTART fires for every mouse click anywhere on the
    // desktop. Only recover when capture/foreground belongs to the shell,
    // taskbar, Start Menu or tray overflow, or when our HWND actually slipped
    // behind Shell_TrayWnd.
    const eventIsForeground = eventHwnd !== null && eventHwnd === foreground;
    const shellCapture =
      (eventIsForeground
        ? isShellCaptureRecoveryClass(getForegroundClass())
        : this.isShellCaptureWindow(eventHwnd)) ||
      isShellCaptureRecoveryClass(getForegroundClass());
    if (!shellCapture) {
      const aboveTray = ownHwnd ? this.isAboveShellTray(ownHwnd) : null;
      if (aboveTray !== false) return;
    }
    if (shellCapture) this.ensureRenderWidgetVisible();
    this.ensureOwnerAndAboveTaskbar(true);
    this.scheduleBurst(shellCapture);
  }

  private handlePreviewWindowEvent(
    event: number,
    eventHwnd: bigint | null,
  ): void {
    if (!this.active) return;
    if (event !== EVENT_OBJECT_SHOW && event !== EVENT_OBJECT_HIDE) return;
    if (!eventHwnd) return;
    if (this.options.isDragging?.()) return;
    const className = (this.native?.getClassName(eventHwnd) ?? '')
      .trim()
      .toLowerCase();
    if (className !== 'tasklistthumbnailwnd') return;
    this.ensureOwnerAndAboveTaskbar(true);
  }

  private scheduleBurst(shellRecovery: boolean): void {
    for (const timer of this.burstTimers) clearTimeout(timer);
    this.burstTimers = TOPMOST_BURST_DELAYS_MS.map((delay) =>
      setTimeout(() => {
        if (!this.active) return;
        const foreground = this.native?.getForegroundWindow() ?? null;
        this.lastForegroundHwnd = foreground;
        this.evaluateFullscreen(foreground);
        if (this.fullscreenYielded) return;
        if (!shellRecovery) {
          const ownHwnd = this.options.getHwnd();
          if (ownHwnd && this.isAboveShellTray(ownHwnd) === true) return;
        }
        if (shellRecovery) this.ensureRenderWidgetVisible();
        this.ensureOwnerAndAboveTaskbar(true);
      }, delay),
    );
  }

  private topmostTick(force: boolean): void {
    if (!this.active || !this.options.isEnabled()) return;
    if (
      force ||
      Date.now() - this.lastThemePollAt >= this.themePollIntervalMs
    ) {
      this.pollTaskbarTheme();
    }
    const fg = this.native?.getForegroundWindow() ?? null;
    const fgChanged = fg !== this.lastForegroundHwnd;
    this.lastForegroundHwnd = fg;
    this.evaluateFullscreen(fg);
    if (!this.fullscreenYielded) {
      this.ensureOwnerAndAboveTaskbar(force || fgChanged);
    }
  }

  refreshTaskbarTheme(): TaskbarTheme | null {
    this.pollTaskbarTheme();
    return this.lastTaskbarTheme ?? null;
  }

  private pollTaskbarTheme(): void {
    this.lastThemePollAt = Date.now();
    const theme = this.getTaskbarTheme();
    if (theme === this.lastTaskbarTheme) return;
    this.lastTaskbarTheme = theme;
    try {
      this.options.onTaskbarThemeChanged?.(theme);
    } catch {
      // Theme listeners must never destabilize the keepalive tick.
    }
  }

  getTaskbarTheme(): TaskbarTheme | null {
    if (!this.native) return null;
    try {
      return this.native.getTaskbarTheme() ?? null;
    } catch {
      return null;
    }
  }

  getTrayNotifyRect(): PhysicalRect | null {
    if (!this.native) return null;
    try {
      const taskbarHwnd = this.getShellTrayWindow();
      if (!taskbarHwnd) return null;
      const trayNotify = this.native.findTrayNotifyWindow(taskbarHwnd);
      if (!trayNotify) return null;
      return this.native.getWindowRect(trayNotify);
    } catch {
      return null;
    }
  }

  /**
   * Restores the inner Chrome_RenderWidgetHostHWND child visibility when
   * Electron's showInactive() only re-shows the outer Chrome_WidgetWin_1
   * after hide(). Works for both taskbar and floating surfaces.
   */
  ensureRenderWidgetVisible(): boolean {
    if (!this.native) return false;
    const ownHwnd = this.options.getHwnd();
    if (!ownHwnd) return false;
    try {
      return this.native.ensureRenderWidgetVisible(ownHwnd) === true;
    } catch {
      return false;
    }
  }

  /**
   * Bind the lyric window to Shell_TrayWnd and keep it precisely above the
   * taskbar. This is also called after Explorer restarts so a cleared owner
   * (or stale HWND) is repaired immediately.
   */
  ensureAttached(): boolean {
    if (!this.native || !this.options.isEnabled()) return false;
    const ownHwnd = this.options.getHwnd();
    if (!ownHwnd) return false;
    const taskbarHwnd = this.getShellTrayWindow();
    if (!taskbarHwnd) return false;
    this.ensureOwnerAndAboveTaskbar(true);
    try {
      return this.native.getWindowOwner(ownHwnd) === taskbarHwnd;
    } catch {
      return false;
    }
  }

  private ensureOwnerAndAboveTaskbar(forceCheck = true): boolean {
    return this.ensureAboveTaskbar(forceCheck);
  }

  /**
   * Precise Z-order insertion copied from 0x180014be0.c:
   * scan GW_HWNDPREV from the lyrics HWND; if Shell_TrayWnd is not encountered
   * the window is already above the taskbar and no SetWindowPos is issued.
   * Otherwise insert the lyrics window right after the window above the
   * taskbar (or HWND_TOPMOST when nothing is above it).
   */
  ensureAboveTaskbar(forceCheck = true): boolean {
    if (!this.native || this.fullscreenYielded) return false;
    if (!this.options.isEnabled()) return false;
    if (this.options.isDragging?.()) return false;
    const ownHwnd = this.options.getHwnd();
    if (!ownHwnd) return false;
    const taskbarHwnd = this.getShellTrayWindow();
    if (!taskbarHwnd) return false;

    // Explorer restarts can clear GWLP_HWNDPARENT or recreate Shell_TrayWnd;
    // repair the owner/styles before checking the Z-order slot.
    let owner: bigint | null = null;
    try {
      owner = this.native.getWindowOwner(ownHwnd);
    } catch {
      owner = null;
    }
    let ownerRepaired = false;
    if (owner !== taskbarHwnd) {
      ownerRepaired = true;
      this.confirmedAboveTaskbar = false;
      this.ensureRenderWidgetVisible();
      try {
        this.native.setWindowOwner(ownHwnd, taskbarHwnd);
        this.native.applyTaskbarWidgetStyles(ownHwnd);
      } catch {
        // Continue with the precise Z-order insertion even if style repair fails.
      }
    }
    if (!forceCheck && !ownerRepaired && this.confirmedAboveTaskbar) {
      return false;
    }
    return this.insertAboveTaskbar(ownHwnd, taskbarHwnd);
  }

  private insertAboveTaskbar(ownHwnd: bigint, taskbarHwnd: bigint): boolean {
    if (!this.native || ownHwnd === taskbarHwnd) return false;
    let cur = this.native.getWindowAbove(ownHwnd);
    let steps = 0;
    let taskbarAbove = false;
    while (cur && steps < 512) {
      if (cur === taskbarHwnd) {
        taskbarAbove = true;
        break;
      }
      cur = this.native.getWindowAbove(cur);
      steps += 1;
    }
    if (!taskbarAbove) {
      this.confirmedAboveTaskbar = true;
      return false;
    }

    let above = this.native.getWindowAbove(taskbarHwnd);
    if (above === ownHwnd) {
      above = this.native.getWindowAbove(above);
    }
    const insertAfter = above ?? HWND_TOPMOST;
    const flags = SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE;
    const ok = this.native.setWindowPos(
      ownHwnd,
      insertAfter,
      0,
      0,
      0,
      0,
      flags,
    );
    this.confirmedAboveTaskbar = ok;
    return ok;
  }

  /** Compatibility alias for the old blind NOTOPMOST -> TOPMOST bounce. */
  reassertTopmostIfNeeded(force = false): boolean {
    return this.ensureOwnerAndAboveTaskbar(force);
  }

  refreshFullscreenState(): boolean {
    if (!this.native) {
      this.setYielded(false);
      return false;
    }
    const foreground = this.native.getForegroundWindow();
    return this.evaluateFullscreen(foreground);
  }

  private evaluateFullscreen(
    foreground: bigint | null,
    preloadedClassName?: string,
  ): boolean {
    if (!this.native) {
      this.setYielded(false);
      return false;
    }
    if (!foreground) {
      this.setYielded(false);
      return false;
    }
    const className =
      preloadedClassName !== undefined
        ? preloadedClassName
        : this.native.getClassName(foreground);
    // Known non-fullscreen shell windows (desktop, taskbar, Start Menu, tray
    // overflow, etc.) skip all geometry queries on every poll.
    if (isShellNonFullscreenClass(className)) {
      this.setYielded(false);
      return false;
    }
    const ownHwnd = this.options.getHwnd();
    const yielded = isFullscreenForegroundWindow({
      hwnd: foreground,
      ownHwnd,
      className,
      visible: this.native.isWindowVisible(foreground),
      windowRect: this.native.getWindowRect(foreground),
      monitorRect: this.native.getMonitorRect(foreground),
      ownMonitorRect: this.getOwnMonitorRect(ownHwnd),
    });
    this.setYielded(yielded);
    return yielded;
  }

  private setYielded(value: boolean): void {
    if (this.fullscreenYielded === value) return;
    this.fullscreenYielded = value;
    if (value) this.confirmedAboveTaskbar = false;
    try {
      this.options.onFullscreenChanged?.(value);
    } catch {
      // Yield callback must never destabilize the event hook.
    }
    if (!value && this.active) {
      this.ensureRenderWidgetVisible();
      this.ensureOwnerAndAboveTaskbar(true);
    }
  }

  dispose(): void {
    this.stop();
  }
}
