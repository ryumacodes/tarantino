import { useEffect, useState } from 'react';
import { useThree } from '@react-three/fiber';
import { invoke } from '@tauri-apps/api/core';
import { LinearFilter, SRGBColorSpace, Texture, TextureLoader } from 'three';
import { isMacRuntime } from '../../../../utils/platform';
import { useEditorStore } from '../../../../stores/editor';
import { previewSample } from '../../../../utils/timeline/previewTimeline';
import { observePausedFrameRecovery } from '../pausedFrameRecovery';
import type { CutPresentation } from '../../../../utils/timeline/cutPresentation';

export function usePausedFrameRecovery(video: HTMLVideoElement, cut: CutPresentation, originalFile?: string, previewFile?: string) {
  const [recovered, setRecovered] = useState<Texture | null>(null);
  const invalidate = useThree(state => state.invalidate);
  useEffect(() => {
    if (!isMacRuntime || !video.requestVideoFrameCallback) return;
    let current: Texture | null = null;
    const clear = () => {
      if (!current) return;
      current.dispose(); current = null;
      setRecovered(null); invalidate(2);
    };
    const recovery = observePausedFrameRecovery(video, {
      pictureMismatch(decodedMs) {
        const state = useEditorStore.getState();
        const target = previewSample(state, state.currentTime).sourceTime;
        return target !== null && !cut.containsParkedTime(decodedMs, target);
      },
      async request() {
        const state = useEditorStore.getState();
        const sample = previewSample(state, state.currentTime);
        const path = sample.sourceFilePath ?? state.videoFilePath;
        if (!path || sample.sourceTime === null) throw new Error('No source frame at playhead');
        const image = await invoke<ArrayBuffer>('extract_paused_video_frame', {
          videoPath: path === originalFile ? previewFile ?? path : path, sourceTimeMs: sample.sourceTime, width: Math.min(video.videoWidth, 8192),
        });
        const url = URL.createObjectURL(new Blob([image], { type: 'image/png' }));
        let texture: Texture;
        try { texture = await new TextureLoader().loadAsync(url); }
        finally { URL.revokeObjectURL(url); }
        texture.colorSpace = SRGBColorSpace;
        texture.minFilter = LinearFilter;
        texture.magFilter = LinearFilter;
        texture.generateMipmaps = false;
        return texture;
      },
      publish(texture) { clear(); current = texture; setRecovered(texture); invalidate(2); },
      clear,
      dispose(texture) { texture.dispose(); },
      error(error) { console.warn('Paused frame recovery failed:', error); },
    });
    const unsubscribe = useEditorStore.subscribe((state, previous) => {
      if (state.playbackRevision === previous.playbackRevision && state.videoFilePath === previous.videoFilePath &&
          state.clips === previous.clips && state.tracks === previous.tracks) return;
      // Seeking to the already parked frame may produce no media events.
      // Keep its native recovery until a new decoded picture or an actual source change.
      const before = previewSample(previous, previous.currentTime);
      const after = previewSample(state, state.currentTime);
      if (after.sourceTime !== before.sourceTime ||
          (after.sourceFilePath ?? state.videoFilePath) !== (before.sourceFilePath ?? previous.videoFilePath)) {
        recovery.cancel();
      }
    });
    return () => { unsubscribe(); recovery.stop(); };
  }, [video, invalidate, cut, originalFile, previewFile]);
  return recovered;
}
