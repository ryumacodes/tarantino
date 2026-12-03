import { describe, expect, it } from 'vitest';
import { mouseSidecarPath } from './mouseSidecarPath';

describe('mouseSidecarPath', () => {
  it.each([
    ['/captures/take.mp4', '/captures/take.mouse.json'],
    ['/archive.mp4/processed_take.v2.MOV', '/archive.mp4/processed_take.v2.mouse.json'],
    ['C:\\recordings\\session.webm', 'C:\\recordings\\session.mouse.json'],
    ['processed_take', 'processed_take.mouse.json'],
  ])('finds the recorded mouse data for %s', (video, expected) => {
    expect(mouseSidecarPath(video)).toBe(expected);
  });
});
