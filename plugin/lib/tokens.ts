// Writes a design system: variable collections with modes, and paint/text/effect styles.
// Idempotent: everything is matched by name (variables by id first, so a token renamed in code renames
// the variable) and updated in place. Aliases may point to library variables. With sync, variables the
// tokens no longer list are reported, and deleted only when asked. The server normalizes simple JSON,
// W3C tokens and Tailwind themes into the shape handled here.
import { lineHeight, shadowEffect, toPaint } from "./build";
import { codeError, invalidateCaches, loadFont, localStyles, parseFont, parseHex } from "./util";

interface Count {
  created: number;
  updated: number;
  renamed?: number;
  deleted?: number;
}

const TYPES: { [t: string]: VariableResolvedDataType } = {
  color: "COLOR",
  number: "FLOAT",
  string: "STRING",
  boolean: "BOOLEAN",
  // Motion variables (Figma 1.133+). Durations arrive in ms; Figma stores seconds.
  duration: "TIMING" as VariableResolvedDataType,
  easing: "EASING" as VariableResolvedDataType,
};

const EASINGS: { [css: string]: string } = {
  linear: "LINEAR",
  "ease-in": "EASE_IN",
  "ease-out": "EASE_OUT",
  "ease-in-out": "EASE_IN_AND_OUT",
  gentle: "GENTLE",
  quick: "QUICK",
  bouncy: "BOUNCY",
  slow: "SLOW",
  hold: "HOLD",
};

/** "ease-in", [x1, y1, x2, y2] or "cubic-bezier(…)" → a Motion easing value. */
export function easingValue(raw: any): any {
  const v = raw && typeof raw === "object" && !Array.isArray(raw) && raw.easing !== undefined ? raw.easing : raw;
  let nums: number[] | null = Array.isArray(v) ? v.map(Number) : null;
  if (!nums && typeof v === "string") {
    const m = /^cubic-bezier\(([^)]*)\)$/.exec(v.trim());
    if (m) nums = m[1].split(",").map(Number);
    else if (EASINGS[v.trim().toLowerCase()]) return { type: EASINGS[v.trim().toLowerCase()] };
  }
  if (nums && nums.length === 4 && !nums.some(isNaN)) {
    return { type: "CUSTOM_CUBIC_BEZIER", easingFunctionCubicBezier: { x1: nums[0], y1: nums[1], x2: nums[2], y2: nums[3] } };
  }
  throw new Error("expected an easing (ease-in, ease-out, ease-in-out, linear, gentle, quick, bouncy, slow or [x1, y1, x2, y2]), got " + JSON.stringify(raw));
}

function counter(): Count {
  return { created: 0, updated: 0 };
}

export async function designTokens(p: any) {
  const warnings: string[] = (p.warnings || []).slice();
  const counts = {
    collections: counter(),
    modes: counter(),
    variables: counter(),
    paintStyles: counter(),
    textStyles: counter(),
    effectStyles: counter(),
  };
  const collections: any[] = Array.isArray(p.collections) ? p.collections : [];
  const styles = p.styles || {};
  if (!collections.length && !(styles.colors || []).length && !(styles.text || []).length && !(styles.effects || []).length) {
    throw codeError("No tokens found: give collections and/or styles (see the tool description for the accepted formats)", "BAD_ARGS");
  }

  const sync: Sync = { changed: [], missing: [], library: [] };
  if (collections.length) await writeVariables(collections, counts, warnings, p.sync ? sync : null, !!p.deleteMissing);
  invalidateCaches(); // styles may reference the variables just written
  await writeStyles(styles, counts, warnings);
  invalidateCaches();

  const out: any = { counts: counts };
  if (p.sync) {
    out.changed = sync.changed.slice(0, 200);
    if (sync.missing.length) out[p.deleteMissing ? "deleted" : "missing"] = sync.missing.slice(0, 200);
    if (sync.library.length) out.library = sync.library;
  }
  if (warnings.length) out.warnings = warnings.slice(0, 60);
  return out;
}

// ─── Variables ──────────────────────────────────────────────────────────────

interface Pending {
  variable: Variable | null;
  spec: any;
  collection: VariableCollection;
  modeIds: { [name: string]: string };
}

interface Sync {
  /** Variables whose name, values or description changed. */
  changed: string[];
  /** Local variables of the synced collections that the tokens no longer list. */
  missing: string[];
  /** Collections that come from a library: not written here. */
  library: string[];
}

/** Library variables the file can use, by "Collection/name" and by name (teamLibrary permission). */
async function libraryVariables(): Promise<{ collections: string[]; byName: { [n: string]: { key: string; resolvedType: string } } }> {
  const out = { collections: [] as string[], byName: {} as { [n: string]: { key: string; resolvedType: string } } };
  try {
    // Reading figma.teamLibrary throws when the manifest lacks the permission (an older plugin copy).
    const lib: any = (figma as any).teamLibrary;
    if (!lib || typeof lib.getAvailableLibraryVariableCollectionsAsync !== "function") return out;
    const cols: any[] = await lib.getAvailableLibraryVariableCollectionsAsync();
    for (let i = 0; i < cols.length; i++) {
      out.collections.push(cols[i].name);
      const vars: any[] = await lib.getVariablesInLibraryCollectionAsync(cols[i].key);
      for (let k = 0; k < vars.length; k++) {
        const item = { key: vars[k].key, resolvedType: vars[k].resolvedType };
        out.byName[cols[i].name + "/" + vars[k].name] = item;
        if (!out.byName[vars[k].name]) out.byName[vars[k].name] = item;
      }
    }
  } catch (e) {
    // No permission or no libraries: aliases resolve to local variables only.
  }
  return out;
}

const snapshot = function (v: Variable) {
  return v.name + "|" + v.description + "|" + JSON.stringify(v.valuesByMode);
};

async function writeVariables(specs: any[], counts: any, warnings: string[], sync: Sync | null, deleteMissing: boolean) {
  const allCollections = await figma.variables.getLocalVariableCollectionsAsync();
  const allVars = await figma.variables.getLocalVariablesAsync();
  const byId: { [id: string]: Variable } = {};
  for (let i = 0; i < allVars.length; i++) byId[allVars[i].id] = allVars[i];
  const byName: { [qualified: string]: Variable } = {};
  const collName: { [id: string]: string } = {};
  for (let i = 0; i < allCollections.length; i++) collName[allCollections[i].id] = allCollections[i].name;
  const index = function (v: Variable, collectionName: string) {
    byName[collectionName + "/" + v.name] = v;
    if (!byName[v.name]) byName[v.name] = v;
  };
  for (let i = 0; i < allVars.length; i++) index(allVars[i], collName[allVars[i].variableCollectionId]);

  // Aliases to names that are not local may be library variables: import those first.
  const wanted: string[] = [];
  for (let c = 0; c < specs.length; c++) {
    const vars: any[] = specs[c].variables || [];
    for (let i = 0; i < vars.length; i++) {
      const values = vars[i].values || {};
      const keys = Object.keys(values);
      for (let k = 0; k < keys.length; k++) {
        const a = values[keys[k]] && values[keys[k]].alias;
        if (a && !byName[specs[c].name + "/" + a] && !byName[a]) wanted.push(String(a));
      }
    }
  }
  let library: { collections: string[]; byName: { [n: string]: { key: string; resolvedType: string } } } | null = null;
  const localNames: { [n: string]: boolean } = {};
  for (let i = 0; i < allCollections.length; i++) localNames[allCollections[i].name] = true;
  const needsLibrary = wanted.length > 0 || specs.some(function (s) {
    return !localNames[s.name];
  });
  if (needsLibrary) library = await libraryVariables();
  for (let i = 0; i < wanted.length && library; i++) {
    const hit = library.byName[wanted[i]];
    if (!hit || byName[wanted[i]]) continue;
    try {
      const imported = await figma.variables.importVariableByKeyAsync(hit.key);
      byName[wanted[i]] = imported;
    } catch (e) {
      warnings.push('Library variable "' + wanted[i] + '" could not be imported: ' + ((e as Error).message || e));
    }
  }

  const pending: Pending[] = [];
  const listed: { [id: string]: boolean } = {};
  const synced: VariableCollection[] = [];
  for (let c = 0; c < specs.length; c++) {
    const spec = specs[c];
    let collection: VariableCollection | null = null;
    for (let i = 0; i < allCollections.length; i++) if (allCollections[i].name === spec.name) collection = allCollections[i];
    if (!collection && library && library.collections.indexOf(spec.name) !== -1) {
      // Library variables are read-only here: change them in the library file (design_tokens with file:<library>).
      warnings.push('"' + spec.name + '" is a library collection: its variables can only change in the library file. Open it and run design_tokens there (file argument).');
      if (sync) sync.library.push(spec.name);
      continue;
    }
    const fresh = !collection;
    if (!collection) {
      collection = figma.variables.createVariableCollection(String(spec.name));
      counts.collections.created++;
    } else {
      counts.collections.updated++;
    }
    const modeIds = ensureModes(collection, spec.modes || [], fresh, counts, warnings);

    synced.push(collection);
    const existing: { [name: string]: Variable } = {};
    for (let i = 0; i < allVars.length; i++) if (allVars[i].variableCollectionId === collection.id) existing[allVars[i].name] = allVars[i];
    const vars: any[] = spec.variables || [];
    for (let i = 0; i < vars.length; i++) {
      const v = vars[i];
      let found: Variable | null = existing[v.name] || null;
      // The id an export recorded wins over the name: the token was renamed in code.
      const known = v.id ? byId[v.id] : null;
      if (known && known.variableCollectionId === collection.id && known.name !== v.name) {
        if (existing[v.name]) {
          warnings.push('"' + known.name + '" → "' + v.name + '": that name is taken, not renamed');
        } else {
          delete existing[known.name];
          if (sync) sync.changed.push(known.name + " → " + v.name);
          known.name = String(v.name);
          existing[known.name] = known;
          index(known, collection.name);
          counts.variables.renamed = (counts.variables.renamed || 0) + 1;
          found = known;
        }
      } else if (known && known.variableCollectionId !== collection.id) {
        warnings.push('"' + v.name + '": its variable is in another collection; Figma cannot move variables between collections');
      }
      if (found) listed[found.id] = true;
      const item: Pending = { variable: found, spec: v, collection: collection, modeIds: modeIds };
      if (item.variable && v.type && TYPES[v.type] && item.variable.resolvedType !== TYPES[v.type]) {
        warnings.push('"' + v.name + '" exists as ' + item.variable.resolvedType + ", cannot change it to " + TYPES[v.type] + ": skipped");
        continue;
      }
      pending.push(item);
    }
  }

  // Create typed variables first, then alias-only ones whose type comes from their target.
  for (let pass = 0; pass < 4; pass++) {
    for (let i = 0; i < pending.length; i++) {
      const item = pending[i];
      if (item.variable) continue;
      const type = item.spec.type ? TYPES[item.spec.type] : aliasTargetType(item.spec, item.collection.name, byName);
      if (!type) continue;
      try {
        item.variable = figma.variables.createVariable(String(item.spec.name), item.collection, type);
      } catch (e) {
        // Older Figma: no Motion variable types. Durations stay numbers (ms); easings can't be stored.
        if (item.spec.type !== "duration") throw e;
        item.variable = figma.variables.createVariable(String(item.spec.name), item.collection, "FLOAT");
        warnings.push('"' + item.spec.name + '": Figma has no timing variables here, created a number (ms)');
      }
      index(item.variable, item.collection.name);
      counts.variables.created++;
      item.spec.created = true;
    }
  }

  for (let i = 0; i < pending.length; i++) {
    const item = pending[i];
    const v = item.variable;
    if (!v) {
      warnings.push('"' + item.spec.name + '": alias target not found, skipped');
      continue;
    }
    if (!item.spec.created) counts.variables.updated++;
    const before = sync && !item.spec.created ? snapshot(v) : "";
    if (item.spec.description !== undefined) v.description = String(item.spec.description);
    if (Array.isArray(item.spec.scopes)) {
      try {
        v.scopes = item.spec.scopes;
      } catch (e) {
        warnings.push('"' + v.name + '": invalid scopes (' + ((e as Error).message || e) + ")");
      }
    }
    const values = item.spec.values || {};
    const modes = Object.keys(values);
    for (let m = 0; m < modes.length; m++) {
      const targets: string[] = [];
      if (modes[m] === "*") {
        for (let k = 0; k < item.collection.modes.length; k++) targets.push(item.collection.modes[k].modeId);
      } else if (item.modeIds[modes[m]]) {
        targets.push(item.modeIds[modes[m]]);
      } else {
        warnings.push('"' + v.name + '": unknown mode "' + modes[m] + '"');
        continue;
      }
      let value: VariableValue;
      try {
        value = toVariableValue(values[modes[m]], v, item.collection.name, byName);
      } catch (e) {
        warnings.push('"' + v.name + '": ' + ((e as Error).message || e));
        continue;
      }
      for (let k = 0; k < targets.length; k++) {
        try {
          v.setValueForMode(targets[k], value);
        } catch (e) {
          warnings.push('"' + v.name + '": ' + ((e as Error).message || e));
        }
      }
    }
    if (sync && (item.spec.created ? true : before !== snapshot(v)) && sync.changed.indexOf(v.name) === -1) sync.changed.push(item.spec.created ? v.name + " (new)" : v.name);
  }

  if (!sync) return;
  for (let i = 0; i < pending.length; i++) if (pending[i].variable) listed[(pending[i].variable as Variable).id] = true;
  for (let c = 0; c < synced.length; c++) {
    for (let i = 0; i < allVars.length; i++) {
      const v = allVars[i];
      if (v.variableCollectionId !== synced[c].id || listed[v.id]) continue;
      sync.missing.push(synced[c].name + "/" + v.name);
      if (deleteMissing) {
        v.remove();
        counts.variables.deleted = (counts.variables.deleted || 0) + 1;
      }
    }
  }
}

function ensureModes(collection: VariableCollection, names: string[], fresh: boolean, counts: any, warnings: string[]) {
  const ids: { [name: string]: string } = {};
  if (fresh && names.length) {
    collection.renameMode(collection.modes[0].modeId, String(names[0]));
    counts.modes.created++;
  }
  for (let i = 0; i < collection.modes.length; i++) ids[collection.modes[i].name] = collection.modes[i].modeId;
  for (let i = 0; i < names.length; i++) {
    const name = String(names[i]);
    if (ids[name]) continue;
    try {
      ids[name] = collection.addMode(name);
      counts.modes.created++;
    } catch (e) {
      warnings.push('Cannot add mode "' + name + '" to "' + collection.name + '": ' + ((e as Error).message || e) + " (the Figma plan may limit modes)");
    }
  }
  return ids;
}

function findAlias(ref: string, collectionName: string, byName: { [n: string]: Variable }): Variable | null {
  return byName[collectionName + "/" + ref] || byName[ref] || null;
}

function aliasTargetType(spec: any, collectionName: string, byName: { [n: string]: Variable }): VariableResolvedDataType | null {
  const values = spec.values || {};
  const keys = Object.keys(values);
  for (let i = 0; i < keys.length; i++) {
    const v = values[keys[i]];
    if (v && typeof v === "object" && v.alias) {
      const target = findAlias(String(v.alias), collectionName, byName);
      if (target) return target.resolvedType;
    }
  }
  return null;
}

function toVariableValue(raw: any, v: Variable, collectionName: string, byName: { [n: string]: Variable }): VariableValue {
  if (raw && typeof raw === "object" && raw.alias) {
    const target = findAlias(String(raw.alias), collectionName, byName);
    if (!target) throw new Error('alias target "' + raw.alias + '" not found');
    if (target.id === v.id) throw new Error("a variable cannot alias itself");
    return figma.variables.createVariableAlias(target);
  }
  switch (v.resolvedType) {
    case "COLOR":
      return parseHex(String(raw));
    case "FLOAT":
      if (typeof raw !== "number" && isNaN(Number(raw))) throw new Error("expected a number, got " + JSON.stringify(raw));
      return Number(raw);
    case "BOOLEAN":
      return raw === true || raw === "true";
    case "TIMING" as any:
      if (typeof raw !== "number" && isNaN(Number(raw))) throw new Error("expected a duration in ms, got " + JSON.stringify(raw));
      return Number(raw) / 1000;
    case "EASING" as any:
      return easingValue(raw);
    default:
      return String(raw);
  }
}

// ─── Styles ─────────────────────────────────────────────────────────────────

async function writeStyles(styles: any, counts: any, warnings: string[]) {
  const local = await localStyles();
  const find = function (list: BaseStyle[], name: string): any {
    for (let i = 0; i < list.length; i++) if (list[i].name === name) return list[i];
    return null;
  };

  const colors: any[] = styles.colors || [];
  for (let i = 0; i < colors.length; i++) {
    const s = colors[i];
    try {
      const value = s.value !== undefined ? s.value : s.color;
      const list = Array.isArray(value) ? value : [value];
      const paints: Paint[] = [];
      for (let k = 0; k < list.length; k++) paints.push(await toPaint(list[k]));
      let style: PaintStyle = find(local.paint, s.name);
      if (style) counts.paintStyles.updated++;
      else {
        style = figma.createPaintStyle();
        style.name = String(s.name);
        counts.paintStyles.created++;
      }
      style.paints = paints;
      if (s.description !== undefined) style.description = String(s.description);
    } catch (e) {
      warnings.push('Color style "' + s.name + '": ' + ((e as Error).message || e));
    }
  }

  const texts: any[] = styles.text || [];
  for (let i = 0; i < texts.length; i++) {
    const s = texts[i];
    try {
      const font = await loadWithFallback(parseFont(s.font || "Inter", s.weight), warnings);
      let style: TextStyle = find(local.text, s.name);
      if (style) counts.textStyles.updated++;
      else {
        style = figma.createTextStyle();
        style.name = String(s.name);
        counts.textStyles.created++;
      }
      style.fontName = font;
      if (typeof s.size === "number") style.fontSize = s.size;
      if (s.lineHeight !== undefined && s.lineHeight !== null) style.lineHeight = lineHeight(s.lineHeight);
      if (s.letterSpacing !== undefined && s.letterSpacing !== null) {
        const ls = String(s.letterSpacing);
        style.letterSpacing = /%$/.test(ls) ? { value: parseFloat(ls), unit: "PERCENT" } : { value: Number(s.letterSpacing), unit: "PIXELS" };
      }
      if (typeof s.paragraphSpacing === "number") style.paragraphSpacing = s.paragraphSpacing;
      const cases: any = { upper: "UPPER", lower: "LOWER", title: "TITLE", none: "ORIGINAL" };
      if (s.case && cases[s.case]) style.textCase = cases[s.case];
      const deco: any = { underline: "UNDERLINE", strike: "STRIKETHROUGH", strikethrough: "STRIKETHROUGH", none: "NONE" };
      if (s.decoration && deco[s.decoration]) style.textDecoration = deco[s.decoration];
      if (s.description !== undefined) style.description = String(s.description);
    } catch (e) {
      warnings.push('Text style "' + s.name + '": ' + ((e as Error).message || e));
    }
  }

  const effects: any[] = styles.effects || [];
  for (let i = 0; i < effects.length; i++) {
    const s = effects[i];
    try {
      const value = s.value !== undefined ? s.value : s;
      const list: any[] = Array.isArray(value) ? value : [value];
      const out: Effect[] = [];
      for (let k = 0; k < list.length; k++) {
        const e = list[k];
        if (e && typeof e.blur === "number" && e.type === "layer") out.push({ type: "LAYER_BLUR", radius: e.blur, visible: true } as Effect);
        else if (e && typeof e.blur === "number" && e.type === "background") out.push({ type: "BACKGROUND_BLUR", radius: e.blur, visible: true } as Effect);
        else out.push(shadowEffect(e || {}));
      }
      let style: EffectStyle = find(local.effect, s.name);
      if (style) counts.effectStyles.updated++;
      else {
        style = figma.createEffectStyle();
        style.name = String(s.name);
        counts.effectStyles.created++;
      }
      style.effects = out;
      if (s.description !== undefined) style.description = String(s.description);
    } catch (e) {
      warnings.push('Effect style "' + s.name + '": ' + ((e as Error).message || e));
    }
  }
}

async function loadWithFallback(f: FontName, warnings: string[]): Promise<FontName> {
  const candidates: FontName[] = [f, { family: f.family, style: "Regular" }, { family: "Inter", style: "Regular" }];
  for (let i = 0; i < candidates.length; i++) {
    try {
      await loadFont(candidates[i]);
      if (i > 0) warnings.push('Font "' + f.family + " " + f.style + '" unavailable, used "' + candidates[i].family + " " + candidates[i].style + '"');
      return candidates[i];
    } catch (e) {}
  }
  throw codeError('No usable font for "' + f.family + " " + f.style + '"', "FONT");
}

// ─── Modes on frames (build `modes`) ────────────────────────────────────────

/** Applies {"Collection": "Mode"} to a frame, component or instance. */
export async function applyModes(node: any, modes: any, warnings: string[], path: string) {
  if (!modes || typeof modes !== "object" || typeof node.setExplicitVariableModeForCollection !== "function") return;
  const collections = await figma.variables.getLocalVariableCollectionsAsync();
  const names = Object.keys(modes);
  for (let i = 0; i < names.length; i++) {
    let collection: VariableCollection | null = null;
    for (let k = 0; k < collections.length; k++) if (collections[k].name === names[i] || collections[k].id === names[i]) collection = collections[k];
    if (!collection) {
      warnings.push(path + ': no variable collection named "' + names[i] + '"');
      continue;
    }
    let modeId = "";
    for (let k = 0; k < collection.modes.length; k++) if (collection.modes[k].name === modes[names[i]]) modeId = collection.modes[k].modeId;
    if (!modeId) {
      warnings.push(path + ': collection "' + collection.name + '" has no mode "' + modes[names[i]] + '"');
      continue;
    }
    node.setExplicitVariableModeForCollection(collection, modeId);
  }
}
