import { readCursorTrajectory } from '../../../utils/motion/readCursorTrajectory';
import { cursorPreviewRanges, type CursorPreviewRange } from '../../../utils/motion/cursorPreviewRanges';
import { CursorPreviewJob } from '../../../utils/motion/cursorPreviewJob';
import { loadCursorPreview } from '../../../utils/motion/cursorPreviewLoad';
import { isMacRuntime } from '../../../utils/platform';
import { LatestTaskQueue } from '../../../utils/latestTaskQueue';
import {RecordedCursor} from './RecordedCursor';
import type {RecordedCursorData} from '../../../utils/motion/recordedCursor';
import {CursorTile} from './CursorTile';
import {loupeNoise} from './loupeNoise';
import {cursorTrailSamples} from '../../../utils/motion/cursorTrail';
import {cursorScreenUV, previewCameraPose, type PreviewCameraPose} from '../../../utils/motion/previewCamera';
import {cursorShutter,cursorOutputScale,type PreviewCameraMotion} from '../../../utils/motion/cursorShutter';
import { previewSample } from '../../../utils/timeline/previewTimeline';
import React, { useMemo, useRef, useEffect } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { Effect, BlendFunction } from 'postprocessing';
import * as THREE from 'three';
import { invoke } from '@tauri-apps/api/core';
import { useEditorStore } from '../../../stores/editor';
import { CAMERA_SIMULATION_FPS, sampleCameraFrame } from '../../../utils/motion/zoomTrajectory';
import { resolveCursorSpring } from '../../../utils/motion/cursorStyle';
import { cursorFragmentShader } from './shaders/cursor.glsl';

import { recentCursorClicks, sampleCursorFrame, cursorSegmentIndex } from '../../../utils/motion/cursorSampling';

interface TrailPosition {
  x: number;
  y: number;
}

function parseColor(hex: string): { r: number; g: number; b: number } {
  const match = hex.match(/^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i);
  if (match) {
    return {
      r: parseInt(match[1], 16) / 255,
      g: parseInt(match[2], 16) / 255,
      b: parseInt(match[3], 16) / 255,
    };
  }
  return { r: 0.39, g: 0.71, b: 1.0 };
}

export class CursorEffectImpl extends Effect {
  readonly shutterRipple={
    clicks:Array.from({length:3},()=>new THREE.Vector3()),count:0,
    videoWidth:1,sourceSize:new THREE.Vector2(1,1),size:0.04,
  };

  get hasRipple() {
    return this.uniforms.get('uClickEffect')!.value === 2 && this.uniforms.get('uCircleCount')!.value > 0;
  }

  markFootageRipple() {
    this.uniforms.get('uFootageRipple')!.value=true;
  }

  setRippleSurface(left:number,bottom:number,right:number,top:number,mask:THREE.Texture|null) {
    this.uniforms.get('uFootageRipple')!.value = false;
    this.uniforms.get('uRippleBounds')!.value.set(left,bottom,right,top);
    this.uniforms.get('uRippleMask')!.value=mask;
    this.uniforms.get('uRippleMaskChannel')!.value=mask ? 1 : 0;
  }

  private tile:CursorTile|null=null;
  private recorded:RecordedCursor|null=null;
  setRecorded(data:RecordedCursorData|null) {
    this.recorded?.dispose();this.recorded=data?new RecordedCursor(data):null;
    this.uniforms.get('uCursorTile')!.value=null;
    this.uniforms.get('uCursorImageRect')!.value.set(0,0,0,0);
  }
  selectRecorded(time:number|null,enabled:boolean) {this.recorded?.select(time,enabled);}

  private noise:THREE.DataTexture|null=null;
  prepare(renderer:THREE.WebGLRenderer) {
    this.uniforms.get('uCursorImageRect')!.value.set(0,0,0,0);
    if(this.uniforms.get('uCursorOpacity')!.value<=0.01)return;
    if(!this.noise) {
      this.noise=new THREE.DataTexture(loupeNoise,32,32,THREE.RedFormat,THREE.FloatType);
      this.noise.needsUpdate=true;
      this.uniforms.get('uCursorNoise')!.value=this.noise;
    }
    const u=this.uniforms;
    const recorded=this.recorded?.prepare(renderer);
    if(recorded) {
      u.get('uCursorTile')!.value=recorded.texture;
      u.get('uCursorImageRect')!.value.fromArray(recorded.rect);
      u.get('uCursorImageSize')!.value.fromArray(recorded.size);
      return;
    }
    this.tile??=new CursorTile();
    this.tile.update(renderer,u.get('uCursorStyle')!.value,u.get('uShadowIntensity')!.value,
      ['R','G','B'].map(channel=>u.get((u.get('uIsClicking')!.value>.5?'uHighlightColor':'uCursorColor')+channel)!.value));
    u.get('uCursorTile')!.value=this.tile.pyramid.target.texture;
  }
  override update(renderer:THREE.WebGLRenderer) {this.prepare(renderer);}
  override dispose() {this.recorded?.dispose();this.tile?.dispose();this.noise?.dispose();super.dispose();}

  constructor() {
    const trailDefault = Array.from({ length: 30 }, () => new THREE.Vector2());

    super('CursorEffect', cursorFragmentShader, {
      blendFunction: BlendFunction.NORMAL,
      uniforms: new Map<string, THREE.Uniform>([
        ['uCursorTemporalEnabled',new THREE.Uniform(0)],
        ['uCursorFetchBudget',new THREE.Uniform(16)],
        ['uCursorFetchSpan',new THREE.Uniform(4)],
        ['uCursorStageHeightRatio',new THREE.Uniform(1)],
        ['uCursorShutterStart',new THREE.Uniform(new THREE.Vector4())],
        ['uCursorShutterNow',new THREE.Uniform(new THREE.Vector4())],
        ['uCursorClipBefore',new THREE.Uniform(new THREE.Vector4())],
        ['uCursorClipNow',new THREE.Uniform(new THREE.Vector4())],
        ['uCursorX', new THREE.Uniform(0.0)],
        ['uCursorY', new THREE.Uniform(0.0)],
        ['uCursorScale', new THREE.Uniform(3.0)],
        ['uCursorPressAmount', new THREE.Uniform(0.0)],
        ['uCursorOpacity', new THREE.Uniform(0.0)],
        ['uCursorFadeBlur',new THREE.Uniform(0)],
        ['uCursorTile',new THREE.Uniform(null)],
        ['uCursorImageRect',new THREE.Uniform(new THREE.Vector4())],
        ['uCursorImageSize',new THREE.Uniform(new THREE.Vector3())],
        ['uCursorNoise',new THREE.Uniform(null)],
        ['uCursorRotation', new THREE.Uniform(0.0)],
        ['uCursorStyle', new THREE.Uniform(0.0)],
        ['uIsClicking', new THREE.Uniform(0.0)],
        ['uClickEffect', new THREE.Uniform(2.0)],
        ['uCursorColorR', new THREE.Uniform(1.0)],
        ['uCursorColorG', new THREE.Uniform(1.0)],
        ['uCursorColorB', new THREE.Uniform(1.0)],
        ['uHighlightColorR', new THREE.Uniform(1.0)],
        ['uHighlightColorG', new THREE.Uniform(0.42)],
        ['uHighlightColorB', new THREE.Uniform(0.42)],
        ['uShadowIntensity', new THREE.Uniform(30.0)],
        ['uCircleTexelsPerPixel', new THREE.Uniform(new THREE.Vector2(1, 1))],
        ['uCircleVideoWidth', new THREE.Uniform(0.0)],
        ['uCircleCount', new THREE.Uniform(0)],
        ['uRippleMask', new THREE.Uniform(null)],
        ['uRippleMaskChannel', new THREE.Uniform(0)],
        ['uRippleBounds', new THREE.Uniform(new THREE.Vector4(0, 0, 1, 1))],
        ['uRippleSize', new THREE.Uniform(0.04)],
        ['uFootageRipple', new THREE.Uniform(false)],
        ['uRippleReads', new THREE.Uniform(4)],
        ['uCircles', new THREE.Uniform(Array.from({ length: 3 }, () => new THREE.Vector3()))],
        ['uTrailEnabled', new THREE.Uniform(0.0)],
        ['uTrailCount', new THREE.Uniform(0.0)],
        ['uTrailOpacity', new THREE.Uniform(0.5)],
        ['uTrailBounds', new THREE.Uniform(new THREE.Vector4())],
        ['uTrailPoints', new THREE.Uniform(trailDefault)],
        ['uResolutionX', new THREE.Uniform(1920.0)],
        ['uResolutionY', new THREE.Uniform(1080.0)],
        ['uVideoClipEnabled', new THREE.Uniform(0.0)],
        ['uVideoClipMinX', new THREE.Uniform(0.0)],
        ['uVideoClipMinY', new THREE.Uniform(0.0)],
        ['uVideoClipMaxX', new THREE.Uniform(99999.0)],
        ['uVideoClipMaxY', new THREE.Uniform(99999.0)],
      ]),
    });
  }
}

interface CursorEffectProps {
  cameraMotionRef:React.MutableRefObject<PreviewCameraMotion|null>;
  effectRef?: React.MutableRefObject<CursorEffectImpl | null>;
  sidecarPath: string;
  videoWidth: number;
  videoHeight: number;
  visible: boolean;
  videoTransformRef: React.MutableRefObject<{
    timelineTime?: number;
    sample?: ReturnType<typeof previewSample>;
    scale: number;
    scaleY?: number;
    offsetX: number;
    offsetY: number;
    viewportWidth: number;
    viewportHeight: number;
    planeWidth: number;
    planeHeight: number;
  }>;
}

export const CursorEffect: React.FC<CursorEffectProps> = ({
  effectRef,
  cameraMotionRef,
  sidecarPath,
  videoWidth,
  videoHeight,
  visible,
  videoTransformRef,
}) => {
  const { gl, invalidate } = useThree();
  useEffect(() => { invalidate(2); });
  const effect = useMemo(() => new CursorEffectImpl(), []);
  const alwaysUsePointer = useEditorStore(state => state.visualSettings.alwaysUsePointer);
  const cursorStyle = useEditorStore(state => state.visualSettings.cursorStyle);
  const followHover = useEditorStore(state => state.visualSettings.followHover ?? true);
  const optimizeCursorTypes = useEditorStore(state=>state.visualSettings.optimizeCursorTypes ?? true);
  useEffect(() => {
    let cancelled=false;
    effect.setRecorded(null);
    if(sidecarPath)invoke<RecordedCursorData>('load_cursor_images',{mouseJsonPath:sidecarPath,optimizeCursorTypes,alwaysUsePointer,style:cursorStyle})
      .then(data=>{if(!cancelled){effect.setRecorded(data);invalidate(2);}})
      .catch(error=>{if(!cancelled)console.warn('Could not load recorded cursor images',error);});
    return ()=>{cancelled=true;effect.setRecorded(null);};
  },[effect,sidecarPath,optimizeCursorTypes,alwaysUsePointer,cursorStyle,invalidate]);
  useEffect(() => {
    if (effectRef) effectRef.current = effect;
    return () => { if (effectRef?.current === effect) effectRef.current = null; };
  }, [effect, effectRef]);
  const drawingSize=useMemo(()=>new THREE.Vector2(),[]);
  const timelineClips=useEditorStore(state=>state.clips);
  const timelineTracks=useEditorStore(state=>state.tracks);
  const trimStart=useEditorStore(state=>state.trimStart);
  const trimEnd=useEditorStore(state=>state.trimEnd);
  const recordingPath=useEditorStore(state=>state.videoFilePath);
  const trajectoryDuration=useEditorStore(state=>state.duration);
  const cursorRotation=useEditorStore(state=>state.visualSettings.cursorRotation);
  const rotateWhileMoving=useEditorStore(state=>state.visualSettings.rotateCursorWhileMoving);
  const rotationMode=useEditorStore(state=>state.visualSettings.cursorRotationMode ?? "horizontal");
  const rotationIntensity=useEditorStore(state=>state.visualSettings.rotationIntensity);
  const sourceCrop = useEditorStore(state => state.visualSettings.sourceCrop);
  const hideCursorWhenIdle = useEditorStore((state) => state.visualSettings.hideCursorWhenIdle);
  const idleTimeout = useEditorStore((state) => state.visualSettings.idleTimeout);
  const stopCursorAtEnd = useEditorStore((state) => state.visualSettings.stopCursorAtEnd);
  const stopCursorDuration = useEditorStore((state) => state.visualSettings.stopCursorDuration);
  const cursorShakeThreshold = useEditorStore(state => state.visualSettings.removeCursorShakes ? state.visualSettings.shakesThreshold : 0);
  const loopDurationMs = useEditorStore((state) => state.visualSettings.loopDurationMs);
  const loopCursorPosition = useEditorStore((state) => state.visualSettings.loopCursorPosition);

  const cursorMotionStyle = useEditorStore(state => state.visualSettings.cursorMotionStyle);
  const cursorSpeedPreset = useEditorStore(state => state.visualSettings.cursorSpeedPreset);
  const spring = resolveCursorSpring({ cursorMotionStyle, cursorSpeedPreset });

  const paths = useMemo(() => cursorPreviewRanges({ clips: timelineClips, tracks: timelineTracks,
    trimStart, trimEnd, duration: trajectoryDuration, videoFilePath: recordingPath }), [
    sidecarPath, recordingPath, videoWidth, videoHeight, sourceCrop,
    timelineClips, timelineTracks, trimStart, trimEnd, trajectoryDuration,
  ]);
  const trajectoryQueue = useMemo(() => new LatestTaskQueue<void>(), []);
  const trailHistory = useRef<TrailPosition[]>([]);

  useEffect(() => {
    let cancelled = false;
    const cleanups: Array<() => void> = [];
    const load = async ({ edit, paths: target }: CursorPreviewRange, rangeIndex: number) => {
      if (cancelled || !sidecarPath || trajectoryDuration <= 0) return;
      let decoder = new AbortController();
      const job = new CursorPreviewJob(
        () => invoke<string>('begin_cursor_preview', { additionalRange: rangeIndex > 0 }),
        jobId => invoke<void>('cancel_cursor_preview', {jobId}),
      );
      cleanups.push(() => {
        decoder.abort();
        void job.cancel().catch(error => console.error('Could not cancel cursor preview', error));
      });
      try {
        const duration = trajectoryDuration;
        const request = {
          mouseJsonPath: sidecarPath,
          includeClicks: true,
          hover: recordingPath ? { recordingPath, enabled: isMacRuntime && followHover } : null,
          alwaysUsePointer,
          optimizeCursorTypes,
          durationMs: Math.ceil(duration),
          fps: CAMERA_SIMULATION_FPS,
          videoWidth: videoWidth,
          videoHeight: videoHeight,
          cursorScale: 1.0,
          hideCursorWhenIdle,
          idleTimeout,
          stopCursorAtEnd,
          stopCursorDuration,
          loopCursorPosition, loopDurationMs,
          shakeThreshold: cursorShakeThreshold,
          sourceCrop: sourceCrop ?? null,
          springTension: spring.tension,
          springFriction: spring.friction,
          springMass: spring.mass,
          rotation:cursorRotation,rotateWhileMoving,rotationIntensity,rotationMode,edit,
        };
        await job.run(previewJobId => {
          const currentTime = () => {
            const live = useEditorStore.getState();
            return edit ? live.currentTime - (edit.timelineStartMs ?? edit.trimStart)
              : previewSample(live, live.currentTime).sourceTime ?? 0;
          };
          const outputDuration = edit ? (edit.timelineEndMs ?? edit.trimEnd) - (edit.timelineStartMs ?? edit.trimStart) : duration;
          return loadCursorPreview(outputDuration, currentTime,
            async previewUntilMs => {
              const { signal } = decoder;
              const data = await invoke<string>('compute_cursor_trajectory', { ...request, previewUntilMs, previewJobId });
              return readCursorTrajectory(data, signal);
            },
            (result, complete) => {
              target.publish(result, complete);
              invalidate(2);
            }, () => cancelled, {
              subscribe: listener => useEditorStore.subscribe((state, previous) => {
                if (state.playbackRevision !== previous.playbackRevision && state.currentTime !== previous.currentTime) listener();
              }),
              restart: async () => {
                decoder.abort();
                decoder = new AbortController();
                const replacement = await job.replace();
                if (replacement !== null) previewJobId = replacement;
              },
            });
        });
      } catch (error) {
        if (!cancelled) console.error('[CursorEffect] Failed to compute cursor trajectory:', error);
      }
    };

    void trajectoryQueue.run(async () => { await Promise.all(paths.ranges.map(load)); });
    return () => {
      cancelled = true;
      trajectoryQueue.clearPending();
      cleanups.forEach(stop => stop());
    };
  }, [
    sidecarPath,trajectoryDuration,timelineClips,timelineTracks,trimStart,trimEnd,recordingPath,
    videoWidth,
    videoHeight,
    alwaysUsePointer, optimizeCursorTypes, followHover,
    hideCursorWhenIdle,
    idleTimeout,
    stopCursorAtEnd,
    stopCursorDuration,
    loopCursorPosition, loopDurationMs,
    cursorShakeThreshold, sourceCrop,
    spring.tension, spring.friction, spring.mass,cursorRotation,rotateWhileMoving,rotationIntensity,rotationMode,
    paths, trajectoryQueue, invalidate,
  ]);

  useFrame(() => {
    effect.uniforms.get('uCursorTemporalEnabled')!.value=0;
    effect.selectRecorded(null,false);
    const store = useEditorStore.getState();
    const vs = store.visualSettings;
    const timelineTime = videoTransformRef.current.timelineTime ?? store.currentTime;
    const sample = videoTransformRef.current.sample ?? previewSample(store, timelineTime);
    const cursor = visible && !vs.hideCursor && !sample.hideCursor && sample.sourceTime !== null
      ? paths.at(timelineTime, sample.sourceTime) : null;
    if (!cursor || sample.sourceTime === null) {
      trailHistory.current=[];
      for (const name of ['uCursorOpacity', 'uCircleCount', 'uTrailCount']) {
        const uniform = effect.uniforms.get(name);
        if (uniform) uniform.value = 0;
      }
      return;
    }

    const { path: { frames: trajectory, clock }, time: currentTime } = cursor;
    const frame = sampleCursorFrame(trajectory, currentTime, clock.outputTime ? clock.segments : undefined);
    effect.selectRecorded(sample.sourceTime,true);
    const cursorX = frame[0];
    const cursorY = frame[1];
    const opacity = vs.hideCursor ? 0 : Math.max(0, Math.min(1, frame[2]));
    const isClicking = frame[3] > 0.5;
    const rippleProgress = frame[4];
    const rippleNormX = frame[5];
    const rippleNormY = frame[6];

    const effectiveCursorStyle = vs.cursorStyle;

    const transform = videoTransformRef.current;
    const toScreenUV = (x: number, y: number) => cursorScreenUV(x, y, transform, transform);

    const { u: screenU, v: screenV } = toScreenUV(cursorX, cursorY);

    gl.getDrawingBufferSize(drawingSize);
    const outputSize=store.getExportDimensions();
    const densityScale=cursorOutputScale(drawingSize.x,drawingSize.y,outputSize.width,outputSize.height);
    const windowZoomScale = store.captureMode === 'window' ? transform.scale : 1;
    const adjustedCursorScale = vs.cursorScale * densityScale * windowZoomScale;

    if (vs.cursorTrailEnabled && opacity > 0.01) {
      const segmentIndex=clock.outputTime && clock.segments ? cursorSegmentIndex(clock.segments,currentTime) : 0;
      const segmentStart=clock.segments?.[segmentIndex]?.[0]??0;
      trailHistory.current=cursorTrailSamples(trajectory,currentTime,segmentStart,vs.cursorTrailLength,clock.entryTimes?.[segmentIndex]??Infinity).map(point=>{
        let camera: Pick<PreviewCameraPose, 'scale' | 'scaleY' | 'offsetX' | 'offsetY'> = transform;
        if (store.captureMode !== 'window') {
          const sourceTime = clock.outputTime ? previewSample(store, point.time + clock.originMs).sourceTime : point.time;
          const [scale, x, y] = sampleCameraFrame(cameraMotionRef.current?.frames ?? [], sourceTime ?? 0);
          camera = previewCameraPose(scale, x, y, false, transform.planeWidth, transform.planeHeight);
        }
        const {u, v} = cursorScreenUV(point.frame[0], point.frame[1], camera, transform);
        return {x: u, y: v};
      });
    } else {
      trailHistory.current = [];
    }



    const styleMap: Record<string, number> = { pointer: 0, circle: 1, filled: 2, outline: 3, dotted: 4 };
    const styleVal = styleMap[effectiveCursorStyle] ?? 0;

    const clickEffectMap: Record<string, number> = { none: 0, circle: 1, ripple: 2 };
    const clickEffectVal = clickEffectMap[vs.clickEffect] ?? 2;

    const cursorCol = parseColor(vs.cursorColor);
    const hlCol = parseColor(vs.cursorHighlightColor);

    const resX = drawingSize.x;
    const resY = drawingSize.y;

    const u = effect.uniforms;
    u.get('uCursorX')!.value = screenU;
    u.get('uCursorY')!.value = screenV;
    u.get('uCursorScale')!.value = adjustedCursorScale;
    u.get('uCursorPressAmount')!.value = frame[9] ?? 0;
    u.get('uCursorOpacity')!.value = opacity;
    u.get('uCursorFadeBlur')!.value = Math.max(0, frame[8]??0)*densityScale;
    u.get('uCursorRotation')!.value = frame[7] ?? 0;
    u.get('uCursorStyle')!.value = styleVal;
    u.get('uIsClicking')!.value = isClicking ? 1.0 : 0.0;
    u.get('uClickEffect')!.value = clickEffectVal;
    u.get('uCursorColorR')!.value = cursorCol.r;
    u.get('uCursorColorG')!.value = cursorCol.g;
    u.get('uCursorColorB')!.value = cursorCol.b;
    u.get('uHighlightColorR')!.value = hlCol.r;
    u.get('uHighlightColorG')!.value = hlCol.g;
    u.get('uHighlightColorB')!.value = hlCol.b;
    u.get('uShadowIntensity')!.value = vs.cursorShadowIntensity;
    // Route animation data to the correct effect uniforms
    if (clickEffectVal !== 0) {
      const lifetime = clickEffectVal === 1 ? 450 : 1000;
      u.get('uRippleSize')!.value = Math.max(0, Math.min(1, vs.rippleSize ?? 0.04));
      u.get('uRippleReads')!.value = store.isPlaying ? 4 : 32;
      const sourceWidth = store.videoWidth || videoWidth;
      const sourceHeight = store.videoHeight || videoHeight;
      const projectedWidth = resX * transform.planeWidth * transform.scale / transform.viewportWidth;
      const projectedHeight = resY * transform.planeHeight * (transform.scaleY ?? transform.scale) / transform.viewportHeight;
      u.get('uCircleVideoWidth')!.value = sourceWidth;
      u.get('uCircleTexelsPerPixel')!.value.set(
        sourceWidth * (sourceCrop?.width ?? 1) / projectedWidth,
        sourceHeight * (sourceCrop?.height ?? 1) / projectedHeight,
      );
      const circles = u.get('uCircles')!.value as THREE.Vector3[];
      let count = 0;
      const add = (progress: number, x: number, y: number) => {
        effect.shutterRipple.clicks[count].set(progress,x,y);
        const point = toScreenUV(x, y);
        circles[count++].set(progress, point.u, point.v);
      };
      if (clock.clicks) {
        for (const click of recentCursorClicks(clock.clicks, sample.sourceTime, lifetime)) {
          add(click.progress, click.x, click.y);
        }
      } else {
        for (const offset of [13, 10]) {
          const age = frame[offset];
          if (age > 0 && age < lifetime) add(age / lifetime, frame[offset + 1], frame[offset + 2]);
        }
        const progress = rippleProgress * 1000 / lifetime;
        if (progress > 0 && progress < 1) add(progress, rippleNormX, rippleNormY);
      }
      effect.shutterRipple.count=count;
      effect.shutterRipple.sourceSize.set(sourceWidth*(sourceCrop?.width??1),sourceHeight*(sourceCrop?.height??1));
      effect.shutterRipple.videoWidth=sourceWidth;
      effect.shutterRipple.size=u.get('uRippleSize')!.value;
      u.get('uCircleCount')!.value = count;
    } else {
      u.get('uCircleCount')!.value = 0;
    }
    u.get('uTrailEnabled')!.value = vs.cursorTrailEnabled ? 1.0 : 0.0;
    u.get('uTrailCount')!.value = trailHistory.current.length;
    u.get('uTrailOpacity')!.value = vs.cursorTrailOpacity;
    u.get('uCursorFetchBudget')!.value=store.isPlaying?6:16;
    u.get('uCursorFetchSpan')!.value=store.isPlaying?16:4;
    u.get('uResolutionX')!.value = resX;
    u.get('uResolutionY')!.value = resY;
    u.get('uCursorStageHeightRatio')!.value=outputSize.height*densityScale/resY;
    const camera=cameraMotionRef.current;
    const needsCursorShutter = vs.motionBlurEnabled && (vs.motionBlurCursorIntensity > 0 || store.captureMode === 'window');
    if(needsCursorShutter && camera && camera.timelineTime===timelineTime && camera.revision===store.playbackRevision
      && camera.beforeSourceTime!==null) {
      const priorTime=clock.outputTime?timelineTime-clock.originMs-1000/camera.fps:camera.beforeSourceTime;
      const prior=sampleCursorFrame(trajectory,Math.max(0,priorTime),clock.outputTime?clock.segments:undefined);
      const shutter=cursorShutter(frame,prior,camera,{width:resX,height:resY,
        viewportWidth:transform.viewportWidth,viewportHeight:transform.viewportHeight,
        planeWidth:transform.planeWidth,planeHeight:transform.planeHeight,
        size:vs.cursorScale*densityScale,windowMode:store.captureMode==='window'},
        vs.motionBlurPanIntensity/100,vs.motionBlurZoomIntensity/100,vs.motionBlurEnabled && priorTime>=0,
        vs.motionBlurCursorIntensity/100);
      u.get('uCursorTemporalEnabled')!.value=Number(shutter.active);
      u.get('uCursorShutterStart')!.value.fromArray(shutter.before);
      u.get('uCursorShutterNow')!.value.fromArray(shutter.now);
      u.get('uCursorClipBefore')!.value.fromArray(shutter.clipBefore);
      u.get('uCursorClipNow')!.value.fromArray(shutter.clipNow);
    }


    const trail = trailHistory.current;
    if (trail.length) {
      const points = u.get('uTrailPoints')!.value as THREE.Vector2[];
      let minX = trail[0].x, maxX = minX, minY = trail[0].y, maxY = minY;
      for (let i = 0; i < trail.length; i++) {
        const { x, y } = trail[i];
        points[i].set(x, y);
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);
      }
      u.get('uTrailBounds')!.value.set(minX, minY, maxX, maxY);
    }
  }, -0.625); // Publish click state before the temporal footage pass.

  return <primitive object={effect} />;
};

CursorEffect.displayName = 'CursorEffect';
