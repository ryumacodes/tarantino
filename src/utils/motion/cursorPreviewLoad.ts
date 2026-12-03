interface SeekUpdates {
  subscribe: (listener: () => void) => () => void;
  restart: () => Promise<void>;
}

export async function loadCursorPreview<T>(
  duration: number,
  currentTime: () => number,
  compute: (until?: number) => Promise<T>,
  publish: (result: T, complete: boolean) => void,
  cancelled: () => boolean,
  seeks?: SeekUpdates,
): Promise<void> {
  let coveredEnd = 0;
  const prefixEnd = () => Math.ceil(Math.max(0, currentTime()) + 5000);
  let end = prefixEnd();
  while (!cancelled()) {
    const partial = end < duration;
    let restart: Promise<{error: unknown} | null> | undefined;
    const unsubscribe = seeks?.subscribe(() => {
      const time = currentTime();
      // A short backward scrub can use the prefix already in flight.
      const earlierPrefix = partial ? prefixEnd() + 5000 <= end : prefixEnd() < duration;
      if (!restart && !cancelled() && time >= coveredEnd && earlierPrefix) {
        restart = seeks.restart().then(() => null, error => ({error}));
      }
    });
    try {
      const result = await compute(partial ? end : undefined);
      if (!restart && !cancelled()) {
        publish(result, !partial);
        if (!partial) return;
        coveredEnd = end;
        end = currentTime() >= coveredEnd ? prefixEnd() : duration;
      }
    } catch (error) {
      if (!restart) throw error;
    } finally {
      unsubscribe?.();
    }
    if (restart) {
      const failure = await restart;
      if (failure) throw failure.error;
      end = currentTime() < coveredEnd ? duration : prefixEnd();
    }
  }
}
