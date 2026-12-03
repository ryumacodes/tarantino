import { useEditorStore } from '../../../stores/editor';

export function startPreviewMediaSync(sync: () => void, media: readonly EventTarget[]) {
  const unsubscribe = useEditorStore.subscribe((state, previous) => {
    // Synchronize against the position just published by the editor clock.
    // A separate animation callback can run first after a long frame and
    // mistake the previous tick's position for a request to rewind.
    if (!state.isPlaying || state.isPlaying !== previous.isPlaying
      || state.currentTime !== previous.currentTime || state.playbackRevision !== previous.playbackRevision) {
      sync();
    }
  });
  const onReady = () => {
    if (!useEditorStore.getState().isPlaying) sync();
  };
  const events = ['loadedmetadata', 'canplay', 'seeked'];
  for (const element of media) for (const event of events) element.addEventListener(event, onReady);
  sync();
  return () => {
    unsubscribe();
    for (const element of media) for (const event of events) element.removeEventListener(event, onReady);
  };
}
