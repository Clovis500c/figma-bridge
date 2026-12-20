// component_specs: the file's components as code sees them (properties with their Figma keys, variants) and,
// with detail, their measurable spec (size, spacing, typography, bound variables, contrast). Used by export_code
// for Code Connect, design-code parity and component docs.
// Syntax stays ES2017 (no ?. ?? object spread or optional catch binding): the sandbox parser is conservative.
import { breathe, contrastRatio, getNode, localComponents, pageOf, round, styleName, toHex } from "./util";

const MAX_COMPONENTS = 300;
const MAX_WALK = 200;

type Comp = ComponentNode | ComponentSetNode;

/** The component (its set for a variant) behind a node; containers give the components inside them. */
async function scope(p: any): Promise<Comp[]> {
  if (!p.nodeId) return localComponents();
  const n: any = await getNode(p.nodeId);
  if (n.type === "PAGE") await n.loadAsync();
  if (n.type === "INSTANCE") {
    const main = await n.getMainComponentAsync();
    if (!main) return [];
    return [main.parent && main.parent.type === "COMPONENT_SET" ? main.parent : main];
  }
  if (n.type === "COMPONENT" && n.parent && n.parent.type === "COMPONENT_SET") return [n.parent];
  if (n.type === "COMPONENT" || n.type === "COMPONENT_SET") return [n];
  if (!("findAllWithCriteria" in n)) return [];
  return n.findAllWithCriteria({ types: ["COMPONENT_SET", "COMPONENT"] }).filter(function (c: any) {
    return !(c.type === "COMPONENT" && c.parent && c.parent.type === "COMPONENT_SET");
  });
}

function propsOf(c: Comp): any[] {
  const out: any[] = [];
  let defs: ComponentPropertyDefinitions;
  try {
    defs = c.componentPropertyDefinitions;
  } catch (e) {
    return out; // a variant inside a broken set
  }
  const keys = Object.keys(defs);
  for (let i = 0; i < keys.length; i++) {
    const d: any = defs[keys[i]];
    const prop: any = { name: keys[i].split("#")[0], key: keys[i], type: String(d.type) };
    if (d.variantOptions) prop.options = d.variantOptions;
    if (d.defaultValue !== undefined) prop.default = d.defaultValue;
    out.push(prop);
  }
  return out;
}

const variableNames: { [id: string]: string } = {};

async function variableName(id: string): Promise<string> {
  if (variableNames[id] === undefined) {
    let v: Variable | null = null;
    try {
      v = await figma.variables.getVariableByIdAsync(id);
    } catch (e) {}
    variableNames[id] = v ? v.name : "";
  }
  return variableNames[id];
}

function solidHex(paints: any): string | null {
  if (!paints || paints === figma.mixed) return null;
  for (let i = paints.length - 1; i >= 0; i--) {
    const pt = paints[i];
    if (pt.type === "SOLID" && pt.visible !== false) return toHex(pt.color, pt.opacity);
  }
  return null;
}

/** "fills" → the variable bound to the first solid paint; other fields from node.boundVariables. */
async function tokensOf(n: any, path: string, out: any[]) {
  const bound = n.boundVariables || {};
  const fields = Object.keys(bound);
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    const refs: any[] = Array.isArray(bound[f]) ? bound[f] : [bound[f]];
    for (let k = 0; k < refs.length; k++) {
      if (!refs[k] || !refs[k].id) continue;
      const name = await variableName(refs[k].id);
      if (name) out.push({ layer: path, property: f, variable: name });
    }
  }
  const paintFields = ["fills", "strokes"];
  for (let i = 0; i < paintFields.length; i++) {
    const paints = n[paintFields[i]];
    if (!paints || paints === figma.mixed) continue;
    for (let k = 0; k < paints.length; k++) {
      const b = paints[k].boundVariables;
      if (b && b.color && b.color.id) {
        const name = await variableName(b.color.id);
        if (name) out.push({ layer: path, property: paintFields[i], variable: name });
      }
    }
  }
  const styles = [
    ["fillStyleId", "fills"],
    ["strokeStyleId", "strokes"],
    ["textStyleId", "text"],
    ["effectStyleId", "effects"],
  ];
  for (let i = 0; i < styles.length; i++) {
    const name = await styleName(n[styles[i][0]]);
    if (name) out.push({ layer: path, property: styles[i][1], style: name });
  }
}

function radiusOf(n: any): number | number[] | undefined {
  if (typeof n.cornerRadius === "number") return n.cornerRadius || undefined;
  if ("topLeftRadius" in n) return [n.topLeftRadius, n.topRightRadius, n.bottomRightRadius, n.bottomLeftRadius];
  return undefined;
}

/** Size, spacing, colors, typography, bound variables and accessibility hints of one component. */
async function specOf(c: ComponentNode): Promise<any> {
  const spec: any = { width: round(c.width), height: round(c.height) };
  if (c.layoutMode && c.layoutMode !== "NONE") {
    spec.layout = c.layoutMode === "HORIZONTAL" ? "row" : c.layoutMode === "VERTICAL" ? "column" : String(c.layoutMode).toLowerCase();
    spec.padding = [c.paddingTop, c.paddingRight, c.paddingBottom, c.paddingLeft];
    spec.gap = c.itemSpacing;
  }
  const r = radiusOf(c);
  if (r !== undefined) spec.radius = r;
  const fill = solidHex(c.fills);
  if (fill) spec.fill = fill;
  const stroke = solidHex(c.strokes);
  if (stroke) {
    spec.stroke = stroke;
    spec.strokeWeight = c.strokeWeight === figma.mixed ? "mixed" : c.strokeWeight;
  }
  const tokens: any[] = [];
  const texts: any[] = [];
  let lowest: number | null = null;
  let walked = 0;
  const walk = async function (n: any, path: string, bg: string) {
    if (walked++ >= MAX_WALK || n.visible === false) return;
    await breathe();
    await tokensOf(n, path, tokens);
    const own = n.type !== "TEXT" ? solidHex(n.fills) : null;
    const background = own && !/^#[0-9A-F]{6}[0-7]/.test(own) ? own.slice(0, 7) : bg;
    if (n.type === "TEXT") {
      const color = solidHex(n.fills);
      const t: any = { layer: path, text: n.characters.slice(0, 60) };
      if (n.fontName !== figma.mixed) {
        t.font = n.fontName.family;
        t.style = n.fontName.style;
      }
      if (n.fontSize !== figma.mixed) t.size = n.fontSize;
      if (n.lineHeight !== figma.mixed && n.lineHeight.unit !== "AUTO") t.lineHeight = n.lineHeight.unit === "PIXELS" ? round(n.lineHeight.value) : round(n.lineHeight.value) + "%";
      if (color) {
        t.color = color;
        const ratio = round(contrastRatio(hexRgb(color), hexRgb(background)));
        t.contrast = ratio;
        if (lowest === null || ratio < lowest) lowest = ratio;
      }
      const ts = await styleName(n.textStyleId);
      if (ts) t.textStyle = ts;
      texts.push(t);
      return;
    }
    if (n.type === "INSTANCE" || !("children" in n)) return;
    for (let i = 0; i < n.children.length; i++) await walk(n.children[i], path + "/" + n.children[i].name, background);
  };
  await walk(c, c.name, fill ? fill.slice(0, 7) : "#FFFFFF");
  if (tokens.length) spec.tokens = tokens.slice(0, 60);
  if (texts.length) spec.text = texts.slice(0, 20);
  spec.a11y = { minTarget: round(Math.min(c.width, c.height)) };
  if (lowest !== null) spec.a11y.lowestContrast = lowest;
  return spec;
}

function hexRgb(h: string): RGB {
  const n = function (i: number) {
    return parseInt(h.slice(1 + i, 3 + i), 16) / 255;
  };
  return { r: n(0), g: n(2), b: n(4) };
}

/** {nodeId?, detail?, variants?}: detail adds each component's spec, variants each variant's tokens too. */
export async function componentSpecs(p: any) {
  const list = (await scope(p)).slice(0, MAX_COMPONENTS);
  const out: any[] = [];
  for (let i = 0; i < list.length; i++) {
    await breathe();
    const c = list[i];
    const page = pageOf(c);
    const item: any = { id: c.id, key: c.key, name: c.name, type: c.type, page: page ? page.name : null, props: propsOf(c) };
    if (c.description) item.description = c.description.slice(0, 500);
    const links: any[] = (c as any).documentationLinks || [];
    if (links.length) item.links = links.map(function (l: any) {
      return l.uri;
    });
    const main: ComponentNode | null = c.type === "COMPONENT_SET" ? ((c.defaultVariant || c.children[0]) as ComponentNode) : c;
    if (c.type === "COMPONENT_SET") {
      item.variants = c.children.map(function (v: any) {
        return { id: v.id, name: v.name, values: v.variantProperties || {} };
      });
      if (main) item.defaultVariant = main.name;
    }
    if (p.detail && main) item.spec = await specOf(main);
    if (p.variants && c.type === "COMPONENT_SET") {
      for (let k = 0; k < item.variants.length && k < 40; k++) {
        const v = c.children[k] as ComponentNode;
        const spec = await specOf(v);
        // The first text is enough to compare typography per variant.
        if (spec.text) spec.text = spec.text.slice(0, 1);
        item.variants[k].spec = spec;
      }
    }
    out.push(item);
  }
  return { components: out, truncated: list.length >= MAX_COMPONENTS };
}
