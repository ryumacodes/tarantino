import type {CursorEffectImpl} from './CursorEffect';
import { mouseSidecarPath } from '../../../utils/motion/mouseSidecarPath';
import { sourceTextureTransform } from '../../../utils/motion/sourceTextureTransform';
import {InstantZoomWindows} from '../../../utils/motion/instantZoom';
import {exportZoomBlocks} from '../../../utils/motion/zoomTrajectory';
import {MaskBoundsEditor} from './MaskBoundsEditor';
import type {PreviewCameraMotion} from '../../../utils/motion/cursorShutter';
import {shutterMipLevel} from '../../../utils/motion/shutterMipLevel';
import {windowShutter} from '../../../utils/motion/windowShutter';
import {TemporalWindowPreview,type TemporalWindowFrame} from './TemporalWindowPreview';
import { previewCameraFramePose, previewCameraVelocity } from '../../../utils/motion/previewCamera';
import type { SourceCrop } from '../../../utils/sourceCrop';
import { resolveSourceCrop } from '../../../utils/sourceCrop';
import { CutPresentation } from '../../../utils/timeline/cutPresentation';
import { previewSample } from '../../../utils/timeline/previewTimeline';
import { useShallow } from 'zustand/react/shallow';
import { selectVideoInputs } from './hooks/videoInputs';
import React, { useRef, useState, useEffect, useMemo, Suspense } from 'react';
import { useThree, useFrame } from '@react-three/fiber';
import { clear, peek } from 'suspend-react';
import { Html } from '@react-three/drei';
import * as THREE from 'three';
import { convertFileSrc, invoke, Resource } from '@tauri-apps/api/core';
import { useEditorStore } from '../../../stores/editor';
import type { PreparedPicture } from './playback/usePreparedPicture';
import { VideoMaterial, VideoFallback, LinuxNativeVideoOverlay } from './VideoMaterial';
import { BackgroundPlane } from './BackgroundPlane';
import { VideoShadow } from './VideoShadow';
import { isLinuxRuntime, isMacRuntime } from '../../../utils/platform';

import { contentInset, previewGeometry } from '../../../utils/previewGeometry';
import { useCameraTrajectory } from './hooks/useCameraTrajectory';
import {previewCameraPair} from '../../../utils/motion/previewCameraPair';

interface VideoTransform {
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
}

interface VideoViewerProps {
  cursorEffectRef:React.RefObject<CursorEffectImpl|null>;
  cameraMotionRef:React.MutableRefObject<PreviewCameraMotion|null>;
  temporalWindowActive: React.MutableRefObject<boolean>;
  showMouseOverlay: boolean;
  isPlaying: boolean;
  velocityRef: React.MutableRefObject<{ scale: number; x: number; y: number }>;
  videoTransformRef: React.MutableRefObject<VideoTransform>;
}

export const VideoViewer = React.memo(function VideoViewer({
  cursorEffectRef,
  showMouseOverlay,
  cameraMotionRef,
  temporalWindowActive,
  isPlaying,
  velocityRef,
  videoTransformRef
}: VideoViewerProps) {
  const {
    videoFilePath,
    loadMouseEvents,
    visualSettings,
    displayResolution,
    screenResolution,
    recordingArea,
    videoWidth,
    videoHeight,
    captureMode,
    outputWidth, outputHeight,
  } = useEditorStore(useShallow(selectVideoInputs));
  const zoomAnalysis = useEditorStore(state => state.zoomAnalysis);
  const instantWindows = useMemo(() => new InstantZoomWindows(exportZoomBlocks(zoomAnalysis, visualSettings)),
    [zoomAnalysis, visualSettings]);
  const displayViewRef=useRef<SourceCrop>({x:0,y:0,width:1,height:1});
  const cut = useMemo(() => new CutPresentation(isMacRuntime && videoFilePath
    ? fromMs => invoke<number[]>('get_video_picture_boundaries', { filePath: videoFilePath, fromMs })
    : undefined), [videoFilePath]);
  const meshRef = useRef<THREE.Mesh>(null);
  const groupRef = useRef<THREE.Group>(null);
  const { viewport,gl,invalidate } = useThree();
  useEffect(() => { invalidate(2); });
  const preparedPicture = useRef<PreparedPicture | null>(null);
  const nativeMaskRef=useRef<THREE.Texture|null>(null);
  const shadowTextureRef=useRef<THREE.Texture|null>(null);
  const shutterRef=useRef<ReturnType<typeof windowShutter>|null>(null);
  const renderSize=useRef({width:1,height:1,pixelsPerUnit:1});
  const whiteMask=useMemo(()=>{
    const texture=new THREE.DataTexture(new Uint8Array([255,255,255,255]),1,1);
    texture.needsUpdate=true;return texture;
  },[]);
  useEffect(()=>()=>whiteMask.dispose(),[whiteMask]);
  const bufferSize=useMemo(()=>new THREE.Vector2(),[]);

  const [source, setSource] = useState<{path: string; url: string; previewFile?: string; startMs: number; axisReflection: boolean} | null>(null);
  const [videoError, setVideoError] = useState<string | null>(null);
  const [linuxNativeOverlayEnabled, setLinuxNativeOverlayEnabled] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let release: (() => void) | undefined;
    const loadVideo = async () => {
      if (videoFilePath) {
        try {
          const [startMs, axisReflection, preview] = isMacRuntime
            ? await invoke<[number, boolean, [number,string] | null]>('get_video_preview_presentation', { filePath: videoFilePath })
            : [0, false, null] as const;
          const url = convertFileSrc(preview?.[1] ?? videoFilePath);
          if (preview) {
            const resource = new Resource(preview[0]);
            release = () => {
              const texture = peek([url]);
              if (texture instanceof THREE.VideoTexture) {
                texture.dispose();
                texture.image.pause();
                texture.image.removeAttribute('src');
                texture.image.load();
              }
              clear([url]);
              void resource.close().catch(console.error);
            };
          }
          if (cancelled) { release?.(); return; }
          setSource({path: videoFilePath, url, previewFile:preview?.[1], startMs, axisReflection});
          setVideoError(null);

          loadMouseEvents(mouseSidecarPath(videoFilePath));
        } catch (err) {
          if (cancelled) return;
          console.error('VideoViewer: Failed to load source:', err);
          setVideoError(`Failed to load video: ${err}`);
        }
      }
    };
    void loadVideo();
    return () => { cancelled = true; release?.(); };
  }, [videoFilePath, loadMouseEvents]);

  const output = { width: outputWidth, height: outputHeight };
  const originalSource = { width: videoWidth || displayResolution?.width || 1920,
    height: videoHeight || displayResolution?.height || 1080 };
  const crop = visualSettings.sourceCrop
    ? resolveSourceCrop(visualSettings.sourceCrop,originalSource.width,originalSource.height) : undefined;
  const geometry = previewGeometry({
    output,
    source: crop ?? originalSource,
    viewport: { width: viewport.width, height: viewport.height },
    padding: visualSettings.padding,
    desktop: captureMode === 'window' && visualSettings.windowLayoutMode === 'desktop'
      && screenResolution && recordingArea
      ? { screen: screenResolution, window: crop ? {
          width: Math.max(1,Math.round(recordingArea.width*crop.width/originalSource.width)),
          height: Math.max(1,Math.round(recordingArea.height*crop.height/originalSource.height)),
        } : recordingArea } : undefined,
  });
  const { canvasWidth: basePlaneWidth, canvasHeight: basePlaneHeight, planeWidth, planeHeight } = geometry;

  const paddedWidth=output.width-2*contentInset(output.width,output.height,visualSettings.padding);
  const paddedHeight=output.height-2*contentInset(output.width,output.height,visualSettings.padding);
  const outputCornerRadius=visualSettings.cornerRadius>0
    ?Math.max(1,Math.min(paddedWidth,paddedHeight)*visualSettings.cornerRadius/200):0;
  const inputShortSide=Math.min(planeWidth,planeHeight)*output.width/basePlaneWidth;

  const { framesAt, error: motionError } = useCameraTrajectory();

  useEffect(()=>()=>{cameraMotionRef.current=null;},[cameraMotionRef]);
  useFrame(() => {
    const state = useEditorStore.getState();
    const timelineTime = preparedPicture.current?.timelineMs ?? cut.time(state);
    videoTransformRef.current.timelineTime = timelineTime;
    if (!meshRef.current) {
      videoTransformRef.current.sample = previewSample(state, timelineTime);
      window.__TARANTINO_CURRENT_TIME = videoTransformRef.current.sample.sourceTime ?? 0;
      cameraMotionRef.current = null;
      return;
    }
    const frameRate=state.exportSettings.format==='gif'?Math.min(state.exportSettings.frameRate,30):state.exportSettings.frameRate;
    const cameraFrames=framesAt(timelineTime);
    const pair=previewCameraPair(state,timelineTime,cameraFrames,frameRate);
    videoTransformRef.current.sample = pair.sample;
    window.__TARANTINO_CURRENT_TIME = pair.sample.sourceTime ?? 0;
    const continuous=pair.canBlur;
    const cameraBlurScale = instantWindows.cameraBlurScale(timelineTime, pair.fps,
      time => previewSample(state, time).sourceTime);
    const previous = pair.before;
    const pose = previewCameraFramePose(pair.now,
      captureMode==='window',planeWidth,planeHeight);
    const before = previewCameraFramePose(previous,
      captureMode==='window',planeWidth,planeHeight);
    cameraMotionRef.current=motionError||!videoFilePath?null:{now:pose,before,frames:cameraFrames,
      beforeSourceTime:pair.beforeSourceTime,beforeCursorHidden:pair.beforeCursorHidden,
      fps:pair.fps,continuous,cameraBlurScale,
      timelineTime,revision:state.playbackRevision};
    gl.getDrawingBufferSize(bufferSize);
    const renderWidth=Math.max(1,Math.round(bufferSize.x*basePlaneWidth/viewport.width));
    const renderHeight=Math.max(1,Math.round(bufferSize.y*basePlaneHeight/viewport.height));
    const pixelsPerUnit=renderWidth/basePlaneWidth;
    renderSize.current={width:renderWidth,height:renderHeight,pixelsPerUnit};
    shutterRef.current=windowShutter(pose,before,{width:renderWidth,height:renderHeight,
      planeWidth,planeHeight,pixelsPerUnit},{continuous,
      samplesPerSecond:pair.fps,rate:1,
      pan:cameraBlurScale*visualSettings.motionBlurPanIntensity/100,zoom:cameraBlurScale*visualSettings.motionBlurZoomIntensity/100});
    if (visualSettings.clickEffect === 'ripple' && cursorEffectRef.current) {
      const window = captureMode === 'window';
      const halfWidth = planeWidth * (window ? pose.scale : 1) / (2*viewport.width);
      const halfHeight = planeHeight * (window ? pose.scaleY??pose.scale : 1) / (2*viewport.height);
      const x = 0.5 + (window ? pose.offsetX/viewport.width : 0);
      const y = 0.5 + (window ? pose.offsetY/viewport.height : 0);
      const material = meshRef.current.material;
      cursorEffectRef.current.setRippleSurface(x-halfWidth,y-halfHeight,x+halfWidth,y+halfHeight,
        material instanceof THREE.MeshBasicMaterial ? material.alphaMap : null);
    }
    const {offsetX,offsetY}=pose;
    displayViewRef.current=pose.view;
    velocityRef.current=previewCameraVelocity(pose,before,planeWidth,planeHeight,
      pair.fps,cameraBlurScale,continuous);

    if (captureMode === 'window') {
      if (groupRef.current) {
        groupRef.current.scale.set(pose.scale, pose.scaleY??pose.scale, 1);
        groupRef.current.position.set(offsetX, offsetY, 0);
      }
      meshRef.current.scale.set(planeWidth, planeHeight, 1);
      meshRef.current.position.set(0, 0, 0);
    } else {
      if (groupRef.current) {
        groupRef.current.scale.set(1, 1, 1);
        groupRef.current.position.set(0, 0, 0);
      }
      meshRef.current.scale.set(planeWidth,planeHeight,1);
      meshRef.current.position.set(0,0,0);
    }

    videoTransformRef.current.scale = pose.scale;
    videoTransformRef.current.scaleY = pose.scaleY??pose.scale;
    videoTransformRef.current.offsetX = offsetX;
    videoTransformRef.current.offsetY = offsetY;
    videoTransformRef.current.viewportWidth = viewport.width;
    videoTransformRef.current.viewportHeight = viewport.height;
    videoTransformRef.current.planeWidth = planeWidth;
    videoTransformRef.current.planeHeight = planeHeight;
  },-2);

  const sourceMipLimit=(width:number,height:number)=>{
    const shutter=shutterRef.current;
    if(!shutter)return undefined;
    const render=renderSize.current;
    const start=visualSettings.motionBlurEnabled && shutter.active ? shutter.before : shutter.now;
    return shutterMipLevel([width,height],start,shutter.now,[render.width,render.height],
      isPlaying?6:16,isPlaying?16:4);
  };

  const temporalFrame=():TemporalWindowFrame|null=>{
    const shutter=shutterRef.current,material=meshRef.current?.material;
    if(!visualSettings.motionBlurEnabled||!shutter?.active||linuxNativeOverlayEnabled
      ||!(material instanceof THREE.MeshBasicMaterial)||!material.map
      ||(visualSettings.shadowEnabled&&!shadowTextureRef.current))return null;
    const {width,height,pixelsPerUnit}=renderSize.current;
    const inputWidth=planeWidth*pixelsPerUnit,inputHeight=planeHeight*pixelsPerUnit;
    const contentWidth=output.width-2*contentInset(output.width,output.height,visualSettings.padding);
    const contentHeight=output.height-2*contentInset(output.width,output.height,visualSettings.padding);
    const radius=visualSettings.cornerRadius>0?Math.max(1,Math.min(contentWidth,contentHeight)*visualSettings.cornerRadius/200):0;
    const fixedDisplay=captureMode!=='window';
    const view=displayViewRef.current;
    const sourceTransform=fixedDisplay?sourceTextureTransform(material.map.matrix,view):material.map.matrix;
    const sourceScaleX=material.map.repeat.x/(fixedDisplay?view.width:1);
    const sourceScaleY=material.map.repeat.y/(fixedDisplay?view.height:1);
    return {width,height,input:{fixedDisplay,playing:isPlaying,source:material.map,mask:nativeMaskRef.current??whiteMask,
      shadow:shadowTextureRef.current??whiteMask,before:shutter.before,now:shutter.now,
      inputSize:[inputWidth,inputHeight],baseCenter:[width/2,height/2],
      sourceSize:[(material.map.isRenderTargetTexture?(material.map.image as {width:number}).width:originalSource.width)*sourceScaleX,
        (material.map.isRenderTargetTexture?(material.map.image as {height:number}).height:originalSource.height)*sourceScaleY],
      cornerRadius:radius*width/output.width,hasNativeMask:!!nativeMaskRef.current,
      shadowEnabled:visualSettings.shadowEnabled,ripple:cursorEffectRef.current?.hasRipple ? cursorEffectRef.current.shutterRipple : undefined,sourceTransform,
      maskTransform:nativeMaskRef.current?.matrix}};
  };


  if (!videoFilePath) {
    return (
      <group ref={groupRef}>
        <BackgroundPlane width={basePlaneWidth} height={basePlaneHeight} settings={visualSettings} />
        <mesh ref={meshRef} scale={[planeWidth, planeHeight, 1]}>
          <planeGeometry args={[1, 1]} />
          <meshBasicMaterial color="#1a1a1a" toneMapped={false} />
        </mesh>
      </group>
    );
  }

  if (videoError || motionError) {
    return (
      <group ref={groupRef}>
        <BackgroundPlane width={basePlaneWidth} height={basePlaneHeight} settings={visualSettings} />
        <mesh ref={meshRef} scale={[planeWidth, planeHeight, 1]}>
          <planeGeometry args={[1, 1]} />
          <meshBasicMaterial color="#1a1a1a" toneMapped={false} />
        </mesh>
        <Html center>
          <div role="alert" style={{ color: '#ff5555', width: 280, textAlign: 'center' }}>
            {videoError ?? motionError}
          </div>
        </Html>
      </group>
    );
  }

  if (!source || source.path !== videoFilePath) {
    return (
      <group ref={groupRef}>
        <BackgroundPlane width={basePlaneWidth} height={basePlaneHeight} settings={visualSettings} />
        <mesh ref={meshRef} scale={[planeWidth, planeHeight, 1]}>
          <planeGeometry args={[1, 1]} />
          <meshBasicMaterial color="#1a1a1a" toneMapped={false} />
        </mesh>
        {/* Keep loading UI independent of font loading: suspending this
            component prevents its effect from starting the media load. */}
        <Html center>
          <div role="status" style={{ color: '#6272a4', whiteSpace: 'nowrap' }}>
            Loading video...
          </div>
        </Html>
      </group>
    );
  }

  return (
    <>
      <BackgroundPlane width={basePlaneWidth} height={basePlaneHeight} settings={visualSettings} />
      <group ref={groupRef}>
      <VideoShadow textureRef={shadowTextureRef} canvasWidth={basePlaneWidth} canvasHeight={basePlaneHeight}
        inputWidth={planeWidth/basePlaneWidth*output.width}
        inputHeight={planeHeight/basePlaneHeight*output.height}
        outputWidth={output.width} outputHeight={output.height} settings={visualSettings} />
      <mesh ref={meshRef} scale={[planeWidth, planeHeight, 1]}>
        <planeGeometry args={[1, 1]} />
        <Suspense fallback={<VideoFallback />}>
          <VideoMaterial
            cursorEffectRef={cursorEffectRef}
            cut={cut}
            presentationRef={videoTransformRef}
            mipLimit={sourceMipLimit}
            viewRef={displayViewRef}
            videoUrl={source.url}
            originalFile={source.path}
            previewFile={source.previewFile}
            preparedPicture={preparedPicture}
            firstVideoTimeMs={source.startMs}
            axisReflection={source.axisReflection}
            isPlaying={isPlaying}
            cornerRadius={visualSettings.cornerRadius}
            cornerRadiusRatio={outputCornerRadius/inputShortSide}
            temporalMaskRef={nativeMaskRef}
            aspectRatio={planeWidth / planeHeight}
            cleanupWindowCorners={captureMode === 'window'}
            suppressTimeUpdates={linuxNativeOverlayEnabled}
          />
        </Suspense>
        <MaskBoundsEditor viewRef={displayViewRef}/>
        {isLinuxRuntime && (
          <LinuxNativeVideoOverlay
            isPlaying={isPlaying}
            viewRef={displayViewRef}
            onEnabledChange={setLinuxNativeOverlayEnabled}
          />
        )}
      </mesh>
      </group>
      <TemporalWindowPreview original={groupRef} activeRef={temporalWindowActive}
        canvasWidth={basePlaneWidth} canvasHeight={basePlaneHeight} getFrame={temporalFrame}
        onRippleRendered={()=>cursorEffectRef.current?.markFootageRipple()}/>
    </>
  );
});
