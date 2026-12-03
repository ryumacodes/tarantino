import { invoke } from '@tauri-apps/api/core';
import { useEditorStore } from '../../stores/editor';
import { usePreviewAudioStore } from '../../stores/previewAudio';
import { exportTimeline } from '../timeline/exportTimeline';
import { timelineDuration } from '../timeline/previewTimeline';
import { previewPlaybackStart } from '../timeline/playbackStart';
import { channelGain } from './previewAudio';
import gateUrl from './noiseGate.worklet?worker&url';

const sampleRate = 48_000;
const openingFrames = 12_000;
const pageFrames = 24_000;
const sampleAt = (ms: number) => Math.round(ms * sampleRate / 1000);

/** Schedule both recorded tracks on the same clock, with clip processing baked into each page. */
export function createEditedAudioPreview(file: string, microphone: boolean, system: boolean, failed: (error: unknown) => void) {
  const context = new AudioContext({ sampleRate });
  const routes = (['microphone', 'system'] as const)
    .filter(kind => kind === 'microphone' ? microphone : system)
    .map(kind => ({ kind, gain: context.createGain() }));
  const active = new Set<AudioBufferSourceNode>();
  const pages = new Map<number, AudioBuffer[]>();
  let gate: AudioWorkletNode | undefined;
  let generation = 0;
  let closed = false;
  let fetching = false;
  let tail = 0;
  let next = 0;
  let origin = 0;
  let clock: number | undefined;
  let ready = !microphone;
  let state = useEditorStore.getState();
  let muted = usePreviewAudioStore.getState().muted;

  function plan() {
    const durationMs = timelineDuration(state);
    if (!(durationMs > 0)) return;
    const clips = exportTimeline({ ...state, trimStart: 0, trimEnd: durationMs }).timeline_clips
      ?? [{ id: 'recording', startTime: 0, duration: durationMs, sourceIn: 0, sourceOut: durationMs,
        playbackRate: 1, trackOrder: 0, muted: false }];
    return { videoPath: file, durationMs, clips };
  }
  let timeline = plan();

  function reset() {
    generation++;
    for (const node of active) node.stop();
    active.clear();
    pages.clear();
    gate?.port.postMessage({ reset: true });
    origin = next = tail = sampleAt(state.currentTime);
    clock = undefined;
  }

  function levels() {
    for (const { kind, gain } of routes) {
      gain.gain.setValueAtTime(muted ? 0 : channelGain(state.audioSettings, kind), context.currentTime);
    }
    gate?.port.postMessage({ enabled: state.audioSettings.noiseGate });
  }

  async function fill() {
    if (!timeline || state.videoFilePath !== file || closed || muted || fetching || pages.size >= 3) return;
    const start = tail;
    const frames = Math.min(start === origin ? openingFrames : pageFrames, sampleAt(timeline.durationMs) - start);
    if (frames <= 0) return;
    fetching = true;
    const version = generation;
    const request = timeline;
    try {
      const batch = await Promise.all(routes.map(({ kind }) =>
        invoke<ArrayBuffer>('get_edited_audio_page', {
          ...request, microphone: kind === 'microphone', startSample: start, frameCount: frames,
        })));
      if (closed || generation !== version) return;
      const buffers = batch.map(bytes => {
        if (bytes.byteLength !== frames * 8) throw Error('Incomplete stereo preview audio');
        const pcm = new Float32Array(bytes);
        const buffer = context.createBuffer(2, frames, sampleRate);
        for (let channel = 0; channel < 2; channel++) {
          const output = buffer.getChannelData(channel);
          for (let index = 0; index < frames; index++) output[index] = pcm[index * 2 + channel]!;
        }
        return buffer;
      });
      pages.set(start, buffers);
      tail += frames;
      schedule(context.currentTime);
    } catch (error) {
      if (!closed && generation === version) fail(error);
    } finally {
      fetching = false;
      if (!closed) void fill();
    }
  }

  function resume() {
    if (!muted && !closed && context.state === 'suspended') {
      void context.resume().catch(error => {
        // Autoplay policy may defer the first resume until a user gesture.
        if (error?.name !== 'NotAllowedError') fail(error);
      });
    }
  }

  function present(pictureMs?: number) {
    if (closed || muted || !ready || !state.isPlaying || context.state !== 'running'
      || previewPlaybackStart.waiting(state.playbackRevision)) return;
    const now = context.currentTime;
    // After a suspended window returns, old buffered pages may be entirely
    // behind the playhead. Fetch at the new position without replaying them.
    if (clock !== undefined && sampleAt(state.currentTime) - tail > pageFrames) {
      reset();
      void fill();
      return;
    }
    if (clock === undefined) {
      if (!pages.has(next) || sampleAt(state.currentTime) === origin) return;
      // At a prepared start, retain the requested sample and align with picture presentation.
      // On a cold load catch up to the transport instead of replaying stale audio.
      const edited = (pictureMs ?? state.currentTime) / 1000;
      const stamp = context.getOutputTimestamp();
      const outputTime = stamp.contextTime && stamp.performanceTime
        ? stamp.contextTime + (performance.now() - stamp.performanceTime) / 1000 : now;
      const target = Math.max(now, outputTime) - edited;
      clock = edited - origin / sampleRate < 0.08
        ? Math.max(target, now + 256 / sampleRate - origin / sampleRate) : target;
    }
    schedule(now);
  }

  function schedule(now: number) {
    if (clock === undefined) return;
    while (pages.has(next) && clock + next / sampleRate <= now + 0.35) {
      const buffers = pages.get(next)!;
      const when = clock + next / sampleRate;
      const offset = Math.max(0, now - when);
      for (const [index, buffer] of buffers.entries()) {
        if (offset >= buffer.duration) continue;
        const node = context.createBufferSource();
        node.buffer = buffer;
        node.connect(routes[index]!.gain);
        node.onended = () => { active.delete(node); node.disconnect(); };
        active.add(node);
        node.start(Math.max(now, when), offset);
      }
      pages.delete(next);
      next += buffers[0]!.length;
      void fill();
    }
  }

  const unsubscribe = useEditorStore.subscribe((current, previous) => {
    state = current;
    const edited = current.clips !== previous.clips || current.tracks !== previous.tracks || current.duration !== previous.duration;
    if (edited) timeline = plan();
    if (current.audioSettings !== previous.audioSettings) levels();
    const transportChanged = current.isPlaying !== previous.isPlaying || current.playbackRevision !== previous.playbackRevision;
    // Keep parked pages on Play when the requested starting sample is still loaded.
    const reuse = !previous.isPlaying && current.isPlaying && origin === sampleAt(current.currentTime);
    if (edited || (transportChanged && !reuse) || (!current.isPlaying && current.currentTime !== previous.currentTime)) reset();
    if (current.isPlaying && !previous.isPlaying) resume();
    void fill();
  });
  const unsubscribeMute = usePreviewAudioStore.subscribe(current => {
    muted = current.muted;
    reset(); levels(); resume(); void fill();
  });
  function dispose() {
    if (closed) return;
    closed = true;
    unsubscribe(); unsubscribeMute();
    document.removeEventListener('pointerdown', resume);
    document.removeEventListener('keydown', resume);
    reset();
    gate?.port.close();
    void context.close().catch(() => {});
  }
  function fail(error: unknown) {
    if (closed) return;
    dispose();
    failed(error);
  }
  for (const { kind, gain } of routes) {
    if (kind === 'system') gain.connect(context.destination);
    else void Promise.resolve().then(() => context.audioWorklet.addModule(gateUrl)).then(() => {
      if (closed) return;
      gate = new AudioWorkletNode(context, 'microphone-gate');
      gain.connect(gate); gate.connect(context.destination);
      levels(); ready = true;
    }).catch(fail);
  }
  document.addEventListener('pointerdown', resume);
  document.addEventListener('keydown', resume);
  reset(); levels(); resume(); void fill();
  return { present, dispose };
}
