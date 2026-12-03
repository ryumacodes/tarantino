import { useEffect, useMemo, useRef } from 'react';
import type { MutableRefObject } from 'react';
import { useFrame } from '@react-three/fiber';
import { SRGBColorSpace, VideoFrameTexture } from 'three';
import { useEditorStore } from '../../../../stores/editor';
import { isMacRuntime } from '../../../../utils/platform';
import { visibleSegmentAt } from '../../../../utils/timeline/previewTimeline';
import type { CutPresentation } from '../../../../utils/timeline/cutPresentation';
import { PictureHandoff } from './pictureHandoff';
import { PictureClock } from './pictureClock';
import { PicturePages, type PicturePage } from './picturePages';
import { videoGapAt } from '../hooks/videoInputs';
import { PictureReader } from './pictureReader';

export type PreparedPicture = { texture: VideoFrameTexture; timelineMs: number };
export type PreparedPictureRef = MutableRefObject<PreparedPicture | null>;

/** Publish the decoded picture and its camera time together before the scene samples motion. */
export function usePreparedPicture(output: PreparedPictureRef, firstVideoTimeMs: number, cut: CutPresentation, previewFile?: string) {
  const gap = useRef(false);
  const file = useEditorStore(s => s.videoFilePath);
  const clips = useEditorStore(s => s.clips);
  const tracks = useEditorStore(s => s.tracks);
  const duration = useEditorStore(s => s.duration);
  const fps = useEditorStore(s => s.exportSettings.format === 'gif'
    ? Math.min(30,s.exportSettings.frameRate) : s.exportSettings.frameRate);
  const playback = useMemo(() => {
    if (!file || !isMacRuntime || typeof VideoDecoder === 'undefined') return;
    const texture = new VideoFrameTexture();
    texture.colorSpace = SRGBColorSpace;
    return {
      handoff:new PictureHandoff(), clock:new PictureClock(fps), pages:new PicturePages({clips,tracks,duration},file,fps,previewFile),
      readers:new Map<PicturePage,PictureReader>(), picture:{texture,timelineMs:0},
      revision:-1, lastTick:-1,
    };
  },[file,clips,tracks,duration,fps,previewFile]);
  useEffect(() => () => {
    if (!playback) return;
    if (output.current === playback.picture) output.current = null;
    for (const reader of playback.readers.values()) reader.close();
    playback.readers.clear();
    playback.handoff.clear();
    playback.picture.texture.dispose();
  },[playback,output]);

  useFrame(() => {
    output.current = null;
    const state = useEditorStore.getState();
    if (!playback || !state.isPlaying) gap.current = videoGapAt(state,state.currentTime,firstVideoTimeMs);
    if (!playback) return;
    const {readers,pages,clock,picture} = playback;
    const tick = clock.sample(state.currentTime,state.playbackRevision);
    if (playback.revision !== state.playbackRevision || tick < playback.lastTick || !state.isPlaying) {
      for (const reader of readers.values()) reader.close();
      readers.clear();
      pages.clear();
      // Release the reference to the decoded surface on pause and seek.
      playback.handoff.clear();
      picture.texture.image = {};
    }
    playback.revision = state.playbackRevision;
    playback.lastTick = tick;
    if (!state.isPlaying) return;
    const active = pages.at(tick).slice(0,2);
    for (const [page,reader] of readers) {
      if (active.includes(page)) continue;
      reader.close();
      readers.delete(page);
    }
    let emptyEdit = false;
    let prepared: VideoFrame | undefined;
    for (const page of active) {
      const reader = readers.get(page) ?? PictureReader.start(page);
      if (!reader) continue;
      readers.set(page,reader);
      const frame = reader.advance(tick);
      if (frame) prepared = frame;
      if (reader.isEmptyAt(tick)) emptyEdit = true;
    }
    const time = tick*1000/fps;
    gap.current = emptyEdit || videoGapAt(state,time,firstVideoTimeMs);
    if (gap.current) {
      playback.handoff.clear();
      return;
    }
    const segment = visibleSegmentAt(state,time);
    const frame = playback.handoff.select(prepared,segment,cut.decodedSourceMs);
    if (!frame) return;
    if (picture.texture.image !== frame) picture.texture.setFrame(frame);
    if (prepared) picture.timelineMs = time;
    output.current = picture;
  },-100);
  return gap;
}
