/**
 * D-01 resolution guard: `pngScaleFor` — the 3x export must drop back toward
 * 2x for cards near the E-01 height cap instead of building a canvas Chrome
 * cannot hand back from toBlob. Pure arithmetic, no layout.
 */
import { vi, describe, it, expect } from 'vitest';

// share-image imports i18n.js, which registers chrome.storage.onChanged at
// module load — chrome must exist BEFORE the import (same pattern as
// tests/panel/share-card.test.ts).
vi.hoisted(() => {
  globalThis.chrome = {
    storage: {
      sync: {
        get: (_keys: unknown, cb?: (data: Record<string, unknown>) => void) => cb?.({}),
        set: () => {},
      },
      onChanged: { addListener: () => {}, removeListener: () => {} },
    },
  } as unknown as typeof chrome;
});

import { pngScaleFor } from '../../src/panel/lib/share-image';

const MAX_PNG_SIDE = 32000;
const CARD_HEIGHT_CAP = 16000;

describe('pngScaleFor', () => {
  it('uses the full 3x for an ordinary card', () => {
    expect(pngScaleFor(900)).toBe(3);
    expect(pngScaleFor(2000)).toBe(3);
  });

  it('keeps a 3x canvas inside the side limit', () => {
    for (const h of [6000, 10666]) {
      expect(h * pngScaleFor(h)).toBeLessThanOrEqual(MAX_PNG_SIDE);
    }
  });

  it('falls back toward 2x at the height cap (never below the old 1440px baseline)', () => {
    const s = pngScaleFor(CARD_HEIGHT_CAP);
    expect(s).toBeLessThan(3);
    expect(s).toBeGreaterThanOrEqual(2);
    expect(720 * s).toBeGreaterThanOrEqual(1440);
  });

  it('never returns a scale that would make the image smaller than 1x', () => {
    expect(pngScaleFor(999_999)).toBe(1);
  });

  it('honours an explicit scale argument', () => {
    expect(pngScaleFor(900, 2)).toBe(2);
    expect(pngScaleFor(20_000, 2)).toBe(1.6);
  });
});