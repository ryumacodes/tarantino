import { expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { useEditorStore } from '../store';
import { createZoomActions } from './zoomActions';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

it('preserves saved canvas and window layout when pointer metadata loads', async () => {
  vi.mocked(invoke).mockResolvedValue(JSON.stringify({
    capture_mode: 'window', display_width: 800, display_height: 600,
    screen_width: 1470, screen_height: 956,
    recording_area: { x: 20, y: 33, width: 800, height: 600 },
    mouse_events: [{ base: { timestamp: 500, x: 100, y: 200, event_type: 'Move' } }],
  }));
  const state = { ...useEditorStore.getInitialState(), videoWidth: 1600, videoHeight: 1200,
    visualSettings: { ...useEditorStore.getInitialState().visualSettings, windowLayoutMode: 'desktop' as const, aspectRatio: '9:16' as const } };
  const actions = createZoomActions(recipe => recipe(state), () => state);
  await actions.loadMouseEvents('recording.mouse.json');
  expect(state.visualSettings).toEqual({ ...useEditorStore.getInitialState().visualSettings, windowLayoutMode: 'desktop', aspectRatio: '9:16' as const });
  expect(state.screenResolution).toEqual({ width: 1470, height: 956 });
  expect(state.mouseEvents).toHaveLength(1);
  expect(state.mouseEventsLoading).toBe(false);
});

it.each([{sidecar:[]}, {sidecar:{mouse_events: [], display_width: 256, display_height: 256}}])(
  'preserves the saved window geometry when a legacy sidecar omits it', async ({sidecar}) => {
    const state = {...useEditorStore.getInitialState(), captureMode:'window' as const, scaleFactor:2,
      recordingArea:{x:20,y:30,width:256,height:256},screenResolution:{width:1470,height:956},
      videoWidth:512,videoHeight:512};
    vi.mocked(invoke).mockResolvedValue(JSON.stringify(sidecar));
    const actions = createZoomActions(recipe => recipe(state), () => state);
    await actions.loadMouseEvents('recording.mouse.json');
    expect(state).toMatchObject({captureMode:'window',scaleFactor:2,screenResolution:{width:1470,height:956},
      displayResolution:{width:512,height:512},recordingArea:{x:20,y:30,width:256,height:256}});
  },
);

it('uses an explicit display capture without inheriting window coordinates', async () => {
  const state = {...useEditorStore.getInitialState(), captureMode:'window' as const, scaleFactor:2,
    displayResolution:{width:512,height:512},recordingArea:{x:20,y:30,width:256,height:256},
    screenResolution:{width:1470,height:956}};
  vi.mocked(invoke).mockResolvedValue(JSON.stringify({
    mouse_events:[], capture_mode:'display', display_width:1440, display_height:900,
  }));
  const actions = createZoomActions(recipe => recipe(state), () => state);
  await actions.loadMouseEvents('recording.mouse.json');
  expect(state).toMatchObject({captureMode:'display',scaleFactor:1,recordingArea:null,
    screenResolution:null,displayResolution:{width:1440,height:900}});
});
