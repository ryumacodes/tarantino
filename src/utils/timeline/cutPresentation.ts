import { visibleSegmentAt, type TimelineState } from './previewTimeline';

type TimelineSegment = NonNullable<ReturnType<typeof visibleSegmentAt>>;

function sourceAt(segment: TimelineSegment, time: number) {
  const clip = segment.entry.clip;
  return clip.sourceIn + (time - clip.startTime) * clip.playbackRate;
}

function containsSource(segment: TimelineSegment, picture: number) {
  return picture >= sourceAt(segment, segment.start) && picture < sourceAt(segment, segment.end);
}

/** Align motion to decoded pictures during playback and across same-recording cuts. */
export class CutPresentation {
  private pictureMs?: number;
  private segment?: TimelineSegment;
  private outgoing?: { segment: TimelineSegment; picture: number; continuous: boolean; skipped?: TimelineSegment };
  private lastRenderedPicture?: number;
  private revision?: number;
  private poseOffset?: number;
  private lastPoseTime?: number;

  private page?: number;
  private bounds?: { start: number; times: number[] };
  private pictureEnd = Infinity;

  constructor(private readonly loadPictureBoundaries?: (fromMs: number) => Promise<number[]>) {}

  get decodedSourceMs() { return this.pictureMs; }

  picture = (sourceMs: number) => {
    this.pictureMs = sourceMs;
    // Each lookup covers two pages. Keep the overlapping data available while
    // the next page loads, including playback through long sparse recordings.
    const page = Math.floor(sourceMs / 30000) * 30000;
    if (this.loadPictureBoundaries && page >= 0 && this.page !== page) {
      this.page = page;
      void this.loadPictureBoundaries(page).then(times => {
        if (this.page !== page) return;
        this.bounds = { start: page, times };
        if (this.pictureMs !== undefined) this.updatePictureEnd(this.pictureMs);
      }).catch(() => { /* Media without sample metadata retains clock interpolation. */ });
    }
    this.updatePictureEnd(sourceMs);
  };

  private updatePictureEnd(time: number) {
    const index = this.nextBoundaryAfterPicture(time);
    this.pictureEnd = this.bounds?.times[index] ?? Infinity;
  }

  private nextBoundaryAfterPicture(decodedMs: number) {
    // WebKit reports picture timestamps to microsecond precision.
    const time = decodedMs + 0.001;
    const bounds = this.bounds;
    if (!bounds || time < bounds.start) return -1;
    let lo = 0, hi = bounds.times.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (bounds.times[mid] <= time) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  containsParkedTime(decodedMs: number, targetMs: number) {
    // WebKit reports mediaTime in seconds with microsecond precision. Compare
    // the original source timestamps when the reported sample can be identified.
    const index = this.nextBoundaryAfterPicture(decodedMs);
    const times = this.bounds?.times;
    const candidate = times?.[index - 1];
    const start = candidate !== undefined && Math.abs(candidate - decodedMs) <= 0.001
      ? candidate : decodedMs;
    const end = times?.[index] ?? Infinity;
    const tolerance = 4 * Number.EPSILON * Math.max(1, Math.abs(targetMs));
    return targetMs >= start - tolerance && targetMs < end - tolerance;
  }

  reset = () => {
    this.pictureMs = undefined;
    this.poseOffset = undefined;
    this.lastPoseTime = undefined;
    this.lastRenderedPicture = undefined;
    this.segment = undefined;
    this.outgoing = undefined;
  };

  time(state: TimelineState & { currentTime: number; isPlaying: boolean; playbackRevision: number;
    trimStart?: number; trimEnd?: number; videoFilePath?: string | null }) {
    const time = state.currentTime;
    const picture = this.pictureMs;
    if (picture === undefined) return time;
    const segment = visibleSegmentAt(state, time);
    const previous = this.segment;
    const lastPicture = this.lastRenderedPicture;
    this.lastRenderedPicture = this.pictureMs;
    this.segment = segment;
    const sameRevision = this.revision === state.playbackRevision;
    const steady = state.isPlaying && sameRevision && segment !== undefined && previous === segment;
    if (!steady) this.poseOffset = undefined;
    if (!steady || (lastPicture !== undefined && picture < lastPicture)) this.lastPoseTime = undefined;
    let rateJoin = false;
    if (!state.isPlaying || !sameRevision || !segment || !previous) {
      this.outgoing = undefined;
    } else if (previous !== segment) {
      const sameFile = (previous.entry.clip.sourceFilePath ?? state.videoFilePath)
        === (segment.entry.clip.sourceFilePath ?? state.videoFilePath);
      const continuous = Math.abs(sourceAt(previous, segment.start) - sourceAt(segment, segment.start)) < 0.000001;
      // A fractional clip end and the next start can round to adjacent doubles.
      const rounding = 4 * Number.EPSILON * Math.max(1, Math.abs(previous.end), Math.abs(segment.start));
      if (!sameFile || Math.abs(previous.end - segment.start) > rounding) this.outgoing = undefined;
      else if (continuous && previous.entry.clip.playbackRate !== segment.entry.clip.playbackRate) {
        rateJoin = Number.isFinite(this.pictureEnd);
        if (this.pictureEnd <= sourceAt(segment, segment.start) && lastPicture !== undefined) {
          this.outgoing ??= { segment: previous, picture: lastPicture, continuous: true };
        }
      } else if (!continuous && lastPicture !== undefined) {
        this.outgoing ??= { segment: previous, picture: lastPicture, continuous: false };
        this.outgoing.continuous = false;
        if (this.outgoing.segment !== previous) this.outgoing.skipped = previous;
      }
    }
    this.revision = state.playbackRevision;
    const outgoing = this.outgoing;
    if (!segment) return time;
    if (!outgoing) {
      const clip = segment.entry.clip;
      if (!steady && !rateJoin) {
        this.lastPoseTime = time;
        return time;
      }
      // Anchor to each newly displayed picture. Between pictures the cursor
      // and camera still animate, including slow clips and sparse recordings.
      if (picture !== lastPicture || rateJoin) {
        const start = clip.startTime + (picture - clip.sourceIn) / clip.playbackRate;
        // A fractional join can fall inside the picture already on screen.
        const heldAtJoin = start < segment.start && Number.isFinite(this.pictureEnd)
          && this.pictureEnd > sourceAt(segment, segment.start);
        const pictureTime = rateJoin || heldAtJoin ? Math.max(segment.start, start) : start;
        this.poseOffset = pictureTime >= segment.start && pictureTime < segment.end ? pictureTime - time : undefined;
      }
      // A late advancing picture may fall behind our interpolated pose. Hold
      // until it catches up, so monotonic playback never rewinds the animation.
      const end = clip.startTime + (this.pictureEnd - clip.sourceIn) / clip.playbackRate;
      const pose = this.poseOffset === undefined ? time
        : Math.min(segment.end - 0.001, end - 0.001, time + this.poseOffset);
      this.lastPoseTime = Math.max(this.lastPoseTime ?? segment.start, pose);
      return this.lastPoseTime;
    }

    // A seek can finish after the transport has already crossed the next cut.
    // Recover the intervening mapping when only that segment contains the timestamp.
    const skipped = outgoing.skipped;
    if (skipped && picture !== lastPicture && containsSource(skipped, picture)
      && !containsSource(outgoing.segment, picture) && !containsSource(segment, picture)
      && !(Number.isFinite(this.pictureEnd) && this.containsParkedTime(picture, sourceAt(segment, segment.start)))) {
      outgoing.segment = skipped;
      outgoing.picture = picture;
      outgoing.skipped = undefined;
    }
    const clip = outgoing.segment.entry.clip;
    const oldTime = clip.startTime + (picture - clip.sourceIn) / clip.playbackRate;
    const incomingStart = sourceAt(segment, segment.start);
    const incomingNow = sourceAt(segment, time);
    const incomingDistance = Math.max(0, incomingStart - picture, picture - incomingNow);
    // At a rate join the source clock is continuous. Even advancing pictures
    // still belong to the outgoing clip until one covers the join or starts later.
    const coversJoin = Number.isFinite(this.pictureEnd) && this.containsParkedTime(picture, incomingStart);
    const reachedIncoming = coversJoin || (outgoing.continuous
      ? picture >= incomingStart
      : incomingDistance <= Math.abs(picture - outgoing.picture));
    if (reachedIncoming) {
      this.outgoing = undefined;
      // The transport may already be several refreshes ahead after a cut seek.
      // Start the incoming pose where this decoded picture enters the edit.
      const incoming = segment.entry.clip;
      const start = incoming.startTime + (picture - incoming.sourceIn) / incoming.playbackRate;
      const pose = Math.max(segment.start, Math.min(time, start));
      this.poseOffset = pose - time;
      this.lastPoseTime = pose;
      return pose;
    }
    if (outgoing.continuous) return Math.max(outgoing.segment.start, oldTime);
    // The edited cursor interpolates 60 Hz style keys. Sampling immediately
    // before the cut can already blend in the first key from the incoming clip.
    const cut = outgoing.segment.end;
    const trimStart = state.trimStart ?? 0;
    const origin = cut > trimStart && cut <= (state.trimEnd ?? Infinity) ? trimStart : 0;
    const lastKey = Math.ceil((cut - origin) * 60 / 1000 - 1e-7) - 1;
    const lastOutgoing = origin + lastKey * 1000 / 60;
    return Math.max(outgoing.segment.start, Math.min(lastOutgoing, oldTime));
  }
}
