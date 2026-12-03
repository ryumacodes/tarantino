import type { ZoomBlock, ZoomAnalysis, VisualSettings } from '../../stores/editor/types';

export const CAMERA_SIMULATION_FPS = 120;
export type CameraFrame = [scale: number, centerX: number, centerY: number,
  rectX?: number, rectY?: number, rectWidth?: number, rectHeight?: number];
const IDENTITY: CameraFrame = [1, 0.5, 0.5];

export function cameraFrameIndex(timeMs: number, frameCount: number): number {
  if (!Number.isFinite(timeMs) || frameCount <= 0) return 0;
  return Math.max(0, Math.min(frameCount - 1, Math.floor(timeMs * CAMERA_SIMULATION_FPS / 1000 + 1e-7)));
}

export type CameraFrames = readonly CameraFrame[] | Float64Array;

function cameraFrameAt(frames: CameraFrames, index: number): CameraFrame | undefined {
  if (!(frames instanceof Float64Array)) return frames[index];
  const i = index * 7;
  if (i >= frames.length) return undefined;
  return [frames[i], frames[i+1], frames[i+2], frames[i+3], frames[i+4], frames[i+5], frames[i+6]];
}

export function sampleCameraFrame(frames: CameraFrames, timeMs: number): CameraFrame {
  const count = frames instanceof Float64Array ? frames.length / 7 : frames.length;
  const index = cameraFrameIndex(timeMs, count);
  const current = cameraFrameAt(frames, index);
  if (!current) return IDENTITY;
  const next = cameraFrameAt(frames, index + 1);
  if (!next || !Number.isFinite(timeMs) || timeMs <= 0) return current;
  const position = timeMs * CAMERA_SIMULATION_FPS / 1000;
  const fraction = Math.abs(position - Math.round(position)) < 1e-7 ? 0 : position - index;
  if (fraction === 0) return current;
  const lerp = (a: number, b: number) => a + (b - a) * fraction;
  const result: CameraFrame = [lerp(current[0], next[0]), lerp(current[1], next[1]), lerp(current[2], next[2])];
  if (current[5]! > 0 && current[6]! > 0 && next[5]! > 0 && next[6]! > 0) {
    for (let i = 3; i < 7; i++) result[i] = lerp(current[i]!, next[i]!);
    result[1] = (lerp(current[3]! + current[1] * current[5]!, next[3]! + next[1] * next[5]!) - result[3]!) / result[5]!;
    result[2] = (lerp(current[4]! + current[2] * current[6]!, next[4]! + next[2] * next[6]!) - result[4]!) / result[6]!;
  }
  return result;
}

/** Shared IPC shape for preview and export. */
export function exportZoomBlock(block: ZoomBlock, leadInMs = 0) {
  return {
    is_manual: block.is_manual,
    is_disabled: block.is_disabled ?? false,
    loupe: block.loupe ?? null,
    animation_lead_in_ms: Number.isFinite(leadInMs) ? Math.round(Math.max(0, Math.min(2000, leadInMs))) : 0,
    instant_animation: block.instant_animation ?? false,
    start_time_ms: Math.max(0, block.start_time),
    end_time_ms: Math.max(0, block.end_time),
    zoom_level: block.zoom_factor,
    center_x: block.center_x,
    center_y: block.center_y,
    kind: block.kind ?? 'click',
    zoom_in_speed: block.zoom_in_speed ?? null,
    zoom_out_speed: block.zoom_out_speed ?? null,
    timing_adjusted: block.timing_adjusted ?? false,
    centers: (block.centers ?? []).map(center => ({ ...center, time: Math.max(0, center.time) })),
  };
}

/** The same effect selection feeds camera/magnifier preview and export. */
export function exportZoomBlocks(analysis: ZoomAnalysis | null, settings: Pick<VisualSettings, 'zoomEffectsEnabled' | 'zoomLeadInMs'>) {
  return settings.zoomEffectsEnabled === false ? []
    : (analysis?.zoom_blocks ?? []).map(block => exportZoomBlock(block, settings.zoomLeadInMs));
}
