export function isNotesShortcut(event: KeyboardEvent) {
  return event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey &&
    (event.key === '/' || event.code === 'Slash');
}
