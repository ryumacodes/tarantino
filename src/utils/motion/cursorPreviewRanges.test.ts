import { expect, it } from 'vitest';
import type { TimelineClip, TimelineTrack } from '../../stores/editor/types';
import { cursorPreviewRanges } from './cursorPreviewRanges';
import { decodeCursorTrajectory } from './cursorTrajectory';

const clip: TimelineClip = { id: 'v', name: 'Video', type: 'video', trackId: 't',
  startTime: 0, duration: 2000, sourceIn: 0, sourceOut: 1000, playbackRate: 0.5,
  enabled: true, locked: false };
const track: TimelineTrack = { id: 't', name: 'Video', type: 'video', clips: [], height: 40,
  visible: true, muted: false, solo: false, locked: false, order: 0 };
const state = { clips: [clip], tracks: [track], duration: 1000, trimStart: 500.5,
  trimEnd: 1500.1, videoFilePath: 'recording.mp4' };
const frames = Array.from({ length: 240 }, () => [0, 0, 1, 0, 0, 0, 0, 0, 0, 0]);

it('switches between whole and selected motion at the native trim bounds', () => {
  const preview = cursorPreviewRanges(state);
  const [selected, whole] = preview.ranges;
  expect(selected.edit).toMatchObject({ trimStart: 500, timelineStartMs: 500.5, trimEnd: 1501, timelineEndMs: 1500.1 });
  expect(whole.edit).toMatchObject({ trimStart: 0, trimEnd: 2000 });
  expect(selected.edit?.clips).toBe(whole.edit?.clips);
  const fullPath = decodeCursorTrajectory(JSON.stringify({ frames, outputTime: true, originMs: 0 }));
  whole.paths.publish(fullPath, true);
  expect(preview.at(499.9, 250)?.path).toBe(fullPath);
  expect(preview.at(500, 250)?.path).toBe(fullPath);
  expect(preview.at(500.5, 250)).toBeNull();
  const selectedPath = decodeCursorTrajectory(JSON.stringify({ frames, outputTime: true, originMs: 500.5 }));
  selected.paths.publish(selectedPath, true);
  expect(preview.at(500.5, 250)).toEqual({ path: selectedPath, time: 0 });
  expect(preview.at(1500.09, 750)?.path).toBe(selectedPath);
  expect(preview.at(1500.9, 750)?.path).toBe(fullPath);
  expect(preview.at(1501, 750)?.path).toBe(fullPath);
  expect(preview.at(2000, 1000)?.path).toBe(fullPath);
});

it('loads only one trajectory for a full or empty selection and preserves legacy source timing', () => {
  for (const [trimStart, trimEnd] of [[0, 2000], [500, 500]]) {
    const { ranges } = cursorPreviewRanges({ ...state, trimStart, trimEnd });
    expect(ranges).toHaveLength(1);
    expect(ranges[0].edit).toMatchObject({ trimStart: 0, trimEnd: 2000 });
  }
  const preview = cursorPreviewRanges({ ...state, tracks: [] });
  expect(preview.ranges).toHaveLength(1);
  expect(preview.ranges[0].edit).toBeNull();
  const source = decodeCursorTrajectory(JSON.stringify(frames));
  preview.ranges[0].paths.publish(source, true);
  expect(preview.at(800, 400)).toEqual({ path: source, time: 400 });
});

it('retains distinct fractional endpoints within the same whole millisecond', () => {
  const fractional = { ...clip, duration: 2941.5 };
  const preview = cursorPreviewRanges({ ...state, clips: [fractional], trimStart: 0, trimEnd: 2941.1 });
  expect(preview.ranges.map(range => range.edit?.timelineEndMs)).toEqual([2941.1, 2941.5]);
  expect(preview.ranges.map(range => range.edit?.trimEnd)).toEqual([2942, 2942]);
});
