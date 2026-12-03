import { expect, it } from 'vitest';
import type { TimelineClip, TimelineTrack } from '../../../../stores/editor/types';
import { previewSample } from '../../../../utils/timeline/previewTimeline';
import { PictureClock } from './pictureClock';
import { PicturePages } from './picturePages';

it('preserves source selection, gaps and fractional speed cuts when reading ahead or seeking backwards', () => {
  const track: TimelineTrack = {id:'v',name:'Video',type:'video',order:0,height:60,
    clips:[],visible:true,solo:false,muted:false,locked:false};
  const clip = (id:string,path:string,start:number,source:number,duration:number,rate:number):TimelineClip => ({
    id,name:id,type:'video',trackId:track.id,enabled:true,locked:false,sourceFilePath:path,
    startTime:start,sourceIn:source,sourceOut:source+duration*rate,duration,playbackRate:rate,
  });
  const state = {tracks:[track],duration:2200,clips:[
    clip('one','a.mp4',0,2400,253.5,1),clip('two','a.mp4',253.5,140,706.5,2),
    clip('three','b.mp4',1150,80,1050,0.5),
  ]};
  for (const fps of [24,30,60,120]) {
    const pages = new PicturePages(state,'a.mp4',fps,'preview.mp4');
    const n = Math.ceil(state.duration*fps/1000);
    for (const tick of [...Array(n).keys(),n,0,n-1,Math.floor(n/2)]) {
      const page = pages.at(tick).find(p => p.from<=tick && tick<p.to);
      if (tick===n) { expect(page).toBeUndefined(); continue; }
      const sample = previewSample(state,tick*1000/fps);
      expect(page?.times[tick-page.from] ?? null).toBe(sample.sourceTime);
      if (page) expect(page.file).toBe(sample.sourceFilePath === 'a.mp4' ? 'preview.mp4' : sample.sourceFilePath);
    }
  }
});

it('keeps a steady phase across small timestamp jitter and starts afresh after a seek', () => {
  const clock = new PictureClock(60);
  expect(clock.sample(17.0,1)).toBe(1);
  expect(clock.sample(33.0,1)).toBe(2);
  expect(clock.sample(49.6,1)).toBe(3);
  expect(clock.sample(1000,1)).toBe(60);
  expect(clock.sample(33.0,2)).toBe(1);
});

it('keeps consecutive pictures across a 19 ms draw interval near a 60 Hz edge', () => {
  const clock = new PictureClock(60);
  const times = [1765, 1783, 1800, 1819, 1833, 1850, 1867];
  expect(times.map(time => clock.sample(time, 1))).toEqual([105,106,107,108,109,110,111]);
});
