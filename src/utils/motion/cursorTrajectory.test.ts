import { expect, it } from 'vitest';
import { CursorPreviewPaths, decodeCursorTrajectory } from './cursorTrajectory';
import { sampleCursorFrame } from './cursorSampling';
import { cursorTrailSamples } from './cursorTrail';

it('preserves cursor samples and visibility across edited and unedited recordings', () => {
  const frames = Array.from({length: 12}, (_, i) => [
    i / 12, i / 11, Number(i >= 3), i % 2, i / 8, .2, .4, i / 7, .3, i / 10,
  ]);
  const segments = [[0, 50], [60, 100]];
  for (const edited of [true, false]) {
    const result = decodeCursorTrajectory(JSON.stringify(edited ?
      { frames, segments, outputTime: true, originMs: 150 } : frames));
    expect(result.clock.entryTimes).toEqual(edited ? [25, 60] : [25]);
    expect(result.clock.originMs).toBe(edited ? 150 : 0);
    const ranges = result.clock.segments;
    for (let ms = 0; ms < 105; ms++) {
      expect([...sampleCursorFrame(result.frames, ms, ranges)]).toEqual(sampleCursorFrame(frames, ms, ranges));
    }
    const trail = cursorTrailSamples(result.frames, 85, 0, 10, 25);
    expect(trail.map(({time, frame}) => ({time, frame: Array.from(frame)})))
      .toEqual(cursorTrailSamples(frames, 85, 0, 10, 25));
  }
});

it('keeps the previous motion beyond the replacement prefix until the full edit arrives', () => {
  const paths = new CursorPreviewPaths();
  const path = (length: number, x: number) => decodeCursorTrajectory(JSON.stringify({
    frames: Array.from({length}, () => [x, 0, 1, 0, 0, 0, 0, 0, 0, 0]),
    originMs: 1000, outputTime: true,
  }));
  const previous = path(120, .2), prefix = path(60, .3), replacement = path(120, .3);
  paths.publish(previous, true);
  paths.publish(prefix, false);
  expect(paths.at(1499, 2700)).toEqual({path: prefix, time: 499});
  expect(paths.at(1500, 2700)).toEqual({path: previous, time: 500});
  expect(paths.at(999, 2700)).toBeNull();
  expect(paths.at(2000, 2700)).toBeNull();
  paths.publish(replacement, true);
  expect(paths.at(1500, 2700)?.path).toBe(replacement);
  expect(paths.at(1100, 2700)?.path).toBe(replacement);
});

it('samples each version on its own clock when a settings edit enables output-time motion', () => {
  const paths = new CursorPreviewPaths();
  const rows = Array.from({length: 120}, () => [0, 0, 1, 0, 0, 0, 0, 0, 0, 0]);
  const source = decodeCursorTrajectory(JSON.stringify(rows));
  const edited = decodeCursorTrajectory(JSON.stringify({
    frames: rows.slice(0, 12), outputTime: true, originMs: 1000, segments: [[0, 1000]],
  }));
  paths.publish(source, true);
  paths.publish(edited, false);
  expect(paths.at(1050, 150)).toEqual({path: edited, time: 50});
  expect(paths.at(1100, 250)).toEqual({path: source, time: 250});
});

it('keeps overlapping press samples beside the cursor channels and clears them on later frames', () => {
  const regular = [.4, .6, 1, 1, .1, .3, .5, 0, 0, 0];
  const older = [78, .2, .4, 125, .1, .7];
  const rows = [regular, [...regular, ...older], regular];
  const { frames } = decodeCursorTrajectory(JSON.stringify(rows));
  expect([...sampleCursorFrame(frames, 1000 / 120)]).toEqual(rows[1]);
  expect([...sampleCursorFrame(frames, 2000 / 120)].slice(10)).toEqual([0, 0, 0, 0, 0, 0]);
});

it('uses the timestamped click list without expanding every motion sample', () => {
  const regular = [.4, .6, 1, 1, .1, .3, .5, 0, 0, .08];
  const frames = [regular, [...regular, 78, .2, .4, 125, .1, .7], regular];
  const clicks = [[10, .2, .4], [22, .1, .7]];
  const path = decodeCursorTrajectory(JSON.stringify({frames, clicks, outputTime: false, originMs: 0}));
  expect(path.clock.clicks).toEqual(clicks);
  expect(path.frames.channels.length).toBe(30);
  expect([...sampleCursorFrame(path.frames, 1000 / 120)]).toEqual(regular);
});
