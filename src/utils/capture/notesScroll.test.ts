import { afterEach, expect, it, vi } from 'vitest';
import { startNotesScroll } from './notesScroll';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('preserves the scrolling rate across timer cadences and resumes from manual scroll', () => {
  let now = 0;
  let tick = () => {};
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const visibility = new EventTarget();
  const document = Object.assign(visibility, { hidden: false });
  vi.stubGlobal('document', document);
  vi.stubGlobal('window', {
    setInterval(callback: () => void) { tick = callback; return 1; }, clearInterval: vi.fn(),
  });
  const area = { scrollTop: 0, scrollHeight: 1000, clientHeight: 100 };
  const cleanup = startNotesScroll(area as HTMLTextAreaElement, 50);
  for (const interval of [16, 20, 24]) {
    for (let t = 0; t < 480; t += interval) { now += interval; tick(); }
    expect(area.scrollTop).toBeCloseTo(now * 50 / (60 * 16), 6);
  }
  area.scrollTop = 400;
  now += 48; tick();
  expect(area.scrollTop).toBeCloseTo(402.5);
  document.hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  now += 8000;
  tick();
  expect(area.scrollTop).toBeCloseTo(402.5);
  now += 5000;
  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  now += 48; tick();
  expect(area.scrollTop).toBeCloseTo(405);
  cleanup();
});
