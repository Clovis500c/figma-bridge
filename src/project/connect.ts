// export_code connect: links the file's Figma components to the project's code components. Generates
// Code Connect files (React) or figma-bridge.map.json entries (other frameworks), reads the Code Connect
// files already in the project, and reports coverage, drift (properties and variants that no longer
// line up) and design-code parity (size, spacing, radius, typography, tokens, accessibility).
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { block, type CodeComponent, splitTop } from "./components";
import { importPath, listFiles, type Stack } from "./detect";
import { findCodeComponent, findProp, type MapEntry, type MapFile, matchValue } from "./mapping";
import type { PlannedFile } from "./plan";
import type { TokenIndex } from "./tokens";

/** A component as the plugin's component_specs gives it. */
export interface FigmaComponent {
  id: string;
  key?: string;
  name: string;
  type: "COMPONENT" | "COMPONENT_SET";
  page?: string | null;
  props: { name: string; key: string; type: string; options?: string[]; default?: string | boolean }[];
  variants?: { id: string; name: string; values: Record<string, string>; spec?: Spec }[];
  description?: string;
  spec?: Spec;
}

export interface Spec {
  width: number;
  height: number;
  layout?: string;
  padding?: number[];
  gap?: number;
  radius?: number | number[];
  fill?: string;
  stroke?: string;
  tokens?: { layer: string; property: string; variable?: string; style?: string }[];
  text?: { layer: string; text: string; font?: string; style?: string; size?: number; color?: string; contrast?: number }[];
  a11y?: { minTarget: number; lowestContrast?: number };
}

/** A Code Connect file found in the project: figma.connect(Component, "…?node-id=1-2", {…}). */
export interface ExistingConnection {
  file: string;
  nodeId: string;
  name: string;
  import?: string;
  /** Figma property names the file reads, with the option names of figma.enum. */
  props: { name: string; kind: string; options?: string[] }[];
}

export interface ParityIssue {
  property: string;
  figma: string | number;
  code: string | number;
  variant?: string;
}

export interface ConnectEntry {
  figma: { id: string; name: string; page?: string | null };
  status: "connected" | "new" | "unmapped" | "ignored";
  code?: { name: string; file: string; import: string };
  /** Code Connect file or map entry that holds the link. */
  via?: string;
  drift: string[];
  parity?: { checked: number; issues: ParityIssue[]; notes: string[] };
}

export interface ConnectPlan {
  entries: ConnectEntry[];
  files: PlannedFile[];
  coverage: { figma: number; connected: number; new: number; unmapped: number; percent: number; codeOnly: string[] };
  /** Map entries to add to figma-bridge.map.json (frameworks without Code Connect files). */
  mapAdditions: Record<string, MapEntry>;
  warnings: string[];
}

// ─── Existing Code Connect files ─────────────────────────────────────────────

const CC_FILE = /\.figma\.(tsx|jsx|ts|js)$/;

export function readConnections(root: string): ExistingConnection[] {
  const out: ExistingConnection[] = [];
  for (const file of listFiles(root, (f) => CC_FILE.test(f), 2000)) {
    let src: string;
    try {
      src = readFileSync(join(root, file), "utf8");
    } catch {
      continue;
    }
    const imports = new Map<string, string>();
    for (const m of src.matchAll(/import\s+(?:(\w+)\s*,?\s*)?(?:\{([^}]*)\})?\s*from\s*["']([^"']+)["']/g)) {
      if (m[1]) imports.set(m[1], m[3]!);
      for (const part of (m[2] ?? "").split(",")) {
        const [orig, as] = part.trim().split(/\s+as\s+/);
        if (orig) imports.set((as ?? orig).trim(), m[3]!);
      }
    }
    const re = /figma\.connect\(\s*(?:([A-Za-z_$][\w$.]*)\s*,\s*)?["'`]([^"'`]+)["'`]\s*(?:,\s*\{)?/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      const url = m[2]!;
      const id = /node-id=([\w-]+(?:%3A|:|-)[\w]+)/.exec(url)?.[1];
      if (!id) continue;
      const body = m[0].endsWith("{") ? block(src, m.index + m[0].length - 1) : "";
      const props: ExistingConnection["props"] = [];
      for (const p of body.matchAll(/figma\.(enum|boolean|string|instance|children|textContent|nestedProps)\(\s*["'`]([^"'`]+)["'`]\s*(,\s*\{)?/g)) {
        const options = p[1] === "enum" && p[3] ? splitTop(block(body, p.index! + p[0].length - 1), ",").map((x) => /^["'`]?([^"'`:]+?)["'`]?\s*:/.exec(x)?.[1]?.trim()).filter((x): x is string => !!x) : undefined;
        props.push({ name: p[2]!, kind: p[1]!, options });
      }
      const name = m[1] ?? basename(file).replace(CC_FILE, "");
      out.push({ file, nodeId: id.replace(/%3A|-/, ":"), name, import: m[1] ? imports.get(m[1].split(".")[0]!) : undefined, props });
    }
  }
  return out;
}

/** Code Connect files as map entries, so export_code uses the same links. A map file entry wins. */
export function connectionsAsMap(conns: ExistingConnection[], map: MapFile): MapFile {
  const components = { ...(map.components ?? {}) };
  const taken = new Set(Object.values(components).map((e) => e.nodeId).filter(Boolean));
  for (const c of conns) {
    if (taken.has(c.nodeId)) continue;
    components[`codeconnect:${c.nodeId}`] = { nodeId: c.nodeId, name: c.name.split(".").pop(), ...(c.import ? { import: c.import } : {}) };
  }
  return { ...map, components };
}

// ─── Property mapping ────────────────────────────────────────────────────────

const STATE = /^(state|status|interaction)$/i;
const LABEL = /^(label|text|title|content|value|children|caption)$/i;
/** Code props a design never sets. */
const CODE_ONLY = /^(children|className|class|style|asChild|ref|key|id|as|sx|css|testId|data-.*|aria-.*|on[A-Z].*|value|defaultValue|name|type|form|tabIndex)$/;

interface PropLink {
  code: string;
  /** Code Connect helper call, e.g. figma.enum("Size", {"Small": "sm"}). */
  helper: string;
}

const q = JSON.stringify;

function linkProps(fc: FigmaComponent, cc: CodeComponent | undefined, entry: MapEntry | undefined, drift: string[]): PropLink[] {
  const codeProps = cc?.props ?? [];
  const links: PropLink[] = [];
  for (const p of fc.props) {
    const rule = entry?.props?.[p.name];
    if (p.type === "VARIANT") {
      const opts = p.options ?? [];
      if (STATE.test(p.name)) {
        // Hover, pressed and focus are CSS states; only "Disabled" is a prop.
        if (opts.some((o) => /disabled/i.test(o)) && codeProps.some((c) => c.name === "disabled")) links.push({ code: "disabled", helper: `figma.enum(${q(p.name)}, { ${opts.filter((o) => /disabled/i.test(o)).map((o) => `${q(o)}: true`).join(", ")} })` });
        continue;
      }
      const target = rule ? (typeof rule === "string" ? rule : rule.prop) : findProp(codeProps, p.name)?.name;
      const cp = codeProps.find((c) => c.name === target);
      if (!target || (!cp && cc)) {
        drift.push(`Figma variant property "${p.name}" (${opts.join(", ")}) has no code prop`);
        continue;
      }
      const pairs: string[] = [];
      const missing: string[] = [];
      for (const o of opts) {
        const v = typeof rule === "object" && rule.values?.[o] !== undefined ? rule.values[o] : cp?.values?.length ? matchValue(o, cp.values) : o;
        if (v === null || v === undefined) missing.push(o);
        else pairs.push(`${q(o)}: ${q(v)}`);
      }
      if (missing.length) drift.push(`${p.name}: no ${target} value for ${missing.join(", ")}${cp?.values ? ` (code has ${cp.values.join(", ")})` : ""}`);
      const unused = (cp?.values ?? []).filter((v) => !opts.some((o) => matchValue(o, [v]) !== null) && !/^default$/i.test(v));
      if (unused.length) drift.push(`${target}: code values ${unused.join(", ")} have no Figma variant`);
      if (pairs.length) links.push({ code: target, helper: `figma.enum(${q(p.name)}, { ${pairs.join(", ")} })` });
      continue;
    }
    if (p.type === "BOOLEAN") {
      const target = rule ? (typeof rule === "string" ? rule : rule.prop) : findProp(codeProps, p.name)?.name;
      if (target && (!cc || /bool/.test(codeProps.find((c) => c.name === target)?.type || "boolean"))) links.push({ code: target, helper: `figma.boolean(${q(p.name)})` });
      // "Show icon" style toggles show or hide a layer: nothing for code to set.
      else if (!/^(show|has|with)\b/i.test(p.name)) drift.push(`Figma boolean "${p.name}" has no code prop`);
      continue;
    }
    if (p.type === "TEXT") {
      const found = rule ? (typeof rule === "string" ? rule : rule.prop) : findProp(codeProps, p.name)?.name;
      const target = found ?? (LABEL.test(p.name) && (cc?.children ?? true) ? "children" : undefined);
      if (target) links.push({ code: target, helper: `figma.string(${q(p.name)})` });
      else drift.push(`Figma text property "${p.name}" has no code prop`);
      continue;
    }
    if (p.type === "INSTANCE_SWAP") {
      const target = rule ? (typeof rule === "string" ? rule : rule.prop) : findProp(codeProps, p.name)?.name;
      if (target) links.push({ code: target, helper: `figma.instance(${q(p.name)})` });
    }
  }
  if (cc) {
    for (const c of codeProps) {
      if (CODE_ONLY.test(c.name) || links.some((l) => l.code === c.name)) continue;
      if (!c.optional) drift.push(`required code prop "${c.name}" has no Figma property`);
    }
  }
  return links;
}

function connectFile(fc: FigmaComponent, cc: { name: string; import: string; default: boolean }, links: PropLink[], url: string): string {
  const props = links.filter((l) => l.code !== "children");
  const child = links.find((l) => l.code === "children");
  const lines = [
    `import figma from "@figma/code-connect";`,
    cc.default ? `import ${cc.name} from ${q(cc.import)};` : `import { ${cc.name} } from ${q(cc.import)};`,
    "",
    `// ${fc.name}: generated by Figma Bridge (export_code connect). Edit freely; it is not regenerated.`,
    `figma.connect(${cc.name}, ${q(url)}, {`,
  ];
  if (links.length) {
    lines.push("  props: {");
    for (const l of links) lines.push(`    ${/^[A-Za-z_$][\w$]*$/.test(l.code) ? l.code : q(l.code)}: ${l.helper},`);
    lines.push("  },");
  }
  const attrs = props.map((l) => (/^[A-Za-z_$][\w$]*$/.test(l.code) ? ` ${l.code}={props.${l.code}}` : ` ${l.code}={props[${q(l.code)}]}`)).join("");
  lines.push(`  example: (${links.length ? "props" : ""}) => ${child ? `<${cc.name}${attrs}>{props.children}</${cc.name}>` : `<${cc.name}${attrs} />`},`);
  lines.push("});", "");
  return lines.join("\n");
}

// ─── Parity ──────────────────────────────────────────────────────────────────

/** What code says about a component's box: px values, read from Tailwind classes or CSS. */
export interface CodeBox {
  height?: number;
  /** Top, right, bottom, left; null where the code sets nothing. */
  padding?: (number | null)[];
  gap?: number;
  radius?: number;
  fontSize?: number;
  fontWeight?: number;
  colors: string[];
}

const TEXT_SIZES: Record<string, number> = { xs: 12, sm: 14, base: 16, lg: 18, xl: 20, "2xl": 24, "3xl": 30, "4xl": 36, "5xl": 48 };
const WEIGHTS: Record<string, number> = { thin: 100, extralight: 200, light: 300, normal: 400, medium: 500, semibold: 600, bold: 700, extrabold: 800, black: 900 };
const RADII3: Record<string, number> = { none: 0, sm: 2, "": 4, md: 6, lg: 8, xl: 12, "2xl": 16, "3xl": 24, full: 9999 };
const RADII4: Record<string, number> = { none: 0, xs: 2, sm: 4, "": 4, md: 6, lg: 8, xl: 12, "2xl": 16, "3xl": 24, full: 9999 };

function scale(v: string): number | undefined {
  const arb = /^\[(-?[\d.]+)(px|rem)\]$/.exec(v);
  if (arb) return parseFloat(arb[1]!) * (arb[2] === "rem" ? 16 : 1);
  if (v === "px") return 1;
  return /^\d+(\.5)?$/.test(v) ? parseFloat(v) * 4 : undefined;
}

/** Tailwind classes → box values; later classes win, variant prefixes (hover:, md:) are skipped. */
export function tailwindBox(classes: string, stack: Stack, tokens: TokenIndex): CodeBox {
  const box: CodeBox = { colors: [] };
  const pad = [NaN, NaN, NaN, NaN];
  const sides: Record<string, number[]> = { p: [0, 1, 2, 3], px: [1, 3], py: [0, 2], pt: [0], pr: [1], pb: [2], pl: [3] };
  for (const cls of classes.split(/\s+/)) {
    if (!cls || cls.includes(":")) continue;
    let m = /^(p|px|py|pt|pr|pb|pl)-(.+)$/.exec(cls);
    if (m) {
      const v = scale(m[2]!);
      if (v !== undefined) for (const i of sides[m[1]!]!) pad[i] = v;
      continue;
    }
    if ((m = /^(h|size|min-h)-(.+)$/.exec(cls))) {
      const v = scale(m[2]!);
      if (v !== undefined) box.height = v;
      continue;
    }
    if ((m = /^gap-(.+)$/.exec(cls))) {
      const v = scale(m[1]!);
      if (v !== undefined) box.gap = v;
      continue;
    }
    if ((m = /^rounded(?:-(.+))?$/.exec(cls))) {
      const key = m[1] ?? "";
      const arb = /^\[([\d.]+)px\]$/.exec(key);
      const token = tokens.tokens.find((t) => t.twKind === "radius" && t.tw === key && t.kind === "length");
      const v = arb ? parseFloat(arb[1]!) : token ? Number(token.value) : (stack.tailwind === 4 ? RADII4 : RADII3)[key];
      if (v !== undefined) box.radius = v;
      continue;
    }
    if ((m = /^text-(.+)$/.exec(cls))) {
      const arb = /^\[([\d.]+)px\]$/.exec(m[1]!);
      if (arb) box.fontSize = parseFloat(arb[1]!);
      else if (TEXT_SIZES[m[1]!]) box.fontSize = TEXT_SIZES[m[1]!];
      else box.colors.push(m[1]!);
      continue;
    }
    if ((m = /^font-(.+)$/.exec(cls)) && WEIGHTS[m[1]!]) {
      box.fontWeight = WEIGHTS[m[1]!];
      continue;
    }
    if ((m = /^(bg|border)-(.+)$/.exec(cls)) && !/^\d/.test(m[2]!)) box.colors.push(m[2]!);
  }
  if (pad.some((v) => !Number.isNaN(v))) box.padding = pad.map((v) => (Number.isNaN(v) ? null : v));
  return box;
}

const px = (v: string): number | undefined => {
  const m = /^(-?[\d.]+)(px|rem)?$/.exec(v.trim());
  return m ? parseFloat(m[1]!) * (m[2] === "rem" ? 16 : 1) : undefined;
};

/** The first CSS rule's box values (Vue/Svelte <style>, CSS modules, styled-components). */
export function cssBox(css: string): CodeBox {
  const box: CodeBox = { colors: [] };
  const rule = /\{([^{}]*)\}/.exec(css.replace(/\/\*[\s\S]*?\*\//g, ""));
  if (!rule) return box;
  for (const d of rule[1]!.split(";")) {
    const [k, ...rest] = d.split(":");
    const prop = (k ?? "").trim();
    const v = rest.join(":").trim();
    if (prop === "padding") {
      const parts = v.split(/\s+/).map(px);
      if (parts.every((x) => x !== undefined)) {
        const [a, b = a, c = a, d2 = b] = parts as number[];
        box.padding = [a!, b!, c!, d2!];
      }
    } else if (prop === "gap" && px(v) !== undefined) box.gap = px(v);
    else if (prop === "border-radius" && px(v) !== undefined) box.radius = px(v);
    else if ((prop === "height" || prop === "min-height") && px(v) !== undefined) box.height = px(v);
    else if (prop === "font-size" && px(v) !== undefined) box.fontSize = px(v);
    else if (prop === "font-weight" && /^\d+$/.test(v)) box.fontWeight = Number(v);
  }
  return box;
}

/** cva("base", {variants: {size: {sm: "…"}}, defaultVariants}) → class strings. */
export function cvaClasses(src: string): { base: string; variants: Record<string, Record<string, string>>; defaults: Record<string, string> } | null {
  const at = /\bcva\s*\(\s*(["'`])([\s\S]*?)\1/.exec(src);
  if (!at) return null;
  const variants: Record<string, Record<string, string>> = {};
  const defaults: Record<string, string> = {};
  const vAt = src.slice(at.index).search(/variants\s*:\s*\{/);
  if (vAt >= 0) {
    const start = at.index + vAt;
    const body = block(src, src.indexOf("{", start));
    for (const part of splitTop(body, ",")) {
      const m = /^["']?([\w-]+)["']?\s*:\s*\{([\s\S]*)\}$/.exec(part.trim());
      if (!m) continue;
      variants[m[1]!] = {};
      for (const opt of splitTop(m[2]!, ",")) {
        const o = /^["']?([\w-]+)["']?\s*:\s*(["'`])([\s\S]*?)\2$/.exec(opt.trim());
        if (o) variants[m[1]!]![o[1]!] = o[3]!;
      }
    }
  }
  const dAt = src.search(/defaultVariants\s*:\s*\{/);
  if (dAt >= 0) {
    for (const part of splitTop(block(src, src.indexOf("{", dAt)), ",")) {
      const m = /^["']?([\w-]+)["']?\s*:\s*["'`]([\w-]+)["'`]$/.exec(part.trim());
      if (m) defaults[m[1]!] = m[2]!;
    }
  }
  return { base: at[2]!, variants, defaults };
}

/** Box values of a code component for a choice of props (cva or Tailwind classes, else its CSS). */
function codeBox(stack: Stack, tokens: TokenIndex, cc: CodeComponent, chosen: Record<string, string>): CodeBox | null {
  if (cc.source === "mui" || cc.source === "chakra") return null;
  let src: string;
  try {
    src = readFileSync(join(stack.root, cc.file), "utf8");
  } catch {
    return null;
  }
  const cva = cvaClasses(src);
  if (cva) {
    let classes = cva.base;
    for (const [prop, opts] of Object.entries(cva.variants)) {
      const v = chosen[prop] ?? cva.defaults[prop];
      if (v !== undefined && opts[v] !== undefined) classes += " " + opts[v];
    }
    return tailwindBox(classes, stack, tokens);
  }
  // shortcut: the first className / first CSS rule stands for the whole component; variant-specific CSS is not read.
  const cls = /className\s*=\s*["'`]([^"'`$]+)["'`]/.exec(src) ?? /class\s*=\s*"([^"{]+)"/.exec(src);
  if (cls && stack.styling === "tailwind") return tailwindBox(cls[1]!, stack, tokens);
  const style = /<style[^>]*>([\s\S]*?)<\/style>/.exec(src)?.[1] ?? /styled\.\w+`([\s\S]*?)`/.exec(src)?.[1];
  if (style) return cssBox(style.includes("{") ? style : `x{${style}}`);
  const mod = join(stack.root, dirname(cc.file), `${basename(cc.file).replace(/\.\w+$/, "")}.module.css`);
  if (existsSync(mod)) return cssBox(readFileSync(mod, "utf8"));
  return null;
}

const STYLE_WEIGHTS: [RegExp, number][] = [
  [/thin|hairline/i, 100],
  [/extra ?light|ultra ?light/i, 200],
  [/light/i, 300],
  [/semi ?bold|demi ?bold/i, 600],
  [/extra ?bold|ultra ?bold/i, 800],
  [/black|heavy/i, 900],
  [/bold/i, 700],
  [/medium/i, 500],
];
const styleWeight = (style: string) => STYLE_WEIGHTS.find(([re]) => re.test(style))?.[1] ?? 400;

function compareBox(spec: Spec, box: CodeBox, variant: string | undefined, issues: ParityIssue[]): number {
  let checked = 0;
  const near = (a: number, b: number) => Math.abs(a - b) <= 0.5;
  const check = (property: string, figma: number | undefined, code: number | undefined) => {
    if (figma === undefined || code === undefined) return;
    checked++;
    if (!near(figma, code)) issues.push({ property, figma, code, ...(variant ? { variant } : {}) });
  };
  if (spec.layout) check("height", spec.height, box.height);
  if (spec.padding && box.padding) {
    checked++;
    const code = box.padding;
    if (spec.padding.some((v, i) => code[i] !== null && !near(v, code[i]!))) issues.push({ property: "padding", figma: spec.padding.join(" "), code: code.map((v) => (v === null ? "–" : v)).join(" "), ...(variant ? { variant } : {}) });
  }
  check("gap", spec.gap, box.gap);
  const corners = spec.radius;
  const r = typeof corners === "number" ? corners : corners && corners.every((x) => x === corners[0]) ? corners[0] : undefined;
  // A pill is a pill whatever the number: cap both at half the height.
  const cap = (x: number) => Math.min(x, spec.height / 2);
  if (r !== undefined && box.radius !== undefined) check("radius", cap(r), cap(box.radius));
  const t = spec.text?.[0];
  if (t) {
    check("font size", t.size, box.fontSize);
    if (t.style) check("font weight", styleWeight(t.style), box.fontWeight);
  }
  return checked;
}

function parity(fc: FigmaComponent, cc: CodeComponent, stack: Stack, tokens: TokenIndex, valueOf: (figmaProp: string, figmaValue: string) => [string, string] | null) {
  const issues: ParityIssue[] = [];
  const notes: string[] = [];
  let checked = 0;
  const specs: { spec: Spec; values: Record<string, string>; name?: string }[] = [];
  if (fc.variants?.some((v) => v.spec)) for (const v of fc.variants) if (v.spec) specs.push({ spec: v.spec, values: v.values, name: v.name });
  if (!specs.length && fc.spec) specs.push({ spec: fc.spec, values: {} });
  for (const s of specs) {
    // Hover/pressed variants look different on purpose: compare resting states only.
    if (Object.entries(s.values).some(([k, v]) => STATE.test(k) && !/^(default|rest|enabled|normal)$/i.test(v))) continue;
    const chosen: Record<string, string> = {};
    for (const [k, v] of Object.entries(s.values)) {
      const hit = valueOf(k, v);
      if (hit) chosen[hit[0]] = hit[1];
    }
    const box = codeBox(stack, tokens, cc, chosen);
    if (!box) break;
    checked += compareBox(s.spec, box, s.name, issues);
  }
  const spec = fc.spec ?? specs[0]?.spec;
  if (spec) {
    for (const t of spec.tokens ?? []) {
      if (!t.variable) continue;
      checked++;
      if (!tokens.byName(t.variable)) notes.push(`variable "${t.variable}" (${t.property} of ${t.layer}) has no project token of that name`);
    }
    for (const [label, hex] of [["fill", spec.fill], ["stroke", spec.stroke]] as const) {
      if (!hex || spec.tokens?.some((t) => !t.layer.includes("/") && t.property === `${label}s`)) continue;
      checked++;
      if (!tokens.color(hex)) notes.push(`${label} ${hex} is a raw color: no variable in Figma and no project token with that value`);
    }
    if (spec.a11y) {
      checked++;
      if (spec.a11y.minTarget < 24 && /button|link|checkbox|switch|toggle|radio|tab|chip|icon/i.test(fc.name)) notes.push(`a11y: smallest side ${spec.a11y.minTarget}px is below the 24px minimum target (WCAG 2.5.8)`);
      if (spec.a11y.lowestContrast !== undefined && spec.a11y.lowestContrast < 4.5) notes.push(`a11y: text contrast ${spec.a11y.lowestContrast}:1 is below 4.5:1`);
    }
  }
  if (cc.source === "project" || cc.source === "shadcn") {
    try {
      const src = readFileSync(join(stack.root, cc.file), "utf8");
      if (/<(div|span)\b[^>]*\bonClick=/.test(src)) notes.push("a11y: the code uses a clickable <div>/<span>: use <button> or <a> so keyboards and screen readers reach it");
    } catch {}
  }
  return { checked, issues, notes };
}

// ─── Plan ────────────────────────────────────────────────────────────────────

export function figmaUrl(fileKey: string | undefined, nodeId: string): string {
  return `https://www.figma.com/design/${fileKey ?? "FILE_KEY"}/?node-id=${nodeId.replace(":", "-")}`;
}

export function planConnect(stack: Stack, index: CodeComponent[], map: MapFile, tokens: TokenIndex, figma: FigmaComponent[], opts: { fileKey?: string; outDir?: string } = {}): ConnectPlan {
  const warnings: string[] = [];
  const existing = readConnections(stack.root);
  const merged = connectionsAsMap(existing, map);
  const react = stack.framework === "react" || stack.framework === "react-native";
  if (!opts.fileKey && react) warnings.push("The file key is unknown (Figma gives it only to development and private plugins): Code Connect URLs say FILE_KEY; replace it with the key from the file's link.");
  if (!react) warnings.push(`Code Connect files are generated for React; for ${stack.framework} the links go to figma-bridge.map.json, which export_code reads.`);
  const entries: ConnectEntry[] = [];
  const files: PlannedFile[] = [];
  const mapAdditions: Record<string, MapEntry> = {};
  const usedCode = new Set<string>();
  const dir = (opts.outDir ?? stack.componentsDir).replace(/\\/g, "/").replace(/\/$/, "");

  for (const fc of figma) {
    const drift: string[] = [];
    const conn = existing.find((c) => c.nodeId === fc.id);
    const found = findCodeComponent(index, merged, fc.name, fc.props.map((p) => p.name), fc.id);
    const entry: ConnectEntry = { figma: { id: fc.id, name: fc.name, page: fc.page }, status: "unmapped", drift };
    if (!found) {
      const ignored = Object.values(merged.components ?? {}).some((e) => e.ignore && (e.nodeId === fc.id || e.name === fc.name));
      entry.status = ignored ? "ignored" : "unmapped";
      entries.push(entry);
      continue;
    }
    const cc = found.component;
    const name = found.entry?.name ?? cc!.name;
    const importFrom = found.entry?.import ?? (cc && (cc.source === "mui" || cc.source === "chakra") ? cc.file : cc ? importPath(stack, cc.file, `${dir}/x.tsx`) : "");
    if (cc) usedCode.add(`${cc.file}#${cc.name}`);
    entry.code = { name, file: cc?.file ?? importFrom, import: importFrom };
    const links = linkProps(fc, cc, found.entry, drift);

    if (conn) {
      entry.status = "connected";
      entry.via = conn.file;
      // Drift of the existing file: properties and options it reads that Figma no longer has.
      for (const p of conn.props) {
        if (p.kind === "children" || p.kind === "nestedProps" || p.kind === "textContent") continue;
        const fp = fc.props.find((x) => x.name === p.name);
        if (!fp) drift.push(`${conn.file} reads Figma property "${p.name}", which the component no longer has`);
        else if (p.options && fp.options) {
          const gone = p.options.filter((o) => !fp.options!.includes(o));
          const added = fp.options.filter((o) => !p.options!.includes(o));
          if (gone.length) drift.push(`${conn.file}: ${p.name} option${gone.length > 1 ? "s" : ""} ${gone.join(", ")} no longer in Figma`);
          if (added.length) drift.push(`${conn.file}: Figma ${p.name} option${added.length > 1 ? "s" : ""} ${added.join(", ")} not mapped yet`);
        }
      }
      for (const fp of fc.props) if ((fp.type === "VARIANT" || fp.type === "BOOLEAN" || fp.type === "TEXT") && !STATE.test(fp.name) && !conn.props.some((p) => p.name === fp.name) && links.some((l) => l.helper.includes(q(fp.name)))) drift.push(`${conn.file} does not map Figma property "${fp.name}"`);
    } else if (found.entry?.nodeId === fc.id) {
      entry.status = "connected";
      entry.via = "figma-bridge.map.json";
    } else {
      entry.status = "new";
      if (react) {
        const path = `${dir}/${name}.figma.tsx`;
        if (!files.some((f) => f.path === path)) {
          files.push({ path, content: connectFile(fc, { name, import: importFrom, default: found.entry?.default ?? cc?.exportKind === "default" }, links, figmaUrl(opts.fileKey, fc.id)), kind: "code" });
          entry.via = path;
        }
      } else {
        const props: Record<string, string> = {};
        for (const l of links) {
          const m = /^figma\.\w+\(("[^"]+")/.exec(l.helper);
          if (m) props[JSON.parse(m[1]!) as string] = l.code;
        }
        mapAdditions[fc.name] = { nodeId: fc.id, name, import: importFrom, ...(cc?.exportKind === "default" ? { default: true } : {}), ...(Object.keys(props).length ? { props } : {}) };
        entry.via = "figma-bridge.map.json";
      }
    }
    if (cc && (fc.spec || fc.variants?.some((v) => v.spec))) {
      const valueOf = (figmaProp: string, figmaValue: string): [string, string] | null => {
        const p = findProp(cc.props, figmaProp);
        if (!p?.values) return null;
        const v = matchValue(figmaValue, p.values);
        return v === null ? null : [p.name, v];
      };
      entry.parity = parity(fc, cc, stack, tokens, valueOf);
    }
    entries.push(entry);
  }

  const counted = entries.filter((e) => e.status !== "ignored");
  const connected = counted.filter((e) => e.status === "connected").length;
  const fresh = counted.filter((e) => e.status === "new").length;
  return {
    entries,
    files,
    mapAdditions,
    coverage: {
      figma: counted.length,
      connected,
      new: fresh,
      unmapped: counted.length - connected - fresh,
      percent: counted.length ? Math.round(((connected + fresh) / counted.length) * 100) : 100,
      codeOnly: index.filter((c) => (c.source === "project" || c.source === "shadcn") && !usedCode.has(`${c.file}#${c.name}`)).map((c) => `${c.name} (${c.file})`),
    },
    warnings,
  };
}
