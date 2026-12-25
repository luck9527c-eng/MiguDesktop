import { describe, expect, it, vi } from 'vitest';
import {
  installSdkPlayerGuard,
  type SdkMediaLike,
  type SdkPlayerLike,
  type SdkSongLike,
} from '../src/preload/sdk-player-guard';

interface MockAudio {
  src: string;
  currentSrc: string;
  paused: boolean;
  ended: boolean;
  loop: boolean;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * Faithfully mirrors `@migusdk`'s `WP` + `Z2` player behavior (including its
 * pre-load `currentIndex` mutation, constructor-bound `ended` listener, and
 * lack of concurrency / rollback guards).
 */
function createMockMiguSdkPlayer(
  songList: SdkSongLike[],
  fetchMedia: (song: SdkSongLike) => Promise<SdkMediaLike>,
) {
  const audio: MockAudio = {
    src: '',
    currentSrc: '',
    paused: true,
    ended: false,
    loop: false,
  };
  const stateChanges: Array<{
    event: string;
    modelName: string;
    mediaSongName: string;
    audioSrc: string;
  }> = [];

  const emitEvent = (event: string): void => {
    const list = player.songList ?? [];
    const idx = player.currentIndex ?? 0;
    const model = list[idx] ?? null;
    player.currentInfo = {
      ...player.currentInfo,
      currentModel: model,
      currentIndex: idx,
    };
    stateChanges.push({
      event,
      modelName: model?.songName ?? '',
      mediaSongName: player.currentInfo.currentMedia?.song?.songName ?? '',
      audioSrc: audio.src,
    });
  };

  let boundEndedNext!: () => unknown;

  const player: SdkPlayerLike & {
    audio: MockAudio;
    stateChanges: typeof stateChanges;
    emitTimeupdate: () => void;
    triggerAudioEnded: () => unknown;
  } = {
    songList: [...songList],
    currentIndex: 0,
    mode: 0, // LIST
    history: new Set<string>(),
    error: {},
    currentInfo: {
      currentModel: songList[0] ?? null,
      currentMedia: null,
      currentIndex: 0,
      formatLrcUrl: '',
    },
    audio,
    stateChanges,
    emitTimeupdate: () => emitEvent('timeupdate'),
    triggerAudioEnded: () => {
      audio.ended = true;
      audio.paused = true;
      return boundEndedNext();
    },
    audioEngine: {
      getOriginAudio: () => audio as unknown as HTMLMediaElement,
      setLoop: (loop: boolean) => {
        audio.loop = loop;
      },
      load: (url: string) => {
        audio.paused = true;
        audio.ended = false;
        audio.src = url;
        audio.currentSrc = url;
      },
      emit: (event: string) => emitEvent(event),
    },
    async load(model: unknown) {
      const song = model as SdkSongLike;
      const media = await fetchMedia(song);
      if (media.ok && media.audioUrl) {
        player.audioEngine!.load(media.audioUrl);
        player.currentInfo!.formatLrcUrl = media.formatLrcUrl ?? '';
        player.currentInfo!.currentMedia = media;
      } else {
        player.error = media;
        player.audioEngine!.emit?.('error', media);
        throw new Error('media load failed');
      }
    },
    play() {
      audio.paused = false;
      audio.ended = false;
      player.audioEngine!.emit?.('play');
      return Promise.resolve();
    },
    pause() {
      audio.paused = true;
      player.audioEngine!.emit?.('pause');
    },
    async playIndex(index: number) {
      const song = player.songList![index]!;
      player.currentIndex = index;
      await player.load(song);
      player.play();
    },
    async next() {
      const list = player.songList!;
      player.currentIndex =
        (player.currentIndex ?? 0) >= list.length - 1
          ? 0
          : (player.currentIndex ?? 0) + 1;
      player.audioEngine!.setLoop?.(player.mode === 1);
      return player.playIndex!(player.currentIndex);
    },
    prev() {
      const list = player.songList!;
      player.currentIndex =
        (player.currentIndex ?? 0) <= 0
          ? list.length - 1
          : (player.currentIndex ?? 0) - 1;
      player.audioEngine!.setLoop?.(player.mode === 1);
      return player.playIndex!(player.currentIndex);
    },
  };

  // Mirrors `@migusdk` constructor: `this.audioEngine.on("ended", this.next.bind(this))`.
  boundEndedNext = player.next!.bind(player);
  return player;
}

const SONGS: SdkSongLike[] = [
  { id: 's0', songId: '100', songName: '雾' },
  { id: 's1', songId: '101', songName: '不可播VIP歌曲' },
  { id: 's2', songId: '102', songName: '不无非' },
  { id: 's3', songId: '103', songName: '我不难过' },
  { id: 's4', songId: '104', songName: '清汤水' },
];

function okMedia(song: SdkSongLike, protocol: 'https' | 'http' = 'https'): SdkMediaLike {
  return {
    ok: true,
    audioUrl: `${protocol}://freetyst.nf.migu.cn/${song.id}.mp3`,
    lrcUrl: `https://d.musicapp.migu.cn/${song.id}.lrc`,
    formatLrcUrl: `[00:01.00]${song.songName}`,
    song,
  };
}

describe('installSdkPlayerGuard', () => {
  it('survives .toString() round-trip serialization with zero outer closures', async () => {
    const serialized = new Function(`return (${installSdkPlayerGuard.toString()});`)() as typeof installSdkPlayerGuard;
    const player = createMockMiguSdkPlayer(SONGS, async (song) =>
      song.id === 's1' ? { ok: false, cannotCode: '440004' } : okMedia(song),
    );
    expect(serialized(player)).toBe(true);
    await player.playIndex!(0);
    await player.next!();
    expect(player.currentIndex).toBe(2);
    expect(player.audio.src).toBe('https://freetyst.nf.migu.cn/s2.mp3');
  });

  it('demonstrates the raw unguarded SDK desync on unplayable track and fixes it by auto-skipping', async () => {
    const fetchMedia = async (song: SdkSongLike): Promise<SdkMediaLike> => {
      if (song.id === 's1') return { ok: false, cannotCode: '440004' };
      return okMedia(song);
    };

    const raw = createMockMiguSdkPlayer(SONGS, fetchMedia);
    await raw.playIndex!(0);
    await expect(raw.next!()).rejects.toThrow();
    raw.emitTimeupdate();
    expect(raw.currentInfo?.currentModel?.songName).toBe('不可播VIP歌曲');
    expect(raw.audio.src).toBe('https://freetyst.nf.migu.cn/s0.mp3');

    const committed = vi.fn();
    const guarded = createMockMiguSdkPlayer(SONGS, fetchMedia);
    expect(installSdkPlayerGuard(guarded, { onTrackCommitted: committed })).toBe(
      true,
    );
    await guarded.playIndex!(0);
    await guarded.next!();

    expect(guarded.currentIndex).toBe(2);
    expect(guarded.currentInfo?.currentModel?.songName).toBe('不无非');
    expect(guarded.currentInfo?.currentMedia?.song?.songName).toBe('不无非');
    expect(guarded.audio.src).toBe('https://freetyst.nf.migu.cn/s2.mp3');
    expect(guarded.audio.paused).toBe(false);
    expect(committed).toHaveBeenCalled();
  });

  it('rolls back cleanly to the still-playing song when every candidate track fails to load', async () => {
    let s0Loads = 0;
    const guarded = createMockMiguSdkPlayer(SONGS.slice(0, 3), async (song) => {
      if (song.id === 's0') {
        s0Loads += 1;
        return okMedia(song);
      }
      return { ok: false, cannotCode: '440000' };
    });
    installSdkPlayerGuard(guarded);

    await guarded.playIndex!(0);
    expect(s0Loads).toBe(1);
    await guarded.next!();

    expect(s0Loads).toBe(1);
    expect(guarded.currentIndex).toBe(0);
    expect(guarded.currentInfo?.currentModel?.songName).toBe('雾');
    expect(guarded.currentInfo?.currentMedia?.song?.songName).toBe('雾');
    expect(guarded.audio.src).toBe('https://freetyst.nf.migu.cn/s0.mp3');
    expect(guarded.audio.paused).toBe(false);
  });

  it('prevents out-of-order rapid next clicks from overwriting newer audio with an older slow load', async () => {
    const slowS3 = deferred<SdkMediaLike>();
    const fastS4 = deferred<SdkMediaLike>();
    const guarded = createMockMiguSdkPlayer(SONGS, async (song) => {
      if (song.id === 's3') return slowS3.promise;
      if (song.id === 's4') return fastS4.promise;
      return okMedia(song);
    });
    installSdkPlayerGuard(guarded);

    await guarded.playIndex!(2);
    expect(guarded.audio.src).toBe('https://freetyst.nf.migu.cn/s2.mp3');

    const p1 = guarded.next!();
    const p2 = guarded.next!();

    guarded.emitTimeupdate();
    expect(guarded.currentInfo?.currentModel?.songName).toBe('不无非');
    expect(guarded.audio.src).toBe('https://freetyst.nf.migu.cn/s2.mp3');

    fastS4.resolve(okMedia(SONGS[4]!));
    slowS3.resolve(okMedia(SONGS[3]!));
    await Promise.all([p1, p2]);

    expect(guarded.currentIndex).toBe(4);
    expect(guarded.currentInfo?.currentModel?.songName).toBe('清汤水');
    expect(guarded.currentInfo?.currentMedia?.song?.songName).toBe('清汤水');
    expect(guarded.audio.src).toBe('https://freetyst.nf.migu.cn/s4.mp3');
    expect(guarded.audio.paused).toBe(false);
  });

  it('restores committed currentMedia if a superseded switch is followed by a failing switch in the same drain', async () => {
    const s2Gate = deferred<SdkMediaLike>();
    const s3Gate = deferred<SdkMediaLike>();
    const guarded = createMockMiguSdkPlayer(SONGS.slice(0, 4), async (song) => {
      if (song.id === 's1') return { ok: false, cannotCode: '440004' };
      if (song.id === 's2') return s2Gate.promise;
      if (song.id === 's3') return s3Gate.promise;
      return okMedia(song);
    });
    installSdkPlayerGuard(guarded);

    await guarded.playIndex!(0);
    // Click next -> s1 fails -> moves onto s2; while s2 loads, user clicks playIndex(1) (direct click on unplayable s1).
    const p1 = guarded.next!();
    await vi.waitFor(() => {
      // Wait until s2 load has started (s1 already failed)
      expect(guarded.stateChanges.some((e) => e.event === 'error')).toBe(true);
    });
    const p2 = guarded.playIndex!(1);
    // s2 resolves after being superseded by playIndex(1); guardedAudioEngineLoad drops s2 audio,
    // origLoad writes s2 into currentMedia, then playIndex(1) fails -> must restore s0's currentMedia!
    s2Gate.resolve(okMedia(SONGS[2]!));
    await Promise.all([p1, p2]);

    expect(guarded.currentIndex).toBe(0);
    expect(guarded.currentInfo?.currentModel?.songName).toBe('雾');
    expect(guarded.currentInfo?.currentMedia?.song?.songName).toBe('雾');
    expect(guarded.audio.src).toBe('https://freetyst.nf.migu.cn/s0.mp3');
  });

  it('recovers from a hanging origLoad via timeout and drops its late resolution without corrupting state', async () => {
    const hangingS1 = deferred<SdkMediaLike>();
    const guarded = createMockMiguSdkPlayer(SONGS.slice(0, 3), async (song) => {
      if (song.id === 's1') return hangingS1.promise;
      return okMedia(song);
    });
    installSdkPlayerGuard(guarded, { loadTimeoutMs: 40 });

    await guarded.playIndex!(0);
    // s1 hangs -> times out after 40ms -> auto-skips to s2!
    await guarded.next!();
    expect(guarded.currentIndex).toBe(2);
    expect(guarded.currentInfo?.currentModel?.songName).toBe('不无非');
    expect(guarded.audio.src).toBe('https://freetyst.nf.migu.cn/s2.mp3');

    // Now the hanging s1 finally resolves late: must NOT overwrite s2's audio or currentMedia!
    hangingS1.resolve(okMedia(SONGS[1]!));
    await new Promise((r) => setTimeout(r, 20));
    expect(guarded.currentIndex).toBe(2);
    expect(guarded.currentInfo?.currentModel?.songName).toBe('不无非');
    expect(guarded.currentInfo?.currentMedia?.song?.songName).toBe('不无非');
    expect(guarded.audio.src).toBe('https://freetyst.nf.migu.cn/s2.mp3');
  });

  it('prevents concurrent external player.load() (audio quality reload) from hijacking an active track switch', async () => {
    const slowS2 = deferred<SdkMediaLike>();
    const slowReloadS0 = deferred<SdkMediaLike>();
    let s0Calls = 0;
    const guarded = createMockMiguSdkPlayer(SONGS.slice(0, 3), async (song) => {
      if (song.id === 's0') {
        s0Calls += 1;
        return s0Calls === 1 ? okMedia(song) : slowReloadS0.promise;
      }
      if (song.id === 's1') return { ok: false, cannotCode: '440004' };
      return slowS2.promise;
    });
    installSdkPlayerGuard(guarded);

    await guarded.playIndex!(0);
    // Start quality reload on s0, then immediately switch next (skips s1 -> loads s2).
    const reloadPromise = guarded.load(SONGS[0]!);
    const switchPromise = guarded.next!();

    // Quality reload resolves while switch to s2 is in flight: must be dropped!
    slowReloadS0.resolve({
      ...okMedia(SONGS[0]!),
      audioUrl: 'https://freetyst.nf.migu.cn/s0-hq.mp3',
    });
    await reloadPromise;
    expect(guarded.audio.src).toBe('https://freetyst.nf.migu.cn/s0.mp3');

    slowS2.resolve(okMedia(SONGS[2]!));
    await switchPromise;
    expect(guarded.currentIndex).toBe(2);
    expect(guarded.audio.src).toBe('https://freetyst.nf.migu.cn/s2.mp3');
  });

  it('supports rapid prev() wrap-around, single-loop mode, and auto-skips unplayable songs backwards', async () => {
    const guarded = createMockMiguSdkPlayer(SONGS, async (song) => {
      if (song.id === 's1') return { ok: false, cannotCode: '440004' };
      return okMedia(song);
    });
    installSdkPlayerGuard(guarded);

    await guarded.playIndex!(2);
    guarded.mode = 1; // LOOP (single-song repeat)
    await guarded.prev!();

    expect(guarded.audio.loop).toBe(true);
    expect(guarded.currentIndex).toBe(0);
    expect(guarded.currentInfo?.currentModel?.songName).toBe('雾');
    expect(guarded.audio.src).toBe('https://freetyst.nf.migu.cn/s0.mp3');

    await guarded.prev!();
    expect(guarded.currentIndex).toBe(4);
    expect(guarded.currentInfo?.currentModel?.songName).toBe('清汤水');
    expect(guarded.audio.src).toBe('https://freetyst.nf.migu.cn/s4.mp3');
  });

  it('handles ended auto-advance via bound next() without wrongly auto-skipping a subsequent direct playIndex click', async () => {
    let failAllExceptS0 = false;
    const guarded = createMockMiguSdkPlayer(SONGS.slice(0, 3), async (song) => {
      if (song.id === 's0') return okMedia(song);
      if (failAllExceptS0 || song.id === 's1') {
        return { ok: false, cannotCode: '440004' };
      }
      return okMedia(song);
    });
    installSdkPlayerGuard(guarded);

    // 1. Normal ended auto-advance skips unplayable s1 and plays s2.
    await guarded.playIndex!(0);
    await guarded.triggerAudioEnded();
    expect(guarded.currentIndex).toBe(2);
    expect(guarded.audio.src).toBe('https://freetyst.nf.migu.cn/s2.mp3');

    // 2. When ended auto-advance rolls back (all other tracks fail), a later manual
    // playIndex(1) click must NOT auto-skip to s2 even though audio.ended is still true.
    await guarded.playIndex!(0);
    failAllExceptS0 = true;
    await guarded.triggerAudioEnded();
    expect(guarded.currentIndex).toBe(0);
    expect(guarded.audio.ended).toBe(true);

    failAllExceptS0 = false; // s2 is now playable, s1 still unplayable
    await guarded.playIndex!(1);
    expect(guarded.currentIndex).toBe(0);
    expect(guarded.audio.src).toBe('https://freetyst.nf.migu.cn/s0.mp3');
  });

  it('handles duplicate songs, numeric IDs, and http/https audioUrl upgrade without snapping back to index 0', async () => {
    const dupSongs: SdkSongLike[] = [
      { id: 1001, songName: '重复歌' },
      { id: 1002, songName: '中间歌' },
      { id: 1001, songName: '重复歌' },
      { id: 1003, songName: '尾歌' },
    ];
    const guarded = createMockMiguSdkPlayer(dupSongs, async (song) => {
      // Return http:// while browser upgrades currentSrc to https://
      return okMedia(song, 'http');
    });
    installSdkPlayerGuard(guarded);

    await guarded.playIndex!(2);
    // Simulate Chromium upgrading audio.currentSrc to https://
    guarded.audio.currentSrc = guarded.audio.src.replace(/^http:/, 'https:');
    await guarded.next!();

    // Must advance from duplicate index 2 -> index 3 (NOT snap to 0 -> 1).
    expect(guarded.currentIndex).toBe(3);
    expect(guarded.currentInfo?.currentModel?.songName).toBe('尾歌');
  });

  it('does not pollute random history on failed loads and never replays current song on next()', async () => {
    for (let trial = 0; trial < 20; trial += 1) {
      const guarded = createMockMiguSdkPlayer(SONGS.slice(0, 3), async (song) => {
        if (song.id === 's1') return { ok: false, cannotCode: '440004' };
        return okMedia(song);
      });
      guarded.mode = 2; // RANDOM
      expect(installSdkPlayerGuard(guarded)).toBe(true);
      expect(installSdkPlayerGuard(guarded)).toBe(true);

      await guarded.playIndex!(0);
      await guarded.next!();

      expect(guarded.currentIndex).toBe(2);
      expect(guarded.currentInfo?.currentModel?.songName).toBe('不无非');
      expect(guarded.audio.src).toBe('https://freetyst.nf.migu.cn/s2.mp3');
      expect(guarded.history?.has('s1')).toBe(false);
    }
  });
});
