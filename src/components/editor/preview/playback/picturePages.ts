import { previewSample, timelineDuration, type TimelineState } from '../../../../utils/timeline/previewTimeline';
export type PicturePage = { from: number; to: number; file: string; sourceMin: number; sourceMax: number; times: number[] };

export class PicturePages {
  private buckets = new Map<number, PicturePage[]>();
  private readonly horizon: number;

  constructor(private state: TimelineState, private file: string, private fps: number, private previewFile?: string) {
    this.horizon = Math.ceil(0.3 * fps);
  }
  clear() {
    this.buckets.clear();
  }
  at(tick: number) {
    const first = Math.floor(tick / this.fps);
    const last = Math.floor((tick + this.horizon) / this.fps);
    for (const key of this.buckets.keys()) {
      if (key < first || key > last) this.buckets.delete(key);
    }
    const active: PicturePage[] = [];
    for (let key = first; key <= last; key++) {
      let pages = this.buckets.get(key);
      if (!pages) {
        pages = this.build(key);
        this.buckets.set(key, pages);
      }
      for (const page of pages) {
        if (page.to > tick && page.from <= tick + this.horizon) active.push(page);
      }
    }
    return active;
  }
  private build(key: number) {
    const pages: PicturePage[] = [];
    const end = timelineDuration(this.state);
    let page: PicturePage | undefined;
    for (let tick = key * this.fps; tick < (key + 1) * this.fps; tick++) {
      const time = tick * 1000 / this.fps;
      if (time >= end) break;
      const sample = previewSample(this.state, time);
      const source = sample.sourceTime;
      if (source === null) { page = undefined; continue; }
      const sourcePath = sample.sourceFilePath ?? this.file;
      const path = sourcePath === this.file ? this.previewFile ?? sourcePath : sourcePath;
      if (!page || path !== page.file ||
          Math.max(page.sourceMax, source) - Math.min(page.sourceMin, source) > 2000) {
        page = { from: tick, to: tick, file: path, sourceMin: source, sourceMax: source, times: [] };
        pages.push(page);
      }
      page.times.push(source);
      page.to = tick + 1;
      page.sourceMin = Math.min(page.sourceMin, source);
      page.sourceMax = Math.max(page.sourceMax, source);
    }
    return pages;
  }
}
