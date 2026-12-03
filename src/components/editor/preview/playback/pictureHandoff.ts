// The reader owns its decoded frames and may close them at the next tick.
// Keep one independent reference while ordinary playback catches up.
export class PictureHandoff {
  private retained?: VideoFrame;
  private original?: VideoFrame;
  private segment?: object;

  select(prepared: VideoFrame | undefined, segment: object | undefined, ordinaryMs: number | undefined) {
    if (prepared) {
      if (prepared !== this.original) {
        this.clear();
        this.retained = prepared.clone();
        this.original = prepared;
      }
      this.segment = segment;
    } else if (segment !== this.segment ||
        (this.retained && ordinaryMs !== undefined && Math.round(ordinaryMs * 1000) >= this.retained.timestamp)) {
      this.clear();
    }
    return this.retained;
  }

  clear() {
    this.retained?.close();
    this.retained = undefined;
    this.original = undefined;
    this.segment = undefined;
  }
}
