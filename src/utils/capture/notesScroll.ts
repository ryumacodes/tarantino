const ticksPerSecond = 60;
// Window timers quantize the requested 60 Hz period to whole milliseconds.
const tickMilliseconds = Math.floor(1000 / ticksPerSecond);

export function startNotesScroll(area: HTMLTextAreaElement, nominalPixelsPerSecond: number) {
  let position = area.scrollTop;
  let previous = position;
  const step = nominalPixelsPerSecond / ticksPerSecond;
  let last = performance.now();
  const resetClock = () => { last = performance.now(); };
  document.addEventListener('visibilitychange', resetClock);
  const timer = window.setInterval(() => {
    const now = performance.now();
    const elapsed = now - last;
    last = now;
    if (document.hidden) return;
    const current = area.scrollTop;
    if (current !== previous) position = current;
    const end = area.scrollHeight - area.clientHeight;
    if (current >= end) return;
    position = Math.min(end, position + step * elapsed / tickMilliseconds);
    area.scrollTop = position;
    previous = area.scrollTop;
  }, tickMilliseconds);
  return () => {
    window.clearInterval(timer);
    document.removeEventListener('visibilitychange', resetClock);
  };
}
