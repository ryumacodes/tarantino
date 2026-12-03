interface InstantRange {
  start_time_ms: number;
  end_time_ms: number;
  instant_animation?: boolean;
  is_disabled?: boolean;
}

export class InstantZoomWindows {
  private readonly ranges: [number, number][] = [];

  constructor(blocks: readonly InstantRange[]) {
    const ranges = blocks.filter(block => block.instant_animation && !block.is_disabled)
      .map(block => [block.start_time_ms, block.end_time_ms + 50] as [number, number])
      .sort((a, b) => a[0] - b[0]);
    for (const range of ranges) {
      const last = this.ranges[this.ranges.length - 1];
      if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
      else this.ranges.push(range);
    }
  }

  cameraBlurScale(timeMs: number, fps: number, sourceAt: (time: number) => number | null): number {
    if (!this.ranges.length) return 1;
    const position = timeMs * fps / 1000;
    const lower = Math.floor(position);
    const fraction = position - lower;
    const strengthAt = (frame: number) => {
      const source = sourceAt(frame * 1000 / fps);
      return source !== null && !this.contains(source) ? 1 : 0;
    };
    const start = strengthAt(lower);
    return fraction === 0 ? start : start + (strengthAt(lower + 1) - start) * fraction;
  }

  contains(timeMs: number): boolean {
    let low = 0, high = this.ranges.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.ranges[middle][0] <= timeMs) low = middle + 1;
      else high = middle;
    }
    return low > 0 && timeMs <= this.ranges[low - 1][1];
  }
}
