import { CAMERA_SIMULATION_FPS } from './zoomTrajectory';

interface CursorClock {
  outputTime: boolean;
  originMs: number;
  segments?: number[][];
  clicks?: number[][];
}

export interface CursorFrames {
  length: number;
  channels: Float64Array;
  stride?: number;
}

export function decodeCursorTrajectory(text: string) {
  const parsed: number[][] | (CursorClock & {frames: number[][]}) = JSON.parse(text);
  const rows = Array.isArray(parsed) ? parsed : parsed.frames;
  const clock: CursorClock = Array.isArray(parsed) ? { outputTime: false, originMs: 0 } :
    { outputTime: parsed.outputTime, originMs: parsed.originMs, segments: parsed.segments, clicks: parsed.clicks };
  // Timestamped clicks supply the full effect history. Older payloads carry
  // overlapping clicks in six extra channels beside individual motion samples.
  const stride = !clock.clicks && rows.some(row => row.length > 10) ? 16 : 10;
  const values = new Float64Array(rows.length * stride);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    values.set(row.length > stride ? row.slice(0, stride) : row, i * stride);
  }
  const fps = CAMERA_SIMULATION_FPS;
  const spans = clock.segments ?? [[0, rows.length * 1000 / fps]];
  const entryTimes = spans.map(([start, end]) => {
    const last = Math.min(rows.length, Math.ceil(end * fps / 1000));
    for (let i = Math.ceil(start * fps / 1000); i < last; i++) {
      if (rows[i][2] > .01) return start + Math.floor((i * 1000 / fps - start) * fps / 1000 + 1e-7) * 1000 / fps;
    }
    return Infinity;
  });
  return { frames: { length: rows.length, channels: values, stride }, clock: { ...clock, entryTimes } };
}

export type CursorTrajectory = ReturnType<typeof decodeCursorTrajectory>;

export function cursorFrameAt(frames: CursorFrames | readonly (readonly number[])[], index: number) {
  if (!('channels' in frames)) return frames[index];
  const stride = frames.stride ?? 10;
  return index < frames.length ? frames.channels.subarray(index * stride, (index + 1) * stride) : undefined;
}

export class CursorPreviewPaths {
  private prefix: CursorTrajectory | null = null;
  private full: CursorTrajectory | null = null;

  publish(path: CursorTrajectory, complete: boolean) {
    if (complete) this.full = path;
    this.prefix = complete ? null : path;
  }

  at(timelineMs: number, sourceMs: number) {
    return samplePath(this.prefix, timelineMs, sourceMs, false)
      ?? samplePath(this.full, timelineMs, sourceMs, true);
  }
}

function samplePath(path: CursorTrajectory | null, timelineMs: number, sourceMs: number, complete: boolean) {
  if (!path?.frames.length) return null;
  const time = path.clock.outputTime ? timelineMs - path.clock.originMs : sourceMs;
  if ((!complete || path.clock.outputTime) &&
      (time < 0 || time * CAMERA_SIMULATION_FPS / 1000 >= path.frames.length)) return null;
  return { path, time };
}
