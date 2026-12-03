export function mouseSidecarPath(videoPath: string): string {
  const start = Math.max(videoPath.lastIndexOf('/'), videoPath.lastIndexOf('\\')) + 1;
  const filename = videoPath.slice(start);
  const dot = filename.lastIndexOf('.');
  const stem = dot > 0 ? filename.slice(0, dot) : filename;
  return videoPath.slice(0, start) + stem + '.mouse.json';
}
