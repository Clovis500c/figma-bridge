// CSS color functions beyond hex: oklch(), oklab(), hsl(), color(display-p3 …).
// Pure math (no figma global), so the server and the tests use it too. In the plugin, figma.util.rgba keeps
// the original color space on the paint (sourceColor, Figma 1.141+); this file is the fallback and the parser.

export type SourceColor =
  | { space: "SRGB" | "DISPLAY_P3"; r: number; g: number; b: number }
  | { space: "HSL"; h: number; s: number; l: number }
  | { space: "OKLAB"; l: number; a: number; b: number }
  | { space: "OKLCH"; l: number; c: number; h: number };

export interface ParsedColor {
  source: SourceColor;
  alpha: number;
  /** sRGB projection, 0–1, clamped. */
  rgb: { r: number; g: number; b: number };
}

const FUNC = /^(oklch|oklab|hsla?|color)\(\s*([^)]*)\)$/i;

/** Number or percentage: "62%" → 0.62 × pctScale. */
function component(v: string | undefined, pctScale: number): number {
  if (v === undefined || v === "none") return 0;
  const s = v.trim();
  if (/%$/.test(s)) return (parseFloat(s) / 100) * pctScale;
  return parseFloat(s);
}

function hue(v: string | undefined): number {
  if (v === undefined || v === "none") return 0;
  const s = v.trim().toLowerCase();
  const n = parseFloat(s);
  if (/turn$/.test(s)) return n * 360;
  if (/rad$/.test(s)) return (n * 180) / Math.PI;
  if (/grad$/.test(s)) return n * 0.9;
  return n;
}

function alphaOf(v: string | undefined): number {
  if (v === undefined || v === "") return 1;
  const a = component(v, 1);
  return isNaN(a) ? 1 : Math.max(0, Math.min(1, a));
}

/** Splits "a b c / d" or "a, b, c, d" into [a, b, c] and alpha. */
function parts(body: string): { values: string[]; alpha?: string } {
  const [main, slash] = body.split("/");
  const values = main!.trim().split(/[\s,]+/).filter(Boolean);
  if (slash !== undefined) return { values, alpha: slash.trim() };
  if (values.length === 4) return { values: values.slice(0, 3), alpha: values[3] };
  return { values };
}

const clamp01 = (n: number) => (n < 0 ? 0 : n > 1 ? 1 : n);
const encode = (c: number) => clamp01(c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);
const decode = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));

function oklabToSrgb(L: number, a: number, b: number) {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return {
    r: encode(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    g: encode(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    b: encode(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  };
}

function p3ToSrgb(r: number, g: number, b: number) {
  const R = decode(r);
  const G = decode(g);
  const B = decode(b);
  return {
    r: encode(1.2249401 * R - 0.2249404 * G),
    g: encode(-0.0420569 * R + 1.0420571 * G),
    b: encode(-0.0196376 * R - 0.0786361 * G + 1.0982735 * B),
  };
}

function hslToSrgb(h: number, s: number, l: number) {
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return { r: clamp01(f(0)), g: clamp01(f(8)), b: clamp01(f(4)) };
}

/** Parses oklch(), oklab(), hsl()/hsla() and color(display-p3|srgb …). Returns null for anything else (hex included). */
export function parseCssColor(input: string): ParsedColor | null {
  const m = FUNC.exec(String(input).trim());
  if (!m) return null;
  const fn = m[1]!.toLowerCase();
  if (fn === "color") {
    // color(<space> r g b [/ a]): the space name is not a component.
    const sp = /^\s*([\w-]+)\s+(.*)$/.exec(m[2]!);
    if (!sp) return null;
    const space = sp[1]!.toLowerCase();
    if (space !== "display-p3" && space !== "srgb") return null;
    const { values, alpha } = parts(sp[2]!);
    if (values.length !== 3) return null;
    const [r, g, b] = values.map((v) => component(v, 1)) as [number, number, number];
    if ([r, g, b].some(isNaN)) return null;
    const source: SourceColor = { space: space === "srgb" ? "SRGB" : "DISPLAY_P3", r, g, b };
    return { source, alpha: alphaOf(alpha), rgb: space === "srgb" ? { r: clamp01(r), g: clamp01(g), b: clamp01(b) } : p3ToSrgb(r, g, b) };
  }
  const { values, alpha } = parts(m[2]!);
  if (values.length !== 3) return null;
  if (fn === "oklch") {
    const l = component(values[0], 1);
    const c = component(values[1], 0.4);
    const h = hue(values[2]);
    if ([l, c, h].some(isNaN)) return null;
    const rad = (h * Math.PI) / 180;
    return { source: { space: "OKLCH", l, c, h }, alpha: alphaOf(alpha), rgb: oklabToSrgb(l, c * Math.cos(rad), c * Math.sin(rad)) };
  }
  if (fn === "oklab") {
    const l = component(values[0], 1);
    const a = component(values[1], 0.4);
    const b = component(values[2], 0.4);
    if ([l, a, b].some(isNaN)) return null;
    return { source: { space: "OKLAB", l, a, b }, alpha: alphaOf(alpha), rgb: oklabToSrgb(l, a, b) };
  }
  // hsl(): hue in degrees, saturation and lightness as percentages (0–1 here).
  const h = hue(values[0]);
  const s = component(values[1], 1);
  const l = component(values[2], 1);
  if ([h, s, l].some(isNaN)) return null;
  const sat = /%$/.test(values[1]!.trim()) ? s : s / 100;
  const lig = /%$/.test(values[2]!.trim()) ? l : l / 100;
  return { source: { space: "HSL", h, s: sat, l: lig }, alpha: alphaOf(alpha), rgb: hslToSrgb(((h % 360) + 360) % 360, sat, lig) };
}

/** True for the color strings build accepts besides hex, style: and var:. */
export function isCssColorFunction(v: string): boolean {
  return parseCssColor(v) !== null;
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** The CSS form of a paint's sourceColor (Figma 1.141+), or null when it is plain sRGB. */
export function sourceColorCss(source: any, alpha?: number): string | null {
  if (!source || typeof source !== "object" || !source.space || source.space === "SRGB") return null;
  const a = typeof alpha === "number" && alpha < 1 ? " / " + r3(alpha) : "";
  switch (source.space) {
    case "OKLCH":
      return "oklch(" + r3(source.l) + " " + r3(source.c) + " " + r3(source.h) + a + ")";
    case "OKLAB":
      return "oklab(" + r3(source.l) + " " + r3(source.a) + " " + r3(source.b) + a + ")";
    case "DISPLAY_P3":
      return "color(display-p3 " + r3(source.r) + " " + r3(source.g) + " " + r3(source.b) + a + ")";
    case "HSL": {
      // Figma may store s/l as 0–1 or 0–100: both read as percentages.
      const pct = (n: number) => r3(n <= 1 ? n * 100 : n) + "%";
      return "hsl(" + r3(source.h) + " " + pct(source.s) + " " + pct(source.l) + a + ")";
    }
    default:
      return null;
  }
}
