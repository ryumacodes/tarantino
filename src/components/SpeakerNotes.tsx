import { useEffect, useRef, useState } from 'react';
import { startNotesScroll } from '../utils/capture/notesScroll';

const defaultFontSize = 14;

function useNotesPreference(key: string, fallback: string) {
  const storageKey = 'speaker-notes.' + key;
  const read = () => {
    try { return localStorage.getItem(storageKey) ?? fallback; }
    catch { return fallback; }
  };
  const [value, setValue] = useState(read);
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === storageKey || event.key === null) setValue(read());
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [storageKey, fallback]);
  const update = (next: string) => {
    setValue(next);
    try { localStorage.setItem(storageKey, next); } catch { /* Keep the current draft in memory. */ }
  };
  return [value, update] as const;
}

function numberInRange(text: string, min: number, max: number, fallback: number) {
  const value = Number(text);
  return text.trim() && Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
}

export default function SpeakerNotes() {
  const [content, setContent] = useNotesPreference('text', '');
  const [speedText, setSpeed] = useNotesPreference('speed', '5');
  const [sizeText, setFontSize] = useNotesPreference('font-size', String(defaultFontSize));
  const speed = numberInRange(speedText, 0, 25, 5);
  const fontSize = numberInRange(sizeText, 12, 32, defaultFontSize);
  const [playing, setPlaying] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const toggle = (event: KeyboardEvent) => {
      if (event.repeat || !event.metaKey || !event.altKey || event.ctrlKey || event.shiftKey) return;
      if (event.code !== 'Period' && event.key !== '.') return;
      event.preventDefault();
      setPlaying(active => !active);
    };
    window.addEventListener('keydown', toggle);
    return () => window.removeEventListener('keydown', toggle);
  }, []);

  useEffect(() => {
    const area = field.current;
    if (!area || !playing || !speed) return;
    return startNotesScroll(area, speed * fontSize / defaultFontSize);
  }, [playing, speed, fontSize]);

  return (
    <div className="speaker-prompter">
      <div className="speaker-prompter__controls">
        <button type="button" aria-pressed={playing} title="Toggle prompter (⌘ ⌥ .)"
          onClick={() => setPlaying(active => !active)}>{playing ? 'Pause' : 'Play'}</button>
        <label>Speed <input type="range" min={0} max={25} value={speed}
          onChange={event => setSpeed(event.currentTarget.value)} /></label>
        <label>Font size <input type="range" min={12} max={32} value={fontSize}
          onChange={event => setFontSize(event.currentTarget.value)} /></label>
      </div>
      <textarea ref={field} aria-label="Speaker notes" value={content}
        style={{ fontSize, lineHeight: 1.5 }} onChange={event => setContent(event.currentTarget.value)}
        placeholder="Private notes for this recording..." />
    </div>
  );
}
