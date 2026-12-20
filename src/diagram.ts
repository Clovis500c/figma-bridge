// build {type:"diagram"}: Mermaid → FigJam. Flowcharts, state and ER diagrams are laid out in layers (shapes or
// stickies with connectors, subgraphs and composite states as nested sections); sequence diagrams become
// participants, lifelines and messages; gantt charts a timeline of bars. Every generated layer has a key, so a
// later update changes those layers in place and leaves what the team added alone.

export interface DiagramNode {
  id: string;
  label: string;
  shape: string;
}
export interface DiagramEdge {
  from: string;
  to: string;
  label?: string;
  dashed?: boolean;
  thick?: boolean;
  arrow: boolean;
}
export interface Subgraph {
  id: string;
  label: string;
  nodes: string[];
}
export interface Diagram {
  direction: "TB" | "BT" | "LR" | "RL";
  nodes: DiagramNode[];
  edges: DiagramEdge[];
  subgraphs: Subgraph[];
}

// id[Text] id(Text) id([Text]) id[[Text]] id[(Text)] id((Text)) id{Text} id{{Text}} id>Text] id[/Text/] id[\Text\]
const SHAPES: [RegExp, string][] = [
  [/^\(\((.*)\)\)$/s, "ellipse"],
  [/^\(\[(.*)\]\)$/s, "rounded"],
  [/^\[\[(.*)\]\]$/s, "process"],
  [/^\[\((.*)\)\]$/s, "database"],
  [/^\{\{(.*)\}\}$/s, "hexagon"],
  [/^\[\/(.*)\/\]$/s, "parallelogram"],
  [/^\[\\(.*)\\\]$/s, "parallelogramleft"],
  [/^\[\/(.*)\\\]$/s, "trapezoid"],
  [/^>(.*)\]$/s, "chevron"],
  [/^\((.*)\)$/s, "rounded"],
  [/^\{(.*)\}$/s, "diamond"],
  [/^\[(.*)\]$/s, "square"],
];

const unquote = (s: string) => s.trim().replace(/^"(.*)"$/s, "$1").replace(/<br\s*\/?>/gi, "\n").replace(/#quot;/g, '"');

/** Splits a statement into node references and edges: A[x] -->|label| B --- C */
const EDGE = /\s*(<?-{2,}>|<?-\.+->|<?={2,}>|-{3,}|={3,}|-\.+-|--\s+[^-]+?\s+-->|==\s+[^=]+?\s+==>|-\.\s+[^.]+?\s+\.->)\s*(?:\|([^|]*)\|)?\s*/;

export type DiagramKind = "flowchart" | "state" | "er" | "sequence" | "gantt";

export function diagramKind(source: string): DiagramKind {
  const first = source.replace(/%%.*$/gm, "").trim().split(/\s/)[0]?.toLowerCase() ?? "";
  if (first.startsWith("statediagram")) return "state";
  if (first === "erdiagram") return "er";
  if (first === "sequencediagram") return "sequence";
  if (first === "gantt") return "gantt";
  return "flowchart";
}

const lines = (source: string) =>
  source
    .replace(/%%.*$/gm, "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

/** stateDiagram-v2 → the flowchart model: [*] become start and end points, composite states subgraphs. */
export function parseState(source: string): Diagram {
  const d: Diagram = { direction: "TB", nodes: [], edges: [], subgraphs: [] };
  const byId = new Map<string, DiagramNode>();
  const stack: Subgraph[] = [];
  const scope = () => (stack.length ? `_${stack[stack.length - 1]!.id}` : "");
  const node = (raw: string, side: "from" | "to"): string => {
    let id = raw.trim();
    let shape = "rounded";
    let label: string | undefined;
    if (id === "[*]") {
      id = side === "from" ? `__start${scope()}` : `__end${scope()}`;
      shape = side === "from" ? "start" : "end";
      label = "";
    }
    let n = byId.get(id);
    if (!n) {
      n = { id, label: label ?? id, shape };
      byId.set(id, n);
      d.nodes.push(n);
      for (const g of stack) g.nodes.push(id);
    }
    return id;
  };
  let inNote = false;
  for (const line of lines(source).slice(1)) {
    if (inNote) {
      if (/^end note$/i.test(line)) inNote = false;
      continue;
    }
    if (/^note\b/i.test(line)) {
      if (!line.includes(":")) inNote = true;
      continue;
    }
    const dir = /^direction\s+(TB|TD|BT|LR|RL)$/i.exec(line);
    if (dir) {
      if (!stack.length) d.direction = (dir[1]!.toUpperCase() === "TD" ? "TB" : dir[1]!.toUpperCase()) as Diagram["direction"];
      continue;
    }
    const composite = /^state\s+(?:"([^"]+)"\s+as\s+)?([\w-]+)\s*\{$/.exec(line);
    if (composite) {
      const g: Subgraph = { id: composite[2]!, label: composite[1] ?? composite[2]!, nodes: [] };
      d.subgraphs.push(g);
      stack.push(g);
      continue;
    }
    if (line === "}") {
      stack.pop();
      continue;
    }
    const alias = /^state\s+"([^"]+)"\s+as\s+([\w-]+)$/.exec(line);
    if (alias) {
      byId.get(node(alias[2]!, "from"))!.label = alias[1]!;
      continue;
    }
    const special = /^state\s+([\w-]+)\s+<<(choice|fork|join)>>$/.exec(line);
    if (special) {
      const n = byId.get(node(special[1]!, "from"))!;
      n.shape = special[2] === "choice" ? "diamond" : "square";
      n.label = special[2] === "choice" ? "" : n.label;
      continue;
    }
    const t = /^(\[\*\]|[\w-]+)\s*-->\s*(\[\*\]|[\w-]+)\s*(?::\s*(.+))?$/.exec(line);
    if (t) {
      d.edges.push({ from: node(t[1]!, "from"), to: node(t[2]!, "to"), label: t[3]?.trim() || undefined, arrow: true });
      continue;
    }
    const desc = /^([\w-]+)\s*:\s*(.+)$/.exec(line);
    if (desc) {
      const n = byId.get(node(desc[1]!, "from"))!;
      n.label = n.label === n.id ? desc[2]!.trim() : `${n.label}\n${desc[2]!.trim()}`;
      continue;
    }
    if (/^state\s+([\w-]+)$/.test(line)) node(line.split(/\s+/)[1]!, "from");
  }
  return d;
}

const CARD: Record<string, string> = { "||": "1", "|o": "0..1", "o|": "0..1", "}|": "1..*", "|{": "1..*", "}o": "0..*", "o{": "0..*" };

/** erDiagram → the flowchart model: entities (with their attributes) and labelled relationships. */
export function parseEr(source: string): Diagram {
  const d: Diagram = { direction: "LR", nodes: [], edges: [], subgraphs: [] };
  const byId = new Map<string, DiagramNode>();
  const entity = (id: string) => {
    let n = byId.get(id);
    if (!n) {
      n = { id, label: id, shape: "square" };
      byId.set(id, n);
      d.nodes.push(n);
    }
    return n;
  };
  let open: DiagramNode | null = null;
  for (const line of lines(source).slice(1)) {
    if (open) {
      if (line === "}") open = null;
      else {
        const a = /^([\w<>\[\]-]+)\s+([\w-]+)(?:\s+((?:PK|FK|UK)(?:\s*,\s*(?:PK|FK|UK))*))?/.exec(line);
        if (a) open.label += `\n${a[2]}: ${a[1]}${a[3] ? ` ${a[3].replace(/\s+/g, "")}` : ""}`;
      }
      continue;
    }
    const block = /^([\w-]+)\s*\{$/.exec(line);
    if (block) {
      open = entity(block[1]!);
      continue;
    }
    const rel = /^([\w-]+)\s+([|o}]{1}[|o]{1}|[|}]o)(--|\.\.)([|o]{1}[|o{]{1}|o[|{])\s+([\w-]+)\s*:\s*(.+)$/.exec(line);
    if (rel) {
      entity(rel[1]!);
      entity(rel[5]!);
      const label = rel[6]!.trim().replace(/^"(.*)"$/, "$1");
      d.edges.push({ from: rel[1]!, to: rel[5]!, label: `${label} (${CARD[rel[2]!] ?? rel[2]} → ${CARD[rel[4]!] ?? rel[4]})`, dashed: rel[3] === "..", arrow: false });
      continue;
    }
    if (/^[\w-]+$/.test(line)) entity(line);
  }
  return d;
}

export function parseDiagram(source: string): Diagram {
  const kind = diagramKind(source);
  if (kind === "state") return parseState(source);
  if (kind === "er") return parseEr(source);
  const lines = source
    .replace(/%%.*$/gm, "")
    // ";" ends a statement, but not inside an entity like #quot;
    .split(/\n|;(?=\s|$)/)
    .map((l) => l.trim())
    .filter(Boolean);
  const d: Diagram = { direction: "TB", nodes: [], edges: [], subgraphs: [] };
  const byId = new Map<string, DiagramNode>();
  const stack: Subgraph[] = [];
  const node = (ref: string): string | null => {
    const m = /^([A-Za-z0-9_\-.$]+)\s*(.*)$/s.exec(ref.trim());
    if (!m) return null;
    const id = m[1]!;
    const rest = m[2]!.trim();
    let n = byId.get(id);
    if (!n) {
      n = { id, label: id, shape: "rounded" };
      byId.set(id, n);
      d.nodes.push(n);
    }
    if (rest) {
      for (const [re, shape] of SHAPES) {
        const s = re.exec(rest);
        if (s) {
          n.label = unquote(s[1]!);
          n.shape = shape;
          break;
        }
      }
    }
    for (const g of stack) if (!g.nodes.includes(id)) g.nodes.push(id);
    return id;
  };
  for (const line of lines) {
    const header = /^(?:flowchart|graph)\s*(TB|TD|BT|LR|RL)?\b/i.exec(line);
    if (header) {
      const dir = (header[1] ?? "TB").toUpperCase();
      d.direction = (dir === "TD" ? "TB" : dir) as Diagram["direction"];
      continue;
    }
    const sub = /^subgraph\s+([^\s[]+)(?:\s*\[(.*)\])?\s*(.*)$/i.exec(line);
    if (sub) {
      const g: Subgraph = { id: sub[1]!, label: unquote(sub[2] ?? (sub[3] || sub[1]!)), nodes: [] };
      d.subgraphs.push(g);
      stack.push(g);
      continue;
    }
    if (/^end$/i.test(line)) {
      stack.pop();
      continue;
    }
    if (/^(direction|classDef|class|style|linkStyle|click)\b/.test(line)) continue;
    // A chain of nodes joined by edges; "A & B --> C" links every pair.
    const parts: string[] = [];
    const links: { op: string; label?: string }[] = [];
    let rest = line;
    for (;;) {
      const m = EDGE.exec(rest);
      if (!m) {
        parts.push(rest);
        break;
      }
      parts.push(rest.slice(0, m.index));
      let op = m[1]!;
      let label = m[2];
      const inline = /^(--|==|-\.)\s+(.+?)\s+(-->|==>|\.->)$/.exec(op);
      if (inline) {
        label = inline[2];
        op = inline[1] === "--" ? "-->" : inline[1] === "==" ? "==>" : "-.->";
      }
      links.push({ op, label: label?.trim() || undefined });
      rest = rest.slice(m.index + m[0].length);
    }
    const groups = parts.map((p) => p.split(/\s+&\s+/).map(node).filter((x): x is string => !!x));
    links.forEach((l, i) => {
      for (const from of groups[i] ?? []) {
        for (const to of groups[i + 1] ?? []) {
          d.edges.push({ from, to, label: l.label, dashed: l.op.includes("."), thick: l.op.includes("="), arrow: />$/.test(l.op) });
        }
      }
    });
  }
  return d;
}

export interface LaidOut {
  positions: Map<string, { x: number; y: number; w: number; h: number }>;
  width: number;
  height: number;
}

/** Layered layout: longest-path layers, barycenter ordering, centered rows (or columns for LR). */
export function layoutDiagram(d: Diagram, opts: { gap?: number; layerGap?: number; size?: (n: DiagramNode) => { w: number; h: number } } = {}): LaidOut {
  const size = opts.size ?? defaultSize;
  const ids = d.nodes.map((n) => n.id);
  const out = new Map<string, string[]>(ids.map((i) => [i, []]));
  const inn = new Map<string, string[]>(ids.map((i) => [i, []]));
  // Break cycles: edges that go back to a node still on the DFS stack are ignored for layering.
  const state = new Map<string, number>();
  const forward: [string, string][] = [];
  const adj = new Map<string, string[]>(ids.map((i) => [i, []]));
  for (const e of d.edges) if (e.from !== e.to) adj.get(e.from)!.push(e.to);
  const dfs = (v: string) => {
    state.set(v, 1);
    for (const w of adj.get(v)!) {
      if (state.get(w) === 1) continue;
      forward.push([v, w]);
      if (!state.get(w)) dfs(w);
    }
    state.set(v, 2);
  };
  for (const v of ids) if (!state.get(v)) dfs(v);
  for (const [a, b] of forward) {
    out.get(a)!.push(b);
    inn.get(b)!.push(a);
  }
  const layer = new Map<string, number>();
  const visit = (v: string): number => {
    if (layer.has(v)) return layer.get(v)!;
    layer.set(v, 0);
    const l = Math.max(0, ...inn.get(v)!.map((u) => visit(u) + 1));
    layer.set(v, l);
    return l;
  };
  for (const v of ids) visit(v);
  const layers: string[][] = [];
  for (const v of ids) (layers[layer.get(v)!] ??= []).push(v);
  // Barycenter sweeps reduce crossings.
  const pos = new Map<string, number>();
  const index = () => layers.forEach((l) => l.forEach((v, i) => pos.set(v, i)));
  index();
  for (let sweep = 0; sweep < 4; sweep++) {
    const down = sweep % 2 === 0;
    const order = down ? layers.slice(1) : layers.slice(0, -1).reverse();
    for (const l of order) {
      const bary = (v: string) => {
        const ns = down ? inn.get(v)! : out.get(v)!;
        return ns.length ? ns.reduce((a, u) => a + pos.get(u)!, 0) / ns.length : pos.get(v)!;
      };
      l.sort((a, b) => bary(a) - bary(b));
      l.forEach((v, i) => pos.set(v, i));
    }
  }
  const horizontal = d.direction === "LR" || d.direction === "RL";
  const gap = opts.gap ?? 60;
  const layerGap = opts.layerGap ?? 100;
  const sizes = new Map(d.nodes.map((n) => [n.id, size(n)]));
  // Each layer is a row (TB) or a column (LR); layers are as deep as their largest node.
  const along = (v: string) => (horizontal ? sizes.get(v)!.h : sizes.get(v)!.w);
  const across = (v: string) => (horizontal ? sizes.get(v)!.w : sizes.get(v)!.h);
  const spans = layers.map((l) => l.reduce((a, v) => a + along(v), 0) + gap * Math.max(0, l.length - 1));
  const widest = Math.max(0, ...spans);
  const positions = new Map<string, { x: number; y: number; w: number; h: number }>();
  let depth = 0;
  layers.forEach((l, li) => {
    const thickness = Math.max(...l.map(across));
    let cursor = (widest - spans[li]!) / 2;
    for (const v of l) {
      const s = sizes.get(v)!;
      const main = cursor;
      const cross = depth + (thickness - across(v)) / 2;
      positions.set(v, horizontal ? { x: cross, y: main, w: s.w, h: s.h } : { x: main, y: cross, w: s.w, h: s.h });
      cursor += along(v) + gap;
    }
    depth += thickness + layerGap;
  });
  const total = Math.max(0, depth - layerGap);
  // Reversed directions mirror the depth axis.
  if (d.direction === "BT" || d.direction === "RL") {
    for (const p of positions.values()) {
      if (horizontal) p.x = total - p.x - p.w;
      else p.y = total - p.y - p.h;
    }
  }
  return { positions, width: horizontal ? total : widest, height: horizontal ? widest : total };
}

function defaultSize(n: DiagramNode): { w: number; h: number } {
  if (n.shape === "start" || n.shape === "end") return { w: 40, h: 40 };
  const lines = n.label.split("\n");
  const longest = Math.max(...lines.map((l) => l.length));
  const w = Math.min(320, Math.max(n.shape === "diamond" ? 180 : 160, longest * 9 + 48));
  const h = Math.max(n.shape === "diamond" ? 120 : 80, lines.length * 22 + 40);
  return n.shape === "ellipse" ? { w, h: Math.max(h, 100) } : { w, h };
}

/** {type:"diagram", source, name?, as?: "shapes"|"stickies", color?} → a section spec for build. */
export function diagramSpec(spec: Record<string, any>): Record<string, any> {
  const source = String(spec.source ?? spec.mermaid ?? "");
  const kind = diagramKind(source);
  const out = kind === "sequence" ? sequenceSpec(source, spec) : kind === "gantt" ? ganttSpec(source, spec) : layeredSpec(source, spec);
  // Kept on the section, so the diagram can be updated in place and read back later.
  out.diagram = { kind, key: spec.key ?? "diagram", source };
  return out;
}

function layeredSpec(source: string, spec: Record<string, any>): Record<string, any> {
  const d = parseDiagram(source);
  if (!d.nodes.length) throw new Error('diagram: no nodes found. Example: source:"flowchart LR\\n A[Start] --> B{OK?}\\n B -->|yes| C(Done)"');
  const stickies = spec.as === "stickies";
  const STICKY = { w: 240, h: 240 };
  // Left to right, edge labels sit between the rows: leave them room (about 8 px a character at 16 px).
  const longest = Math.max(0, ...d.edges.map((e) => (e.label ?? "").length));
  const labelGap = d.direction === "LR" || d.direction === "RL" ? longest * 8 + 80 : 0;
  const lay = layoutDiagram(d, stickies ? { size: () => STICKY, gap: 80, layerGap: Math.max(120, labelGap) } : { layerGap: Math.max(100, labelGap) });
  const pad = 80;
  const head = 60;
  const inGroup = new Map<string, Subgraph>();
  for (const g of d.subgraphs) for (const id of g.nodes) if (!inGroup.has(id)) inGroup.set(id, g);
  const membersOf = (g: Subgraph) => g.nodes.filter((id) => inGroup.get(id) === g);
  // A subgraph's section: its members, 40 px around them and a header for its title.
  const groupBox = (ids: string[]): Box => {
    const ps = ids.map((id) => lay.positions.get(id)!);
    const x0 = Math.min(...ps.map((p) => p.x)) - 40;
    const y0 = Math.min(...ps.map((p) => p.y)) - head;
    return { x: x0, y: y0, w: Math.max(...ps.map((p) => p.x + p.w)) + 40 - x0, h: Math.max(...ps.map((p) => p.y + p.h)) + 40 - y0 };
  };
  // Hitboxes: the layout places nodes without their subgraphs, so a section could cover a node that is not in it,
  // or another section. Each subgraph (with its members) and each lone node is a box; boxes that overlap move
  // across the flow, which keeps every node in its layer.
  const units = [
    ...d.subgraphs.map(membersOf).filter((ids) => ids.length).map((ids) => ({ ids, box: groupBox(ids) })),
    ...d.nodes.filter((n) => !inGroup.has(n.id)).map((n) => ({ ids: [n.id], box: { ...lay.positions.get(n.id)! } })),
  ];
  const before = units.map((u) => ({ x: u.box.x, y: u.box.y }));
  clearOverlaps(units.map((u) => u.box), [], d.direction === "LR" || d.direction === "RL" ? "y" : "x", 20);
  units.forEach((u, i) => {
    const dx = u.box.x - before[i]!.x;
    const dy = u.box.y - before[i]!.y;
    if (dx || dy) for (const id of u.ids) {
      const p = lay.positions.get(id)!;
      lay.positions.set(id, { ...p, x: p.x + dx, y: p.y + dy });
    }
  });
  const width = Math.max(lay.width, ...units.map((u) => u.box.x + u.box.w));
  const height = Math.max(lay.height, ...units.map((u) => u.box.y + u.box.h));
  const nodeSpec = (n: DiagramNode, dx: number, dy: number) => {
    const p = lay.positions.get(n.id)!;
    const base = { name: n.label.split("\n")[0] || n.id, key: `${spec.key ?? "diagram"}:${n.id}`, x: Math.round(p.x + dx), y: Math.round(p.y + dy) };
    if (n.shape === "start" || n.shape === "end") return { ...base, name: n.shape === "start" ? "Start" : "End", type: "shape", shape: "ellipse", text: "", w: Math.round(p.w), h: Math.round(p.h), fill: "#1E1E1E", ...(n.shape === "end" ? { stroke: "#1E1E1E", strokeWidth: 6 } : {}) };
    return stickies
      ? { ...base, type: "sticky", text: n.label, color: spec.color ?? "yellow" }
      : { ...base, type: "shape", shape: n.shape, text: n.label, w: Math.round(p.w), h: Math.round(p.h), ...(spec.color ? { fill: spec.color } : {}) };
  };
  const children: Record<string, any>[] = [];
  // Subgraphs: a section around their nodes, with the nodes inside it.
  for (const g of d.subgraphs) {
    const ids = membersOf(g);
    if (!ids.length) continue;
    const box = groupBox(ids);
    children.push({
      type: "section",
      key: `${spec.key ?? "diagram"}:subgraph:${g.id}`,
      name: g.label,
      x: Math.round(box.x + pad),
      y: Math.round(box.y + pad + head),
      w: Math.round(box.w),
      h: Math.round(box.h),
      children: ids.map((id) => nodeSpec(d.nodes.find((n) => n.id === id)!, -box.x, -box.y)),
    });
  }
  for (const n of d.nodes) if (!inGroup.has(n.id)) children.push(nodeSpec(n, pad, pad + head));
  const seen = new Map<string, number>();
  const horizontal = d.direction === "LR" || d.direction === "RL";
  const sign = d.direction === "BT" || d.direction === "RL" ? -1 : 1;
  const depth = (id: string) => {
    const p = lay.positions.get(id)!;
    return sign * (horizontal ? p.x : p.y);
  };
  // Is there a node between the two ends, along the flow and across it?
  const blocked = (from: string, to: string) => {
    const a = lay.positions.get(from)!;
    const b = lay.positions.get(to)!;
    const lo = Math.min(depth(from), depth(to));
    const hi = Math.max(depth(from), depth(to));
    const c0 = Math.min(horizontal ? a.y : a.x, horizontal ? b.y : b.x);
    const c1 = Math.max(horizontal ? a.y + a.h : a.x + a.w, horizontal ? b.y + b.h : b.x + b.w);
    return d.nodes.some((n) => {
      if (n.id === from || n.id === to) return false;
      const p = lay.positions.get(n.id)!;
      const at = depth(n.id);
      const x0 = horizontal ? p.y : p.x;
      const x1 = x0 + (horizontal ? p.h : p.w);
      return at > lo && at < hi && x1 > c0 && x0 < c1;
    });
  };
  for (const e of d.edges) {
    const pair = `${e.from}->${e.to}`;
    // An edge back up the flow would run straight through the nodes between: send it round one side instead.
    const side = horizontal ? "BOTTOM" : "RIGHT";
    let back: Record<string, string> = e.from !== e.to && depth(e.to) < depth(e.from) ? { fromMagnet: side, toMagnet: side } : {};
    // A forward edge that skips a row with a node in its way goes round on the source's side.
    if (!back.fromMagnet && blocked(e.from, e.to)) {
      const a = lay.positions.get(e.from)!;
      const b = lay.positions.get(e.to)!;
      const s = horizontal ? (a.y + a.h / 2 <= b.y + b.h / 2 ? "TOP" : "BOTTOM") : a.x + a.w / 2 <= b.x + b.w / 2 ? "LEFT" : "RIGHT";
      back = { fromMagnet: s, toMagnet: s };
    }
    const nth = (seen.get(pair) ?? 0) + 1;
    seen.set(pair, nth);
    children.push({
      type: "connector",
      key: `${spec.key ?? "diagram"}:edge:${pair}${nth > 1 ? `#${nth}` : ""}`,
      from: `${spec.key ?? "diagram"}:${e.from}`,
      to: `${spec.key ?? "diagram"}:${e.to}`,
      ...(e.label ? { label: e.label } : {}),
      ...(e.dashed ? { dashed: true } : {}),
      ...(e.thick ? { strokeWidth: 4 } : {}),
      ...(e.arrow ? {} : { endArrow: "none" }),
      ...back,
      line: spec.line ?? "elbowed",
    });
  }
  return {
    type: "section",
    name: spec.name ?? "Diagram",
    ...(spec.x !== undefined ? { x: spec.x } : {}),
    ...(spec.y !== undefined ? { y: spec.y } : {}),
    w: Math.round(width + pad * 2),
    h: Math.round(height + pad * 2 + head),
    children,
  };
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Hitboxes: moves each box of `movable` forward along `axis` until it overlaps, `margin` apart, neither a `fixed`
 * box nor a movable box placed before it (in order along the axis). Boxes only move forward, past one obstacle at a
 * time, so it always ends. Changes the boxes in place; returns how many moved.
 */
export function clearOverlaps(movable: Box[], fixed: Box[], axis: "x" | "y", margin = 20): number {
  const hit = (a: Box, b: Box) => a.x < b.x + b.w + margin && b.x < a.x + a.w + margin && a.y < b.y + b.h + margin && b.y < a.y + a.h + margin;
  const size = axis === "x" ? "w" : "h";
  const placed = [...fixed];
  let moved = 0;
  for (const m of [...movable].sort((a, b) => a[axis] - b[axis])) {
    const start = m[axis];
    for (let o = placed.find((p) => hit(m, p)); o; o = placed.find((p) => hit(m, p))) m[axis] = o[axis] + o[size] + margin;
    if (m[axis] !== start) moved++;
    placed.push(m);
  }
  return moved;
}

// ─── Sequence diagrams ──────────────────────────────────────────────────────

export interface Sequence {
  participants: { id: string; label: string; actor: boolean }[];
  /** Messages and notes, top to bottom. */
  steps: ({ kind: "message"; from: string; to: string; text: string; dashed: boolean; arrow: boolean } | { kind: "note"; over: string[]; text: string })[];
}

export function parseSequence(source: string): Sequence {
  const s: Sequence = { participants: [], steps: [] };
  const who = (id: string, label?: string, actor = false) => {
    let p = s.participants.find((x) => x.id === id);
    if (!p) s.participants.push((p = { id, label: label ?? id, actor }));
    else if (label) p.label = label;
    return id;
  };
  for (const line of lines(source).slice(1)) {
    const p = /^(participant|actor)\s+([\w-]+)(?:\s+as\s+(.+))?$/.exec(line);
    if (p) {
      who(p[2]!, p[3]?.trim(), p[1] === "actor");
      continue;
    }
    // Ids end in a word character, so "A->>B" never reads as "A-" and "->B".
    const m = /^([\w-]*\w)\s*(-->>|->>|-->|->|--x|-x|--\)|-\))\s*[+-]?\s*([\w-]*\w)\s*:\s*(.*)$/.exec(line);
    if (m) {
      s.steps.push({ kind: "message", from: who(m[1]!), to: who(m[3]!), text: m[4]!.trim(), dashed: m[2]!.startsWith("--"), arrow: m[2] !== "->" && m[2] !== "-->" });
      continue;
    }
    const n = /^note\s+(?:left of|right of|over)\s+([\w-]+)(?:\s*,\s*([\w-]+))?\s*:\s*(.+)$/i.exec(line);
    if (n) s.steps.push({ kind: "note", over: [who(n[1]!), ...(n[2] ? [who(n[2])] : [])], text: n[3]!.trim() });
    // loop, alt, opt, par, rect, activate, autonumber… only frame the messages: they are left out.
  }
  return s;
}

function sequenceSpec(source: string, spec: Record<string, any>): Record<string, any> {
  const seq = parseSequence(source);
  if (!seq.participants.length) throw new Error('diagram: no participants found. Example: source:"sequenceDiagram\n Alice->>Bob: Hello\n Bob-->>Alice: Hi"');
  const key = spec.key ?? "diagram";
  const W = 180, H = 64, GAP = 80, ROW = 64, pad = 80, head = 60;
  const colX = (id: string) => pad + seq.participants.findIndex((p) => p.id === id) * (W + GAP);
  const top = pad + head;
  const bottom = top + H + 40 + seq.steps.length * ROW + 40;
  const children: Record<string, any>[] = [];
  for (const p of seq.participants) {
    children.push({ type: "shape", key: `${key}:participant:${p.id}`, name: p.label, shape: p.actor ? "ellipse" : "rounded", text: p.label, x: colX(p.id), y: top, w: W, h: H, ...(spec.color ? { fill: spec.color } : {}) });
    children.push({ type: "vector", key: `${key}:lifeline:${p.id}`, name: `${p.label} lifeline`, d: `M0 0 L0 ${bottom - top - H}`, x: colX(p.id) + W / 2, y: top + H, stroke: "#9CA3AF", strokeWidth: 2, strokeDash: [6, 6] });
  }
  seq.steps.forEach((st, i) => {
    const y = top + H + 40 + i * ROW;
    if (st.kind === "note") {
      const xs = st.over.map(colX);
      children.push({ type: "shape", key: `${key}:note:${i}`, name: "Note", shape: "square", text: st.text, x: Math.min(...xs) + W / 2 + 12, y: y - 20, w: Math.max(...xs) - Math.min(...xs) + W - 24, h: 44, fill: "#FFF3B0" });
      return;
    }
    const a = `${key}:msg:${i}:from`;
    const b = `${key}:msg:${i}:to`;
    const self = st.from === st.to;
    // Messages run between two small dots on the lifelines (FigJam connectors join layers).
    children.push({ type: "shape", key: a, name: "Message start", shape: "ellipse", text: "", x: colX(st.from) + W / 2 - 6, y: y - 6, w: 12, h: 12, fill: "#1E1E1E" });
    children.push({ type: "shape", key: b, name: "Message end", shape: "ellipse", text: "", x: colX(st.to) + W / 2 - 6, y: y - 6 + (self ? 32 : 0), w: 12, h: 12, fill: "#1E1E1E" });
    children.push({ type: "connector", key: `${key}:msg:${i}`, from: a, to: b, label: st.text, line: self ? "curved" : "straight", ...(st.dashed ? { dashed: true } : {}), ...(st.arrow ? {} : { endArrow: "none" }) });
  });
  return {
    type: "section",
    name: spec.name ?? "Sequence",
    ...(spec.x !== undefined ? { x: spec.x } : {}),
    ...(spec.y !== undefined ? { y: spec.y } : {}),
    w: pad * 2 + seq.participants.length * (W + GAP) - GAP,
    h: bottom + pad - 40,
    children,
  };
}

// ─── Gantt charts ───────────────────────────────────────────────────────────

export interface GanttTask {
  id: string;
  name: string;
  section: string;
  /** Days since the epoch (UTC), fractional for hours. */
  start: number;
  end: number;
  tags: string[];
}

const DAY = 86_400_000;
const parseDate = (v: string): number | null => {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/.exec(v.trim());
  return m ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +(m[4] ?? 0), +(m[5] ?? 0)) / DAY : null;
};
const parseDuration = (v: string): number | null => {
  const m = /^([\d.]+)\s*(d|w|h|m)$/i.exec(v.trim());
  if (!m) return null;
  const n = parseFloat(m[1]!);
  return m[2]!.toLowerCase() === "w" ? n * 7 : m[2]!.toLowerCase() === "h" ? n / 24 : m[2] === "m" ? n / 1440 : n;
};

export function parseGantt(source: string): { title?: string; tasks: GanttTask[]; warnings: string[] } {
  const tasks: GanttTask[] = [];
  const warnings: string[] = [];
  let section = "";
  let title: string | undefined;
  for (const line of lines(source).slice(1)) {
    if (/^(dateFormat|axisFormat|tickInterval|excludes|includes|todayMarker|weekday)\b/i.test(line)) {
      if (/^dateFormat\s+(?!YYYY-MM-DD)/i.test(line)) warnings.push(`${line}: only YYYY-MM-DD dates are read`);
      continue;
    }
    if (/^title\s+/i.test(line)) {
      title = line.replace(/^title\s+/i, "");
      continue;
    }
    if (/^section\s+/i.test(line)) {
      section = line.replace(/^section\s+/i, "");
      continue;
    }
    const t = /^(.+?)\s*:\s*(.+)$/.exec(line);
    if (!t) continue;
    const parts = t[2]!.split(",").map((x) => x.trim()).filter(Boolean);
    const tags: string[] = [];
    while (parts.length && /^(done|active|crit|milestone)$/.test(parts[0]!)) tags.push(parts.shift()!);
    let id = `task${tasks.length + 1}`;
    if (parts.length === 3) id = parts.shift()!;
    else if (parts.length === 2 && parseDate(parts[0]!) === null && !/^after\s/.test(parts[0]!)) id = parts.shift()!;
    const prev = tasks[tasks.length - 1];
    let start = prev ? prev.end : null;
    if (parts.length === 2) {
      const s = parts.shift()!;
      const after = /^after\s+(.+)$/.exec(s);
      start = after ? Math.max(...after[1]!.split(/\s+/).map((ref) => tasks.find((x) => x.id === ref)?.end ?? NaN)) : parseDate(s);
    }
    const last = parts[0] ?? "1d";
    const end = parseDate(last) ?? (start !== null && start !== undefined && !Number.isNaN(start) ? start + (parseDuration(last) ?? NaN) : NaN);
    if (start === null || start === undefined || Number.isNaN(start) || Number.isNaN(end)) {
      warnings.push(`${t[1]}: cannot read "${t[2]}" (use start date or after id, then a date or a duration like 5d)`);
      continue;
    }
    tasks.push({ id, name: t[1]!.trim(), section, start, end: Math.max(end, start), tags });
  }
  return { title, tasks, warnings };
}

function ganttSpec(source: string, spec: Record<string, any>): Record<string, any> {
  const g = parseGantt(source);
  if (!g.tasks.length) throw new Error(`diagram: no tasks found${g.warnings.length ? ` (${g.warnings[0]})` : ""}. Example: source:"gantt\n dateFormat YYYY-MM-DD\n section Build\n Design :a1, 2026-01-05, 10d\n Code :after a1, 3w"`);
  const key = spec.key ?? "diagram";
  const first = Math.floor(Math.min(...g.tasks.map((t) => t.start)));
  const last = Math.ceil(Math.max(...g.tasks.map((t) => t.end)));
  const days = Math.max(1, last - first);
  const dayW = Math.max(6, Math.min(40, Math.round(1200 / days)));
  const pad = 80, head = 60, labelW = 200, ROW = 48, axis = 40;
  const x0 = pad + labelW;
  const top = pad + head + axis;
  const children: Record<string, any>[] = [];
  const iso = (d: number) => new Date(d * DAY).toISOString().slice(0, 10);
  // Axis: one date per week (per day for short charts).
  const step = days <= 21 ? 1 : 7;
  for (let d = first; d <= last; d += step) children.push({ type: "text", key: `${key}:axis:${iso(d)}`, name: iso(d), text: iso(d).slice(5), size: 12, color: "#6B7280", x: x0 + (d - first) * dayW, y: pad + head });
  let row = 0;
  let section: string | null = null;
  for (const t of g.tasks) {
    if (t.section !== section) {
      section = t.section;
      if (section) children.push({ type: "text", key: `${key}:section:${section}`, name: section, text: section, weight: 700, size: 14, x: pad, y: top + row * ROW + 10 });
    }
    const y = top + row * ROW;
    const color = t.tags.includes("crit") ? "#F87171" : t.tags.includes("done") ? "#D1D5DB" : t.tags.includes("active") ? "#60A5FA" : spec.color ?? "#A5B4FC";
    if (t.tags.includes("milestone")) {
      children.push({ type: "shape", key: `${key}:task:${t.id}`, name: t.name, shape: "diamond", text: "", x: x0 + (t.start - first) * dayW - 12, y: y + 4, w: 28, h: 28, fill: color });
      children.push({ type: "text", key: `${key}:label:${t.id}`, name: `${t.name} label`, text: t.name, size: 12, x: x0 + (t.start - first) * dayW + 22, y: y + 10 });
    } else {
      children.push({ type: "shape", key: `${key}:task:${t.id}`, name: t.name, shape: "rounded", text: t.name, size: 12, x: Math.round(x0 + (t.start - first) * dayW), y, w: Math.max(24, Math.round((t.end - t.start) * dayW)), h: 36, fill: color });
    }
    row++;
  }
  return {
    type: "section",
    name: spec.name ?? g.title ?? "Gantt",
    ...(spec.x !== undefined ? { x: spec.x } : {}),
    ...(spec.y !== undefined ? { y: spec.y } : {}),
    w: x0 + days * dayW + pad,
    h: top + row * ROW + pad,
    children,
  };
}
