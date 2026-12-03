import {afterEach,expect,it,vi} from 'vitest';
import {invoke} from '@tauri-apps/api/core';
import {PictureReader} from './pictureReader';

vi.mock('@tauri-apps/api/core',() => ({invoke:vi.fn()}));
afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

const page = {file:'held.mp4',from:0,to:4,sourceMin:10,sourceMax:62,times:[10,29.999,62,30]};

function packets(codecType = 0x61766331, description = 'AWQAHw==', rec709 = true, matrix601 = false) {
  const samples = [[0,1,10000,0,true],[1,1,62000,10000,false],[2,1,30000,20000,false]];
  if (codecType === 0x68766331) samples.splice(1,0,[3,1,5000,5000,false]);
  const header = new TextEncoder().encode(JSON.stringify([{width:64,height:64,codecType,rec709,matrix601,
    description,samples}]));
  const bytes = new Uint8Array(4+header.length+samples.length);
  new DataView(bytes.buffer).setUint32(0,header.length,true);
  bytes.set(header,4);
  return bytes.buffer;
}

it.each([
  {type:0x61766331, header:'AWQAHw==', codec:'avc1.64001f'},
  {type:0x68766331, header:btoa(String.fromCharCode(1,1,0x60,0,0,0,0x90,0,0,0,0,0,60,...Array(10).fill(0))), codec:'hvc1.1.6.L60.90'},
])('selects reordered $codec pictures through a backward cut and releases surfaces',async ({type,header,codec}) => {
  vi.mocked(invoke).mockResolvedValue(packets(type,header));
  const configure = vi.fn();
  const surfaces = new Map<number,{timestamp:number;close:ReturnType<typeof vi.fn>}>();
  class Decoder {
    state='configured'; decodeQueueSize=0;
    constructor(private callbacks: {output:(frame:unknown)=>void}) {}
    configure = configure;
    flush() { return Promise.resolve(); }
    close() { this.state='closed'; }
    decode(chunk:{timestamp:number}) {
      const frame = {timestamp:chunk.timestamp,close:vi.fn()};
      surfaces.set(chunk.timestamp,frame);
      this.callbacks.output(frame);
    }
  }
  vi.stubGlobal('VideoDecoder',Decoder);
  vi.stubGlobal('EncodedVideoChunk',class {constructor(init:unknown){Object.assign(this,init);}});
  const reader=PictureReader.start(page)!;
  await vi.waitFor(() => expect(reader.advance(0)?.timestamp).toBe(10000));
  expect(configure).toHaveBeenCalledWith(expect.objectContaining({codec}));
  expect(surfaces.has(5000)).toBe(false);
  expect(reader.advance(1)?.timestamp).toBe(10000);
  expect(reader.advance(2)?.timestamp).toBe(62000);
  expect(surfaces.get(10000)?.close).toHaveBeenCalledTimes(1);
  expect(reader.advance(3)?.timestamp).toBe(30000);
  reader.close();
  for(const frame of surfaces.values())expect(frame.close).toHaveBeenCalledTimes(1);
});

it('leaves HEVC with missing color tags on the media element',async () => {
  const description = btoa(String.fromCharCode(1,1,...Array(21).fill(0)));
  vi.mocked(invoke).mockResolvedValue(packets(0x68766331,description,false));
  const decoder = vi.fn();
  vi.stubGlobal('VideoDecoder',decoder);
  const reader = PictureReader.start(page)!;
  await new Promise(resolve => setTimeout(resolve,0));
  expect(decoder).not.toHaveBeenCalled();
  expect(reader.advance(0)).toBeUndefined();
  reader.close();
});

it('discards a native read that finishes after its project closes',async () => {
  let resolve!: (buf:ArrayBuffer)=>void;
  vi.mocked(invoke).mockReturnValue(new Promise<ArrayBuffer>(r=>{resolve=r;}));
  const decoder=vi.fn();
  vi.stubGlobal('VideoDecoder',decoder);
  const reader=PictureReader.start(page)!;
  reader.close();
  resolve(packets());
  await new Promise(r=>setTimeout(r,0));
  expect(decoder).not.toHaveBeenCalled();
  expect(reader.advance(0)).toBeUndefined();
});

it('resumes a queued read between preview draws when the decoder has capacity',async () => {
  vi.mocked(invoke).mockResolvedValue(packets());
  const decode = vi.fn();
  const flush = vi.fn(async () => {});
  class Decoder {
    decodeQueueSize = 24;
    ondequeue?: () => void;
    configure() {}
    decode = decode;
    flush = flush;
    close() {}
  }
  const decoder = new Decoder();
  vi.stubGlobal('VideoDecoder',class {constructor(){return decoder;}});
  vi.stubGlobal('EncodedVideoChunk',class {constructor(init:unknown){Object.assign(this,init);}});
  const reader = PictureReader.start(page)!;
  reader.advance(0);
  await vi.waitFor(() => expect(decoder.ondequeue).toBeTypeOf('function'));
  expect(decode).not.toHaveBeenCalled();
  const wake = decoder.ondequeue!;
  decoder.decodeQueueSize = 0;
  wake();
  expect(decoder.ondequeue).toBeNull();
  expect(decode).toHaveBeenCalledTimes(3);
  wake();
  expect(flush).toHaveBeenCalledTimes(1);
  reader.close();
  wake();
  expect(decode).toHaveBeenCalledTimes(3);
});

it.each(['advance','close'])('discards a pending plane copy after %s',async action => {
  vi.mocked(invoke).mockResolvedValue(packets(undefined,undefined,true,true));
  let output!: (frame: unknown) => void;
  vi.stubGlobal('VideoDecoder',class {
    decodeQueueSize=0;
    constructor(callbacks: {output: typeof output}) { output=callbacks.output; }
    configure() {} decode() {} close() {} flush() { return Promise.resolve(); }
  });
  vi.stubGlobal('EncodedVideoChunk',class {});
  const allocate = vi.fn();
  vi.stubGlobal('VideoFrame',allocate);
  const reader = PictureReader.start(page)!;
  reader.advance(0);
  await vi.waitFor(() => expect(output).toBeTypeOf('function'));
  let finish!: () => void;
  const copyTo=vi.fn(() => new Promise<void>(resolve => {finish=resolve;}));
  const frame=() => ({timestamp:10000,colorSpace:{matrix:'bt709'},format:'NV12',visibleRect:{width:2,height:2},
    allocationSize:()=>6,copyTo,close:vi.fn()});
  const first=frame(), queued=frame();
  output(first);
  output(queued);
  await vi.waitFor(() => expect(copyTo).toHaveBeenCalledTimes(1));
  if (action==='advance') reader.advance(2);
  else reader.close();
  finish();
  await vi.waitFor(() => expect(queued.close).toHaveBeenCalledTimes(1));
  expect(first.close).toHaveBeenCalledTimes(1);
  expect(copyTo).toHaveBeenCalledTimes(1);
  expect(allocate).not.toHaveBeenCalled();
  reader.close();
});

it('switches decoders at movie edits and preserves empty ranges in a single packet read',async () => {
  const group = (start:number, end:number, offset:number) => ({
    start,end,width:64,height:64,codecType:0x61766331,description:'AWQAHw==',
    samples:[[offset,1,start,start,true]],
  });
  const groups = [{start:0,end:5000,empty:true},group(5000,20000,1),group(20000,40000,0)];
  const header = new TextEncoder().encode(JSON.stringify(groups));
  const bytes = new Uint8Array(4+header.length+2);
  new DataView(bytes.buffer).setUint32(0,header.length,true);
  bytes.set(header,4);
  bytes.set([11,22],4+header.length);
  vi.mocked(invoke).mockResolvedValue(bytes.buffer);
  const closeDecoder = vi.fn();
  const payloads:number[] = [];
  vi.stubGlobal('VideoDecoder',class {
    decodeQueueSize=0;
    constructor(private callbacks:{output:(frame:unknown)=>void}) {}
    configure() {}
    decode(chunk:{timestamp:number;data:Uint8Array}) {
      payloads.push(chunk.data[0]);
      this.callbacks.output({timestamp:chunk.timestamp,close:vi.fn()});
    }
    flush() {return Promise.resolve();}
    close = closeDecoder;
  });
  vi.stubGlobal('EncodedVideoChunk',class {constructor(init:unknown){Object.assign(this,init);}});
  const reader = PictureReader.start({...page,from:4,to:9,sourceMin:0,sourceMax:30,times:[0,5,20,10,1]})!;
  reader.advance(4);
  await vi.waitFor(() => expect(reader.isEmptyAt(4)).toBe(true));
  expect(payloads).toEqual([22]);
  expect(reader.advance(4)).toBeUndefined();
  for (const [tick,pts] of [[5,5000],[6,20000],[7,5000]]) {
    expect(reader.advance(tick)?.timestamp).toBe(pts);
    expect(reader.isEmptyAt(tick)).toBe(false);
    expect(closeDecoder).toHaveBeenCalledTimes(tick-5);
  }
  expect(reader.advance(8)).toBeUndefined();
  expect(reader.isEmptyAt(8)).toBe(true);
  expect(reader.isEmptyAt(9)).toBe(false);
  reader.close();
  expect(closeDecoder).toHaveBeenCalledTimes(3);
  expect(payloads).toEqual([22,11,22]);
  expect(invoke).toHaveBeenCalledTimes(1);
});
