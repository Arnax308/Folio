import { useEffect, useRef, type RefObject } from 'react';
import { pointToNorm } from './pdf';
import type { HighlightColor, InkStroke, InkTool } from './types';

/* ------------------------------- Tools -------------------------------- */
/**
 * select: drag (or tap a word) to select text, then the usual bar appears.
 * marker: the highlighter. Over text it makes an ordinary highlight (the same as selecting with a finger
 *         and picking a colour); where a page has no text (a picture, a scan without OCR) it draws.
 */
export type InkMode = InkTool | 'eraser' | 'select';
export interface InkSettings {
  mode: InkMode;
  pen: { color: string; size: number };
  marker: { color: string; size: number };
}

export const PEN_COLORS = ['#1d1f24', '#2457c5', '#c8322f', '#1f7a4c'];
/** The highlighter's colours are the highlight colours. */
export const MARKER_COLORS = ['#ffd84a', '#86e3a8', '#85c8ff', '#ff9cc2', '#bda4ff'];
const MARKER_IDS: HighlightColor[] = ['yellow', 'green', 'blue', 'pink', 'purple'];
export const markerColorId = (hex: string): HighlightColor => MARKER_IDS[MARKER_COLORS.indexOf(hex)] ?? 'yellow';
/** Stroke widths as a fraction of the page width: fine, medium, bold. */
export const SIZES: Record<InkTool, number[]> = {
  pen: [0.0014, 0.0024, 0.004],
  marker: [0.011, 0.017, 0.026],
};

const KEY = 'folio.ink';
export function loadInkSettings(): InkSettings {
  const d: InkSettings = { mode: 'pen', pen: { color: PEN_COLORS[0], size: 1 }, marker: { color: MARKER_COLORS[0], size: 1 } };
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || '{}');
    return { ...d, ...v, pen: { ...d.pen, ...v.pen }, marker: { ...d.marker, ...v.marker } };
  } catch {
    return d;
  }
}
export function saveInkSettings(s: InkSettings) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* ignore */
  }
}

/* ------------------------------ Geometry ------------------------------ */
// Strokes are drawn in an SVG whose view box is 1000 wide and 1000 × (height / width) tall.
export const VB = 1000;

/** A smooth SVG path through the points (quadratic curves through the midpoints). */
export function strokePath(pts: number[], ar: number) {
  const n = pts.length / 2;
  if (!n) return '';
  const X = (i: number) => +(pts[i * 2] * VB).toFixed(1);
  const Y = (i: number) => +(pts[i * 2 + 1] * VB * ar).toFixed(1);
  if (n === 1) return `M${X(0)} ${Y(0)}l0.01 0`; // a dot
  if (n === 2) return `M${X(0)} ${Y(0)}L${X(1)} ${Y(1)}`;
  let d = `M${X(0)} ${Y(0)}`;
  for (let i = 1; i < n - 1; i++) {
    const mx = +((X(i) + X(i + 1)) / 2).toFixed(1);
    const my = +((Y(i) + Y(i + 1)) / 2).toFixed(1);
    d += `Q${X(i)} ${Y(i)} ${mx} ${my}`;
  }
  return d + `L${X(n - 1)} ${Y(n - 1)}`;
}

/** Does the stroke pass within `r` (a fraction of page width) of the point? */
export function strokeHit(s: InkStroke, x: number, y: number, r: number, ar: number) {
  const reach = r + s.width / 2;
  const px = x;
  const py = y * ar;
  for (let i = 0; i < s.pts.length; i += 2) {
    const ax = s.pts[i];
    const ay = s.pts[i + 1] * ar;
    const bx = i + 2 < s.pts.length ? s.pts[i + 2] : ax;
    const by = i + 2 < s.pts.length ? s.pts[i + 3] * ar : ay;
    const dx = bx - ax;
    const dy = by - ay;
    const len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len)) : 0;
    if (Math.hypot(px - (ax + t * dx), py - (ay + t * dy)) <= reach) return true;
  }
  return false;
}

/* ------------------------------ Drawing ------------------------------- */
interface InkHandlers {
  settings: () => InkSettings;
  /** Has a stylus been used? Then fingers move the page instead of drawing. */
  stylus: () => boolean;
  onStylus: () => void;
  strokesOn: (page: number) => InkStroke[];
  onStroke: (s: InkStroke) => void;
  onErase: (ids: string[]) => void;
  /** Text was selected with the Select tool (show the bar), or swept with the highlighter (highlight it). */
  onText: (kind: 'select' | 'highlight', color: HighlightColor) => void;
}

/* ----------------------------- Text tools ----------------------------- */
type Caret = { node: Text; offset: number };

/** The place in the page's text under a point: exact when the point is on a word, else the nearest word on that line. */
function caretAt(x: number, y: number, pageEl: HTMLElement): Caret | null {
  const layer = pageEl.querySelector<HTMLElement>('.textLayer');
  if (!layer) return null;
  const r = document.caretRangeFromPoint?.(x, y);
  if (r && r.startContainer.nodeType === Node.TEXT_NODE && layer.contains(r.startContainer)) return { node: r.startContainer as Text, offset: r.startOffset };
  let best: { tn: Text; b: DOMRect } | null = null;
  let bd = Infinity;
  for (const sp of layer.querySelectorAll('span')) {
    const tn = sp.firstChild;
    if (!tn || tn.nodeType !== Node.TEXT_NODE || !(tn as Text).data.trim()) continue;
    const b = sp.getBoundingClientRect();
    const dy = y < b.top ? b.top - y : y > b.bottom ? y - b.bottom : 0;
    const dx = x < b.left ? b.left - x : x > b.right ? x - b.right : 0;
    const d = dy * 4 + dx; // a different line is much further away than a word along the same line
    if (d < bd) {
      bd = d;
      best = { tn: tn as Text, b };
    }
  }
  if (!best || bd > 80) return null;
  const f = Math.min(1, Math.max(0, (x - best.b.left) / Math.max(1, best.b.width)));
  return { node: best.tn, offset: Math.round(f * best.tn.data.length) };
}

/** The word around a caret (a tap selects a word). */
function wordAt(c: Caret): [number, number] {
  const s = c.node.data;
  let a = Math.min(c.offset, s.length);
  let b = a;
  const isW = (ch: string) => /[\p{L}\p{N}'’-]/u.test(ch);
  if (a < s.length && !isW(s[a]) && a > 0 && isW(s[a - 1])) a = b = a - 1;
  while (a > 0 && isW(s[a - 1])) a--;
  while (b < s.length && isW(s[b])) b++;
  return a < b ? [a, b] : [Math.max(0, c.offset - 1), Math.min(s.length, c.offset + 1)];
}

const UI ='button, input, textarea, select, a, .popover, .hl-popover, .sel-toolbar, .ref-card, .notes-peek, .side-panel, .ink-bar, .turn-edge, .spread-nav';
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
let nextId = 0;

/**
 * Pen mode: draw on pages with a mouse, stylus or finger. A stylus's eraser end (or its side button)
 * erases. Once a stylus has been used, a finger moves the page instead of drawing, and the palm is ignored.
 *
 * Speed matters with a stylus: while drawing, the stroke goes onto a low-latency canvas laid over the
 * page (only the new bit of line is drawn for each movement, nothing is laid out again), fed by the
 * stylus's raw, high-rate input where the browser offers it. When the pen lifts, the finished stroke
 * is saved and drawn as part of the page.
 */
export function useInk(root: RefObject<HTMLElement | null>, enabled: boolean, handlers: InkHandlers) {
  const h = useRef(handlers);
  h.current = handlers;

  useEffect(() => {
    const el = root.current;
    if (!el || !enabled) return;
    type Cur = {
      pointer: number;
      page: number;
      box: DOMRect;
      rot: number;
      W: number;
      H: number;
      ar: number;
      pts: number[];
      erase: boolean;
      erased: Set<string>;
      mode: InkTool;
      color: string;
      width: number;
      // the live stroke: a canvas over the page, the last point and the middle of the last segment
      canvas: HTMLCanvasElement | null;
      ctx: CanvasRenderingContext2D | null;
      last: [number, number];
      mid: [number, number];
      // the Select tool, or the highlighter over text: where the text selection started
      text: { kind: 'select' | 'highlight'; anchor: Caret; pageEl: HTMLElement; x0: number; y0: number; moved: boolean } | null;
    };
    let cur: Cur | null = null;
    const touches = new Set<number>();
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const raw = 'onpointerrawupdate' in window;
    const moveEvent = (raw ? 'pointerrawupdate' : 'pointermove') as 'pointermove';

    const at = (c: Cur, x: number, y: number): [number, number] => {
      const p = pointToNorm(x, y, c.box, c.rot, c.W, c.H);
      return [clamp01(p.x), clamp01(p.y)];
    };

    const eraseAt = (c: Cur, x: number, y: number) => {
      const hit = h.current
        .strokesOn(c.page)
        .filter((s) => !c.erased.has(s.id) && strokeHit(s, x, y, 0.012, c.ar))
        .map((s) => s.id);
      if (!hit.length) return;
      hit.forEach((id) => c.erased.add(id));
      h.current.onErase(hit);
    };

    /** A canvas over the visible part of the page, for the stroke being drawn. */
    const liveCanvas = (c: Cur, pageEl: HTMLElement) => {
      const pr = pageEl.getBoundingClientRect();
      const vr = el.getBoundingClientRect();
      const left = Math.max(pr.left, vr.left);
      const top = Math.max(pr.top, vr.top);
      const w = Math.min(pr.right, vr.right) - left;
      const hgt = Math.min(pr.bottom, vr.bottom) - top;
      if (w <= 0 || hgt <= 0) return;
      const canvas = document.createElement('canvas');
      canvas.className = 'ink-live' + (c.mode === 'marker' ? ' marker' : '') + (pageEl.closest('.filter-night') ? ' night' : '');
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(hgt * dpr);
      Object.assign(canvas.style, { left: left + 'px', top: top + 'px', width: w + 'px', height: hgt + 'px' });
      document.body.append(canvas);
      const ctx = canvas.getContext('2d', { desynchronized: true }) as CanvasRenderingContext2D | null;
      if (!ctx) return canvas.remove();
      ctx.scale(dpr, dpr);
      ctx.translate(-left, -top);
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.strokeStyle = c.color;
      ctx.lineWidth = Math.max(0.75, c.width * c.W);
      c.canvas = canvas;
      c.ctx = ctx;
    };

    /** Draw just the new bit of line: a curve from the middle of the last segment to the middle of this one. */
    const extend = (c: Cur, x: number, y: number) => {
      const ctx = c.ctx;
      if (!ctx) return;
      const mid: [number, number] = [(c.last[0] + x) / 2, (c.last[1] + y) / 2];
      ctx.beginPath();
      ctx.moveTo(c.mid[0], c.mid[1]);
      ctx.quadraticCurveTo(c.last[0], c.last[1], mid[0], mid[1]);
      ctx.stroke();
      c.last = [x, y];
      c.mid = mid;
    };

    const cancel = () => {
      cur?.canvas?.remove();
      cur = null;
    };

    const down = (e: PointerEvent) => {
      if (e.pointerType === 'touch') {
        touches.add(e.pointerId);
        // a second finger: it's a pinch, not a stroke
        if (touches.size > 1) return cancel();
        if (h.current.stylus()) return; // fingers move the page; the stylus draws
      }
      if (e.pointerType === 'pen') h.current.onStylus();
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (cur) return;
      const t = e.target as Element;
      if (t.closest(UI)) return;
      const pageEl = t.closest<HTMLElement>('.page[data-page]');
      if (!pageEl) return;
      const role = pageEl.closest<HTMLElement>('[data-role]')?.dataset.role;
      if (role && role !== 'rest') return;
      const surface = pageEl.querySelector<HTMLElement>('.page-surface');
      if (!surface) return;
      e.preventDefault();
      e.stopPropagation();

      const s = h.current.settings();
      // the stylus's eraser end, or its barrel button held down
      const erase = s.mode === 'eraser' || (e.pointerType === 'pen' && (e.button === 5 || (e.buttons & 32) !== 0 || (e.buttons & 2) !== 0));
      const mode: InkTool = s.mode === 'marker' ? 'marker' : 'pen';
      const W = surface.offsetWidth;
      const H = surface.offsetHeight;
      const c: Cur = {
        pointer: e.pointerId,
        page: Number(pageEl.dataset.page),
        box: (pageEl.querySelector<HTMLElement>('.page-crop') ?? pageEl).getBoundingClientRect(),
        rot: Number(pageEl.dataset.rot || 0),
        W,
        H,
        ar: H / W,
        pts: [],
        erase,
        erased: new Set(),
        mode,
        color: s[mode].color,
        width: SIZES[mode][s[mode].size] ?? SIZES[mode][1],
        canvas: null,
        ctx: null,
        last: [e.clientX, e.clientY],
        mid: [e.clientX, e.clientY],
        text: null,
      };
      // Select, or the highlighter over text: select text from here as the pointer moves
      if (!erase && (s.mode === 'select' || s.mode === 'marker')) {
        const anchor = caretAt(e.clientX, e.clientY, pageEl);
        if (anchor) c.text = { kind: s.mode === 'select' ? 'select' : 'highlight', anchor, pageEl, x0: e.clientX, y0: e.clientY, moved: false };
        else if (s.mode === 'select') return; // nothing to select here
      }
      cur = c;
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      if (c.text) {
        window.getSelection()?.removeAllRanges();
        return;
      }
      const [x, y] = at(c, e.clientX, e.clientY);
      if (erase) return eraseAt(c, x, y);
      c.pts.push(x, y);
      liveCanvas(c, pageEl);
      extend(c, e.clientX + 0.01, e.clientY); // a dot, in case the pen lifts without moving
    };

    const move = (e: PointerEvent) => {
      const c = cur;
      if (!c || e.pointerId !== c.pointer) return;
      const t = c.text;
      if (t) {
        if (!t.moved && Math.hypot(e.clientX - t.x0, e.clientY - t.y0) < 6) return;
        t.moved = true;
        const to = caretAt(e.clientX, e.clientY, t.pageEl);
        if (to) window.getSelection()?.setBaseAndExtent(t.anchor.node, t.anchor.offset, to.node, to.offset);
        return;
      }
      const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
      for (const ev of events.length ? events : [e]) {
        const [x, y] = at(c, ev.clientX, ev.clientY);
        if (c.erase) {
          eraseAt(c, x, y);
          continue;
        }
        const n = c.pts.length;
        // skip points that barely moved: smaller files, smoother curves
        if (Math.hypot(x - c.pts[n - 2], (y - c.pts[n - 1]) * c.ar) < 0.0009) continue;
        c.pts.push(x, y);
        extend(c, ev.clientX, ev.clientY);
      }
    };

    const up = (e: PointerEvent) => {
      if (e.pointerType === 'touch') touches.delete(e.pointerId);
      const c = cur;
      if (!c || e.pointerId !== c.pointer) return;
      cur = null;
      try {
        el.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      // the click that follows isn't a click on the page (no highlight popover, no hiding the toolbar)
      const swallow = (k: Event) => (k.stopPropagation(), k.preventDefault());
      window.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener('click', swallow, true), 0);
      const t = c.text;
      if (t) {
        if (e.type === 'pointercancel') return;
        const sel = window.getSelection();
        // a tap selects the word under it
        if (!t.moved && sel) {
          const [a, b] = wordAt(t.anchor);
          sel.setBaseAndExtent(t.anchor.node, a, t.anchor.node, b);
        }
        if (sel && !sel.isCollapsed && sel.toString().trim()) h.current.onText(t.kind, markerColorId(h.current.settings().marker.color));
        return;
      }
      if (c.erase || e.type === 'pointercancel') {
        c.canvas?.remove();
        return;
      }
      h.current.onStroke({
        id: Date.now().toString(36) + (nextId++).toString(36),
        page: c.page,
        tool: c.mode,
        color: c.color,
        width: c.width,
        pts: c.pts.map((v) => +v.toFixed(4)),
        createdAt: Date.now(),
      });
      // the page draws the saved stroke; drop the live canvas once it has (or soon, if the window is hidden)
      const canvas = c.canvas;
      if (canvas) {
        let gone = false;
        const drop = () => {
          if (gone) return;
          gone = true;
          canvas.remove();
        };
        requestAnimationFrame(() => requestAnimationFrame(drop));
        setTimeout(drop, 250);
      }
    };

    el.addEventListener('pointerdown', down, true);
    el.addEventListener(moveEvent, move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    return () => {
      cancel();
      el.removeEventListener('pointerdown', down, true);
      el.removeEventListener(moveEvent, move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
    };
  }, [root, enabled]);
}
