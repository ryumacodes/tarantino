import { describe, expect, it } from 'vitest';
import { contentInset, previewGeometry } from './previewGeometry';

describe('preview output geometry', () => {
  it('fits widescreen content into a portrait export without stretching', () => {
    const geometry = previewGeometry({ output: { width: 608, height: 1080 },
      source: { width: 1920, height: 1080 }, viewport: { width: 608, height: 1080 }, padding: 0 });
    expect(geometry).toEqual({ canvasWidth: 608, canvasHeight: 1080, planeWidth: 608, planeHeight: 342 });
  });
  it('uses custom output geometry and padding before scaling to the viewport', () => {
    const geometry = previewGeometry({ output: { width: 1000, height: 1000 },
      source: { width: 1920, height: 1080 }, viewport: { width: 500, height: 300 }, padding: 10 });
    expect(geometry).toEqual({ canvasWidth: 300, canvasHeight: 300, planeWidth: 250, planeHeight: 140.625 });
  });
  it.each([
    [1118, 720, 798.8904299583912, 514.2857142857143],
    [1678, 1080, 1198.3356449375867, 771.4285714285714],
  ])('keeps the fitted footage fractional at %i × %i', (width, height, fittedWidth, fittedHeight) => {
    const output = {width, height};
    const plane = previewGeometry({output, viewport: output, source: {width: 1280, height: 824}, padding: 20});
    expect(plane.planeWidth).toBeCloseTo(fittedWidth, 10);
    expect(plane.planeHeight).toBeCloseTo(fittedHeight, 10);
  });
  it('preserves the source aspect when it nearly matches the canvas', () => {
    const output = {width: 1000, height: 1000};
    const plane = previewGeometry({output, viewport: output, source: {width: 1000, height: 999}, padding: 0});
    expect(plane.planeHeight).toBe(999);
  });
  it('preserves desktop window proportions', () => {
    const geometry = previewGeometry({ output: { width: 1920, height: 1080 },
      source: { width: 1748, height: 1418 }, viewport: { width: 1920, height: 1080 }, padding: 0,
      desktop: { screen: { width: 1470, height: 956 }, window: { width: 874, height: 709 } } });
    expect(geometry.planeWidth).toBeCloseTo(874 * 1080 / 956, 10);
    expect(geometry.planeHeight).toBeCloseTo(709 * 1080 / 956, 10);
  });
});

describe('content padding', () => {
  it.each([
    [1920, 1080, 10, 90],
    [608, 1080, 10, 608 / 12],
    [1000, 1000, 10, 1000 / 12],
    [1920, 1080, 50, 270],
    [1920, 1080, 0, 0],
  ])('insets %i × %i at %i percent by %i pixels on each side', (width, height, padding, inset) => {
    expect(contentInset(width, height, padding)).toBeCloseTo(inset, 10);
    expect(contentInset(height, width, padding)).toBeCloseTo(inset, 10);
  });
});
