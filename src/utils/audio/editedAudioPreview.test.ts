import { afterEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { useEditorStore } from '../../stores/editor';
import { usePreviewAudioStore } from '../../stores/previewAudio';
import { createEditedAudioPreview } from './editedAudioPreview';

vi.mock('@tauri-apps/api/core', async original => ({ ...await original<object>(), invoke: vi.fn() }));
const initial = useEditorStore.getState();
let playback: ReturnType<typeof createEditedAudioPreview> | undefined;
afterEach(() => {
  playback?.dispose();
  useEditorStore.setState(initial, true);
  usePreviewAudioStore.setState({ muted: true });
  vi.unstubAllGlobals();
  vi.mocked(invoke).mockReset();
});

it('drops a parked page after a seek and cancels scheduled sound on preview mute', async () => {
  const nodes: { start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }[] = [];
  const gain = { gain: { setValueAtTime: vi.fn() }, connect: vi.fn() };
  vi.stubGlobal('document', new EventTarget());
  vi.stubGlobal('AudioContext', class {
    currentTime = 2;
    state = 'running';
    createGain() { return gain; }
    createBuffer(_: number, length: number) {
      return { length, duration: length / 48000, getChannelData: () => new Float32Array(length) };
    }
    createBufferSource() {
      const source = { start: vi.fn(), stop: vi.fn(), connect: vi.fn() };
      nodes.push(source);
      return source;
    }
    getOutputTimestamp() { return {}; }
    close() { return Promise.resolve(); }
  });
  let release!: (data: ArrayBuffer) => void;
  vi.mocked(invoke).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
    .mockImplementation(async (_, args) => new ArrayBuffer((args as { frameCount: number }).frameCount * 8));
  useEditorStore.setState({ videoFilePath: '/recording.mp4', duration: 3000, tracks: [], clips: [], currentTime: 0, isPlaying: false });
  usePreviewAudioStore.setState({ muted: false });
  const failed = vi.fn();
  playback = createEditedAudioPreview('/recording.mp4', false, true, failed);
  useEditorStore.setState({ currentTime: 1000, playbackRevision: 2 });
  release(new ArrayBuffer(12_000 * 8));
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(4));
  expect(vi.mocked(invoke).mock.calls.map(([,args]) => (args as {startSample:number}).startSample))
    .toEqual([0, 48000, 60000, 84000]);
  useEditorStore.setState({ isPlaying: true, playbackRevision: 3 });
  useEditorStore.setState({ currentTime: 1016 });
  playback.present(1016);
  expect(nodes).toHaveLength(2);
  expect(nodes[1]!.start.mock.calls[0]![0] - nodes[0]!.start.mock.calls[0]![0]).toBeCloseTo(0.25);
  usePreviewAudioStore.setState({ muted: true });
  for (const node of nodes) expect(node.stop).toHaveBeenCalledOnce();
  expect(failed).not.toHaveBeenCalled();
});
