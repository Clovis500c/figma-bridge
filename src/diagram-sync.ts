// FigJam diagrams after the first build: update a generated diagram in place (only the layers it made, found by
// their keys; whatever the team added has no key and is left alone), and read any board back as Mermaid.

import { type Box, clearOverlaps } from "./diagram";

export interface BoardNode {
  id: string;
  key?: string;
  type: string;
  name: string;
  text: string;
  shape?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  /** Section the layer sits in, inside the diagram. */
  section?: string;
}

export interface BoardConnector {
  id: string;
  key?: string;
  from: string | null;
  to: string | null;
  label: string;
  dashed: boolean;
  arrow: boolean;
  startArrow?: boolean;
}

export interface Board {
  id: string;
  name: string;
  type: string;
  w?: number;
  h?: number;
  /** What build stored on a diagram's section: its kind, key prefix and Mermaid source. */
  meta?: { kind: string; key: string; source: string } | null;
  nodes: BoardNode[];
  connectors: BoardConnector[];
}

type Spec = Record<string, any>;

export interface DiagramUpdate {
  updates: { id: string; text?: string; shape?: string; name?: string }[];
  remove: string[];
  /** Build calls: new layers, by the section they go into (the diagram, or one of its subgraph sections). */
  create: { parentId: string; specs: Spec[] }[];
  /** Connectors to add once every layer exists; from/to are keys (resolved to ids after the creations). */
  connectors: Spec[];
  kept: number;
  teamLayers: number;
  /** Right and bottom edge of what is created at the diagram's top level, after hitboxes moved it. */
  extent: { w: number; h: number };
}

/** Figma shape types for the build shape names a diagram uses. */
const SHAPE_TYPES: Record<string, string> = {
  square: "SQUARE",
  rounded: "ROUNDED_RECTANGLE",
  ellipse: "ELLIPSE",
  diamond: "DIAMOND",
  database: "ENG_DATABASE",
  process: "PREDEFINED_PROCESS",
  hexagon: "HEXAGON",
  parallelogram: "PARALLELOGRAM_RIGHT",
  parallelogramleft: "PARALLELOGRAM_LEFT",
  trapezoid: "TRAPEZOID",
  chevron: "CHEVRON",
};

/**
 * The changes that turn the board into the new diagram spec. relayout (sequence and gantt) replaces every generated
 * layer, since their places follow from their order; otherwise layers the team may have moved keep their place.
 */
export function planDiagramUpdate(section: Spec, board: Board, opts: { relayout?: boolean; axis?: "x" | "y" } = {}): DiagramUpdate {
  const mine = new Map<string, BoardNode | BoardConnector>();
  for (const n of board.nodes) if (n.key) mine.set(n.key, n);
  for (const c of board.connectors) if (c.key) mine.set(c.key, c);
  const out: DiagramUpdate = { updates: [], remove: [], create: [], connectors: [], kept: 0, teamLayers: board.nodes.filter((n) => !n.key).length + board.connectors.filter((c) => !c.key).length, extent: { w: 0, h: 0 } };
  const wanted = new Set<string>();
  const createIn = (parentId: string, spec: Spec) => {
    let group = out.create.find((g) => g.parentId === parentId);
    if (!group) out.create.push((group = { parentId, specs: [] }));
    group.specs.push(spec);
  };
  const visit = (children: Spec[], parentId: string) => {
    for (const s of children) {
      const key = s.key as string | undefined;
      if (key) wanted.add(key);
      if (s.type === "connector") {
        if (!opts.relayout && key && mine.has(key)) {
          const c = mine.get(key) as BoardConnector;
          out.kept++;
          if ((c.label ?? "") !== (s.label ?? "")) out.updates.push({ id: c.id, text: s.label ?? "" });
        } else out.connectors.push(s);
        continue;
      }
      const have = key && !opts.relayout ? (mine.get(key) as BoardNode | undefined) : undefined;
      if (!have) {
        createIn(parentId, s);
        // A new subgraph comes with its members.
        if (s.type === "section") for (const c of s.children ?? []) if (c.key) wanted.add(c.key);
        continue;
      }
      out.kept++;
      const u: DiagramUpdate["updates"][number] = { id: have.id };
      if (s.type === "section") {
        if (have.name !== s.name) u.name = s.name;
      } else {
        if (s.text !== undefined && have.text !== String(s.text)) u.text = String(s.text);
        if (s.shape && have.shape && SHAPE_TYPES[s.shape] && SHAPE_TYPES[s.shape] !== have.shape) u.shape = s.shape;
        if (s.name && have.name !== s.name && have.name === have.text) u.name = s.name;
      }
      if (Object.keys(u).length > 1) out.updates.push(u);
      if (s.type === "section") visit(s.children ?? [], have.id);
    }
  };
  visit(section.children ?? [], board.id);
  // relayout: every generated layer is made again at its new place; the team's own layers stay.
  for (const [key, item] of mine) if (opts.relayout || !wanted.has(key)) out.remove.push(item.id);
  // Hitboxes: a new layer must not land on what stays (the team's stickies, nodes the team moved), so it moves
  // across the flow until it is clear. Board positions are relative to the diagram; a subgraph's children to it.
  if (opts.axis) {
    const staying = board.nodes.filter((n) => !out.remove.includes(n.id));
    for (const g of out.create) {
      const inside = g.parentId === board.id ? undefined : board.nodes.find((n) => n.id === g.parentId);
      const fixed: Box[] = staying.filter((n) => (inside ? n.section === inside.id : !n.section)).map((n) => ({ x: n.x - (inside?.x ?? 0), y: n.y - (inside?.y ?? 0), w: n.w, h: n.h }));
      const boxes = g.specs.map((s) => ({ x: s.x ?? 0, y: s.y ?? 0, w: s.w ?? 240, h: s.h ?? 240 }));
      clearOverlaps(boxes, fixed, opts.axis);
      g.specs.forEach((s, i) => {
        s.x = Math.round(boxes[i]!.x);
        s.y = Math.round(boxes[i]!.y);
        if (!inside) out.extent = { w: Math.max(out.extent.w, s.x + boxes[i]!.w), h: Math.max(out.extent.h, s.y + boxes[i]!.h) };
      });
    }
  }
  return out;
}

// ─── Board → Mermaid ────────────────────────────────────────────────────────

/** The board as Mermaid: a sequence diagram stays one, a gantt chart gives its source, anything else a flowchart. */
export function boardMermaid(board: Board): { source: string; kind: string; note?: string } {
  if (board.meta?.kind === "sequence") return { kind: "sequence", source: boardToSequence(board, board.meta.key) };
  if (board.meta?.kind === "gantt") return { kind: "gantt", source: board.meta.source, note: "gantt charts read back as the source they were built from: bars moved by hand are not read" };
  return { kind: "flowchart", source: boardToMermaid(board) };
}

/** A generated sequence diagram, with the team's renames and reworded messages. */
export function boardToSequence(board: Board, key: string): string {
  const at = new Map(board.nodes.map((n) => [n.id, n]));
  const participants = board.nodes
    .filter((n) => n.key?.startsWith(`${key}:participant:`))
    .sort((a, b) => a.x - b.x)
    .map((n) => ({ id: n.key!.slice(`${key}:participant:`.length), label: n.text.trim() || n.name, mid: n.x + n.w / 2 }));
  if (!participants.length) return boardToMermaid(board);
  const nearest = (x: number) => participants.reduce((a, b) => (Math.abs(b.mid - x) < Math.abs(a.mid - x) ? b : a)).id;
  const steps: { y: number; line: string }[] = [];
  for (const c of board.connectors) {
    const a = c.from ? at.get(c.from) : undefined;
    const b = c.to ? at.get(c.to) : undefined;
    if (!a || !b) continue;
    const op = c.dashed ? (c.arrow ? "-->>" : "-->") : c.arrow ? "->>" : "->";
    steps.push({ y: a.y, line: `  ${nearest(a.x + a.w / 2)}${op}${nearest(b.x + b.w / 2)}: ${c.label.replace(/\n/g, " ").trim()}` });
  }
  for (const n of board.nodes.filter((x) => x.key?.startsWith(`${key}:note:`))) {
    const over = participants.filter((p) => p.mid >= n.x - 40 && p.mid <= n.x + n.w + 40).map((p) => p.id);
    steps.push({ y: n.y + 20, line: `  Note over ${(over.length ? over.slice(0, 2) : [nearest(n.x)]).join(",")}: ${n.text.replace(/\n/g, " ").trim()}` });
  }
  const head = participants.map((p) => `  participant ${p.id}${p.label !== p.id ? ` as ${p.label.replace(/\n/g, " ")}` : ""}`);
  return ["sequenceDiagram", ...head, ...steps.sort((a, b) => a.y - b.y).map((s) => s.line)].join("\n");
}

const BRACKETS: Record<string, [string, string]> = {
  SQUARE: ["[", "]"],
  ROUNDED_RECTANGLE: ["(", ")"],
  ELLIPSE: ["((", "))"],
  DIAMOND: ["{", "}"],
  ENG_DATABASE: ["[(", ")]"],
  PREDEFINED_PROCESS: ["[[", "]]"],
  HEXAGON: ["{{", "}}"],
  PARALLELOGRAM_RIGHT: ["[/", "/]"],
  PARALLELOGRAM_LEFT: ["[\\", "\\]"],
  TRAPEZOID: ["[/", "\\]"],
  CHEVRON: [">", "]"],
};

const quote = (s: string) => (/^[\w .,!?'-]*$/.test(s) && s.trim() ? s : `"${s.replace(/"/g, "#quot;").replace(/\n/g, "<br>")}"`);

/** Shapes, stickies and text joined by connectors → a Mermaid flowchart (sections become subgraphs). */
export function boardToMermaid(board: Board): string {
  const boxes = board.nodes.filter((n) => n.type === "SHAPE_WITH_TEXT" || n.type === "STICKY" || (n.type === "TEXT" && board.connectors.some((c) => c.from === n.id || c.to === n.id)));
  const sections = board.nodes.filter((n) => n.type === "SECTION");
  const ids = new Map<string, string>();
  const used = new Set<string>();
  for (const n of [...boxes, ...sections]) {
    // Generated layers keep their Mermaid id ("diagram:Checkout" → Checkout); others get one from their text.
    const fromKey = n.key?.split(":").pop();
    let base = (fromKey && /^[\w-]+$/.test(fromKey) ? fromKey : (n.text || n.name).replace(/[^A-Za-z0-9]+(.)?/g, (_, c: string | undefined) => (c ? c.toUpperCase() : "")).slice(0, 24)) || "n";
    if (/^\d/.test(base)) base = `n${base}`;
    let id = base;
    for (let i = 2; used.has(id); i++) id = `${base}${i}`;
    used.add(id);
    ids.set(n.id, id);
  }
  // Mostly horizontal connectors: left to right.
  let horizontal = 0;
  const at = new Map(board.nodes.map((n) => [n.id, n]));
  for (const c of board.connectors) {
    const a = c.from ? at.get(c.from) : undefined;
    const b = c.to ? at.get(c.to) : undefined;
    if (a && b) horizontal += Math.abs(b.x - a.x) > Math.abs(b.y - a.y) ? 1 : -1;
  }
  const lines = [`flowchart ${horizontal > 0 ? "LR" : "TB"}`];
  const node = (n: BoardNode) => {
    const text = n.text.trim();
    const [open, close] = n.type === "SHAPE_WITH_TEXT" ? BRACKETS[n.shape ?? ""] ?? ["(", ")"] : ["[", "]"];
    return text ? `${ids.get(n.id)}${open}${quote(text)}${close}` : `${ids.get(n.id)}${open}" "${close}`;
  };
  const top = (n: BoardNode) => !n.section || !sections.some((s) => s.id === n.section);
  const byPos = (a: BoardNode, b: BoardNode) => a.y - b.y || a.x - b.x;
  for (const s of sections.filter(top).sort(byPos)) {
    lines.push(`  subgraph ${ids.get(s.id)} [${quote(s.name)}]`);
    for (const n of boxes.filter((b) => b.section === s.id).sort(byPos)) lines.push(`    ${node(n)}`);
    lines.push("  end");
  }
  for (const n of boxes.filter((b) => !b.section || !sections.some((s) => s.id === b.section)).sort(byPos)) lines.push(`  ${node(n)}`);
  for (const c of board.connectors) {
    const a = c.from ? ids.get(c.from) : undefined;
    const b = c.to ? ids.get(c.to) : undefined;
    if (!a || !b) continue;
    const op = c.dashed ? (c.arrow ? "-.->" : "-.-") : c.arrow ? "-->" : "---";
    const label = c.label.trim() ? `|${c.label.trim().replace(/\|/g, "/").replace(/\n/g, " ")}|` : "";
    lines.push(`  ${c.startArrow && c.arrow ? `${b} ${op}${label} ${a}` : `${a} ${op}${label} ${b}`}`);
  }
  return lines.join("\n");
}
