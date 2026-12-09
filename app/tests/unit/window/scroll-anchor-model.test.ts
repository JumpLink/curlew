import { describe, expect, it } from '@gjsify/unit';

import { anchoredValue, isAtEnd } from '../../../src/window/scroll-anchor-model.ts';

export default async () => {
  describe('the scroll anchor on resize', () => {
    it('knows the end within the slack', () => {
      expect(isAtEnd({ value: 500, upper: 1000, pageSize: 500 })).toBe(true);
      expect(isAtEnd({ value: 495, upper: 1000, pageSize: 500 })).toBe(true);
      expect(isAtEnd({ value: 400, upper: 1000, pageSize: 500 })).toBe(false);
    });

    it('stays at the end when the window shrinks', () => {
      // Before: value 500, page 500, upper 1000. The keyboard takes 200 px: page 300.
      expect(anchoredValue(true, { value: 500, upper: 1000, pageSize: 300 })).toBe(700);
    });

    it('stays at the end when the window grows', () => {
      expect(anchoredValue(true, { value: 700, upper: 1000, pageSize: 500 })).toBe(500);
    });

    it('keeps the top offset when the reader is not at the end', () => {
      expect(anchoredValue(false, { value: 200, upper: 1000, pageSize: 300 })).toBe(200);
      expect(anchoredValue(false, { value: 200, upper: 1000, pageSize: 600 })).toBe(200);
    });

    it('never leaves the content', () => {
      expect(anchoredValue(false, { value: 900, upper: 1000, pageSize: 600 })).toBe(400);
      expect(anchoredValue(true, { value: 0, upper: 100, pageSize: 300 })).toBe(0);
      expect(anchoredValue(false, { value: -5, upper: 1000, pageSize: 300 })).toBe(0);
    });
  });
};
