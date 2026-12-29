import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { NRect } from './types';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
export { pdfjs };
export type PDFDoc = pdfjs.PDFDocumentProxy;

const pageCache = new WeakMap<PDFDoc, Map<number, Promise<pdfjs.PDFPageProxy>>>();
/** One PDFPageProxy per page, shared by everything that draws or reads it. */
export function getPage(doc: PDFDoc, n: number) {
  let m = pageCache.get(doc);
  if (!m) pageCache.set(doc, (m = new Map()));
  let p = m.get(n);
  if (!p) m.set(n, (p = doc.getPage(n)));
  return p;
}

export async function loadPdf(data: ArrayBuffer | Uint8Array) {
  return pdfjs.getDocument({ data, isEvalSupported: false }).promise;
}

/** Render the first page to a data URL (used for library covers). */
export async function renderCover(data: ArrayBuffer, width = 360): Promise<{ cover: string; pages: number }> {
  const doc = await loadPdf(new Uint8Array(data.slice(0)));
  const page = await doc.getPage(1);
  const vp0 = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: width / vp0.width });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(vp.width);
  canvas.height = Math.round(vp.height);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  const cover = canvas.toDataURL('image/jpeg', 0.82);
  const pages = doc.numPages;
  doc.destroy();
  return { cover, pages };
}

/** Map a point in the rotated (outer) box back to unrotated page space. W,H = unrotated size. */
function unrotate(x: number, y: number, rot: number, W: number, H: number): [number, number] {
  switch (rot) {
    case 90: return [y, H - x];
    case 180: return [W - x, H - y];
    case 270: return [W - y, x];
    default: return [x, y];
  }
}

export function clientRectToNorm(r: DOMRect, outer: DOMRect, rot: number, W: number, H: number): NRect {
  const [x1, y1] = unrotate(r.left - outer.left, r.top - outer.top, rot, W, H);
  const [x2, y2] = unrotate(r.right - outer.left, r.bottom - outer.top, rot, W, H);
  return {
    x: Math.min(x1, x2) / W,
    y: Math.min(y1, y2) / H,
    w: Math.abs(x2 - x1) / W,
    h: Math.abs(y2 - y1) / H,
  };
}

export function pointToNorm(cx: number, cy: number, outer: DOMRect, rot: number, W: number, H: number) {
  const [x, y] = unrotate(cx - outer.left, cy - outer.top, rot, W, H);
  return { x: x / W, y: y / H };
}

/**
 * Turn the rectangles of a selection into tidy bands, one per line. Scanned books have a separate
 * box for every word, of slightly different heights and with gaps between them, so: group the boxes
 * into lines, join boxes on a line that are a word space or so apart, and give the whole line one
 * height (the middle of the boxes' heights, centred on the line), so it reads like a marker stroke.
 */
export function mergeRects(rects: NRect[]): NRect[] {
  const rs = rects
    .filter((r) => r.w > 0.001 && r.h > 0.001 && r.h < 0.2 && r.w < 0.98)
    .sort((a, b) => a.y + a.h / 2 - (b.y + b.h / 2));
  // lines: boxes whose vertical middles are close
  const lines: NRect[][] = [];
  for (const r of rs) {
    const mid = r.y + r.h / 2;
    const line = lines.find((l) => {
      const lm = l.reduce((s, b) => s + b.y + b.h / 2, 0) / l.length;
      const lh = l.reduce((s, b) => s + b.h, 0) / l.length;
      return Math.abs(mid - lm) < Math.min(lh, r.h) * 0.5;
    });
    if (line) line.push(r);
    else lines.push([r]);
  }
  const out: NRect[] = [];
  for (const line of lines) {
    const hs = line.map((b) => b.h).sort((a, b) => a - b);
    const h = hs[Math.floor(hs.length / 2)];
    const mid = line.reduce((s, b) => s + b.y + b.h / 2, 0) / line.length;
    const gapMax = Math.max(0.03, h * 1.6); // about a word space and a half
    let cur: NRect | null = null;
    for (const b of line.sort((a, c) => a.x - c.x)) {
      if (cur && b.x - (cur.x + cur.w) < gapMax) {
        cur.w = Math.max(cur.x + cur.w, b.x + b.w) - cur.x;
        continue;
      }
      cur = { x: b.x, y: mid - h / 2, w: b.w, h };
      out.push(cur);
    }
  }
  return out.sort((a, b) => a.y - b.y || a.x - b.x);
}

/** CSS transform for the inner (unrotated) page surface inside its rotated box. */
export function rotationTransform(rot: number, w: number, h: number) {
  switch (rot) {
    case 90: return `rotate(90deg) translate(0, ${-h}px)`;
    case 180: return `rotate(180deg) translate(${-w}px, ${-h}px)`;
    case 270: return `rotate(270deg) translate(${-w}px, 0)`;
    default: return 'none';
  }
}
