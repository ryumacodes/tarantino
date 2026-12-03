import { exportTimeline } from '../timeline/exportTimeline';
import { inPreviewRange, timelineDuration, type TimelineState } from '../timeline/previewTimeline';
import { CursorPreviewPaths } from './cursorTrajectory';

type State = TimelineState & { trimStart: number; trimEnd: number; videoFilePath: string | null };
type Edit = {
  recordingPath: string;
  clips: NonNullable<ReturnType<typeof exportTimeline>['timeline_clips']>;
  trimStart: number;
  trimEnd: number;
  timelineStartMs?: number;
  timelineEndMs?: number;
};
export type CursorPreviewRange = { edit: Edit | null; paths: CursorPreviewPaths };

export function cursorPreviewRanges(state: State) {
  const extent = timelineDuration(state);
  const whole: CursorPreviewRange = { edit: null, paths: new CursorPreviewPaths() };
  let selected: CursorPreviewRange | undefined;
  if (extent > 0 && state.videoFilePath) {
    const validTrim = state.trimStart < Math.min(extent, state.trimEnd);
    const timeline = exportTimeline(validTrim ? state : { ...state, trimStart: 0, trimEnd: extent });
    if (timeline.timeline_clips) {
      const edit = { recordingPath: state.videoFilePath, clips: timeline.timeline_clips,
        trimStart: timeline.trim_start, trimEnd: timeline.trim_end, timelineStartMs: timeline.timeline_start_ms, timelineEndMs: timeline.timeline_end_ms };
      whole.edit = { ...edit, trimStart: 0, timelineStartMs: undefined, trimEnd: Math.ceil(extent),
        timelineEndMs: Number.isInteger(extent) ? undefined : extent };
      if ((edit.timelineStartMs ?? edit.trimStart) > 0 || (edit.timelineEndMs ?? edit.trimEnd) < extent) {
        selected = { edit, paths: new CursorPreviewPaths() };
      }
    }
  }
  return {
    ranges: selected ? [selected, whole] : [whole],
    at(timelineMs: number, sourceMs: number) {
      // The parked endpoint shows the final picture in the half-open edit.
      const time = timelineMs > 0 && timelineMs === extent ? Math.max(0, extent - 0.001) : timelineMs;
      const trim = selected?.edit;
      const range = selected && trim && inPreviewRange(timelineMs, trim.timelineStartMs ?? trim.trimStart, trim.timelineEndMs ?? trim.trimEnd, extent) ? selected : whole;
      return range.paths.at(time, sourceMs);
    },
  };
}
