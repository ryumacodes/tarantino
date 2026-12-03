import { invoke } from '@tauri-apps/api/core';
import type { PicturePage } from './picturePages';

type Packet = [offset: number, length: number, pts: number, dts: number, key: boolean];
interface PacketGroup {
  start: number;
  end: number;
  empty?: boolean;
  codecType: number;
  rec709?: boolean;
  matrix601?: boolean;
  width: number;
  height: number;
  displayMatrix?: [number, number, number, number];
  samples: Packet[];
  description: string;
}

// Cap outstanding IPC even when scrubbing disposes a reader before its read completes.
let pendingReads = 0;

function orient(frame: VideoFrame, matrix: PacketGroup['displayMatrix']) {
  if (!matrix) return frame;
  const [a,b,c,d] = matrix;
  const w = frame.displayWidth, h = frame.displayHeight;
  const xs = [0,a*w,c*h,a*w+c*h], ys = [0,b*w,d*h,b*w+d*h];
  const x = Math.min(...xs), y = Math.min(...ys);
  const width = Math.round(Math.max(...xs)-x), height = Math.round(Math.max(...ys)-y);
  if (!(width > 0 && height > 0 && width <= 8192 && height <= 8192)) throw Error('Invalid movie transform');
  const canvas = new OffscreenCanvas(width,height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw Error('No picture surface');
  ctx.setTransform(a,b,c,d,-x,-y);
  ctx.drawImage(frame,0,0);
  return new VideoFrame(canvas,{timestamp:frame.timestamp});
}

function pictureCodec(type: number, description: Uint8Array) {
  if (description[0] !== 1) return;
  const hex = (value: number) => value.toString(16).padStart(2, '0');
  if (type === 0x61766331 && description.length >= 4) {
    return 'avc1.' + Array.from(description.subarray(1, 4), hex).join('');
  }
  if (type !== 0x68766331 || description.length < 23) return;

  // hvcC stores the compatibility bits in the opposite order to the codec string.
  const flags = description[1];
  const profile = ['', 'A', 'B', 'C'][flags >>> 6] + String(flags & 31);
  let compatibility = 0;
  for (let bit = 0; bit < 32; bit++) {
    if (description[2 + (bit >>> 3)] & (0x80 >>> (bit % 8))) compatibility += 2 ** bit;
  }
  const tier = flags & 32 ? 'H' : 'L';
  let end = 12;
  while (end > 6 && description[end - 1] === 0) end--;
  const constraints = Array.from(description.subarray(6, end), hex);
  return ['hvc1', profile, compatibility.toString(16), tier + description[12], ...constraints].join('.');
}

function heldTimestamp(sorted: number[], target: number) {
  let left = 0, right = sorted.length;
  while (left < right) {
    const mid = (left+right) >>> 1;
    if (sorted[mid] <= target) left = mid+1;
    else right = mid;
  }
  return sorted[left-1];
}

export class PictureReader {
  private edits?: { end: number; from: number; group?: PacketGroup }[];
  private editReader?: PictureReader;
  private editIndex = -1;
  private decoderEditIndex = -1;
  private empty = false;

  isEmptyAt(tick: number) {
    return tick >= this.page.from && tick < this.page.to && this.empty;
  }

  private decoder?: VideoDecoder;
  private conversions = Promise.resolve();
  private colorBytes?: Uint8Array<ArrayBuffer>;
  private frames = new Map<number,VideoFrame>();
  private wanted: number[] = [];
  private lastUse = new Map<number,number>();
  private bytes?: Uint8Array<ArrayBuffer>;
  private packets: Packet[] = [];
  private next = 0;
  private closed = false;
  private flushed = false;
  private tick = -Infinity;

  private constructor(private page: PicturePage) {}

  static start(page: PicturePage) {
    if (pendingReads >= 2) return;
    const reader = new PictureReader(page);
    pendingReads++;
    void reader.open().catch(() => reader.close()).finally(() => { pendingReads--; });
    return reader;
  }

  private async open() {
    const page = this.page;
    const buffer = await invoke<ArrayBuffer>('get_video_packet_window',{
      filePath:page.file, fromMs:page.sourceMin, toMs:page.sourceMax+0.002,
    });
    if (this.closed) return;
    const size = new DataView(buffer).getUint32(0,true);
    const groups: PacketGroup[] = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer,4,size)));
    this.bytes = new Uint8Array(buffer,4+size);
    if (groups.length === 1) {
      this.empty = !!groups[0].empty;
      if (!this.empty) this.configure(groups[0]);
      return;
    }

    // Samples in separate native edits can have overlapping preroll PTS.
    // Keep their decoders separate even when one packet read spans the join.
    this.edits = [];
    for (const [i,ms] of page.times.entries()) {
      const us = Math.round(ms*1000);
      const group = groups.find(g => g.start <= us && us < g.end);
      const prior = this.edits[this.edits.length-1];
      const tick = page.from+i;
      if (prior && prior.group === group) prior.end = tick+1;
      else this.edits.push({ from:tick,end:tick+1,group });
    }
    this.advance(this.tick);
  }

  private configure(group: PacketGroup) {
    const page = this.page;
    // Untagged HEVC can take different color conversion paths in WebKit.
    if (group.codecType === 0x68766331 && !group.rec709) return;
    const description = Uint8Array.from(atob(group.description), ch => ch.charCodeAt(0));
    const codec = pictureCodec(group.codecType, description);
    if (!codec) return;
    // An HEVC random-access point can be followed in decode order by leading
    // pictures referencing an earlier GOP. That GOP is outside the packet window.
    const samples = group.codecType === 0x68766331
      ? group.samples.filter(packet => packet[2] >= group.samples[0][2])
      : group.samples;
    const timestamps = samples.map(packet => packet[2]).sort((a,b) => a-b);
    this.wanted = page.times.map(ms => heldTimestamp(timestamps,Math.round(ms*1000)));
    if (this.wanted.some(time => time === undefined)) return;
    this.wanted.forEach((time,i) => this.lastUse.set(time,page.from+i));
    this.decoder = new VideoDecoder({error:() => this.close(), output:frame => {
      if (group.matrix601 && !['bt470bg','smpte170m'].includes(frame.colorSpace.matrix ?? '')) {
        // Limit plane copies to one in flight per reader while decoding runs ahead.
        this.conversions = this.conversions.then(() => this.storeFrame(frame,group,true));
      } else {
        void this.storeFrame(frame,group,false);
      }
    }});
    this.decoder.configure({codec,description,codedWidth:group.width,codedHeight:group.height});
    this.packets = samples;
    this.fillQueue();
  }

  private async storeFrame(frame: VideoFrame, group: PacketGroup, correctMatrix: boolean) {
    const timestamp = frame.timestamp;
    const needed = () => !this.closed && (this.lastUse.get(timestamp) ?? -Infinity) >= this.tick;
    let surface = frame;
    try {
      if (!needed()) return;
      if (correctMatrix) {
        // The decoder may label its NV12 output BT.709 even for a BT.601 track.
        const rect = frame.visibleRect;
        if (!rect || frame.format !== 'NV12') throw Error('Unsupported decoded color surface');
        const size = frame.allocationSize({rect});
        if (!this.colorBytes || this.colorBytes.byteLength < size) this.colorBytes = new Uint8Array(size);
        // Copies are serialized. The new frame snapshots these bytes before the next copy.
        const bytes = this.colorBytes;
        const layout = await frame.copyTo(bytes,{rect});
        if (!needed()) return;
        surface = new VideoFrame(bytes,{
          format:'NV12',layout,codedWidth:rect.width,codedHeight:rect.height,
          displayWidth:frame.displayWidth,displayHeight:frame.displayHeight,timestamp,
          colorSpace:{...frame.colorSpace.toJSON(),matrix:'smpte170m'},
        });
      }
      const picture = orient(surface,group.displayMatrix);
      this.frames.get(timestamp)?.close();
      this.frames.set(timestamp,picture);
    } catch {
      this.close();
    } finally {
      const retained = this.frames.get(timestamp);
      if (surface !== frame && retained !== surface) surface.close();
      if (retained !== frame) frame.close();
    }
  }

  advance(tick: number): VideoFrame | undefined {
    this.tick = tick;
    if (this.closed) return;
    if (this.edits) {
      const index = this.edits.findIndex(edit => tick < edit.end);
      if (index !== this.editIndex) {
        this.editIndex = index;
        this.empty = !!this.edits[index]?.group?.empty;
        // Use the empty interval to prepare the first visible picture.
        const decoderIndex = this.empty ? index+1 : index;
        if (decoderIndex !== this.decoderEditIndex) {
          this.decoderEditIndex = decoderIndex;
          this.editReader?.close();
          this.editReader = undefined;
          const edit = this.edits[decoderIndex];
          if (edit?.group && !edit.group.empty) {
            const times = this.page.times.slice(edit.from-this.page.from,edit.end-this.page.from);
            const child = new PictureReader({ ...this.page,from:edit.from,to:edit.end,times });
            this.editReader = child;
            child.bytes = this.bytes;
            try { child.configure(edit.group); } catch { child.close(); }
          }
        }
      }
      const frame = this.editReader?.advance(tick);
      return this.empty ? undefined : frame;
    }
    for (const [time,frame] of this.frames) {
      if (this.lastUse.get(time)! >= tick) continue;
      frame.close();
      this.frames.delete(time);
    }
    this.fillQueue();
    return this.frames.get(this.wanted[tick-this.page.from]);
  }

  private readonly fillQueue = () => {
    if (!this.decoder || this.closed || !this.bytes || this.tick === -Infinity || this.flushed) return;
    const i = Math.max(0,this.tick-this.page.from);
    const limit = Math.max(...this.wanted.slice(i,i+12));
    try {
      while (this.next < this.packets.length && this.packets[this.next][3] <= limit+50000 && this.decoder.decodeQueueSize < 24) {
        const [offset,length,timestamp,,key] = this.packets[this.next++];
        this.decoder.decode(new EncodedVideoChunk({type:key?'key':'delta',timestamp,data:this.bytes.subarray(offset,offset+length)}));
      }
      // Wake between draws only when capacity prevented submitting a needed packet.
      const nextPacket = this.packets[this.next];
      this.decoder.ondequeue = nextPacket && nextPacket[3] <= limit+50000 ? this.fillQueue : null;
      if (this.next === this.packets.length && !this.flushed) {
        this.flushed = true;
        void this.decoder.flush().catch(() => this.close());
      }
    } catch {
      this.close();
    }
  };

  close() {
    this.closed = true;
    this.editReader?.close();
    this.editReader = undefined;
    this.edits = undefined;
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    for (const frame of this.frames.values()) frame.close();
    this.frames.clear();
    this.colorBytes = undefined;
    this.bytes = undefined;
    this.packets = [];
  }
}
