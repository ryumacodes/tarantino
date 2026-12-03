export interface PreviewMedia {
  currentTime: number; duration?: number; playbackRate: number; preservesPitch: boolean;
  paused: boolean; ended?: boolean; seeking: boolean; readyState: number; muted: boolean;
  play(): Promise<void>; pause(): void;
}
interface MediaSample {
  sourceTime: number | null; rate: number; clipId: string | null; muted: boolean;
  sourceFilePath?: string; sourceOffset?: number;
}
/** A single controller per element avoids repeated play requests during async starts. */
export function createMediaSynchronizer(media: PreviewMedia, reportError: (error: unknown) => void) {
  let previous: MediaSample | undefined;
  let previousRevision: number | undefined;
  let pendingPlay = false;
  let playbackRequest: { clipId: string | null; revision?: number; failed: boolean } | undefined;
  const unsupportedRates = new Set<number>();
  return (sample: MediaSample, playing: boolean, audio = false, revision?: number) => {
    const gap = sample.sourceTime === null;
    if (!media.preservesPitch) media.preservesPitch = true;
    // Some WebViews reject fast rates. Keep the edited clock and frame seeking
    // alive instead of throwing out of the preview loop or playing at the wrong speed.
    if (!unsupportedRates.has(sample.rate) && media.playbackRate !== sample.rate) {
      try { media.playbackRate = sample.rate; }
      catch (error) { unsupportedRates.add(sample.rate); reportError(error); }
    }
    const seekOnly = unsupportedRates.has(sample.rate);
    // A microphone, system audio or webcam track can finish before the recording.
    const duration = media.duration;
    const pastEnd = duration !== undefined && Number.isFinite(duration) && !gap
      && sample.sourceTime! / 1000 >= duration;
    if (!playing || gap || seekOnly || pastEnd) playbackRequest = undefined;
    else if (playbackRequest?.clipId !== sample.clipId || playbackRequest.revision !== revision) {
      // A seek can interrupt a pending play() even within the same clip.
      playbackRequest = { clipId: sample.clipId, revision, failed: false };
    }
    const muted = !audio || sample.muted || gap || seekOnly || pastEnd;
    if (media.muted !== muted) media.muted = muted;
    if (gap) { media.pause(); previous = undefined; previousRevision = undefined; return; }
    const target = pastEnd ? duration : sample.sourceTime! / 1000;
    const explicitSeek = revision !== undefined && revision !== previousRevision;
    // Fast audio advances farther between playback ticks. At slower rates,
    // a tighter source-time tolerance interrupts pitch-preserved audio.
    const tolerance = playing ? 0.08 * (audio ? Math.max(1, sample.rate) : 1) : 0.001;
    if (media.readyState >= 1 && !media.seeking) {
      const changedClip = previous?.clipId !== sample.clipId;
      const continuousSplit = playing && changedClip && previous?.sourceOffset !== undefined
        && sample.sourceOffset !== undefined && Math.abs(previous.sourceOffset - sample.sourceOffset) < 0.000001
        && previous.rate === sample.rate && previous.sourceFilePath === sample.sourceFilePath;
      // Assigning currentTime starts a browser seek even when the decoder is
      // already at the requested frame, including on a play/pause revision.
      const drift = Math.abs(media.currentTime - target);
      const exact = pastEnd || (changedClip && !continuousSplit) || explicitSeek;
      // The audio clock can stand still until play() resolves. Seeking again
      // during startup interrupts the decoder before it can produce samples.
      const startingAudio = audio && playing && pendingPlay && !seekOnly;
      if (!(pastEnd && media.ended) && (exact || !startingAudio) && drift > (exact ? 0 : tolerance)) {
        media.currentTime = target;
      }
      previous = pastEnd ? undefined : sample;
      previousRevision = revision;
    }
    if (!playbackRequest) media.pause();
    // Calling play() on an ended element rewinds it while the editor clock
    // can still be finishing its last tick. A seek back clears ended.
    else if (media.paused && !media.ended && !pendingPlay && !playbackRequest.failed && media.readyState >= 2) {
      const request = playbackRequest;
      pendingPlay = true;
      media.play().then(() => {
        // A pause or gap may arrive while the browser resolves play().
        if (!playbackRequest) media.pause();
      }).catch(error => {
        if (request !== playbackRequest) return;
        request.failed = true;
        reportError(error);
      }).finally(() => { pendingPlay = false; });
    }
  };
}
