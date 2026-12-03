import SpeakerNotes from './SpeakerNotes';

interface CaptureShortcutOverlaysProps {
  panel: 'shortcuts' | 'notes';
  onClose: () => void;
}

export default function CaptureShortcutOverlays({ panel, onClose }: CaptureShortcutOverlaysProps) {
  const shortcuts = panel === 'shortcuts';
  return (
    <section className="capture-utility" aria-labelledby="capture-utility-title">
      <header>
        <h2 id="capture-utility-title">{shortcuts ? 'Keyboard Shortcuts' : 'Speaker Notes'}</h2>
        <button onClick={onClose} aria-label="Close panel">Esc</button>
      </header>
      {shortcuts ? (
        <div className="shortcut-list">
          <div className="shortcut-row"><span>Start / finish recording</span><kbd>⌘ ⌥ ⌃ R</kbd></div>
          <div className="shortcut-row"><span>Restart recording</span><kbd>⌘ ⌥ ⌃ ⇧ R</kbd></div>
          <p>On macOS, finish and restart also work while another app is focused when Accessibility access is enabled. Starting requires the capture bar to be focused.</p>
          <div className="shortcut-row"><span>Show speaker notes</span><kbd>⌘ ⌥ /</kbd></div>
          <div className="shortcut-row"><span>Show shortcuts</span><kbd>⌘ /</kbd></div>
        </div>
      ) : (
        <SpeakerNotes />
      )}
    </section>
  );
}
