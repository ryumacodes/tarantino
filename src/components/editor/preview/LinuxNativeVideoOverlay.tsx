import { createMediaSynchronizer } from '../../../utils/timeline/syncMedia';
import React, { useEffect, useRef, useState } from 'react';
import { useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { useEditorStore } from '../../../stores/editor';
import { previewSample } from '../../../utils/timeline/previewTimeline';
import type { SourceCrop } from '../../../utils/sourceCrop';
import { useSourceCropTexture } from './hooks/useSourceCropTexture';
import { useMaskPreview } from './hooks/useMaskPreview';

export const LINUX_NATIVE_VIDEO_READY_EVENT = 'tarantino-linux-native-video-ready';
const LINUX_PREVIEW_FPS = 30;
const LINUX_PREVIEW_BATCH_SIZE = 60;

interface LinuxNativeVideoOverlayProps {
  viewRef?: React.MutableRefObject<SourceCrop>;
  isPlaying: boolean;
  onEnabledChange: (enabled: boolean) => void;
}

export const LinuxNativeVideoOverlay: React.FC<LinuxNativeVideoOverlayProps> = ({
  isPlaying,
  onEnabledChange,
  viewRef,
}) => {
  const invalidate = useThree(state => state.invalidate);
  const {
    currentTime,
    duration,
    videoFilePath,
    setCurrentTime,
    setIsPlaying,
  } = useEditorStore();
  const [enabled, setEnabled] = useState(false);
  const [canvasTexture, setCanvasTexture] = useState<THREE.CanvasTexture | null>(null);
  useSourceCropTexture(canvasTexture,viewRef);
  const maskedMaterial=useMaskPreview(canvasTexture,viewRef);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const requestFrameRef = useRef<((timeMs: number) => void) | null>(null);

  useEffect(() => {
    onEnabledChange(enabled);
    return () => onEnabledChange(false);
  }, [enabled, onEnabledChange]);

  useEffect(() => {
    let cancelled = false;
    let nativeReady = false;
    let vmFallbackRequired = false;
    let watchdog: number | undefined;

    const handleNativeReady = () => {
      nativeReady = true;
      if (!vmFallbackRequired) setEnabled(false);
    };
    const armFallback = () => {
      watchdog = window.setTimeout(() => {
        if (!cancelled && !nativeReady) setEnabled(true);
      }, 2000);
    };
    window.addEventListener(LINUX_NATIVE_VIDEO_READY_EVENT, handleNativeReady);

    void invoke<boolean>('linux_native_preview_required')
      .then((required) => {
        if (cancelled) return;
        vmFallbackRequired = required;
        if (required) {
          setEnabled(true);
          return;
        }
        armFallback();
      })
      .catch(armFallback);
    return () => {
      cancelled = true;
      if (watchdog !== undefined) window.clearTimeout(watchdog);
      window.removeEventListener(LINUX_NATIVE_VIDEO_READY_EVENT, handleNativeReady);
    };
  }, []);

  useEffect(() => {
    if (!enabled || !videoFilePath) return;

    let cancelled = false;
    let animationFrameId = 0;
    let inFlight = false;
    let queuedBucket: number | null = null;
    let lastRequestedBucket = -1;
    let drawRequest = 0;
    const frameCache = new Map<number, string>();
    const canvas = document.createElement('canvas');
    canvas.width = 2;
    canvas.height = 2;
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) return;

    // Allocate the texture after decoding; GPU texture storage cannot grow.
    let texture: THREE.CanvasTexture | null = null;

    const video = document.createElement('video');
    video.src = convertFileSrc(videoFilePath);
    video.muted = true;
    video.preload = 'metadata';
    video.playsInline = true;
    videoRef.current = video;

    const drawFrame = (dataUrl: string) => {
      const request = ++drawRequest;
      const image = new Image();
      image.onload = () => {
        if (cancelled || request !== drawRequest) return;
        const width = Math.max(2, image.naturalWidth);
        const height = Math.max(2, image.naturalHeight);
        const resized = canvas.width !== width || canvas.height !== height;
        if (resized) {
          canvas.width = width;
          canvas.height = height;
        }
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        if (!texture || resized) {
          texture?.dispose();
          texture = new THREE.CanvasTexture(canvas);
          texture.colorSpace = THREE.SRGBColorSpace;
          texture.minFilter = THREE.LinearFilter;
          texture.magFilter = THREE.LinearFilter;
          setCanvasTexture(texture);
        }
        texture.needsUpdate = true;
        invalidate(2);
      };
      image.src = dataUrl;
    };

    const requestBucket = async (bucket: number, prefetchOnly = false) => {
      if (cancelled || (!prefetchOnly && bucket === lastRequestedBucket)) return;
      const cached = frameCache.get(bucket);
      if (cached) {
        if (!prefetchOnly) {
          lastRequestedBucket = bucket;
          drawFrame(cached);
          // Prefetch the next batch to avoid pauses at cache boundaries.
          const nextBatch = (Math.floor(bucket / LINUX_PREVIEW_BATCH_SIZE) + 1) * LINUX_PREVIEW_BATCH_SIZE;
          if (useEditorStore.getState().isPlaying && !inFlight
              && nextBatch < Math.ceil(duration * LINUX_PREVIEW_FPS / 1000)
              && !frameCache.has(nextBatch)) {
            void requestBucket(nextBatch, true);
          }
        }
        return;
      }
      if (inFlight) {
        if (!prefetchOnly) queuedBucket = bucket;
        return;
      }
      if (!prefetchOnly) lastRequestedBucket = bucket;
      inFlight = true;
      try {
        const batchStart = Math.floor(bucket / LINUX_PREVIEW_BATCH_SIZE) * LINUX_PREVIEW_BATCH_SIZE;
        const dataUrls = await invoke<string[]>('extract_video_preview_frames', {
          videoPath: videoFilePath,
          startBucket: batchStart,
          frameCount: LINUX_PREVIEW_BATCH_SIZE,
          previewWidth: 1280,
        });
        if (!cancelled) {
          dataUrls.forEach((dataUrl, index) => frameCache.set(batchStart + index, dataUrl));
          while (frameCache.size > 120) {
            const [oldestBucket] = frameCache.keys();
            frameCache.delete(oldestBucket);
          }
          const requestedFrame = frameCache.get(bucket);
          if (requestedFrame && !prefetchOnly) drawFrame(requestedFrame);
        }
      } catch (error) {
        console.error('Linux native preview frame failed:', error);
      } finally {
        inFlight = false;
        if (queuedBucket !== null) {
          const nextBucket = queuedBucket;
          queuedBucket = null;
          void requestBucket(nextBucket);
        }
      }
    };

    requestFrameRef.current = (timeMs) => {
      const lastBucket = Math.max(0, Math.ceil(duration * LINUX_PREVIEW_FPS / 1000) - 1);
      void requestBucket(Math.min(lastBucket, Math.max(0, Math.round(timeMs * LINUX_PREVIEW_FPS / 1000))));
    };
    requestFrameRef.current(previewSample(useEditorStore.getState(), currentTime).sourceTime ?? 0);

    const syncMedia = createMediaSynchronizer(video, error => console.error('Linux preview failed:', error));
    const playbackLoop = () => {
      if (cancelled) return;
      const state = useEditorStore.getState();
      const sample = previewSample(state, state.currentTime);
      syncMedia(sample, state.isPlaying);
      if (sample.sourceTime !== null) requestFrameRef.current?.(sample.sourceTime);
      animationFrameId = requestAnimationFrame(playbackLoop);
    };
    playbackLoop();

    return () => {
      cancelled = true;
      cancelAnimationFrame(animationFrameId);
      video.pause();
      video.removeAttribute('src');
      video.load();
      videoRef.current = null;
      requestFrameRef.current = null;
      texture?.dispose();
      setCanvasTexture(null);
    };
  }, [enabled, videoFilePath, duration, setCurrentTime, setIsPlaying, invalidate]);

  const gap = useEditorStore(state => previewSample(state, state.currentTime).sourceTime === null);
  if (!enabled || !canvasTexture || gap) return null;
  return (
    <mesh position={[0, 0, 0.001]}>
      <planeGeometry args={[1, 1]} />
      <meshBasicMaterial ref={maskedMaterial} map={canvasTexture} toneMapped={false} side={THREE.DoubleSide} />
    </mesh>
  );
};
