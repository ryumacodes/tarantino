import { zoomEditSourceTime, type SourceTimeResolver } from './sourceTimeResolver';
import type { EditorState, ZoomBlock } from '../../stores/editor/types';
import { MIN_ZOOM_DURATION_MS } from './zoomTiming';
import { timelineDuration, visibleTimelineSegments, type TimelineState } from './previewTimeline';

export interface SourceRangeView {
  occurrenceId: string;
  startTime: number; endTime: number;
  sourceStart: number; sourceEnd: number;
  originalStart: number; originalEnd: number;
  rate: number;
}
/** One source range can appear more than once after clips are duplicated/reordered. */
export function projectSourceRange(state: TimelineState, start: number, end: number): SourceRangeView[] {
  if (end <= start) return [];
  if (!state.tracks.some(t => t.type === 'video' || t.type === 'screen')) {
    return [{ occurrenceId:'source',startTime:start,endTime:end,sourceStart:start,sourceEnd:end,
      originalStart:start,originalEnd:end,rate:1 }];
  }
  const result: SourceRangeView[] = [];
  let previousSource: string | undefined;
  for (const {start:from,end:to,entry:{clip}} of visibleTimelineSegments(state)) {
    const active={clipId:clip.id,rate:clip.playbackRate};
    const sourceFrom=clip.sourceIn+(from-clip.startTime)*clip.playbackRate;
    const low=Math.max(start,sourceFrom), high=Math.min(end,sourceFrom+(to-from)*active.rate);
    if (high <= low) continue;
    const view = { occurrenceId:`${active.clipId}:${from}`,startTime:from+(low-sourceFrom)/active.rate,
      endTime:from+(high-sourceFrom)/active.rate,sourceStart:low,sourceEnd:high,
      originalStart:start,originalEnd:end,rate:active.rate };
    const previous = result[result.length - 1];
    // An unchanged source span stays one occurrence across a clip split.
    if (previous && previousSource === clip.sourceFilePath && previous.rate === view.rate
      && Math.abs(previous.endTime - view.startTime) < 1e-7
      && Math.abs(previous.sourceEnd - view.sourceStart) < 1e-7) {
      previous.endTime = view.endTime;
      previous.sourceEnd = view.sourceEnd;
    } else result.push(view);
    previousSource = clip.sourceFilePath;
  }
  return result;
}

const emptyBlocks: readonly ZoomBlock[] = [];
const rangeIndexes = new WeakMap<readonly ZoomBlock[], { ordered: ZoomBlock[]; overlaps: boolean }>();

function rangeIndex(blocks: readonly ZoomBlock[]) {
  let index = rangeIndexes.get(blocks);
  if (!index) {
    const ordered = [...blocks].sort((a, b) => a.start_time - b.start_time);
    const overlaps = ordered.some((block, i) => i > 0 && ordered[i - 1].end_time > block.start_time);
    index = { ordered, overlaps };
    rangeIndexes.set(blocks, index);
  }
  return index;
}

export function zoomRangeLimits(blockId: string, blocks: readonly ZoomBlock[], sourceDuration: number) {
  const { ordered } = rangeIndex(blocks);
  const index = ordered.findIndex(block => block.id === blockId);
  return { start: ordered[index-1]?.end_time ?? 0,
    end: ordered[index+1]?.start_time ?? sourceDuration };
}

export function indexZoomRangeLimits(blocks: readonly ZoomBlock[], sourceDuration: number) {
  const { ordered } = rangeIndex(blocks);
  return new Map(ordered.map((block, index) => [block.id, {
    start: ordered[index-1]?.end_time ?? 0,
    end: ordered[index+1]?.start_time ?? sourceDuration,
  }]));
}

export function zoomResizeAvailability(view: SourceRangeView, limits: {start:number;end:number}, resolver?: SourceTimeResolver | null) {
  const duration = resolver
    ? resolver.toPlayback(view.originalEnd) - resolver.toPlayback(view.originalStart)
    : (view.originalEnd - view.originalStart) / view.rate;
  const canShrink = duration > MIN_ZOOM_DURATION_MS;
  return {
    start: Math.abs(view.sourceStart - view.originalStart) < 1e-7
      && (view.originalStart > limits.start || canShrink),
    end: Math.abs(view.sourceEnd - view.originalEnd) < 1e-7
      && (view.originalEnd < limits.end || canShrink),
  };
}

/** Convert a pointer edit on an occurrence back into the stored source range. */
export function editSourceRange(view: SourceRangeView, deltaMs: number, type: 'move'|'start'|'end', sourceDuration: number, limits = {start:0,end:sourceDuration}, resolver?: SourceTimeResolver | null) {
  if (resolver) {
    const originalStart=resolver.toPlayback(view.originalStart);
    const originalEnd=resolver.toPlayback(view.originalEnd);
    const lower=resolver.toPlayback(limits.start), upper=resolver.toPlayback(limits.end);
    const length=originalEnd-originalStart;
    const minimum=Math.min(length,MIN_ZOOM_DURATION_MS);
    const shrinking = type === 'start' ? deltaMs > 0 : type === 'end' && deltaMs < 0;
    // A cut has two source endpoints. Keep the authored one when the minimum
    // duration prevents the handle from moving on the playback clock.
    if (deltaMs === 0 || (shrinking && length <= MIN_ZOOM_DURATION_MS)) {
      return {start_time:view.originalStart,end_time:view.originalEnd};
    }
    if (type === 'move') {
      const shift = Math.max(resolver.toPlayback(0) - originalStart,
        Math.min(resolver.toPlayback(sourceDuration) - originalEnd, deltaMs));
      if (shift === 0) return {start_time:view.originalStart,end_time:view.originalEnd};
      const start = resolver.toSource(originalStart + shift);
      const end = resolver.toSource(originalEnd + shift);
      // A source boundary in a deleted interval has no unique inverse on the
      // playback clock. Keep the exact neighbor time on the constrained side.
      if (start < limits.start) {
        if (view.originalStart <= limits.start) return {start_time:view.originalStart,end_time:view.originalEnd};
        return {start_time:limits.start,end_time:Math.min(limits.end,resolver.toSource(lower + length))};
      }
      if (end > limits.end) {
        if (view.originalEnd >= limits.end) return {start_time:view.originalStart,end_time:view.originalEnd};
        return {start_time:Math.max(limits.start,resolver.toSource(upper - length)),end_time:limits.end};
      }
      return {start_time:start,end_time:end};
    }
    if (type === 'start') {
      const time = Math.min(originalEnd - minimum, view.startTime + deltaMs);
      return {start_time:Math.max(limits.start,resolver.toSource(time)),end_time:view.originalEnd};
    }
    const time = Math.max(originalStart + minimum, view.endTime + deltaMs);
    return {start_time:view.originalStart,end_time:Math.min(limits.end,resolver.toSource(time))};
  }
  const delta=deltaMs*view.rate;
  const length=view.originalEnd-view.originalStart;
  const minimum=Math.min(length,MIN_ZOOM_DURATION_MS*view.rate);
  if (type==='move') {
    if ((view.originalStart+delta < limits.start && view.originalStart <= limits.start)
      || (view.originalEnd+delta > limits.end && view.originalEnd >= limits.end))
      return {start_time:view.originalStart,end_time:view.originalEnd};
    const start=Math.max(limits.start,Math.min(limits.end-length,view.originalStart+delta));
    return {start_time:start,end_time:start+length};
  }
  return type==='start'
    ? {start_time:Math.max(limits.start,Math.min(view.originalEnd-minimum,view.sourceStart+delta)),end_time:view.originalEnd}
    : {start_time:view.originalStart,end_time:Math.min(limits.end,Math.max(view.originalStart+minimum,view.sourceEnd+delta))};
}

export function newSourceZoomRange(
  state: TimelineState & Partial<Pick<EditorState, 'zoomAnalysis'>>,
  time: number,
  sourceLength = 3000,
): { start_time: number; end_time: number; splitBlockId?: string } | null {
  if (time >= timelineDuration(state)) return null;
  const start = zoomEditSourceTime(state, time);
  if (start === null) return null;
  const blocks = state.zoomAnalysis?.zoom_blocks ?? emptyBlocks;
  const { ordered, overlaps } = rangeIndex(blocks);
  let low = 0, high = ordered.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (ordered[mid].start_time < start) low = mid + 1;
    else high = mid;
  }
  // Overlapping saved ranges use the first match in project order.
  const containing = overlaps
    ? blocks.find(block => block.start_time < start && block.end_time > start)
    : ordered[low - 1];
  if (containing && containing.end_time > start) {
    if (start-containing.start_time < MIN_ZOOM_DURATION_MS
      || containing.end_time-start < MIN_ZOOM_DURATION_MS) return null;
    return {start_time:start,end_time:containing.end_time,splitBlockId:containing.id};
  }
  const end = Math.min(ordered[low]?.start_time ?? state.duration, state.duration, start + sourceLength);
  return end-start>=MIN_ZOOM_DURATION_MS ? {start_time:start,end_time:end} : null;
}
