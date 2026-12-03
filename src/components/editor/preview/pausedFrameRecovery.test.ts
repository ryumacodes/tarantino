import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { observePausedFrameRecovery } from './pausedFrameRecovery';
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
function fixture() {
  let callback: VideoFrameRequestCallback;
  const video = Object.assign(new EventTarget(), {
    paused: true, currentTime: 1, seeking: false,
    requestVideoFrameCallback: vi.fn((next: VideoFrameRequestCallback) => { callback = next; return 1; }),
    cancelVideoFrameCallback: vi.fn(),
  });
  const options = { pictureMismatch: vi.fn((_time: number) => false), request: vi.fn(async () => 'frame'), publish: vi.fn(), dispose: vi.fn(), clear: vi.fn(), error: vi.fn() };
  const recovery = observePausedFrameRecovery(video, options);
  const seek = () => { video.dispatchEvent(new Event('seeking')); video.dispatchEvent(new Event('seeked')); };
  const decoded = (mediaTime = 1) => callback(0, { presentationTime: 0, expectedDisplayTime: 0, width: 100, height: 100, mediaTime, presentedFrames: 1 });
  return { video, options, recovery, seek, decoded };
}
it('recovers an already parked picture when the opening seek predates the listener', async () => {
  const f = fixture();
  await vi.advanceTimersByTimeAsync(250);
  expect(f.options.publish).toHaveBeenCalledWith('frame');
  f.recovery.stop();
});
it('recovers a completed paused seek only when no decoded frame arrives', async () => {
  const f = fixture(); f.seek();
  await vi.advanceTimersByTimeAsync(249); expect(f.options.request).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1); expect(f.options.publish).toHaveBeenCalledWith('frame');
  f.decoded(); expect(f.options.clear).toHaveBeenCalled();
  f.seek(); f.decoded();
  await vi.advanceTimersByTimeAsync(250); expect(f.options.request).toHaveBeenCalledTimes(1);
  f.recovery.stop();
});
it('recovers a decoded picture that starts after the parked playhead', async () => {
  const f = fixture();
  f.video.currentTime = 0.99795;
  f.seek();
  f.decoded();
  await vi.advanceTimersByTimeAsync(250);
  expect(f.options.publish).toHaveBeenCalledWith('frame');
  f.recovery.stop();
});
it('does not recover playback seeks or seeks still in progress', async () => {
  const f = fixture(); f.video.paused = false; f.seek();
  await vi.advanceTimersByTimeAsync(300); expect(f.options.request).not.toHaveBeenCalled();
  f.video.paused = true; f.seek(); f.video.seeking = true;
  await vi.advanceTimersByTimeAsync(300); expect(f.options.request).not.toHaveBeenCalled();
  f.recovery.stop();
});
it.each(['cancel', 'play', 'decoded', 'stop'])('discards an in-flight result after %s', async action => {
  const f = fixture(); let finish!: (value: string) => void;
  f.options.request.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  f.seek(); await vi.advanceTimersByTimeAsync(250);
  if (action === 'cancel') f.recovery.cancel();
  if (action === 'play') { f.video.paused = false; f.video.dispatchEvent(new Event('play')); }
  if (action === 'decoded') f.decoded();
  if (action === 'stop') f.recovery.stop();
  finish('obsolete'); await vi.advanceTimersByTimeAsync(0);
  expect(f.options.publish).not.toHaveBeenCalled(); expect(f.options.dispose).toHaveBeenCalledWith('obsolete');
  f.recovery.stop();
});
it('keeps only the newest waiting recovery while another decode is running', async () => {
  const f = fixture(); let finish!: (value: string) => void;
  f.options.request.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  f.seek(); await vi.advanceTimersByTimeAsync(250);
  f.seek(); await vi.advanceTimersByTimeAsync(250);
  f.seek(); await vi.advanceTimersByTimeAsync(250);
  expect(f.options.request).toHaveBeenCalledTimes(1);
  finish('obsolete'); await vi.advanceTimersByTimeAsync(0);
  expect(f.options.request).toHaveBeenCalledTimes(2);
  expect(f.options.publish.mock.calls).toEqual([['frame']]);
  expect(f.options.dispose).toHaveBeenCalledWith('obsolete'); f.recovery.stop();
});

it('recovers a preceding picture whose presentation interval ended at the parked target', async () => {
  const f = fixture();
  f.video.currentTime = 1.02;
  f.seek();
  f.decoded();
  f.options.pictureMismatch.mockReturnValue(true);
  await vi.advanceTimersByTimeAsync(250);
  expect(f.options.pictureMismatch).toHaveBeenCalledWith(1000);
  expect(f.options.publish).toHaveBeenCalledWith('frame');
  f.recovery.stop();
});

it('holds a recovered picture on play until the video texture receives a new sample', async () => {
  const f = fixture();
  f.seek(); f.decoded();
  f.options.pictureMismatch.mockReturnValue(true);
  await vi.advanceTimersByTimeAsync(250);
  expect(f.options.publish).toHaveBeenCalledWith('frame');
  f.options.clear.mockClear();
  f.video.paused = false;
  f.video.dispatchEvent(new Event('play'));
  f.decoded();
  expect(f.options.clear).not.toHaveBeenCalled();
  f.decoded(1.04);
  expect(f.options.clear).toHaveBeenCalledOnce();
  f.recovery.stop();
});

it('keeps the native parked picture while the decoder repeats or changes to another expired sample', async () => {
  const f = fixture();
  f.video.currentTime = 1.1;
  f.options.pictureMismatch.mockImplementation(time => time < 1100);
  f.seek(); f.decoded(1);
  await vi.advanceTimersByTimeAsync(250);
  expect(f.options.publish).toHaveBeenCalledOnce();
  f.options.clear.mockClear();
  for (const time of [1, 1.04, 1.12]) {
    f.decoded(time);
    await vi.advanceTimersByTimeAsync(300);
  }
  expect(f.options.request).toHaveBeenCalledOnce();
  expect(f.options.clear).not.toHaveBeenCalled();
  f.decoded(1.1);
  expect(f.options.clear).toHaveBeenCalledOnce();
  f.recovery.stop();
});
