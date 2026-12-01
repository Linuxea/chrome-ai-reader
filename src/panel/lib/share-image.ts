/**
 * F14 — share-image service: turns a share card DOM node into a PNG.
 *
 * Pipeline (design §4.1): build card → mount off-screen to measure →
 * XMLSerializer → <svg><foreignObject> data URL → Image → canvas.drawImage
 * at 2x → PNG Blob → download / clipboard.
 *
 * Deliberately thin: jsdom cannot run Image/canvas, so this module stays
 * free of decision logic (truncation cascade and card structure live in
 * ui/share-card; collection + modal in features/share-image). The
 * rasterization itself is manual-verified (AC-02 / AC-03).
 */

import { fitShareCard, type ShareCardData, type FittedShareCard } from './share-card';
import { downloadFile, sanitizeFilename } from '../../shared/download';
import { formatDateOnly } from '../../shared/format';
import { t } from '../../shared/i18n.js';

/**
 * D-01 (revised 2026-12): 3x. The card is 720 CSS px wide, so 2x produced a
 * 1440 px PNG — crisp at 1:1 but soft the moment a viewer shows it larger
 * (HiDPI at natural size, 150 % OS scaling) and after a chat app recompresses
 * it. 3x = 2160 px keeps 14 px body text at 42 device px, which survives both.
 * Verified that drawImage re-rasterizes the foreignObject SVG at the target
 * size (pixel-identical to a native 2x render), so this is real resolution,
 * not an upscale.
 */
const PNG_SCALE = 3;
/**
 * Canvas safety: keep the longest side under 32000 px (Chrome's own limit is
 * 65535, but a 16000 px-tall card at 3x would also be a 100M-pixel canvas).
 * The E-01 cascade caps cards at MAX_CARD_HEIGHT = 16000 CSS px; beyond
 * ~10666 px the scale falls back toward 2x instead of failing toBlob.
 */
const MAX_PNG_SIDE = 32000;

/** Uniform scale that both fills `scale` and keeps the canvas inside limits. */
export function pngScaleFor(height: number, scale: number = PNG_SCALE): number {
  return Math.max(1, Math.min(scale, MAX_PNG_SIDE / Math.max(height, 1)));
}

/** Mount off-screen, read the laid-out height, remove immediately. */
function measureOffscreen(el: HTMLElement): number {
  el.style.position = 'fixed';
  el.style.left = '-9999px';
  el.style.top = '0';
  document.body.appendChild(el);
  try {
    return Math.ceil(el.getBoundingClientRect().height);
  } finally {
    el.remove();
    // Strip the off-screen positioning: the same node is serialized into the
    // SVG right after measuring, and a leftover fixed/-9999px card renders
    // as an (almost) blank PNG (verified on Chromium).
    el.style.removeProperty('position');
    el.style.removeProperty('left');
    el.style.removeProperty('top');
  }
}

/** Build the card with the E-01 fit cascade (soft cut → 560px → hard cut). */
export function buildFittedCard(data: ShareCardData): FittedShareCard {
  return fitShareCard(data, measureOffscreen);
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    // E-02: rasterization failure propagates — the caller toasts and never
    // opens the modal.
    img.onerror = () => reject(new Error('share card rasterization failed'));
    img.src = url;
  });
}

/**
 * Serialize `el` into a self-contained SVG (foreignObject), load it as an
 * image and paint it onto a canvas at `scale`. The card carries its own
 * inline <style> and no external url() references, and the SVG must be fed
 * to the Image as a data: URL — Chromium taints the canvas for ANY
 * foreignObject SVG loaded from a blob: URL (even bare text inside), while
 * the identical SVG via a data: URL exports cleanly.
 */
export async function rasterizeElement(
  el: HTMLElement,
  width: number,
  height: number,
  scale: number = PNG_SCALE,
): Promise<Blob> {
  const html = new XMLSerializer().serializeToString(el);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">` +
    `<foreignObject x="0" y="0" width="100%" height="100%">${html}</foreignObject></svg>`;
  const svgUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  const img = await loadImage(svgUrl);
  const s = pngScaleFor(height, scale);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * s));
  canvas.height = Math.max(1, Math.round(height * s));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas 2d context unavailable');
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('canvas.toBlob produced nothing'))),
      'image/png',
    );
  });
}

/** AC-02: `小梨子_YYYY-MM-DD_页面标题前30字.png` (title part omitted when empty). */
export function buildShareFilename(pageTitle: string): string {
  const parts = [sanitizeFilename(t('share.filePrefix')), formatDateOnly(new Date())];
  if (pageTitle && pageTitle.trim()) parts.push(sanitizeFilename(pageTitle));
  return `${parts.join('_')}.png`;
}

/** R-05: save the PNG via the shared download path. */
export function downloadShareImage(blob: Blob, filename: string): void {
  downloadFile(blob, filename, 'image/png');
}

/** R-05 / E-03: write the PNG to the clipboard (manifest: clipboardWrite). */
export async function copyShareImage(blob: Blob): Promise<void> {
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
}
