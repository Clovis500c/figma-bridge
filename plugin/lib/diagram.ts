// FigJam diagrams, plugin side: reads a board (shapes, stickies, text, sections, connectors) so the server can
// update a generated diagram in place or turn the board back into Mermaid, and applies text and shape updates.
// Syntax stays ES2017 (no ?. ?? object spread or optional catch binding): the sandbox parser is conservative.
import { SHAPES, setSublayerText } from "./figjam";
import { breathe, codeError, getNode } from "./util";

const MAX_ITEMS = 3000;

function textOf(n: any): string {
  if (n.type === "TEXT") return n.characters;
  if (n.text && typeof n.text.characters === "string") return n.text.characters;
  return "";
}

function origin(n: any): number[] {
  const t = n.absoluteTransform;
  return t ? [t[0][2], t[1][2]] : [n.x || 0, n.y || 0];
}

/** {nodeId}: the diagram's layers (positions relative to it) and its connectors, with the keys build gave them. */
export async function diagramRead(p: any) {
  const root: any = p.nodeId ? await getNode(p.nodeId) : figma.currentPage.selection[0];
  if (!root) throw codeError("Select a section or pass nodeId", "BAD_ARGS");
  if (!("children" in root)) throw codeError(root.name + " has no layers to read", "BAD_ARGS");
  const o = origin(root);
  const nodes: any[] = [];
  const connectors: any[] = [];
  const walk = async function (parent: any, sectionId: string | null) {
    for (let i = 0; i < parent.children.length; i++) {
      if (nodes.length + connectors.length >= MAX_ITEMS) return;
      const n = parent.children[i];
      if ((nodes.length + connectors.length) % 200 === 0) await breathe();
      const key = n.getPluginData("fb-key") || undefined;
      if (n.type === "CONNECTOR") {
        const a: any = n.connectorStart;
        const b: any = n.connectorEnd;
        connectors.push({
          id: n.id,
          key: key,
          from: a && a.endpointNodeId ? a.endpointNodeId : null,
          to: b && b.endpointNodeId ? b.endpointNodeId : null,
          label: textOf(n),
          dashed: !!(n.dashPattern && n.dashPattern.length),
          arrow: n.connectorEndStrokeCap !== "NONE",
          startArrow: n.connectorStartStrokeCap !== "NONE",
        });
        continue;
      }
      const at = origin(n);
      const item: any = { id: n.id, key: key, type: n.type, name: n.name, text: textOf(n), x: Math.round(at[0] - o[0]), y: Math.round(at[1] - o[1]), w: Math.round(n.width), h: Math.round(n.height) };
      if (n.type === "SHAPE_WITH_TEXT") item.shape = n.shapeType;
      if (sectionId) item.section = sectionId;
      nodes.push(item);
      if (n.type === "SECTION" || n.type === "GROUP" || n.type === "FRAME") await walk(n, n.type === "SECTION" ? n.id : sectionId);
    }
  };
  await walk(root, null);
  let meta: any = null;
  try {
    meta = JSON.parse(root.getPluginData("fb-diagram") || "null");
  } catch (e) {
    meta = null;
  }
  return { id: root.id, name: root.name, type: root.type, w: Math.round(root.width), h: Math.round(root.height), meta: meta, nodes: nodes, connectors: connectors, truncated: nodes.length + connectors.length >= MAX_ITEMS };
}

/** {updates:[{id, text?, shape?, name?}], remove:[ids], grow?:{id, w, h}, meta?:{id, value}}: changes generated layers in place. */
export async function diagramApply(p: any) {
  const updates: any[] = p.updates || [];
  const removeIds: string[] = p.remove || [];
  let updated = 0;
  let removed = 0;
  for (let i = 0; i < updates.length; i++) {
    const u = updates[i];
    const n: any = await figma.getNodeByIdAsync(u.id);
    if (!n) continue;
    if (u.shape !== undefined && n.type === "SHAPE_WITH_TEXT") {
      const shape = SHAPES[String(u.shape).toLowerCase().replace(/[^a-z]/g, "")];
      if (shape) n.shapeType = shape;
    }
    if (u.text !== undefined) {
      if (n.type === "TEXT") {
        await figma.loadFontAsync(n.fontName);
        n.characters = String(u.text);
      } else if (n.text) await setSublayerText(n.text, u.text);
    }
    if (u.name !== undefined) n.name = String(u.name);
    updated++;
  }
  for (let i = 0; i < removeIds.length; i++) {
    const n = await figma.getNodeByIdAsync(removeIds[i]);
    if (n && !n.removed) {
      n.remove();
      removed++;
    }
  }
  const g = p.grow;
  if (g) {
    // Sections only grow: the team may have made room for their own notes.
    const n: any = await figma.getNodeByIdAsync(g.id);
    if (n && "resizeWithoutConstraints" in n && (g.w > n.width || g.h > n.height)) n.resizeWithoutConstraints(Math.max(n.width, g.w), Math.max(n.height, g.h));
  }
  if (p.meta) {
    const m: any = await figma.getNodeByIdAsync(p.meta.id);
    if (m) m.setPluginData("fb-diagram", JSON.stringify(p.meta.value));
  }
  return { updated: updated, removed: removed };
}
