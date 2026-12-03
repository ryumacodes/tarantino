import { expect, it, vi } from 'vitest';
import { PictureHandoff } from './pictureHandoff';

it('keeps a separately owned frame until ordinary video catches up or the clip changes', () => {
  const handoff = new PictureHandoff();
  const copy = { timestamp: 123456, close: vi.fn() };
  const input = { clone: vi.fn(() => copy) } as unknown as VideoFrame;
  const clip = {};
  expect(handoff.select(input, clip, 0)).toBe(copy);
  expect(handoff.select(input, clip, 0)).toBe(copy);
  expect(input.clone).toHaveBeenCalledTimes(1);
  expect(handoff.select(undefined, clip, undefined)).toBe(copy);
  expect(handoff.select(undefined, clip, 123)).toBe(copy);
  expect(handoff.select(undefined, clip, 123.456)).toBeUndefined();
  expect(copy.close).toHaveBeenCalledOnce();
  handoff.select(input, clip, 0);
  expect(handoff.select(undefined, {}, 0)).toBeUndefined();
  handoff.clear();
  expect(copy.close).toHaveBeenCalledTimes(2);
});
