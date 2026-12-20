import { expect, test } from "bun:test";
import { diffLayer, diffTrees, type RestNode } from "../src/rest";

const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
const card = (o: Partial<RestNode> = {}, title: Partial<RestNode> = {}): RestNode => ({
  id: "1:1",
  name: "Card",
  type: "FRAME",
  absoluteBoundingBox: box(0, 0, 320, 200),
  cornerRadius: 12,
  itemSpacing: 8,
  paddingTop: 16,
  paddingRight: 16,
  paddingBottom: 16,
  paddingLeft: 16,
  fills: [{ type: "SOLID", color: { r: 1, g: 1, b: 1, a: 1 } }],
  ...o,
  children: [{ id: "1:2", name: "Title", type: "TEXT", characters: "Pro", absoluteBoundingBox: box(16, 16, 100, 24), style: { fontFamily: "Inter", fontWeight: 700, fontSize: 20 }, ...title }],
});

test("diffLayer compares the saved layer itself and the new properties", () => {
  const d = diffLayer(card(), card({ name: "Plan card", cornerRadius: 16, itemSpacing: 12, paddingLeft: 24, opacity: 0.5, strokes: [{ type: "SOLID", color: { r: 0, g: 0, b: 0, a: 1 } }], strokeWeight: 1 }, { style: { fontFamily: "Inter", fontWeight: 600, fontSize: 18 } }));
  expect(d.renamed).toBe("Card → Plan card");
  expect(d.changed).toEqual([
    { path: "Card", type: "FRAME", id: "1:1", changes: ["stroke none → #000000 1", "radius 12 → 16", "opacity 1 → 0.5", "gap 8 → 12", "padding 16 16 16 16 → 16 16 16 24"] },
    { path: "Card/Title", type: "TEXT", id: "1:2", changes: ["font Inter 700 20px → Inter 600 18px"] },
  ]);
  expect(diffLayer(card(), card()).summary.changed).toBe(0);
});

test("a REST node without cornerRadius has a zero radius; unknown properties are not reported", () => {
  const before = { id: "0", name: "root", type: "FRAME", children: [card({ cornerRadius: undefined, itemSpacing: undefined })] } as RestNode;
  const after = { id: "0", name: "root", type: "FRAME", children: [card({ cornerRadius: 8 })] } as RestNode;
  expect(diffTrees(before, after).changed[0]!.changes).toEqual(["radius 0 → 8"]);
});

test("a text layer renamed with its text, and a moved-in-place rename, are changes, not remove + add", () => {
  const before = card({}, {});
  const after = card({}, { name: "Pro plan", characters: "Pro plan" });
  after.children!.push({ id: "1:9", name: "Dot", type: "ELLIPSE", absoluteBoundingBox: box(200, 16, 8, 8) });
  before.children!.push({ id: "1:8", name: "Badge", type: "ELLIPSE", absoluteBoundingBox: box(200, 16, 8, 8) });
  const d = diffLayer(before, after);
  expect(d.summary).toMatchObject({ added: 0, removed: 0, changed: 2 });
  expect(d.changed.map((c) => c.changes)).toEqual([['renamed "Title" → "Pro plan"', 'text "Pro" → "Pro plan"'], ['renamed "Badge" → "Dot"']]);
});
