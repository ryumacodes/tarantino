import {expect, it} from 'vitest';
import {InstantZoomWindows} from './instantZoom';

it('preserves inclusive instant tails across seeks, overlaps and disabled ranges', () => {
  const blocks = [
    {start_time_ms:500,end_time_ms:600,instant_animation:true},
    {start_time_ms:100,end_time_ms:200,instant_animation:true},
    {start_time_ms:200,end_time_ms:300,instant_animation:true},
    {start_time_ms:400,end_time_ms:1000,instant_animation:true,is_disabled:true},
    {start_time_ms:0,end_time_ms:1000,instant_animation:false},
  ];
  const windows = new InstantZoomWindows(blocks);
  for (const time of [650.001,100,350,99.999,500,350.001,650,0,250]) {
    expect(windows.contains(time)).toBe(blocks.some(block => block.instant_animation && !block.is_disabled
      && time >= block.start_time_ms && time <= block.end_time_ms + 50));
  }
  expect(new InstantZoomWindows([]).contains(0)).toBe(false);
});

it('samples blur on output frames through trims and playback speed changes', () => {
  const windows = new InstantZoomWindows([{start_time_ms: 1090, end_time_ms: 1200, instant_animation: true}]);
  const sourceAt = (time: number) => 1000 + time * 2;
  expect(windows.cameraBlurScale(30, 20, sourceAt)).toBeCloseTo(.4);
  expect(windows.cameraBlurScale(50, 20, sourceAt)).toBe(0);
  expect(windows.cameraBlurScale(125, 20, sourceAt)).toBeCloseTo(.5);
});
