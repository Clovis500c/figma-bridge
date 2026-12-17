// Shaders (Figma 1.130+): fills and effects made of a shader from the file, a library or the user's own,
// referenced by name or id. Properties are set by their display name; colors take any build color string.
import { codeError, parseColor } from "./util";

let cache: Shader[] | null = null;

function available(): boolean {
  return typeof (figma as any).listAvailableShaders === "function";
}

export async function listShaders(refresh?: boolean): Promise<Shader[]> {
  if (!available()) return [];
  if (!cache || refresh) cache = await (figma as any).listAvailableShaders();
  return cache || [];
}

/** Shaders for get_design_system: name, kind and property names. */
export async function shaderSummary(): Promise<any[]> {
  let list: Shader[] = [];
  try {
    list = await listShaders(true);
  } catch (e) {
    return [];
  }
  return list.slice(0, 100).map(function (s) {
    const defs: any = s.propertyDefinitions || {};
    const out: any = { name: s.name, id: s.id, type: s.type };
    if (!s.imported) out.imported = false;
    const props = Object.keys(defs).map(function (k) {
      return defs[k].name + ":" + String(defs[k].type).toLowerCase();
    });
    if (props.length) out.props = props;
    return out;
  });
}

/** Finds a shader by id or name (exact, then case-insensitive) and imports it into the file if needed. */
export async function findShader(ref: string): Promise<Shader> {
  if (!available()) throw codeError("Shaders need a newer Figma version (Plugin API 1.130+)", "UNSUPPORTED");
  const pick = function (list: Shader[]): Shader | null {
    for (let i = 0; i < list.length; i++) if (list[i].id === ref || list[i].name === ref) return list[i];
    const low = ref.toLowerCase();
    for (let i = 0; i < list.length; i++) if (list[i].name.toLowerCase() === low) return list[i];
    return null;
  };
  let shader = pick(await listShaders());
  if (!shader) shader = pick(await listShaders(true));
  if (!shader) {
    const names = (await listShaders())
      .slice(0, 20)
      .map(function (s) {
        return s.name;
      })
      .join(", ");
    throw codeError('Shader "' + ref + '" not found' + (names ? " (available: " + names + ")" : " (no shader in this file, its libraries or your account)"), "NOT_FOUND");
  }
  if (!shader.imported || !shader.propertyDefinitions) {
    shader = await (figma as any).importShaderById(shader.id);
    cache = null;
  }
  return shader as Shader;
}

/** {Name: value} by display name (or defId) → {defId: value}, colors converted. */
function properties(shader: Shader, props: any): { [defId: string]: any } | undefined {
  if (!props || typeof props !== "object") return undefined;
  const defs: any = shader.propertyDefinitions || {};
  const ids = Object.keys(defs);
  const out: { [defId: string]: any } = {};
  const keys = Object.keys(props);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    let id = defs[k] ? k : "";
    for (let j = 0; j < ids.length && !id; j++) if (String(defs[ids[j]].name).toLowerCase() === k.toLowerCase()) id = ids[j];
    if (!id) throw codeError('Shader "' + shader.name + '" has no property "' + k + '" (' + ids.map(function (d) {
      return defs[d].name;
    }).join(", ") + ")", "BAD_ARGS");
    let v = props[k];
    if (typeof v === "string" && (defs[id].type === "COLOR" || /^#|^(rgb|hsl|oklch|oklab|color)\(/i.test(v))) v = parseColor(v);
    out[id] = v;
  }
  return out;
}

/** {shader:"Name", props?, opacity?} → a SHADER paint. */
export async function shaderPaint(v: any): Promise<Paint> {
  const shader = await findShader(String(v.shader));
  if (shader.type !== "fill") throw codeError('Shader "' + shader.name + '" is an effect: use shader:"' + shader.name + '" on the layer, not in fill', "BAD_ARGS");
  const paint: any = { type: "SHADER", id: shader.id, visible: true };
  const props = properties(shader, v.props);
  if (props) paint.properties = props;
  if (typeof v.opacity === "number") paint.opacity = v.opacity;
  return paint as Paint;
}

/** shader:"Name" | {name, props} on a layer: an effect shader goes to effects, a fill shader is returned as a paint. */
export async function layerShader(v: any): Promise<{ effect?: Effect; paint?: Paint }> {
  const spec = typeof v === "string" ? { name: v } : v || {};
  const shader = await findShader(String(spec.name || spec.shader || ""));
  const props = properties(shader, spec.props);
  if (shader.type === "fill") {
    const paint: any = { type: "SHADER", id: shader.id, visible: true };
    if (props) paint.properties = props;
    if (typeof spec.opacity === "number") paint.opacity = spec.opacity;
    return { paint: paint as Paint };
  }
  const effect: any = { type: "SHADER", id: shader.id, visible: true };
  if (props) effect.properties = props;
  return { effect: effect as Effect };
}
