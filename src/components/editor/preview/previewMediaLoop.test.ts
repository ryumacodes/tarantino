import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useEditorStore } from '../../../stores/editor';
import { createMediaSynchronizer } from '../../../utils/timeline/syncMedia';
import { startPreviewMediaSync } from './previewMediaLoop';

const initial = useEditorStore.getState();
let nextId = 0;
const frames = new Map<number, FrameRequestCallback>();
beforeEach(() => {
  useEditorStore.setState({ isPlaying: false });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++nextId, callback);
    return nextId;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });
});
afterEach(() => {
  useEditorStore.setState(initial, true);
  frames.clear();
  vi.unstubAllGlobals();
});
function nextFrame() {
  const pending = [...frames.values()];
  frames.clear();
  pending.forEach(callback => callback(0));
}

it('uses the newly published clock position after a long frame at double speed', () => {
  const video = Object.assign(new EventTarget(), {
    currentTime: 2, playbackRate: 2, preservesPitch: true, paused: false,
    seeking: false, readyState: 4, muted: true, play: vi.fn(async () => {}), pause: vi.fn(),
  });
  const sync = createMediaSynchronizer(video, vi.fn());
  useEditorStore.setState({ currentTime: 0 });
  const stop = startPreviewMediaSync(() => {
    const state = useEditorStore.getState();
    sync({ sourceTime: 2000 + 2 * state.currentTime, rate: 2, clipId: 'take', muted: false },
      state.isPlaying, false, state.playbackRevision);
  }, [video]);
  useEditorStore.setState({ isPlaying: true });
  video.currentTime = 2.87;
  video.dispatchEvent(new Event('canplay'));
  nextFrame();
  expect(video.currentTime).toBe(2.87);
  useEditorStore.setState({ currentTime: 435 });
  expect(video.currentTime).toBe(2.87);

  // A genuinely lagging decoder still receives drift correction.
  useEditorStore.setState({ currentTime: 550 });
  expect(video.currentTime).toBe(3.1);
  stop();
});

it('syncs once per published position during playback', () => {
  const video = new EventTarget();
  const sync = vi.fn();
  const stop = startPreviewMediaSync(sync, [video]);
  useEditorStore.setState({ isPlaying: true });
  sync.mockClear();
  for (let i = 1; i <= 120; i++) {
    useEditorStore.setState({ currentTime: i * 1000 / 60 });
    video.dispatchEvent(new Event('canplay'));
    nextFrame();
  }
  expect(sync).toHaveBeenCalledTimes(120);
  expect(frames.size).toBe(0);
  useEditorStore.setState({ isPlaying: false });
  expect(sync).toHaveBeenCalledTimes(121);
  stop();
});

it('finishes a paused seek after metadata and a superseded seek complete without polling', () => {
  const video = Object.assign(new EventTarget(), {
    currentTime: 0, playbackRate: 1, preservesPitch: true, paused: true,
    seeking: false, readyState: 0, muted: true, play: vi.fn(async () => {}), pause: vi.fn(),
  });
  const sync = createMediaSynchronizer(video, vi.fn());
  const stop = startPreviewMediaSync(() => {
    const state = useEditorStore.getState();
    sync({ sourceTime: state.currentTime, rate: 1, clipId: 'take', muted: false }, state.isPlaying, false, state.playbackRevision);
  }, [video]);
  useEditorStore.setState({ currentTime: 1000, playbackRevision: 1 });
  expect(video.currentTime).toBe(0);
  video.readyState = 4;
  video.dispatchEvent(new Event('loadedmetadata'));
  expect(video.currentTime).toBe(1);
  video.seeking = true;
  useEditorStore.setState({ currentTime: 1020, playbackRevision: 2 });
  useEditorStore.setState({ currentTime: 1040, playbackRevision: 3 });
  expect(video.currentTime).toBe(1);
  video.seeking = false;
  video.dispatchEvent(new Event('seeked'));
  expect(video.currentTime).toBe(1.04);
  expect(frames.size).toBe(0);
  stop();
});

it('unsubscribes from the playing clock and readiness events on replacement', () => {
  useEditorStore.setState({ isPlaying: true });
  const video = new EventTarget();
  const sync = vi.fn();
  const stop = startPreviewMediaSync(sync, [video]);
  expect(frames.size).toBe(0);
  stop();
  useEditorStore.setState({ currentTime: 100 });
  nextFrame();
  for (const event of ['loadedmetadata', 'canplay', 'seeked']) video.dispatchEvent(new Event(event));
  expect(sync).toHaveBeenCalledTimes(1);
  expect(frames.size).toBe(0);
});
