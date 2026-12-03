import type { TimelineClip } from '../../stores/editor/types';
import { previewSample, type TimelineState } from './previewTimeline';

let indexedClips: TimelineClip[] | undefined;
let previousById = new Map<string, TimelineClip>();

/** The preceding clip on the currently displayed recording track. */
export function removablePreviousClip(state: TimelineState, time: number) {
  const activeId = previewSample(state, time).clipId;
  if (activeId === null) return null;

  if (indexedClips !== state.clips) {
    const lastOnTrack = new Map<string, TimelineClip>();
    previousById = new Map();
    for (const clip of [...state.clips].sort((a, b) => a.startTime - b.startTime)) {
      const previous = lastOnTrack.get(clip.trackId);
      if (previous) previousById.set(clip.id, previous);
      lastOnTrack.set(clip.trackId, clip);
    }
    indexedClips = state.clips;
  }

  const previous = previousById.get(activeId);
  if (!previous || previous.locked || state.tracks.find(track => track.id === previous.trackId)?.locked) return null;
  return previous;
}
