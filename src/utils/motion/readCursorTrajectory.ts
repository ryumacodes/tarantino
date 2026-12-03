import { decodeCursorTrajectory, type CursorTrajectory } from './cursorTrajectory';

export async function readCursorTrajectory(text: string, signal: AbortSignal): Promise<CursorTrajectory> {
  if (signal.aborted) throw new DOMException('Cursor preview cancelled', 'AbortError');
  if (text.length < 256 * 1024) return decodeCursorTrajectory(text);

  const worker = new Worker(new URL('./cursorTrajectory.worker.ts', import.meta.url), { type: 'module' });
  let abort: () => void = () => {};
  try {
    return await new Promise<CursorTrajectory>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort);
      worker.onmessage = (event: MessageEvent<CursorTrajectory>) => resolve(event.data);
      worker.onerror = event => reject(new Error(event.message));
      worker.postMessage(text);
    });
  } finally {
    signal.removeEventListener('abort', abort);
    worker.terminate();
  }
}
