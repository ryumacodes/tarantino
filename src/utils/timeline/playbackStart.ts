import { previewSample, type TimelineState } from './previewTimeline';

type SourceVideo = Pick<HTMLVideoElement,
  'currentTime' | 'readyState' | 'seeking' | 'ended' | 'error' | 'playbackRate'>;
type PlaybackState = TimelineState & {videoFilePath: string | null; currentTime: number};
type Sidecar = Pick<HTMLAudioElement, 'currentTime' | 'duration' | 'readyState' | 'seeking' | 'error'>;
type Rewind = { audio: readonly Sidecar[]; sync: () => void };
type Source = {video: SourceVideo; path: string; firstTimeMs: number; rewind?: Rewind};

// One transport per editor window. Only the primary, warmed video may set the
// start instant. Once it advances the normal edited timeline takes over.
export class PlaybackStart {
  private source?: Source;
  private pending?: { revision: number; from: number; initial: number; rate: number; since: number; parking: boolean };

  register(video: SourceVideo, path: string, firstTimeMs: number, rewind?: Rewind) {
    const source = {video, path, firstTimeMs, rewind};
    this.source = source;
    this.pending = undefined;
    return () => {
      if (this.source === source) {
        this.source = undefined;
        this.pending = undefined;
      }
    };
  }

  begin(state: PlaybackState, revision: number, now: number) {
    this.pending = undefined;
    if (!this.source) return;
    const {video, path, firstTimeMs, rewind} = this.source;
    const sample = previewSample(state, state.currentTime);
    const from = sample.sourceTime;
    if (from === null || from < firstTimeMs || path !== (sample.sourceFilePath ?? state.videoFilePath)
      || video.error
      || sample.rate !== video.playbackRate) return;
    const initial = video.currentTime * 1000;
    const parking = !!rewind && (video.seeking || rewind.audio.some(track => !track.error && track.seeking));
    if (!parking && (video.seeking || video.readyState < 2 || video.ended || Math.abs(initial - from) > 1)) return;
    if (!Number.isFinite(initial)) return;
    this.pending = {revision, from, initial, rate: sample.rate, since: now, parking};
  }

  failed(video: SourceVideo) {
    if (this.source?.video === video) this.pending = undefined;
  }

  waiting(revision: number) {
    return this.pending?.revision === revision;
  }

  parking(revision: number) {
    return this.pending?.revision === revision && this.pending.parking;
  }

  elapsed(revision: number, now: number, wallDelta: number) {
    const start = this.pending;
    const video = this.source?.video;
    if (!start || start.revision !== revision || !video) return wallDelta;

    // A stalled or failed preview must still allow the editor to traverse
    // silent clips and gaps even when the decoder cannot start.
    if (video.error || (!start.parking && video.ended) || now - start.since >= 500) {
      this.pending = undefined;
      return wallDelta;
    }
    const rewind = this.source?.rewind;
    if (start.parking && rewind) {
      // A rewind can arrive while an older seek still owns the decoder.
      // Reapply the parked position until the current seek can be accepted.
      rewind.sync();
      const ready = !video.seeking && video.readyState >= 2 && Math.abs(video.currentTime * 1000 - start.from) <= 1;
      const audioSeeking = rewind.audio.some(track => !track.error && track.readyState >= 1 &&
        (track.seeking || Math.abs(track.currentTime - Math.min(Number.isFinite(track.duration) ? track.duration : Infinity, start.from / 1000)) > 0.001));
      if (!ready || audioSeeking) return 0;
      start.parking = false;
      start.initial = video.currentTime * 1000;
      rewind.sync();
      return 0;
    }
    const current = video.currentTime * 1000;
    if (video.seeking || current <= Math.max(start.from, start.initial)) return 0;
    this.pending = undefined;
    const elapsed = (current - start.from) / start.rate;
    // A replacement sample or a concurrent seek is not elapsed playback.
    return Math.min(elapsed, Math.max(0, now - start.since));
  }
}

export const previewPlaybackStart = new PlaybackStart();
