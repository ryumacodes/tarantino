interface Size { width: number; height: number }

export function contentInset(width: number, height: number, padding: number): number {
  const ratio = Math.max(0, Number.isFinite(padding) ? padding : 0) / 100;
  const shorter = Math.min(width, height);
  return (shorter - shorter / (1 + 2 * ratio)) / 2;
}

/** Lay out the preview in output pixels first, then convert to scene units. */
export function previewGeometry({ output, source, viewport, padding, desktop }: {
  output: Size; source: Size; viewport: Size; padding: number;
  desktop?: { screen: Size; window: Size };
}) {
  const scale = Math.min(viewport.width / output.width, viewport.height / output.height);
  const inset = contentInset(output.width, output.height, padding);
  const contentWidth = output.width - 2 * inset;
  const contentHeight = output.height - 2 * inset;
  const hasDesktop = desktop && desktop.screen.width > 0 && desktop.screen.height > 0
    && desktop.window.width > 0 && desktop.window.height > 0;
  const host = hasDesktop ? desktop.screen : source;
  const footage = hasDesktop ? desktop.window : source;
  const fit = Math.min(contentWidth / host.width, contentHeight / host.height);
  const width = Math.min(contentWidth, footage.width * fit);
  const height = Math.min(contentHeight, footage.height * fit);
  return { canvasWidth: output.width * scale, canvasHeight: output.height * scale,
    planeWidth: width * scale, planeHeight: height * scale };
}
