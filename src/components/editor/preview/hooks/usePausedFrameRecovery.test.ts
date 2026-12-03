import { CutPresentation } from '../../../../utils/timeline/cutPresentation';
import { afterEach, expect, it, vi } from 'vitest';
import { useEditorStore } from '../../../../stores/editor';
import { usePausedFrameRecovery } from './usePausedFrameRecovery';

const harness = vi.hoisted(() => ({ cancel: vi.fn(), expired: undefined as ((decodedMs: number) => boolean) | undefined, cleanup: undefined as (() => void) | undefined }));
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useEffect: (setup: () => () => void) => { harness.cleanup = setup(); },
  useState: () => [null, vi.fn()],
}));
vi.mock('@react-three/fiber', () => ({ useThree: () => vi.fn() }));
vi.mock('../../../../utils/platform', () => ({ isMacRuntime: true }));
vi.mock('../pausedFrameRecovery', () => ({
  observePausedFrameRecovery: (_video: unknown, options: { pictureMismatch: (decodedMs: number) => boolean }) => {
    harness.expired = options.pictureMismatch;
    return { cancel: harness.cancel, stop: vi.fn() };
  },
}));

const initial = useEditorStore.getState();
afterEach(() => { harness.cleanup?.(); useEditorStore.setState(initial, true); });
it('preserves a recovered picture on repeated parked seeks, and releases it on source change', () => {
  useEditorStore.setState({ videoFilePath: 'recording.mp4', tracks: [], currentTime: 450, duration: 2000 });
  usePausedFrameRecovery({ requestVideoFrameCallback: vi.fn() } as unknown as HTMLVideoElement, new CutPresentation());
  const { setCurrentTime, setIsPlaying } = useEditorStore.getState();
  setCurrentTime(450);
  expect(harness.cancel).not.toHaveBeenCalled();
  setCurrentTime(500);
  expect(harness.cancel).toHaveBeenCalledTimes(1);
  setCurrentTime(500);
  expect(harness.cancel).toHaveBeenCalledTimes(1);
  setIsPlaying(true);
  expect(harness.cancel).toHaveBeenCalledTimes(1);
});

it('uses the edit playhead and the next source PTS to recognize an expired paused frame', async () => {
  const boundary = 1000 / 15;
  const cut = new CutPresentation(async () => [0, 50, boundary + 1e-14, 900]);
  cut.picture(50);
  await Promise.resolve();
  useEditorStore.setState({videoFilePath: 'recording.mp4', tracks: [], duration: 1000, currentTime: boundary});
  usePausedFrameRecovery({requestVideoFrameCallback: vi.fn()} as unknown as HTMLVideoElement, cut);
  expect(harness.expired?.(50)).toBe(true);
  useEditorStore.setState({currentTime: boundary - 0.001});
  expect(harness.expired?.(50)).toBe(false);
  useEditorStore.setState({currentTime: 880});
  expect(harness.expired?.(boundary)).toBe(false);
});

it('releases a parked picture when the recording changes at the same time and revision', () => {
  useEditorStore.setState({videoFilePath: 'first.mp4', tracks: [], currentTime: 450, duration: 2000});
  usePausedFrameRecovery({requestVideoFrameCallback: vi.fn()} as unknown as HTMLVideoElement, new CutPresentation());
  harness.cancel.mockClear();
  useEditorStore.setState({videoFilePath: 'second.mp4'});
  expect(harness.cancel).toHaveBeenCalledOnce();
});

it('checks the start of a paused picture against the edited time at a page boundary', async () => {
  const cut = new CutPresentation(async () => [30000, 30000 + 1000 / 60, 30000 + 2000 / 60]);
  cut.picture(30000);
  await Promise.resolve();
  expect(cut.containsParkedTime(30000, 29999.999)).toBe(false);
  expect(cut.containsParkedTime(30000, 30000)).toBe(true);
  expect(cut.containsParkedTime(30016.667, 30000 + 1000 / 60)).toBe(true);
  expect(cut.containsParkedTime(30016.666, 30000 + 1000 / 60 - 0.001)).toBe(false);
});
