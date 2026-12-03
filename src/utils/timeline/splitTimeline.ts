import type { EditorActions, EditorState } from '../../stores/editor/types';
import { zoomEditSourceTime } from './sourceTimeResolver';

export function splitTimelineAtTime(
  state: EditorState & EditorActions,
  time: number,
  zoomId: string | null,
): string[] {
  if (zoomId !== null) {
    const sourceTime = zoomEditSourceTime(state, time);
    if (sourceTime !== null) state.splitZoomBlockAtTime(zoomId, sourceTime);
    return [];
  }
  return state.cutClipsAtTime(time);
}
