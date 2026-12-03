import { LatestTaskQueue } from '../../../utils/latestTaskQueue';

type Video = EventTarget & Pick<HTMLVideoElement, 'paused' | 'currentTime' | 'seeking' | 'requestVideoFrameCallback' | 'cancelVideoFrameCallback'>;

export function observePausedFrameRecovery<T>(video: Video, options: {
  pictureMismatch?: (decodedMs: number) => boolean;
  request: () => Promise<T>;
  publish: (value: T) => void;
  dispose: (value: T) => void;
  clear: () => void;
  error: (error: unknown) => void;
}) {
  const queue = new LatestTaskQueue<T>();
  let generation = 0;
  let decodedMs: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let recovered = false;
  const cancelPending = () => {
    generation++;
    clearTimeout(timer);
    queue.clearPending();
  };
  const reset = () => {
    cancelPending();
    recovered = false;
    options.clear();
  };
  const seeking = () => { reset(); decodedMs = undefined; };
  const containsPlayhead = (time: number) => time <= video.currentTime * 1000 + 0.001
    && !options.pictureMismatch?.(time);
  const seeked = () => {
    clearTimeout(timer);
    if (!video.paused) return;
    const revision = generation;
    timer = setTimeout(() => {
      if (!video.paused || video.seeking || revision !== generation) return;
      if (recovered || (decodedMs !== undefined && containsPlayhead(decodedMs))) return;
      void queue.run(options.request).then(value => {
        if (value === undefined) return;
        if (revision !== generation || !video.paused || video.seeking) options.dispose(value);
        else { recovered = true; options.publish(value); }
      }).catch(error => { if (revision === generation) options.error(error); });
    }, 250);
  };
  const decoded: VideoFrameRequestCallback = (_now, metadata) => {
    if (!video.seeking) {
      const next = metadata.mediaTime * 1000;
      // A play event can precede the first new video picture. Keep the
      // recovered texture while the decoder still reports its stale sample.
      if (recovered) {
        if (video.paused ? containsPlayhead(next) : next !== decodedMs) reset();
      } else if (video.paused) {
        cancelPending();
      }
      decodedMs = next;
      if (video.paused && !recovered) seeked();
    }
    frame = video.requestVideoFrameCallback(decoded);
  };
  let frame = video.requestVideoFrameCallback(decoded);
  video.addEventListener('seeking', seeking);
  video.addEventListener('seeked', seeked);
  video.addEventListener('play', cancelPending);
  video.addEventListener('pause', seeked);
  // A cached video element can finish its opening seek before effects mount.
  if (video.paused && !video.seeking) seeked();
  const stop = () => {
    reset();
    video.cancelVideoFrameCallback(frame);
    video.removeEventListener('seeking', seeking);
    video.removeEventListener('seeked', seeked);
    video.removeEventListener('play', cancelPending);
    video.removeEventListener('pause', seeked);
  };
  return { cancel: reset, stop };
}
