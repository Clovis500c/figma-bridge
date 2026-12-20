// build {type:"vector"}: SVG path data or a list of points → the path data Figma's vectorPaths accept
// (absolute M, L, Q, C and Z only). Relative commands, H/V, S/T shorthands and arcs are converted here.

const r = (n: number) => String(Math.round(n * 1000) / 1000);

/** Tokens of an SVG path: command letters and numbers ("1.5.5" is 1.5 then .5, "-1-2" is -1 then -2). */
function tokens(d: string): (string | number)[] {
  const out: (string | number)[] = [];
  const re = /([MmLlHhVvCcSsQqTtAaZz])|([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(d))) out.push(m[1] ?? Number(m[2]));
  return out;
}

const ARGS: Record<string, number> = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };

/** An elliptical arc (SVG endpoint form) as cubic Béziers: [c1x, c1y, c2x, c2y, x, y][]. */
function arcToCubics(x1: number, y1: number, rx: number, ry: number, angle: number, large: boolean, sweep: boolean, x2: number, y2: number): number[][] {
  if (!rx || !ry) return [[x1, y1, x2, y2, x2, y2]];
  const phi = (angle * Math.PI) / 180;
  const cos = Math.cos(phi);
  const sin = Math.sin(phi);
  const dx = (x1 - x2) / 2;
  const dy = (y1 - y2) / 2;
  const xp = cos * dx + sin * dy;
  const yp = -sin * dx + cos * dy;
  rx = Math.abs(rx);
  ry = Math.abs(ry);
  const lambda = (xp * xp) / (rx * rx) + (yp * yp) / (ry * ry);
  if (lambda > 1) {
    rx *= Math.sqrt(lambda);
    ry *= Math.sqrt(lambda);
  }
  const num = rx * rx * ry * ry - rx * rx * yp * yp - ry * ry * xp * xp;
  const den = rx * rx * yp * yp + ry * ry * xp * xp;
  const coef = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, num / den));
  const cxp = (coef * rx * yp) / ry;
  const cyp = (-coef * ry * xp) / rx;
  const cx = cos * cxp - sin * cyp + (x1 + x2) / 2;
  const cy = sin * cxp + cos * cyp + (y1 + y2) / 2;
  const ang = (ux: number, uy: number, vx: number, vy: number) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  const t1 = ang(1, 0, (xp - cxp) / rx, (yp - cyp) / ry);
  let dt = ang((xp - cxp) / rx, (yp - cyp) / ry, (-xp - cxp) / rx, (-yp - cyp) / ry);
  if (!sweep && dt > 0) dt -= 2 * Math.PI;
  else if (sweep && dt < 0) dt += 2 * Math.PI;
  const parts = Math.ceil(Math.abs(dt) / (Math.PI / 2) - 1e-9);
  const step = dt / parts;
  const k = (4 / 3) * Math.tan(step / 4);
  const out: number[][] = [];
  const at = (t: number) => [cx + rx * Math.cos(t) * cos - ry * Math.sin(t) * sin, cy + rx * Math.cos(t) * sin + ry * Math.sin(t) * cos];
  const deriv = (t: number) => [-rx * Math.sin(t) * cos - ry * Math.cos(t) * sin, -rx * Math.sin(t) * sin + ry * Math.cos(t) * cos];
  for (let i = 0; i < parts; i++) {
    const a = t1 + i * step;
    const b = a + step;
    const [ax, ay] = at(a) as [number, number];
    const [bx, by] = at(b) as [number, number];
    const [dax, day] = deriv(a) as [number, number];
    const [dbx, dby] = deriv(b) as [number, number];
    out.push([ax + k * dax, ay + k * day, bx - k * dbx, by - k * dby, bx, by]);
  }
  return out;
}

/** Any SVG path data → absolute M/L/Q/C/Z, the subset Figma's vectorPaths accept. Throws on bad data. */
export function normalizePath(d: string): string {
  const t = tokens(d);
  const out: string[] = [];
  let i = 0;
  let cmd = "";
  let x = 0, y = 0, sx = 0, sy = 0;
  // Last control point, for S and T reflections.
  let lc: [number, number] | null = null;
  let lq: [number, number] | null = null;
  const num = () => {
    const v = t[i++];
    if (typeof v !== "number") throw new Error(`path: expected a number after ${cmd} (got ${v ?? "the end"})`);
    return v;
  };
  while (i < t.length) {
    if (typeof t[i] === "string") cmd = t[i++] as string;
    else if (!cmd) throw new Error("path: must start with M");
    // A number after M/m continues as L/l.
    else if (cmd === "M") cmd = "L";
    else if (cmd === "m") cmd = "l";
    const C = cmd.toUpperCase();
    const rel = cmd !== C;
    if (!(C in ARGS)) throw new Error(`path: unknown command ${cmd}`);
    const ox = rel ? x : 0;
    const oy = rel ? y : 0;
    let nextC: [number, number] | null = null;
    let nextQ: [number, number] | null = null;
    switch (C) {
      case "M":
        x = num() + ox;
        y = num() + oy;
        sx = x;
        sy = y;
        out.push(`M ${r(x)} ${r(y)}`);
        break;
      case "L":
        x = num() + ox;
        y = num() + oy;
        out.push(`L ${r(x)} ${r(y)}`);
        break;
      case "H":
        x = num() + ox;
        out.push(`L ${r(x)} ${r(y)}`);
        break;
      case "V":
        y = num() + oy;
        out.push(`L ${r(x)} ${r(y)}`);
        break;
      case "C": {
        const c = [num() + ox, num() + oy, num() + ox, num() + oy, num() + ox, num() + oy] as [number, number, number, number, number, number];
        out.push(`C ${c.map(r).join(" ")}`);
        nextC = [c[2], c[3]];
        x = c[4];
        y = c[5];
        break;
      }
      case "S": {
        const c1: [number, number] = lc ? [2 * x - lc[0], 2 * y - lc[1]] : [x, y];
        const c = [num() + ox, num() + oy, num() + ox, num() + oy] as [number, number, number, number];
        out.push(`C ${[...c1, ...c].map(r).join(" ")}`);
        nextC = [c[0], c[1]];
        x = c[2];
        y = c[3];
        break;
      }
      case "Q": {
        const c = [num() + ox, num() + oy, num() + ox, num() + oy] as [number, number, number, number];
        out.push(`Q ${c.map(r).join(" ")}`);
        nextQ = [c[0], c[1]];
        x = c[2];
        y = c[3];
        break;
      }
      case "T": {
        const c1: [number, number] = lq ? [2 * x - lq[0], 2 * y - lq[1]] : [x, y];
        const p = [num() + ox, num() + oy] as [number, number];
        out.push(`Q ${[...c1, ...p].map(r).join(" ")}`);
        nextQ = c1;
        x = p[0];
        y = p[1];
        break;
      }
      case "A": {
        const [rx, ry, rot, large, sweep] = [num(), num(), num(), num(), num()];
        const ex = num() + ox;
        const ey = num() + oy;
        for (const c of arcToCubics(x, y, rx, ry, rot, !!large, !!sweep, ex, ey)) out.push(`C ${c.map(r).join(" ")}`);
        x = ex;
        y = ey;
        break;
      }
      case "Z":
        out.push("Z");
        x = sx;
        y = sy;
        break;
    }
    lc = nextC;
    lq = nextQ;
  }
  if (!out.length || !out[0]!.startsWith("M")) throw new Error("path: must start with M");
  return out.join(" ");
}

/** Points → path data; smooth draws a Catmull-Rom curve through every point (as cubic Béziers). */
export function pointsPath(points: number[][], opts: { closed?: boolean; smooth?: boolean } = {}): string {
  const pts = points.filter((p) => Array.isArray(p) && p.length >= 2 && p.every((v) => typeof v === "number" && Number.isFinite(v))) as [number, number][];
  if (pts.length < 2) throw new Error("points: give at least two [x, y] pairs");
  const out = [`M ${r(pts[0]![0])} ${r(pts[0]![1])}`];
  const n = pts.length;
  const at = (i: number) => (opts.closed ? pts[(i + n) % n]! : pts[Math.max(0, Math.min(n - 1, i))]!);
  // A straight closed shape needs no segment back to the start: Z draws it.
  const last = opts.closed && opts.smooth ? n : n - 1;
  for (let i = 0; i < last; i++) {
    const p1 = at(i);
    const p2 = at(i + 1);
    if (!opts.smooth) {
      out.push(`L ${r(p2[0])} ${r(p2[1])}`);
      continue;
    }
    const p0 = at(i - 1);
    const p3 = at(i + 2);
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
    const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
    out.push(`C ${[...c1, ...c2, p2[0], p2[1]].map(r).join(" ")}`);
  }
  if (opts.closed) out.push("Z");
  return out.join(" ");
}
