import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const bridgeSource = fs.readFileSync(
  path.resolve(process.cwd(), 'src/preload/migu-bridge.ts'),
  'utf8',
);

describe('migu-bridge DOM metadata observer', () => {
  it('does not watch inline style mutations on the whole page', () => {
    const start = bridgeSource.indexOf('function observeDomMetadata');
    const end = bridgeSource.indexOf('function ensureClientLinkHideStyle');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const observeBlock = bridgeSource.slice(start, end);
    expect(observeBlock).toContain(
      "attributeFilter: ['src', 'title', 'aria-label', 'class']",
    );
    expect(observeBlock).not.toContain("'style'");
  });

  it('scopes bridge messaging to location.origin and gates listeners inside isAllowedBridgePage()', () => {
    expect(bridgeSource).not.toMatch(/window\.postMessage\([\s\S]{0,160}'\*'/);
    expect(bridgeSource).toContain('event.origin !== bridgeOrigin');
    expect(bridgeSource).toContain('event.origin !== location.origin');

    const allowedStart = bridgeSource.indexOf('function isAllowedBridgePage');
    const allowedEnd = bridgeSource.indexOf('function injectMainWorldBridge');
    const allowedBlock = bridgeSource.slice(allowedStart, allowedEnd);
    expect(allowedBlock).toContain('window === window.top');
    expect(allowedBlock).toContain("location.port === ''");

    const gateIdx = bridgeSource.indexOf('if (isAllowedBridgePage()) {');
    expect(gateIdx).toBeGreaterThan(0);
    const beforeGate = bridgeSource.slice(0, gateIdx);
    const afterGate = bridgeSource.slice(gateIdx);
    expect(beforeGate).not.toContain('ipcRenderer.on(');
    expect(afterGate).toContain('ipcRenderer.on(IPC.BridgeCommand');
    expect(afterGate).toContain("window.addEventListener('message', handlePreloadWindowMessage)");
  });

  it('keeps critical fetch, XHR, media eviction, toast, and performance invariants', () => {
    expect(bridgeSource).toContain('body: new URLSearchParams(nextBody)');
    expect(bridgeSource).toContain('processParsedJson(url, xhr.response)');
    expect(bridgeSource).toContain('const loadListenerKey =');
    expect(bridgeSource).toContain('detachMediaListeners(element)');
    expect(bridgeSource).toContain('audioToastHideTimer');
    expect(bridgeSource).toContain('{ capture: true, passive: true }');
    expect(bridgeSource).not.toContain('audioFormatsBySongId');
    expect(bridgeSource).not.toContain('audioFormatsByTrack');
    expect(bridgeSource).toContain("'singerList'");
    expect(bridgeSource).toContain('record.lyricUrl');
    expect(bridgeSource).toContain('isMiguAssetHost');

    const miniPreload = fs.readFileSync(
      path.resolve(process.cwd(), 'src/preload/mini-player-preload.ts'),
      'utf8',
    );
    const settingsPreload = fs.readFileSync(
      path.resolve(process.cwd(), 'src/preload/settings-preload.ts'),
      'utf8',
    );
    const lyricsPreload = fs.readFileSync(
      path.resolve(process.cwd(), 'src/preload/lyrics-preload.ts'),
      'utf8',
    );
    expect(miniPreload).toContain("if (typeof listener !== 'function') return () => {};");
    expect(settingsPreload).toContain("if (typeof listener !== 'function') return () => {};");
    expect(lyricsPreload).toContain("if (typeof listener !== 'function') return () => {};");
    expect(bridgeSource).toContain('lastListenAudioUrl');
    expect(bridgeSource).toContain('pendingRawLyrics.consumed');
    expect(bridgeSource).toContain('batchSnapshot');
    expect(bridgeSource).toContain('installSdkPlayerGuard');
    expect(bridgeSource).toContain('resolveTrackMetaForMediaSrc');
    expect(bridgeSource).toContain('normalizeAudioStreamUrl');
    expect(bridgeSource).toContain('raw.title.trim().length > 0');
    expect(bridgeSource).toContain('hasTrackSwitchedAway');
    expect(bridgeSource).not.toContain('dispatchKeyboardFallback(');
  });
});
