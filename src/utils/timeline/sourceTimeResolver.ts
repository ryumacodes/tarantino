import { previewSample, segmentAt, timelineRoundingMs, visibleSegmentAt, visibleTimelineSegments, type TimelineState } from './previewTimeline';

export interface SourceTimeResolver {
  toPlayback: (source: number) => number;
  toSource: (playback: number) => number;
}

type Segment = ReturnType<typeof visibleTimelineSegments>[number];

function sourceLink({start, end, entry: {clip}}: Segment) {
  return {
    start, end, sourceStart: clip.sourceIn + (start - clip.startTime) * clip.playbackRate,
    sourceEnd: clip.sourceIn + (end - clip.startTime) * clip.playbackRate,
    rate: clip.playbackRate, path: clip.sourceFilePath,
  };
}

function resolverForLinks(links: ReturnType<typeof sourceLink>[]): SourceTimeResolver {
  return {
    toPlayback(source) {
      let link=links[0];
      for (const candidate of links) {
        if (candidate.sourceStart>source) break;
        link=candidate;
      }
      return link.start+(Math.max(link.sourceStart,Math.min(link.sourceEnd,source))-link.sourceStart)/link.rate;
    },
    toSource(playback) {
      const rounding = Number.isFinite(playback) ? timelineRoundingMs(playback) : 0;
      const link = links.find(candidate => playback - candidate.end <= rounding) ?? links[links.length-1];
      if (Math.abs(playback - link.end) <= rounding) return link.sourceEnd;
      return link.sourceStart+(Math.max(link.start,Math.min(link.end,playback))-link.start)*link.rate;
    },
  };
}

// Segments belong to a timeline index that is replaced when clips or tracks change.
const resolverBySegment = new WeakMap<Segment, SourceTimeResolver>();

/** Resolve within the selected occurrence, stopping at source repetitions or reordering. */
export function sourceTimeResolver(state: TimelineState, playbackTime: number): SourceTimeResolver | null {
  const segments = visibleTimelineSegments(state);
  const anchor = segmentAt(segments, playbackTime);
  if (!anchor) return null;
  const cached = resolverBySegment.get(anchor);
  if (cached) return cached;

  let links: ReturnType<typeof sourceLink>[] = [];
  let resolver = resolverForLinks(links);
  for (const segment of segments) {
    const link = sourceLink(segment);
    const previous = links[links.length - 1];
    if (previous && !(Math.abs(previous.end - link.start) < 1e-7
      && previous.sourceEnd <= link.sourceStart + 1e-7 && previous.path === link.path)) {
      links = [];
      resolver = resolverForLinks(links);
    }
    links.push(link);
    resolverBySegment.set(segment, resolver);
  }
  return resolverBySegment.get(anchor)!;
}

/** Use the outgoing source endpoint at a shared cut on the editing clock. */
export function zoomEditSourceTime(state: TimelineState, time: number): number | null {
  const segment = visibleSegmentAt(state, time);
  if (!segment) return previewSample(state, time).sourceTime;
  if (Math.abs(segment.start - time) <= timelineRoundingMs(time)) {
    const resolver = sourceTimeResolver(state, time);
    if (resolver) return resolver.toSource(segment.start);
  }
  const clip = segment.entry.clip;
  return clip.sourceIn + (time - clip.startTime) * clip.playbackRate;
}
