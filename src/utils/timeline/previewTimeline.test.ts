import { describe, expect, it, vi } from 'vitest';
import type { TimelineClip, TimelineTrack } from '../../stores/editor/types';
import { inPreviewRange, previewSample, timelineDuration } from './previewTimeline';
import { CutPresentation } from './cutPresentation';
import { createMediaSynchronizer, type PreviewMedia } from './syncMedia';
const clip = (id: string, startTime: number, sourceIn: number, duration: number, playbackRate: number): TimelineClip => ({
  id, name: id, type: 'video', trackId: 'v', startTime, duration, sourceIn,
  sourceOut: sourceIn + duration * playbackRate, playbackRate, enabled: true, locked: false,
});
const track: TimelineTrack = { id: 'v', name: 'Video', type: 'video', clips: [], height: 60,
  order: 0, visible: true, solo: false, muted: false, locked: false };
const state = { duration: 2000, tracks: [track], clips: [clip('fast',0,1000,500,2), clip('slow',750,0,1000,0.5)] };
describe('edited preview time', () => {
  it('selects the export camera only within its half-open interval, including a parked final picture', () => {
    expect(inPreviewRange(8024.99,4525,8025,38191)).toBe(true);
    expect(inPreviewRange(8025,4525,8025,38191)).toBe(false);
    expect(inPreviewRange(38191,4525,38191,38191)).toBe(true);
    expect(inPreviewRange(38191,4525,8025,38191)).toBe(false);
  });
  it('matches the rendered export fixture through reorder, speed and half-open gaps', () => {
    expect(timelineDuration(state)).toBe(1750);
    for (const [time, source] of [[0,1000],[250,1500],[499,1998],[500,null],[749,null],[750,0],[1250,250],[1749,499.5]]) {
      expect(previewSample(state,time!).sourceTime).toBe(source);
    }
  });
  it('scrubs in any order without retaining previous source time or hidden-track selection', () => {
    for (const time of [1250,250,600,1250,0]) {
      expect(previewSample(state,time).sourceTime).toBe(time === 600 ? null : time >= 750 ? (time-750)*0.5 : 1000+time*2);
    }
    expect(previewSample({ ...state, tracks: [{ ...track, visible:false }] },250).sourceTime).toBeNull();
    expect(previewSample(state,250).sourceTime).toBe(1500);
    expect(timelineDuration({ ...state, clips:[clip('slow',0,0,4000,0.5)] })).toBe(4000);
  });
});
function media(): PreviewMedia {
  return { currentTime:0,playbackRate:1,preservesPitch:false,paused:true,seeking:false,readyState:4,muted:false,
    play:vi.fn(async function(this: PreviewMedia) { this.paused=false; }),
    pause:vi.fn(function(this: PreviewMedia) { this.paused=true; }) };
}
describe('media following the edited clock', () => {
  it('seeks across cuts, preserves pitch and pauses/mutes gaps', async () => {
    const video = media(); const sync = createMediaSynchronizer(video,vi.fn());
    sync(previewSample(state,250),true,true);
    expect(video.currentTime).toBe(1.5); expect(video.playbackRate).toBe(2); expect(video.preservesPitch).toBe(true);
    await Promise.resolve();
    sync(previewSample(state,600),true,true);
    expect(video.paused).toBe(true); expect(video.muted).toBe(true);
    sync(previewSample(state,1250),false,true);
    expect(video.currentTime).toBe(0.25); expect(video.playbackRate).toBe(0.5); expect(video.paused).toBe(true);
  });
  it('holds an ended decoder until playback seeks into the source again', () => {
    const video = media();
    const sync = createMediaSynchronizer(video, vi.fn());
    video.paused = false;
    const sample = { sourceTime: 980, rate: 1, clipId: 'opening', muted: false };
    sync(sample, true);
    video.currentTime = 1;
    video.paused = true;
    video.ended = true;
    sync({ ...sample, sourceTime: 995 }, true);
    expect(video.play).not.toHaveBeenCalled();
    sync({ ...sample, sourceTime: 0 }, true, false, 1);
    expect(video.currentTime).toBe(0);
    video.ended = false;
    sync({ ...sample, sourceTime: 0 }, true, false, 1);
    expect(video.play).toHaveBeenCalledTimes(1);
  });
  it('parks a shorter audio track through the movie tail and resumes on a backward seek', () => {
    const audio = media();
    const end = 8.938667;
    let position = end;
    const seek = vi.fn((time: number) => { position = Math.min(end, time); });
    Object.defineProperties(audio, {
      currentTime: { get: () => position, set: seek },
      duration: { value: end },
    });
    audio.ended = true;
    const sync = createMediaSynchronizer(audio, vi.fn());
    const sample = { sourceTime: end * 1000, rate: 1, clipId: 'take', muted: false };
    for (let i = 0; i <= 25; i++) {
      sync({ ...sample, sourceTime: sample.sourceTime + i * 1000 / 60 }, true, true, 1);
    }
    expect(seek).not.toHaveBeenCalled();
    expect(audio.play).not.toHaveBeenCalled();
    sync({ ...sample, sourceTime: 8900 }, true, true, 2);
    expect(position).toBe(8.9);
    audio.ended = false;
    sync({ ...sample, sourceTime: 8900 }, true, true, 2);
    expect(audio.play).toHaveBeenCalledOnce();
  });
  it('does not continually seek or restart a playing decoder within its drift tolerance', () => {
    const video=media(); video.paused=false;
    const sync=createMediaSynchronizer(video,vi.fn());
    sync(previewSample(state,250),true);
    video.currentTime=1.52;
    sync(previewSample(state,260),true);
    expect(video.currentTime).toBe(1.52); expect(video.play).not.toHaveBeenCalled();
    sync(previewSample(state,260),false);
    expect(video.paused).toBe(true);
  });
  it.each([[0.5, 0.07, 0.09], [2, 0.14, 0.18]])('corrects excessive audio drift at %s×', (rate, within, outside) => {
    const audio = media();
    audio.paused = false;
    const sync = createMediaSynchronizer(audio, vi.fn());
    const sample = { sourceTime: 1000, rate, clipId: 'clip', muted: false };
    sync(sample, true, true);
    const near = 1 - within;
    audio.currentTime = near;
    sync(sample, true, true);
    expect(audio.currentTime).toBe(near);
    audio.currentTime = 1 - outside;
    sync(sample, true, true);
    expect(audio.currentTime).toBe(1);
  });
});

it('allows audio to start before correcting drift and honors seeks during startup', async () => {
  const audio = media();
  let started!: () => void;
  audio.play = vi.fn(() => new Promise<void>(resolve => { started = resolve; }));
  const sync = createMediaSynchronizer(audio, vi.fn());
  const sample = { sourceTime: 0, clipId: 'take', muted: false, rate: 1 };
  sync(sample, true, true, 1);
  for (const sourceTime of [100, 200, 300]) {
    sync({ ...sample, sourceTime }, true, true, 1);
    expect(audio.currentTime).toBe(0);
  }
  sync({ ...sample, sourceTime: 600 }, true, true, 2);
  expect(audio.currentTime).toBe(0.6);
  audio.paused = false;
  started();
  await new Promise(resolve => setTimeout(resolve, 0));
  sync({ ...sample, sourceTime: 710 }, true, true, 2);
  expect(audio.currentTime).toBe(0.71);
});

it('does not resume media when a pending play resolves after entering a gap', async () => {
  const video=media();
  let finish!: () => void;
  video.play=vi.fn(() => new Promise<void>(resolve => { finish=() => { video.paused=false; resolve(); }; }));
  const sync=createMediaSynchronizer(video,vi.fn());
  sync(previewSample(state,250),true);
  sync(previewSample(state,260),true);
  expect(video.play).toHaveBeenCalledTimes(1);
  sync(previewSample(state,600),true);
  finish(); await Promise.resolve(); await Promise.resolve();
  expect(video.paused).toBe(true);
});
it.each(['pause', 'gap', 'cut', 'seek'] as const)('retries playback after a %s supersedes a pending start', async transition => {
  const video = media();
  const report = vi.fn();
  let rejectStart!: (reason: Error) => void;
  const play = vi.fn(video.play.bind(video)).mockImplementationOnce(() =>
    new Promise<void>((_, reject) => { rejectStart = reject; }));
  video.play = play;
  const sync = createMediaSynchronizer(video, report);
  const first = previewSample(state, 250);
  const nextTime = { cut: 750, seek: 300, pause: 250, gap: 250 };
  const next = previewSample(state, nextTime[transition]);
  const revision = transition === 'seek' ? 2 : 1;
  sync(first, true, false, 1);
  if (transition === 'pause') sync(first, false);
  if (transition === 'gap') sync(previewSample(state, 600), true);
  sync(next, true, false, revision);
  rejectStart(new DOMException('Playback interrupted', 'AbortError'));
  await new Promise(resolve => setTimeout(resolve, 0));
  sync(next, true, false, revision);
  expect(play).toHaveBeenCalledTimes(2);
  expect(video.paused).toBe(false);
  expect(report).not.toHaveBeenCalled();
});

it.each(['resume', 'seek'])('reports a current playback failure once and retries on %s', async action => {
  const video = media();
  const report = vi.fn();
  const play = vi.fn(video.play.bind(video)).mockRejectedValueOnce(new Error('Decoder unavailable'));
  video.play = play;
  const sync = createMediaSynchronizer(video, report);
  const sample = previewSample(state, 250);
  sync(sample, true, true, 1);
  await new Promise(resolve => setTimeout(resolve, 0));
  sync(sample, true, true, 1);
  expect(report).toHaveBeenCalledTimes(1);
  expect(play).toHaveBeenCalledTimes(1);
  if (action === 'resume') sync(sample, false, true, 1);
  sync(previewSample(state, 300), true, true, action === 'seek' ? 2 : 1);
  expect(play).toHaveBeenCalledTimes(2);
});
it('finishes a cut seek after an earlier browser seek settles', () => {
  const video=media(); const sync=createMediaSynchronizer(video,vi.fn());
  sync(previewSample(state,0),false);
  video.seeking=true;
  sync(previewSample(state,1250),false);
  expect(video.currentTime).toBe(1);
  video.seeking=false;
  sync(previewSample(state,1250),false);
  expect(video.currentTime).toBe(0.25);
});

it.each([
  ['continuous split', 0, 'capture.mp4', false],
  ['short trim', 12, 'capture.mp4', true],
  ['different recording', 0, 'other.mp4', true],
] as const)('seeks only across a discontinuity during playback: %s', (_, trim, path, shouldSeek) => {
  const timeline = { tracks: [track], duration: 1000, clips: [
    { ...clip('left', 0, 100, 500, 1), sourceFilePath: 'capture.mp4' },
    { ...clip('right', 500, 600 + trim, 500, 1), sourceFilePath: path },
  ] };
  const video = media();
  video.paused = false;
  const sync = createMediaSynchronizer(video, vi.fn());
  sync(previewSample(timeline, 490), true);
  video.currentTime = 0.612;
  const next = previewSample(timeline, 516);
  sync(next, true);
  expect(video.currentTime).toBe(shouldSeek ? next.sourceTime! / 1000 : 0.612);
});

it('reanchors the decoder at a continuous source join when the playback rate changes', () => {
  const join = 1687.5;
  const timeline = { tracks: [track], duration: 2687.5, clips: [
    clip('normal', 0, 0, join, 1),
    clip('fast', join, join, 1000, 2),
  ] };
  const video = media();
  video.paused = false;
  const sync = createMediaSynchronizer(video, vi.fn());
  sync(previewSample(timeline, join - 8), true);
  video.currentTime = join / 1000;
  sync(previewSample(timeline, join + 8), true);
  expect(video.playbackRate).toBe(2);
  expect(video.currentTime).toBe((join + 16) / 1000);
});

it('holds the last source frame at the stopped project endpoint', () => {
  expect(previewSample(state,1750).sourceTime).toBeCloseTo(500,2);
  expect(previewSample(state,1751).sourceTime).toBeNull();
});

it('keeps per-clip cursor visibility in edited time across speed changes and boundaries', () => {
  const hidden = { ...state, clips: state.clips.map(c => ({ ...c, hideCursor: c.id === 'fast' })) };
  for (const t of [0, 250, 499]) expect(previewSample(hidden, t).hideCursor).toBe(true);
  expect(previewSample(hidden, 600).hideCursor).toBe(true);
  for (const t of [750, 1250, 1750]) expect(previewSample(hidden, t).hideCursor).toBe(false);
  expect(previewSample(state, 0).hideCursor).toBe(false);
});

it('selects independent audio levels at cuts and restores unity for older clips', () => {
  const edited = { ...state, clips: state.clips.map(c => ({ ...c,
    micVolume: c.id === 'fast' ? 0 : 0.25, systemVolume: c.id === 'fast' ? 1 : 0.5 })) };
  expect(previewSample(edited, 499)).toMatchObject({ micVolume: 0, systemVolume: 1 });
  expect(previewSample(edited, 750)).toMatchObject({ micVolume: 0.25, systemVolume: 0.5 });
  expect(previewSample(edited, 600).muted).toBe(true);
  expect(previewSample(state, 0)).toMatchObject({ micVolume: 1, systemVolume: 1 });
});

it('keeps fast preview frames advancing when the WebView rejects a rate, then resumes supported playback', async () => {
  const video=media(); const error=vi.fn(); let rate=1;
  Object.defineProperty(video,'playbackRate',{get:()=>rate,set:value=>{
    if(value>16) throw new Error('Unsupported playback rate');
    rate=value;
  }});
  const sync=createMediaSynchronizer(video,error);
  const sample={sourceTime:12000,rate:24,clipId:'fast',muted:false};
  sync(sample,true,true);
  expect(video.currentTime).toBe(12);
  expect(video.paused).toBe(true); expect(video.muted).toBe(true);
  sync({...sample,sourceTime:14400},true,true);
  expect(video.currentTime).toBe(14.4); expect(error).toHaveBeenCalledTimes(1);
  sync({...sample,rate:2},true,true);
  await Promise.resolve();
  expect(video.playbackRate).toBe(2); expect(video.paused).toBe(false);
  expect(video.muted).toBe(false);
});

it('keeps audio muted between frames at a rejected playback rate', () => {
  const video = media();
  const writes: boolean[] = [];
  Object.defineProperty(video, 'muted', {
    get: () => writes[writes.length - 1] ?? false,
    set: value => writes.push(value),
  });
  Object.defineProperty(video, 'playbackRate', {
    get: () => 1,
    set: () => { throw new Error('Unsupported rate'); },
  });
  const sync = createMediaSynchronizer(video, vi.fn());
  const sample = { sourceTime: 0, rate: 24, clipId: 'fast', muted: false };
  for (const sourceTime of [0, 400, 800]) sync({ ...sample, sourceTime }, true, true);
  expect(writes).toEqual([true]);
  sync({ ...sample, rate: 1 }, true, true);
  expect(writes).toEqual([true, false]);
});

it('matches a direct layer-selection oracle across overlaps, boundaries, gaps and track-policy edits', () => {
  let seed=17;
  const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
  const tracks=Array.from({length:6},(_,i)=>({...track,id:`track-${i}`,order:i%3,visible:i!==4,solo:false,muted:i===2}));
  const clips=Array.from({length:100},(_,i)=>({...clip(`clip-${i}`,Math.floor(random()*100)*50,Math.floor(random()*1000),50+Math.floor(random()*25)*50,0.5+Math.floor(random()*4)),trackId:tracks[i%6].id,enabled:i%9!==0}));
  for(const currentTracks of [tracks,tracks.map((t,i)=>({...t,solo:i===3})),tracks.map(t=>({...t,order:-t.order,visible:true}))]) {
    const model={clips,tracks:currentTracks,duration:10000};
    const solo=currentTracks.some(t=>t.solo);
    const times=[...clips.flatMap(c=>[c.startTime,c.startTime+c.duration,c.startTime+c.duration-0.01]),...Array.from({length:1000},()=>random()*7000)];
    for(const time of times) {
      const expected=clips.map(c=>({clip:c,track:currentTracks.find(t=>t.id===c.trackId)!}))
        .filter(({clip:c,track:t})=>c.enabled&&t.visible&&(!solo||t.solo))
        .sort((a,b)=>a.track.order-b.track.order)
        .find(({clip:c})=>c.startTime<=time&&c.startTime+c.duration>time);
      // The stopped endpoint intentionally holds its previous decoded frame.
      if(time===timelineDuration(model)) continue;
      const actual=previewSample(model,time);
      expect(actual.clipId).toBe(expected?.clip.id??null);
      if(expected) {
        expect(actual.sourceTime).toBeCloseTo(expected.clip.sourceIn+(time-expected.clip.startTime)*expected.clip.playbackRate);
        expect(actual.muted).toBe(expected.track.muted);
      }
    }
  }
});

it('invalidates the interval index after a timing edit and keeps legacy duration live', () => {
  expect(previewSample(state,250).clipId).toBe('fast');
  const changed={...state,clips:state.clips.map(c=>c.id==='fast'?{...c,startTime:500}:c)};
  expect(previewSample(changed,250).clipId).toBeNull();
  expect(previewSample(changed,500).clipId).toBe('fast');
  expect(previewSample(state,250).clipId).toBe('fast');
  const legacy={clips:[],tracks:[],duration:1000};
  expect(timelineDuration(legacy)).toBe(1000);
  expect(timelineDuration({...legacy,duration:2000})).toBe(2000);
  expect(previewSample({...legacy,duration:2000},1500).sourceTime).toBe(1500);
});

it('starts prepared media without issuing a seek to its current timestamp', () => {
  const video = media();
  let position = 1;
  const seek = vi.fn((value: number) => { position = value; });
  Object.defineProperty(video, 'currentTime', { get: () => position, set: seek });
  const sync = createMediaSynchronizer(video, vi.fn());
  const sample = { sourceTime: 1000, rate: 1, clipId: 'take', muted: false };
  sync(sample, false, false, 1);
  sync(sample, true, false, 2);
  expect(seek).not.toHaveBeenCalled();
  expect(video.play).toHaveBeenCalledOnce();
  sync({ ...sample, sourceTime: 1000.01 }, true, false, 3);
  expect(seek).toHaveBeenCalledOnce();
});

it('honors explicit sub-tolerance seeks without seeking every playback tick', () => {
  const video = media();
  video.paused = false;
  const sync = createMediaSynchronizer(video, vi.fn());
  const sample = { sourceTime: 1000, rate: 1, clipId: 'take', muted: false };
  sync(sample, true, false, 1);
  video.currentTime = 1.01;
  sync({ ...sample, sourceTime: 1020 }, true, false, 1);
  expect(video.currentTime).toBe(1.01);
  sync({ ...sample, sourceTime: 1040 }, true, false, 2);
  expect(video.currentTime).toBe(1.04);
  video.currentTime = 1.05;
  sync({ ...sample, sourceTime: 1060 }, true, false, 2);
  expect(video.currentTime).toBe(1.05);
  sync({ ...sample, sourceTime: 1030 }, true, false, 3);
  expect(video.currentTime).toBe(1.03);
});

it.each(['seeking', 'metadata'] as const)('retains an explicit seek while waiting for %s', waiting => {
  const video = media();
  video.paused = false;
  const sync = createMediaSynchronizer(video, vi.fn());
  const sample = { sourceTime: 1000, rate: 1, clipId: 'take', muted: false };
  sync(sample, true, true, 1);
  if (waiting === 'seeking') video.seeking = true;
  else video.readyState = 0;
  sync({ ...sample, sourceTime: 1020 }, true, true, 2);
  expect(video.currentTime).toBe(1);
  sync({ ...sample, sourceTime: 1040 }, true, true, 3);
  expect(video.currentTime).toBe(1);
  video.seeking = false;
  video.readyState = 4;
  sync({ ...sample, sourceTime: 1040 }, true, true, 3);
  expect(video.currentTime).toBe(1.04);
});

it('holds the outgoing picture pose across a backwards cut into a repeated source interval', () => {
  const presentation = new CutPresentation();
  const edited = { ...state, clips: [clip('one', 0, 0, 500, 1), clip('two', 500, 500, 300, 2),
    clip('repeat', 800, 700, 1000, 0.5)], isPlaying: true, playbackRevision: 1 };
  const at = (currentTime: number) => presentation.time({ ...edited, currentTime });
  presentation.picture(480);
  expect(at(490)).toBe(490);
  expect(at(510)).toBe(510);
  presentation.picture(1060);
  expect(at(795)).toBe(780);
  expect(at(805)).toBe(780);
  presentation.picture(1070);
  expect(at(820)).toBeCloseTo(783.333333);
  presentation.picture(700);
  expect(at(845)).toBe(800);
});

it('uses the normal playhead through a gap, an explicit seek, or missing picture callbacks', () => {
  const presentation = new CutPresentation();
  const at = (currentTime: number, playbackRevision = 1) =>
    presentation.time({ ...state, currentTime, isPlaying: true, playbackRevision });
  presentation.picture(1900);
  expect(at(450)).toBe(450);
  expect(at(700)).toBe(700);
  expect(at(760)).toBe(760);
  expect(at(430, 2)).toBe(430);
  presentation.reset();
  expect(at(750, 2)).toBe(750);
});

it('retains a fully outgoing pose while the decoder holds the last picture of a forward cut', () => {
  const clock = new CutPresentation();
  const edited = { ...state, clips: [clip('left', 0, 450, 1000, 1), clip('right', 1000, 2200, 1000, 1)],
    trimStart: 10, isPlaying: true, playbackRevision: 1 };
  clock.picture(1430);
  expect(clock.time({ ...edited, currentTime: 995 })).toBe(995);
  clock.picture(1450);
  expect(clock.time({ ...edited, currentTime: 1010 })).toBeCloseTo(993.333333);
  clock.picture(2200);
  expect(clock.time({ ...edited, currentTime: 1050 })).toBe(1000);
  expect(clock.time({ ...edited, currentTime: 1067 })).toBe(1017);
});

it.each([
  [17.5, 1700, 17.5 + 58 * 1000 / 60],
  [17.5, 900, 1000],
  [1200, 1800, 1000],
])('holds the outgoing pose on the active cursor grid for trim %s–%s', (trimStart, trimEnd, lastKey) => {
  const clock = new CutPresentation();
  const edited = { ...state, clips: [clip('left', 0, 450, 1000.5, 1), clip('right', 1000.5, 2200, 500, 1)],
    trimStart, trimEnd, isPlaying: true, playbackRevision: 1 };
  clock.picture(1449);
  clock.time({ ...edited, currentTime: 999 });
  clock.picture(1450.5);
  expect(clock.time({ ...edited, currentTime: 1010 })).toBeCloseTo(lastKey, 9);
  clock.picture(2200);
  expect(clock.time({ ...edited, currentTime: 1030 })).toBe(1000.5);
});

it.each([1683.3333, 1683.333, 1683.334])('bounds the camera at a stalled speed join with decoded time %s', async decoded => {
  const join = 1687.5;
  const clock = new CutPresentation(async () => [1666.6667, 1683.3333, 1700, 1716.6667]);
  const edited = { ...state, clips: [clip('normal', 0, 0, join, 1), clip('fast', join, join, 1000, 2)],
    isPlaying: true, playbackRevision: 1 };
  const at = (currentTime: number) => clock.time({ ...edited, currentTime });
  clock.picture(decoded);
  await Promise.resolve();
  at(1684);
  expect(at(1700)).toBe(join);
  expect(at(1750)).toBeCloseTo(1693.749, 4);
  clock.picture(1700);
  expect(at(1767)).toBeCloseTo(1693.75, 4);
});

it.each([[1, 2], [2, 0.5], [0.5, 4]])(
  'uses the outgoing %s× source mapping until a picture reaches the %s× clip', async (from, to) => {
    const boundary = 1687.5;
    const join = boundary / from;
    const timestamps = Array.from({ length: 130 }, (_, i) => i * 1000 / 60);
    const clock = new CutPresentation(async () => timestamps);
    const edited = { ...state, clips: [clip('before', 0, 0, join, from), clip('after', join, boundary, 500, to)],
      isPlaying: true, playbackRevision: 1 };
    const sourceAtTick = (offset: number) =>
      previewSample(edited, clock.time({ ...edited, currentTime: join + offset })).sourceTime!;
    clock.picture(timestamps[95]);
    await Promise.resolve();
    sourceAtTick(-50);
    expect(sourceAtTick(1)).toBeCloseTo(timestamps[95], 8);
    clock.picture(timestamps[99]);
    expect(sourceAtTick(40)).toBeCloseTo(timestamps[99], 8);
    clock.picture(timestamps[101]); // This picture spans the join.
    expect(sourceAtTick(70)).toBeCloseTo(boundary, 8);
    expect(sourceAtTick(120)).toBeLessThan(timestamps[102]);
    clock.picture(timestamps[102]);
    expect(sourceAtTick(140)).toBeCloseTo(timestamps[102], 8);
  },
);

it('retains an outgoing high-rate picture between cursor keys at a continuous join', async () => {
  const join = 1684;
  const clock = new CutPresentation(async () => [1666.667, 1675, 1683.333, 1691.667]);
  const edited = { ...state, clips: [clip('normal', 0, 0, join, 1), clip('fast', join, join, 500, 2)],
    isPlaying: true, playbackRevision: 1 };
  clock.picture(1675);
  await Promise.resolve();
  clock.time({ ...edited, currentTime: 1678 });
  expect(clock.time({ ...edited, currentTime: 1690 })).toBe(1675);
});

it.each([[225, 675], [675, 225]])(
  'switches pose at a cut from %s to %s inside the same held picture', async (cut, incoming) => {
    const clock = new CutPresentation(async () => [0, 100, 900, 1000]);
    const edited = { ...state, clips: [clip('before', 0, 0, cut, 1), clip('after', cut, incoming, 1000, 0.5)],
      isPlaying: true, playbackRevision: 1 };
    const sample = (currentTime: number) => previewSample(edited, clock.time({ ...edited, currentTime }));
    clock.picture(100);
    await Promise.resolve();
    expect(sample(cut - 1).clipId).toBe('before');
    expect(sample(cut + 10)).toMatchObject({ clipId: 'after', sourceTime: incoming });
    expect(sample(cut + 50).sourceTime).toBe(incoming + 20);
  },
);

it('keeps the outgoing pose when the next picture begins exactly at the incoming source time', async () => {
  const clock = new CutPresentation(async () => [0, 100, 900, 1000]);
  const edited = { ...state, clips: [clip('before', 0, 0, 500, 1), clip('after', 500, 900, 500, 1)],
    isPlaying: true, playbackRevision: 1 };
  const sample = (currentTime: number) => previewSample(edited, clock.time({ ...edited, currentTime }));
  clock.picture(100);
  await Promise.resolve();
  sample(490);
  expect(sample(510).clipId).toBe('before');
  clock.picture(900);
  expect(sample(525)).toMatchObject({ clipId: 'after', sourceTime: 900 });
});

it('starts a late held picture at the fractional trim and advances at the edited rate', async () => {
  const clock = new CutPresentation(async () => [9490, 11066.65, 11100, 11116.67]);
  const edited = { ...state, clips: [clip('left', 0, 8000, 1500, 1),
    clip('right', 1500, 11091.7, 350, 0.25)], isPlaying: true, playbackRevision: 1 };
  const at = (currentTime: number) => clock.time({ ...edited, currentTime });
  clock.picture(9490);
  await Promise.resolve();
  at(1490);
  expect(at(1510)).toBeLessThan(1500);
  clock.picture(11066.65);
  expect(at(1617)).toBe(1500);
  expect(at(1634)).toBe(1517);
  expect(at(1667)).toBeCloseTo(1533.199);
  clock.picture(11100);
  expect(at(1684)).toBeCloseTo(1533.2);
});

it('anchors to newly decoded pictures and animates between sparse pictures at edited speed', () => {
  const clock = new CutPresentation();
  const at = (currentTime: number, playbackRevision = 1, isPlaying = true) =>
    clock.time({ ...state, currentTime, isPlaying, playbackRevision });
  clock.picture(1400);
  expect(at(220)).toBe(220);
  clock.picture(1460);
  expect(at(250)).toBe(230);
  expect(at(267)).toBe(247);
  expect(at(310, 2)).toBe(310);
  expect(at(327, 2)).toBe(327);
  clock.picture(1640);
  expect(at(340, 2)).toBe(327);
  expect(at(350, 2)).toBe(330);
  expect(at(340, 3, false)).toBe(340);
});

it('never reverses pose time when a later picture arrives after an interpolated tick', () => {
  const clock = new CutPresentation();
  const at = (currentTime: number) => clock.time({ ...state, currentTime, isPlaying: true, playbackRevision: 1 });
  clock.picture(0);
  at(750);
  clock.picture(20);
  expect(at(792)).toBe(790);
  expect(at(826)).toBe(824);
  clock.picture(33);
  expect(at(843)).toBe(824);
  expect(at(860)).toBe(833);
  clock.picture(12);
  expect(at(878)).toBe(774);
});

it('advances within sparse pictures and holds at the next source timestamp at edited speed', async () => {
  const pages: number[] = [];
  const clock = new CutPresentation(async from => { pages.push(from); return [1400, 1460, 1640, 1650]; });
  const at = (currentTime: number) => clock.time({ ...state, currentTime, isPlaying: true, playbackRevision: 1 });
  clock.picture(1400);
  at(220);
  await Promise.resolve();
  clock.picture(1460);
  expect(at(250)).toBe(230);
  expect(at(310)).toBe(290);
  expect(at(350)).toBeCloseTo(319.999, 5);
  clock.picture(1640);
  expect(at(360)).toBe(320);
  expect(at(380)).toBeCloseTo(324.999, 5);
  expect(pages).toEqual([0]);
});

it('keeps the new page after a slower sample lookup for a previous seek finishes', async () => {
  let finishFirst!: (times: number[]) => void;
  const clock = new CutPresentation(from => from === 0
    ? new Promise(resolve => { finishFirst = resolve; })
    : Promise.resolve([31000, 31020, 31050]));
  const edited = { ...state, clips: [clip('late', 0, 31000, 500, 1)], isPlaying: true, playbackRevision: 1 };
  clock.picture(0);
  clock.picture(31000);
  clock.time({ ...edited, currentTime: 0 });
  await Promise.resolve();
  finishFirst([0, 50]);
  await Promise.resolve();
  clock.picture(31020);
  expect(clock.time({ ...edited, currentTime: 30 })).toBe(20);
  expect(clock.time({ ...edited, currentTime: 100 })).toBeCloseTo(49.999, 5);
});

it.each([0, 0.001])('handles fractional cut rounding while preserving a %s ms gap', gap => {
  // Convert quarter-frame ticks independently as a project does on load.
  const ms = (ticks: number) => ticks * 1000 / 240;
  const start = ms(1612);
  const duration = ms(13);
  const next = ms(1625) + gap;
  const edited = { ...state, clips: [
    clip('out', start, ms(407), duration, 1),
    clip('in', next, ms(404), duration, 1),
  ], isPlaying: true, playbackRevision: 1 };
  const presentation = new CutPresentation();
  const source = 104 * 1000 / 60;
  presentation.picture(source);
  presentation.time({ ...edited, currentTime: next - 4 });
  const currentTime = next + 13;
  const pose = presentation.time({ ...edited, currentTime });
  if (gap === 0) expect(previewSample(edited, pose).sourceTime).toBeCloseTo(source, 7);
  else expect(pose).toBe(currentTime);
});

it.each([201, 218])('uses a late middle-cut picture delivered at edited time %s', arrival => {
  const clock = new CutPresentation();
  const edited = { ...state, clips: [
    clip('first', 0, 500, 100, 1), clip('middle', 100, 450, 100, 1),
    clip('last', 200, 800, 100, 1),
  ], isPlaying: true, playbackRevision: 1 };
  const at = (currentTime: number) => clock.time({ ...edited, currentTime });
  clock.picture(580);
  at(90);
  at(155);
  if (arrival > 201) at(201);
  clock.picture(475);
  expect(at(arrival)).toBe(125);
  expect(at(arrival + 4)).toBe(125);
  clock.picture(810);
  expect(at(235)).toBe(210);
});

it('selects the incoming picture at a cut shared by two fractional frame grids', () => {
  const start = 1495 * 1000 / 240;
  const cut = 377 * 1000 / 60;
  const edited = { ...state, clips: [
    clip('out', start, 1141.6666666666667, 13 * 1000 / 240, 1),
    clip('in', cut, 1262.5, 50, 1),
  ] };
  expect(start + edited.clips[0].duration).toBeGreaterThan(cut);
  expect(previewSample(edited, cut - 0.001).clipId).toBe('out');
  expect(previewSample(edited, cut).clipId).toBe('in');
  expect(previewSample(edited, cut).sourceTime).toBe(1262.5);
});

it('resolves equivalent frame time conversions at the same incoming clip', () => {
  const cut = 364 * 1000 / 60;
  const edited = { ...state, clips: [
    clip('before', 0, 0, cut, 1), clip('after', cut, 825, 100, 1),
  ] };
  const time = 364 / 60 * 1000;
  expect(time).toBeLessThan(cut);
  expect(previewSample(edited, time).sourceTime).toBe(825);
  expect(previewSample(edited, time - 0.001).clipId).toBe('before');
});
