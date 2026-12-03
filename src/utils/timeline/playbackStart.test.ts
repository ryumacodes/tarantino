import { expect, it } from 'vitest';
import { PlaybackStart } from './playbackStart';
import type { TimelineClip, TimelineTrack } from '../../stores/editor/types';

function fixture() {
  const clock = new PlaybackStart();
  const video = {currentTime: 1, readyState: 4, seeking: false, ended: false, error: null, playbackRate: 2};
  const clip = {id:'a',trackId:'v',type:'video',enabled:true,sourceIn:1000,sourceOut:2000,
    duration:500,startTime:0,sourceFilePath:'take',playbackRate:2} as TimelineClip;
  const track = {id:'v',type:'video',visible:true,order:0,clips:[clip]} as TimelineTrack;
  const state = {videoFilePath:'take',currentTime:0,duration:1000,tracks:[track],clips:[clip]};
  clock.register(video,'take',0);
  return {clock,video,state};
}

it('holds the prepared frame and linked tracks through decoder startup at a nonzero 2x trim', () => {
  const {clock,video,state}=fixture();
  clock.begin(state,3,100);
  for(const now of [116,132,180,228]) {
    expect(clock.elapsed(3,now,16)).toBe(0);
    expect(clock.waiting(3)).toBe(true);
  }
  video.currentTime=1.026;
  expect(clock.elapsed(3,244,16)).toBeCloseTo(13);
  expect(clock.waiting(3)).toBe(false);
  expect(clock.elapsed(3,260,16)).toBe(16);
});

it('falls back to the timeline when the decoder fails, is replaced, or stays stalled', () => {
  const {clock,video,state}=fixture();
  clock.begin(state,1,0);
  expect(clock.elapsed(1,510,16)).toBe(16);
  expect(clock.waiting(1)).toBe(false);
  clock.begin(state,2,600);
  clock.failed(video);
  expect(clock.elapsed(2,616,16)).toBe(16);
  clock.begin(state,3,800);
  clock.register({...video},'new',0);
  expect(clock.waiting(3)).toBe(false);
});

it('continues through gaps and opening edits, and preserves a newer seek', () => {
  const {clock,video,state}=fixture();
  clock.begin({...state,currentTime:700},1,0);
  expect(clock.waiting(1)).toBe(false);
  clock.register(video,'take',1200);
  clock.begin(state,2,0);
  expect(clock.waiting(2)).toBe(false);
  clock.register(video,'take',0);
  clock.begin(state,3,0);
  expect(clock.elapsed(4,16,16)).toBe(16);
  video.currentTime=3;
  expect(clock.elapsed(3,17,17)).toBe(17);
  clock.begin(state,5,100);
  expect(clock.waiting(5)).toBe(false);
});

it('parks a superseded seek before starting the video and its linked tracks', () => {
  const {clock,video,state} = fixture();
  video.seeking = true;
  video.currentTime = 3;
  const short = {currentTime: 0.5, duration: 0.5, seeking: false, readyState: 4, error: null};
  const missing = {...short, currentTime: 0, readyState: 0};
  const phases: boolean[] = [];
  clock.register(video, 'take', 0, {audio: [short, missing], sync: () => { phases.push(clock.parking(7)); }});
  clock.begin(state, 7, 0);
  expect(clock.elapsed(7, 16, 16)).toBe(0);
  video.seeking = false;
  video.currentTime = 1;
  expect(clock.elapsed(7, 32, 16)).toBe(0);
  expect(phases).toEqual([true, true, false]);
  expect(clock.waiting(7)).toBe(true);
  video.currentTime = 1.024;
  expect(clock.elapsed(7, 48, 16)).toBeCloseTo(12);
});

it('ignores an interrupted rewind and releases an unresponsive track', () => {
  const {clock,video,state} = fixture();
  const track = {currentTime: 2, duration: 4, seeking: true, readyState: 2, error: null};
  let syncs = 0;
  clock.register(video, 'take', 0, {audio: [track], sync: () => { syncs++; }});
  clock.begin(state, 1, 0);
  expect(clock.elapsed(2, 16, 16)).toBe(16);
  expect(clock.parking(2)).toBe(false);
  expect(syncs).toBe(0);
  clock.begin(state, 3, 100);
  expect(clock.elapsed(3, 116, 16)).toBe(0);
  expect(clock.elapsed(3, 600, 16)).toBe(16);
  expect(clock.waiting(3)).toBe(false);
});
