import { LINUX_NATIVE_VIDEO_READY_EVENT } from './LinuxNativeVideoOverlay';
export { LinuxNativeVideoOverlay } from './LinuxNativeVideoOverlay';
import { usePreparedPicture, type PreparedPictureRef } from './playback/usePreparedPicture';
import { previewPlaybackStart } from '../../../utils/timeline/playbackStart';
import { createEditedAudioPreview } from '../../../utils/audio/editedAudioPreview';
import { useFrame, useThree } from '@react-three/fiber';
import { observeDecodedFrame } from './previewRedrawEvents';
import { startPreviewMediaSync } from './previewMediaLoop';
import { useShallow } from 'zustand/react/shallow';
import { selectVideoMaterialInputs } from './hooks/videoInputs';
import {useMaskPreview} from './hooks/useMaskPreview';
import { subscribePreviewMute } from '../../../stores/previewAudio';
import type { SourceCrop } from '../../../utils/sourceCrop';
import { useSourceCropTexture } from './hooks/useSourceCropTexture';
import { usePausedFrameRecovery } from './hooks/usePausedFrameRecovery';
import { resolveSourceCrop } from '../../../utils/sourceCrop';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useVideoTexture } from '@react-three/drei';
import * as THREE from 'three';
import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { useEditorStore } from '../../../stores/editor';
import { previewSample } from '../../../utils/timeline/previewTimeline';
import { createMediaSynchronizer } from '../../../utils/timeline/syncMedia';
import { createPreviewAudio, type PreviewAudioTrack } from '../../../utils/audio/previewAudio';
import { isMacRuntime, isLinuxRuntime } from '../../../utils/platform';

import type { CutPresentation } from '../../../utils/timeline/cutPresentation';

import type { CursorEffectImpl } from './CursorEffect';

interface VideoMaterialProps {
  cursorEffectRef?: React.MutableRefObject<CursorEffectImpl|null>;
  cut: CutPresentation;
  preparedPicture: PreparedPictureRef;
  presentationRef: React.RefObject<{ sample?: ReturnType<typeof previewSample> }>;
  mipLimit?: (width:number,height:number)=>number|undefined;
  viewRef?: React.MutableRefObject<SourceCrop>;
  videoUrl: string;
  originalFile: string;
  previewFile?: string;
  firstVideoTimeMs: number;
  axisReflection: boolean;
  isPlaying: boolean;
  cornerRadius?: number;
  cornerRadiusRatio?: number;
  temporalMaskRef?: React.MutableRefObject<THREE.Texture|null>;
  aspectRatio?: number;
  cleanupWindowCorners?: boolean;
  suppressTimeUpdates?: boolean;
}

// Compatibility fallback for recordings made before native window silhouette
// sidecars were introduced.
const MACOS_WINDOW_CORNER_RADIUS_RATIO = 0.022;
const nativeVideoFrameHasPixels = (video: HTMLVideoElement): boolean => {
  if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || video.videoWidth === 0) return false;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 32;
    canvas.height = 18;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return false;
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    for (let index = 0; index < pixels.length; index += 4) {
      if (pixels[index] > 2 || pixels[index + 1] > 2 || pixels[index + 2] > 2) return true;
    }
  } catch {
    return false;
  }
  return false;
};

function playheadSourceSeconds(firstVideoTimeMs: number) {
  const state = useEditorStore.getState();
  const sourceTime = previewSample(state, state.currentTime).sourceTime ?? 0;
  return Math.max(firstVideoTimeMs, sourceTime) / 1000;
}

export const VideoMaterial: React.FC<VideoMaterialProps> = ({
  cut,
  preparedPicture,
  presentationRef,
  cursorEffectRef,
  videoUrl,
  originalFile,
  previewFile,
  firstVideoTimeMs,
  axisReflection,
  isPlaying,
  cornerRadius = 0,
  cornerRadiusRatio,
  temporalMaskRef,
  aspectRatio = 16/9,
  cleanupWindowCorners = false,
  mipLimit,
  suppressTimeUpdates = false,
  viewRef,
}) => {
  const invalidate = useThree(state => state.invalidate);
  // Set the media element's initial position before metadata arrives. Otherwise
  // WebKit can upload source frame zero while the edited seek is pending.
  const initialPosition = useMemo(() => isMacRuntime
    ? { currentTime: playheadSourceSeconds(firstVideoTimeMs) }
    : {}, [videoUrl, firstVideoTimeMs]);
  const texture = useVideoTexture(videoUrl, {
    ...initialPosition,
    unsuspend: 'loadedmetadata',
    muted: true,
    loop: false,
    playsInline: true,
    crossOrigin: 'anonymous',
    preload: 'auto',
    start: false,
  });

  const rippleEnabled = useEditorStore(state => state.visualSettings.clickEffect === 'ripple');
  const recoveredFrame = usePausedFrameRecovery(texture.image as HTMLVideoElement, cut, originalFile, previewFile);
  const { setCurrentTime, setDuration, duration, videoFilePath, hasMicrophone, hasSystemAudio, audioSettings } =
    useEditorStore(useShallow(selectVideoMaterialInputs));
  const clips = useEditorStore(state => state.clips);
  const [audioFallback, setAudioFallback] = useState<string | null>(null);
  const pagedAudioEnabled = isMacRuntime && !!videoFilePath && videoFilePath !== audioFallback && (hasMicrophone || hasSystemAudio);
  const editedAudio = useRef<ReturnType<typeof createEditedAudioPreview> | null>(null);
  useEffect(() => {
    if (!pagedAudioEnabled || !videoFilePath) return;
    const fallback = (error: unknown) => {
      console.error('Could not prepare edited preview audio:', error);
      setAudioFallback(videoFilePath);
    };
    try {
      const playback = createEditedAudioPreview(videoFilePath, hasMicrophone, hasSystemAudio, fallback);
      editedAudio.current = playback;
      return () => { playback.dispose(); editedAudio.current = null; };
    } catch (error) { fallback(error); }
  }, [pagedAudioEnabled, videoFilePath, hasMicrophone, hasSystemAudio]);
  useFrame(() => editedAudio.current?.present(preparedPicture.current?.timelineMs), -99);
  const directMic = useMemo(() => !pagedAudioEnabled && isMacRuntime && hasMicrophone && !audioSettings.noiseGate
    && audioSettings.micGain <= 0 && clips.every(clip => (clip.micVolume ?? 1) <= 1),
    [pagedAudioEnabled, hasMicrophone, audioSettings.noiseGate, audioSettings.micGain, clips]);
  const directSystem = useMemo(() => !pagedAudioEnabled && isMacRuntime && hasSystemAudio && audioSettings.systemGain <= 0
    && clips.every(clip => (clip.systemVolume ?? 1) <= 1), [pagedAudioEnabled, hasSystemAudio, audioSettings.systemGain, clips]);
  const sourceTexture = recoveredFrame ?? texture;
  const gap = usePreparedPicture(preparedPicture,firstVideoTimeMs,cut,previewFile);
  const cropRect = useSourceCropTexture(sourceTexture,viewRef,preparedPicture);
  const maskedMaterial=useMaskPreview(sourceTexture,viewRef,mipLimit,cursorEffectRef,presentationRef,
    axisReflection && sourceTexture === texture, preparedPicture, gap);
  const audioRefs = useRef<HTMLAudioElement[]>([]);
  const audioGraph = useRef<ReturnType<typeof createPreviewAudio> | null>(null);
  const [alphaMask, setAlphaMask] = useState<THREE.Texture | null>(null);
  const [warmedTexture, setWarmedTexture] = useState<THREE.VideoTexture | null>(null);
  const videoWarmedUp = warmedTexture === texture;

  useEffect(() => {
    let cancelled = false;
    let currentMask: THREE.CanvasTexture | null = null;
    let temporalMask: THREE.CanvasTexture | null = null;
    if(temporalMaskRef)temporalMaskRef.current=null;
    const maxSize = 512;
    const publishMask = (
      width: number,
      height: number,
      drawSilhouette?: (ctx: CanvasRenderingContext2D) => void,
      fallbackRadius = 0
    ) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx || cancelled) return;

      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, width, height);
      if (drawSilhouette) {
        drawSilhouette(ctx);
      } else {
        const radiusRatio = Math.max(cornerRadiusRatio ?? cornerRadius / 100, fallbackRadius);
        const radius = Math.min(width, height) * radiusRatio;
        ctx.fillStyle = '#fff';
        ctx.beginPath();
        ctx.roundRect(0, 0, width, height, radius);
        ctx.fill();
      }

      if(drawSilhouette && temporalMaskRef) {
        const raw=document.createElement('canvas');raw.width=width;raw.height=height;
        const rawContext=raw.getContext('2d');
        if(rawContext) {
          rawContext.drawImage(canvas,0,0);
          temporalMask=new THREE.CanvasTexture(raw);temporalMask.colorSpace=THREE.NoColorSpace;
          temporalMaskRef.current=temporalMask;
        }
      }
      if (drawSilhouette && cornerRadius > 0) {
        const radius = Math.min(width, height) * (cornerRadiusRatio ?? cornerRadius / 100);
        ctx.globalCompositeOperation = 'destination-in';
        ctx.fillStyle = '#fff';
        ctx.beginPath();
        ctx.roundRect(0, 0, width, height, radius);
        ctx.fill();
      }

      currentMask = new THREE.CanvasTexture(canvas);
      currentMask.colorSpace = THREE.NoColorSpace;
      currentMask.needsUpdate = true;
      setAlphaMask(currentMask);
    };

    const fallback = () => {
      if (!cleanupWindowCorners && cornerRadius <= 0) {
        setAlphaMask(null);
        return;
      }
      const width = aspectRatio >= 1
        ? maxSize
        : Math.max(2, Math.round(maxSize * aspectRatio));
      const height = aspectRatio >= 1
        ? Math.max(2, Math.round(maxSize / aspectRatio))
        : maxSize;
      publishMask(
        width,
        height,
        undefined,
        cleanupWindowCorners ? MACOS_WINDOW_CORNER_RADIUS_RATIO : 0
      );
    };

    if (!cleanupWindowCorners || !videoFilePath) {
      fallback();
    } else {
      const maskPath = `${videoFilePath.replace(/\.[^/.]+$/, '')}.window-mask.png`;
      const image = new Image();
      image.crossOrigin = 'anonymous';
      image.onload = () => {
        const maskCrop = cropRect ? resolveSourceCrop(cropRect,image.naturalWidth,image.naturalHeight)
          : {x:0,y:0,width:image.naturalWidth,height:image.naturalHeight};
        const nativeMaskScale = Math.min(
          1,
          1024 / maskCrop.width,
          1024 / maskCrop.height
        );
        const width = Math.max(2, Math.round(maskCrop.width * nativeMaskScale));
        const height = Math.max(2, Math.round(maskCrop.height * nativeMaskScale));
        publishMask(
          width,
          height,
          (ctx) => ctx.drawImage(image, maskCrop.x, maskCrop.y, maskCrop.width, maskCrop.height, 0, 0, width, height)
        );
      };
      image.onerror = fallback;
      image.src = convertFileSrc(maskPath);
    }

    return () => {
      cancelled = true;
      currentMask?.dispose();temporalMask?.dispose();
      if(temporalMaskRef)temporalMaskRef.current=null;
    };
  }, [cornerRadius, cornerRadiusRatio, temporalMaskRef, aspectRatio, cleanupWindowCorners, videoFilePath, cropRect]);

  const videoElement = texture.image as HTMLVideoElement;
  useEffect(() => {
    // Older projects can store encoded dimensions for a quarter-turned recording.
    const state = useEditorStore.getState();
    const { videoWidth: width, videoHeight: height } = videoElement;
    if (width > 0 && height > 0 && width !== height && state.videoWidth === height &&
        state.videoHeight === width && state.videoFilePath === originalFile) {
      useEditorStore.setState({ videoWidth: width, videoHeight: height });
    }
  }, [videoElement, originalFile]);
  useEffect(() => {
    // A paused seek can finish after the previous texture upload. Refresh from
    // the decoded frame, including the initial seek back to the first frame.
    const stop = observeDecodedFrame(videoElement, () => {
      texture.needsUpdate = true;
      invalidate(2);
    }, isMacRuntime ? cut.picture : undefined);
    return () => { stop(); cut.reset(); };
  }, [texture, videoElement, invalidate, cut]);

  useEffect(() => {
    if (!isLinuxRuntime || !videoElement) return;

    let announced = false;
    const announceUsableNativeFrame = () => {
      if (announced || !nativeVideoFrameHasPixels(videoElement)) return;
      announced = true;
      window.dispatchEvent(new Event(LINUX_NATIVE_VIDEO_READY_EVENT));
    };

    videoElement.addEventListener('loadeddata', announceUsableNativeFrame);
    videoElement.addEventListener('seeked', announceUsableNativeFrame);
    videoElement.addEventListener('timeupdate', announceUsableNativeFrame);
    announceUsableNativeFrame();

    return () => {
      videoElement.removeEventListener('loadeddata', announceUsableNativeFrame);
      videoElement.removeEventListener('seeked', announceUsableNativeFrame);
      videoElement.removeEventListener('timeupdate', announceUsableNativeFrame);
    };
  }, [videoElement]);

  useEffect(() => {
    if (!videoElement) return;

    let cancelled = false;
    let frameCallbackId: number | null = null;

    const waitForVideoFrame = () => new Promise<void>((resolve) => {
      if (typeof videoElement.requestVideoFrameCallback === 'function') {
        frameCallbackId = videoElement.requestVideoFrameCallback(() => resolve());
      } else {
        window.setTimeout(resolve, 0);
      }
    });

    const playheadSourceTime = () => Math.min(playheadSourceSeconds(firstVideoTimeMs), videoElement.duration || 0);

    const warmUpVideoTexture = async () => {
      setWarmedTexture(null);
      try {
        // Start decoding at the edited playhead when opening a trimmed recording.
        const initialTime = playheadSourceTime();
        if (isMacRuntime && Number.isFinite(initialTime) && videoElement.currentTime !== initialTime) {
          videoElement.currentTime = initialTime;
        }
        // Playing an already decoded, parked frame can make WebKit resume ahead of the playhead.
        if (!isMacRuntime || videoElement.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || videoElement.seeking) {
          const firstFrame = waitForVideoFrame();
          await videoElement.play();
          await firstFrame;
        }
      } catch (error) {
        console.warn('Video texture warm-up failed:', error);
      }

      if (cancelled) return;

      const targetTime = playheadSourceTime();
      // Park before seeking so a warm-up picture cannot advance past the seek.
      if (!useEditorStore.getState().isPlaying) videoElement.pause();
      if (Number.isFinite(targetTime) && videoElement.currentTime !== targetTime) {
        videoElement.currentTime = targetTime;
      }
      texture.needsUpdate = true;

      setWarmedTexture(texture);
    };

    void warmUpVideoTexture();

    return () => {
      cancelled = true;
      if (frameCallbackId !== null && typeof videoElement.cancelVideoFrameCallback === 'function') {
        videoElement.cancelVideoFrameCallback(frameCallbackId);
      }
    };
  }, [texture, videoElement, firstVideoTimeMs]);

  useEffect(() => {
    if (videoElement) {
      window.__TARANTINO_VIDEO_ELEMENT = videoElement;

      window.__TARANTINO_SEEK_VIDEO = (timeMs: number) => {
        if (videoElement) {
          useEditorStore.getState().setCurrentTime(timeMs);
        }
      };

      window.__TARANTINO_SET_PLAYING = (playing: boolean) => {
        useEditorStore.getState().setIsPlaying(playing);
      };

      const handleLoadedMetadata = () => {
        const actualDuration = videoElement.duration * 1000;
        if (Math.abs(actualDuration - duration) > 1000) {
          setDuration(actualDuration);
        }
      };

      videoElement.addEventListener('loadedmetadata', handleLoadedMetadata);

      if (videoElement.readyState >= 1) {
        handleLoadedMetadata();
      }

      return () => {
        videoElement.removeEventListener('loadedmetadata', handleLoadedMetadata);
      };
    }
  }, [videoElement, duration, setDuration, setCurrentTime, suppressTimeUpdates]);

  useEffect(() => {
    audioRefs.current.forEach((audio) => {
      audio.pause();
      audio.src = '';
    });

    if (!videoFilePath || pagedAudioEnabled) {
      audioRefs.current = [];
      return;
    }

    const basePath = videoFilePath.replace(/\.[^/.]+$/, '');
    const paths: string[] = [];
    if (hasMicrophone) paths.push(`${basePath}.mic.wav`);
    if (hasSystemAudio) paths.push(`${basePath}.system.wav`);

    audioRefs.current = paths.map((path) => {
      const audio = new Audio(convertFileSrc(path));
      audio.preload = 'auto';
      audio.crossOrigin = 'anonymous';
      return audio;
    });

    let unsubscribeMute = () => {};
    if (audioRefs.current.length) {
      const tracks: PreviewAudioTrack[] = audioRefs.current.map((element, index) => ({
        element, kind: hasMicrophone && index === 0 ? 'microphone' : 'system',
        direct: hasMicrophone && index === 0 ? directMic : directSystem,
      }));
      try {
        const graph = createPreviewAudio(tracks, useEditorStore.getState().audioSettings);
        audioGraph.current = graph;
        unsubscribeMute = subscribePreviewMute(muted => graph.setMuted(muted));
      }
      catch (error) {
        audioRefs.current.forEach(audio => { audio.muted = true; });
        console.error('Could not initialize audio preview processing:', error);
      }
    }
    return () => {
      unsubscribeMute();
      audioGraph.current?.dispose();
      audioGraph.current = null;
      audioRefs.current.forEach((audio) => {
        audio.pause();
        audio.src = '';
      });
      audioRefs.current = [];
    };
  }, [videoFilePath, hasMicrophone, hasSystemAudio, directMic, directSystem, pagedAudioEnabled]);

  useEffect(() => {
    audioGraph.current?.update(audioSettings);
  }, [audioSettings, hasMicrophone, hasSystemAudio, videoFilePath]);

  useEffect(() => {
    const updatePlayback = () => {
      void audioGraph.current?.setPlaying(useEditorStore.getState().isPlaying)
        .catch(error => console.error('Could not resume audio processing:', error));
    };
    updatePlayback();
    // Resume in the user's gesture as well as on state changes for autoplay policies.
    document.addEventListener('pointerdown', updatePlayback);
    document.addEventListener('keydown', updatePlayback);
    return () => {
      document.removeEventListener('pointerdown', updatePlayback);
      document.removeEventListener('keydown', updatePlayback);
    };
  }, [isPlaying, hasMicrophone, hasSystemAudio, videoFilePath, directMic, directSystem, pagedAudioEnabled]);

  useEffect(() => {
    if (!videoElement || !videoWarmedUp) return;
    const syncVideo = createMediaSynchronizer(videoElement, error => {
      previewPlaybackStart.failed(videoElement);
      console.error('Preview playback failed:', error);
    });
    const audioSync = new Map<HTMLAudioElement, ReturnType<typeof createMediaSynchronizer>>();
    const sync = () => {
      const state = useEditorStore.getState();
      const mapped = previewSample(state, state.currentTime);
      // A WebKit seek into an empty edit can retain the last displayed frame.
      // Prepare the first real sample while the material is still black.
      const opening = mapped.sourceTime !== null && mapped.sourceTime < firstVideoTimeMs;
      syncVideo(opening ? { ...mapped, sourceTime: firstVideoTimeMs } : mapped,
        state.isPlaying && !opening && !previewPlaybackStart.parking(state.playbackRevision), false, state.playbackRevision);
      audioGraph.current?.setClipVolumes(mapped.micVolume, mapped.systemVolume);
      for (const audio of audioRefs.current) {
        let controller = audioSync.get(audio);
        if (!controller) {
          controller = createMediaSynchronizer(audio, error => console.error('Audio preview failed:', error));
          audioSync.set(audio, controller);
        }
        controller(mapped, state.isPlaying && !previewPlaybackStart.waiting(state.playbackRevision), true, state.playbackRevision);
      }
    };
    const unregister = isMacRuntime && videoFilePath
      ? previewPlaybackStart.register(videoElement, videoFilePath, firstVideoTimeMs, { audio: audioRefs.current, sync })
      : undefined;
    const stop = startPreviewMediaSync(sync, [videoElement, ...audioRefs.current]);
    return () => { unregister?.(); stop(); videoElement.pause(); audioRefs.current.forEach(audio => audio.pause()); };
  }, [videoElement, videoWarmedUp, suppressTimeUpdates, videoFilePath, hasMicrophone, hasSystemAudio, firstVideoTimeMs, directMic, directSystem, pagedAudioEnabled]);

  if (alphaMask) {
    return (
      <meshBasicMaterial
        ref={maskedMaterial}
        map={sourceTexture}
        alphaMap={alphaMask}
        transparent
        alphaTest={0.01}
        toneMapped={false}
        side={THREE.DoubleSide}
      />
    );
  }
  return <meshBasicMaterial ref={maskedMaterial} map={sourceTexture} transparent={rippleEnabled} toneMapped={false} side={THREE.DoubleSide} />;
};

export const VideoFallback: React.FC = () => (
  <meshBasicMaterial color="#1a1a1a" toneMapped={false} />
);
