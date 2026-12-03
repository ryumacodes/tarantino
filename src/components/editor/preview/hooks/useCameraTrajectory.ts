import { inPreviewRange, timelineDuration } from '../../../../utils/timeline/previewTimeline';
import { exportTimeline } from '../../../../utils/timeline/exportTimeline';
import type {SilenceRange} from '../../../../utils/camera/silence';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { selectMotionInputs } from './motionInputs';
import { createLatestTaskQueue } from '../../../../utils/motion/latestTask';
import { invoke } from '@tauri-apps/api/core';
import { useEditorStore } from '../../../../stores/editor';
import { resolveCursorSpring } from '../../../../utils/motion/cursorStyle';
import { resolveScreenSpring } from '../../../../utils/motion/screenStyle';
import { exportZoomBlocks } from '../../../../utils/motion/zoomTrajectory';

const noCameraSettings = {};
const noSilence: readonly SilenceRange[] = [];

function useMotionRequest(includeCamera: boolean, silence:readonly SilenceRange[], fullTimeline: boolean) {
  const { videoFilePath, duration, zoomAnalysis, visualSettings, videoWidth, videoHeight, captureMode, screenResolution, recordingArea, webcamKeyframes, outputWidth, outputHeight, clips, tracks, trimStart, trimEnd } = useEditorStore(useShallow(selectMotionInputs));
  const cameraSettings = useMemo(() => includeCamera ? {
    webcam_enabled: visualSettings.webcamEnabled,
    webcam_silence_ranges: silence,
    webcam_size: visualSettings.webcamSize, webcam_shape: visualSettings.webcamShape,
    webcam_x: visualSettings.webcamX, webcam_y: visualSettings.webcamY,
    webcam_layout: visualSettings.webcamLayout, webcam_keyframes: webcamKeyframes,
  } : noCameraSettings, [includeCamera, silence, visualSettings.webcamEnabled, visualSettings.webcamSize,
    visualSettings.webcamShape, visualSettings.webcamX, visualSettings.webcamY,
    visualSettings.webcamLayout, webcamKeyframes]);
  const extent = timelineDuration({clips,tracks,duration});
  const validTrim = trimStart < Math.min(extent, trimEnd);
  const start = fullTimeline || !validTrim ? 0 : trimStart;
  const end = fullTimeline || !validTrim ? extent : trimEnd;
  const timing = useMemo(() => {
    try { return { value: extent > 0 ? exportTimeline({ clips, tracks, duration, trimStart:start, trimEnd:end }) : {}, error: null }; }
    catch (error) { return { value: {}, error: `Motion preview failed: ${String(error)}` }; }
  }, [clips, tracks, duration, extent, start, end]);
  const spring = resolveScreenSpring(visualSettings);
  const cursorSpring = resolveCursorSpring(visualSettings);
  const layout = useMemo(() => ({
    ...cameraSettings, ...timing.value,
    zoom_blocks: exportZoomBlocks(zoomAnalysis, visualSettings),
    source_crop: visualSettings.sourceCrop ?? null,
    source_width: videoWidth,
    source_height: videoHeight,
    capture_mode: captureMode,
    resolution: { width: outputWidth, height: outputHeight },
    visual_settings: { padding: visualSettings.padding, window_layout_mode: visualSettings.windowLayoutMode },
    screen_width: screenResolution?.width ?? null, screen_height: screenResolution?.height ?? null,
    window_width: recordingArea?.width ?? null, window_height: recordingArea?.height ?? null,
  }), [cameraSettings, timing, zoomAnalysis, visualSettings.zoomEffectsEnabled, visualSettings.zoomLeadInMs,
    visualSettings.sourceCrop, visualSettings.padding, visualSettings.windowLayoutMode,
    videoWidth, videoHeight, captureMode, outputWidth, outputHeight, screenResolution, recordingArea]);
  const settings = useMemo(() => ({
    ...layout,
    animation_speed: visualSettings.zoomSpeedPreset,
    screen_motion_style: visualSettings.screenMotionStyle ?? null,
    zoom_spring_tension: spring.tension,
    zoom_spring_friction: spring.friction,
    zoom_spring_mass: spring.mass,
    cursor_settings: { loop_to_start: visualSettings.loopCursorPosition ?? false, loop_duration_ms: visualSettings.loopDurationMs, spring_tension:cursorSpring.tension,spring_friction:cursorSpring.friction,spring_mass:cursorSpring.mass, shake_threshold: visualSettings.removeCursorShakes ? visualSettings.shakesThreshold : 0 },
  }), [layout, visualSettings.loopCursorPosition, visualSettings.loopDurationMs, visualSettings.removeCursorShakes, visualSettings.shakesThreshold,
    visualSettings.zoomSpeedPreset, visualSettings.screenMotionStyle, cursorSpring.tension, cursorSpring.friction,
    cursorSpring.mass, spring.tension, spring.friction, spring.mass]);
  return { videoFilePath, duration, settings, layout, requestError: timing.error, partialRange: validTrim && (trimStart > 0 || trimEnd < extent) };
}

async function readZoomPreview(command: string, args: Record<string, unknown>) {
  const data = await invoke<ArrayBuffer | number[]>(command, args);
  const buffer = Array.isArray(data) ? Uint8Array.from(data).buffer : data;
  return new Float64Array(buffer);
}

function useMotionTrajectory<T>(command: string, enabled: boolean, label: string, silence:readonly SilenceRange[]=noSilence,
  load: (command: string, args: Record<string, unknown>) => Promise<T> = invoke<T>, fullTimeline=false) {
  const { videoFilePath, duration, settings, layout, requestError, partialRange } = useMotionRequest(command === 'compute_camera_opacity',silence,fullTimeline);
  const needsTrajectory = enabled && (!fullTimeline || partialRange) && (command !== 'read_zoom_preview' || settings.zoom_blocks.length > 0);
  const request = useMemo(() => ({ inputPath: videoFilePath, durationMs: Math.ceil(duration), settings }),
    [videoFilePath, duration, settings]);
  const [result, setResult] = useState<{
    request: typeof request; layout: typeof layout; frames: T | never[]; error: string | null;
  }>();

  const queue = useRef<ReturnType<typeof createLatestTaskQueue> | null>(null);
  if (!queue.current) queue.current = createLatestTaskQueue();

  const submittedSource = useRef<string | null>(null);
  useEffect(() => {
    let cancelTask: (() => void) | undefined;
    if (!needsTrajectory || !videoFilePath || duration <= 0 || requestError) {
      submittedSource.current = null;
      return;
    }
    const delay = submittedSource.current === videoFilePath ? 80 : 0;
    // Coalesce rapid edits before IPC. Once a calculation starts, let it finish
    // but retain only the newest pending request instead of flooding native workers.
    const timer = setTimeout(() => {
      submittedSource.current = videoFilePath;
      cancelTask = queue.current!.submit(
        () => load(command, request),
        frames => setResult({ request, layout, frames, error: null }),
        error => setResult({ request, layout, frames: [], error: `${label} preview failed: ${String(error)}` }),
      );
    }, delay);
    return () => { cancelTask?.(); clearTimeout(timer); };
  }, [videoFilePath, duration, layout, command, needsTrajectory, label, request, requestError, load]);

  const current = needsTrajectory && result?.request === request;
  const usable = needsTrajectory && !requestError && result?.layout === layout && result.request.inputPath === videoFilePath && !result.error;
  return {
    frames: usable ? result.frames : [] as never[],
    error: requestError ?? (current ? result.error : null),
    pending: !requestError && needsTrajectory && !!videoFilePath && duration > 0 && !current && !usable,
  };
}

export function useCameraTrajectory() {
  const selection = useMotionTrajectory('read_zoom_preview', true, 'Camera', noSilence, readZoomPreview);
  const whole = useMotionTrajectory('read_zoom_preview', true, 'Camera', noSilence, readZoomPreview, true);
  return {
    error: selection.error ?? whole.error,
    framesAt(time: number) {
      const state = useEditorStore.getState();
      // Playback and scrubbing can leave the export selection. Beyond it the
      // selected trajectory no longer has any recorded pointer activity.
      return whole.frames.length && !inPreviewRange(time, state.trimStart, state.trimEnd, timelineDuration(state))
        ? whole.frames : selection.frames;
    },
  };
}

export function useLoupeTrajectory(enabled: boolean) {
  return useMotionTrajectory<import('../../../../utils/motion/loupe').LoupeFrame[]>(
    'compute_loupe_trajectory', enabled, 'Magnifier');
}

export interface CameraOpacityFrame { stage: number; lens_content: number; rect?: [number,number,number,number] | null }
export function useCameraOpacityTrajectory(enabled: boolean, silence:readonly SilenceRange[]=noSilence) {
  return useMotionTrajectory<CameraOpacityFrame[]>('compute_camera_opacity', enabled, 'Camera fade',silence);
}
