import { describe, expect, test } from "bun:test";
import { clearOverlaps, diagramKind, diagramSpec, parseDiagram, parseEr, parseGantt, parseSequence, parseState } from "../src/diagram";
import { type Board, type BoardNode, boardMermaid, boardToMermaid, planDiagramUpdate } from "../src/diagram-sync";

describe("Mermaid diagram types", () => {
  test("the header picks the kind", () => {
    expect(diagramKind("stateDiagram-v2\n [*] --> A")).toBe("state");
    expect(diagramKind("%% note\nerDiagram\n A ||--o{ B : has")).toBe("er");
    expect(diagramKind("sequenceDiagram")).toBe("sequence");
    expect(diagramKind("gantt")).toBe("gantt");
    expect(diagramKind("graph LR")).toBe("flowchart");
  });

  test("state diagrams: start and end points, labels, composite states", () => {
    const d = parseState(`stateDiagram-v2
      [*] --> Idle
      Idle --> Loading : fetch
      state "Loading data" as Loading
      state Checkout {
        [*] --> Cart
        Cart --> Paid
      }
      Loading --> [*]
      Idle : waiting for input`);
    expect(d.nodes.find((n) => n.id === "__start")!.shape).toBe("start");
    expect(d.nodes.find((n) => n.id === "__end")!.shape).toBe("end");
    expect(d.nodes.find((n) => n.id === "Loading")!.label).toBe("Loading data");
    expect(d.nodes.find((n) => n.id === "Idle")!.label).toBe("waiting for input");
    expect(d.edges.find((e) => e.from === "Idle")!.label).toBe("fetch");
    // The composite's own [*] is a different start point, inside its section.
    expect(d.subgraphs[0]!.nodes.sort()).toEqual(["Cart", "Paid", "__start_Checkout"]);
  });

  test("ER diagrams: attributes in the entity, cardinality on the relationship", () => {
    const d = parseEr(`erDiagram
      CUSTOMER ||--o{ ORDER : places
      ORDER {
        string id PK
        string customerId FK
      }
      ORDER }|..|{ LINE : "contains"`);
    expect(d.nodes.map((n) => n.id)).toEqual(["CUSTOMER", "ORDER", "LINE"]);
    expect(d.nodes[1]!.label).toBe("ORDER\nid: string PK\ncustomerId: string FK");
    expect(d.edges[0]).toMatchObject({ from: "CUSTOMER", to: "ORDER", label: "places (1 → 0..*)", dashed: false, arrow: false });
    expect(d.edges[1]).toMatchObject({ label: "contains (1..* → 1..*)", dashed: true });
  });

  test("sequence diagrams: participants in order, messages and notes", () => {
    const s = parseSequence(`sequenceDiagram
      actor U as User
      participant API
      U->>API: POST /login
      loop retry
      API-->>U: 200 token
      end
      Note over U,API: session open`);
    expect(s.participants).toEqual([{ id: "U", label: "User", actor: true }, { id: "API", label: "API", actor: false }]);
    expect(s.steps).toEqual([
      { kind: "message", from: "U", to: "API", text: "POST /login", dashed: false, arrow: true },
      { kind: "message", from: "API", to: "U", text: "200 token", dashed: true, arrow: true },
      { kind: "note", over: ["U", "API"], text: "session open" },
    ]);
    const spec = diagramSpec({ type: "diagram", source: "sequenceDiagram\n A->>B: hi\n B-->>A: yo" });
    expect(spec.children.filter((c: any) => c.type === "connector").map((c: any) => c.label)).toEqual(["hi", "yo"]);
    expect(spec.children.some((c: any) => c.type === "vector" && c.key === "diagram:lifeline:A")).toBe(true);
  });

  test("gantt charts: dates, durations, after and tags", () => {
    const g = parseGantt(`gantt
      title Launch
      dateFormat YYYY-MM-DD
      section Build
      Design :done, a1, 2026-01-05, 10d
      Code :active, a2, after a1, 2w
      section Ship
      Release :milestone, m1, 2026-02-01, 0d
      Retro : 1d`);
    expect(g.title).toBe("Launch");
    expect(g.tasks.map((t) => [t.id, t.section, t.end - t.start, t.tags])).toEqual([
      ["a1", "Build", 10, ["done"]],
      ["a2", "Build", 14, ["active"]],
      ["m1", "Ship", 0, ["milestone"]],
      ["task4", "Ship", 1, []],
    ]);
    expect(g.tasks[1]!.start).toBe(g.tasks[0]!.end);
    const spec = diagramSpec({ type: "diagram", source: "gantt\n dateFormat YYYY-MM-DD\n A :a, 2026-01-05, 3d\n B :after a, 2d" });
    const bars = spec.children.filter((c: any) => c.key?.startsWith("diagram:task:"));
    expect(bars[1].x).toBe(bars[0].x + bars[0].w);
    expect(spec.diagram.kind).toBe("gantt");
  });

  test("a bad gantt line is a warning, not a crash", () => {
    expect(parseGantt("gantt\n Odd : sometime").warnings[0]).toContain("Odd");
    expect(() => diagramSpec({ source: "gantt\n Odd : sometime" })).toThrow(/no tasks/);
  });

  test("hitboxes: boxes move along one axis until clear, the rest stays", () => {
    const fixed = [{ x: 0, y: 0, w: 100, h: 100 }];
    const boxes = [{ x: 50, y: 50, w: 50, h: 50 }, { x: 50, y: 130, w: 50, h: 50 }, { x: 400, y: 0, w: 50, h: 50 }];
    expect(clearOverlaps(boxes, fixed, "y", 20)).toBe(2);
    expect(boxes.map((b) => b.y)).toEqual([120, 190, 0]);
  });

  test("a subgraph's section never covers a node outside it", () => {
    const spec = diagramSpec({ source: "flowchart LR\n A --> B\n B -->|yes| C\n B -->|no| D\n subgraph G\n C --> E\n end" });
    const g = spec.children.find((c: any) => c.type === "section");
    const lone = spec.children.filter((c: any) => c.type === "shape");
    for (const n of lone) {
      const apart = n.x + n.w <= g.x || g.x + g.w <= n.x || n.y + n.h <= g.y || g.y + g.h <= n.y;
      expect(apart).toBe(true);
    }
    expect(spec.h).toBeGreaterThanOrEqual(Math.max(...lone.map((n: any) => n.y + n.h)));
  });

  test("an edge back up the flow goes round the side", () => {
    const edges = (src: string) => diagramSpec({ source: src }).children.filter((c: any) => c.type === "connector");
    const [down, up] = edges("flowchart TB\n A --> B\n B --> A");
    expect(down.fromMagnet).toBeUndefined();
    expect([up.fromMagnet, up.toMagnet]).toEqual(["RIGHT", "RIGHT"]);
    expect(edges("flowchart LR\n A --> B\n B --> A")[1].toMagnet).toBe("BOTTOM");
    // Left to right, a long label pushes the next row away so it fits between them.
    const xs = (src: string) => diagramSpec({ source: src }).children.filter((c: any) => c.type === "shape").map((c: any) => c.x);
    const [a, b] = xs("flowchart LR\n A -->|a much longer label here| B");
    const [c, e] = xs("flowchart LR\n A --> B");
    expect(b - a).toBeGreaterThan(e - c + 100);
    // A --> C skips B, which sits in its way.
    const skip = edges("flowchart TB\n A --> B\n B --> C\n A --> C")[2];
    expect(["LEFT", "RIGHT"]).toContain(skip.fromMagnet);
    expect(edges("flowchart TB\n A --> B\n B --> C\n A --> C")[0].fromMagnet).toBeUndefined();
  });

  test("flowcharts keep working and every layer has a key", () => {
    const spec = diagramSpec({ source: "flowchart LR\n A[Start] --> B{OK?}\n B -->|yes| C\n B --> C" });
    const keys = spec.children.map((c: any) => c.key);
    expect(keys).toContain("diagram:edge:B->C");
    expect(keys).toContain("diagram:edge:B->C#2");
    expect(new Set(keys).size).toBe(keys.length);
    expect(parseDiagram("graph TD\n X --> Y").edges).toHaveLength(1);
  });
});

/** The board build makes from a spec, as diagram_read returns it. */
function boardOf(spec: Record<string, any>): Board {
  const nodes: BoardNode[] = [];
  const connectors: Board["connectors"] = [];
  let id = 0;
  const byKey = new Map<string, string>();
  const walk = (children: any[], section?: string) => {
    for (const c of children) {
      if (c.type === "connector") continue;
      const n: BoardNode = { id: `n${++id}`, key: c.key, type: c.type === "section" ? "SECTION" : "SHAPE_WITH_TEXT", name: c.name, text: c.text ?? "", shape: c.shape === "diamond" ? "DIAMOND" : c.shape === "rounded" ? "ROUNDED_RECTANGLE" : "SQUARE", x: c.x, y: c.y, w: c.w ?? 100, h: c.h ?? 60, section };
      nodes.push(n);
      byKey.set(c.key, n.id);
      if (c.children) walk(c.children, n.id);
    }
  };
  walk(spec.children);
  for (const c of spec.children.filter((x: any) => x.type === "connector")) {
    connectors.push({ id: `c${++id}`, key: c.key, from: byKey.get(c.from)!, to: byKey.get(c.to)!, label: c.label ?? "", dashed: !!c.dashed, arrow: c.endArrow !== "none" });
  }
  return { id: "root", name: spec.name, type: "SECTION", nodes, connectors, meta: spec.diagram };
}

describe("diagram updates in place", () => {
  const v1 = "flowchart LR\n A[Start] --> B{OK?}\n B -->|yes| C[Done]";

  test("only what changed is touched, and the team's layers stay", () => {
    const board = boardOf(diagramSpec({ source: v1 }));
    board.nodes.push({ id: "team1", type: "STICKY", name: "Idea", text: "ask legal", x: 900, y: 40, w: 240, h: 240 });
    board.connectors.push({ id: "team2", from: "team1", to: board.nodes[0]!.id, label: "", dashed: false, arrow: true });
    const next = diagramSpec({ source: "flowchart LR\n A[Begin] --> B{OK?}\n B -->|yes| D[Ship]" });
    const plan = planDiagramUpdate(next, board);
    expect(plan.updates).toEqual([{ id: board.nodes[0]!.id, text: "Begin", name: "Begin" }]);
    const removedKeys = plan.remove.map((id) => [...board.nodes, ...board.connectors].find((n) => n.id === id)!.key);
    expect(removedKeys.sort()).toEqual(["diagram:C", "diagram:edge:B->C"]);
    expect(plan.create.flatMap((g) => g.specs.map((s) => s.key))).toEqual(["diagram:D"]);
    expect(plan.connectors.map((c) => [c.from, c.to])).toEqual([["diagram:B", "diagram:D"]]);
    expect(plan.teamLayers).toBe(2);
    expect(plan.remove).not.toContain("team1");
  });

  test("a renamed layer keeps the name the team gave it", () => {
    const board = boardOf(diagramSpec({ source: v1 }));
    board.nodes[0]!.name = "Entry point";
    const plan = planDiagramUpdate(diagramSpec({ source: v1.replace("Start", "Begin") }), board);
    expect(plan.updates).toEqual([{ id: board.nodes[0]!.id, text: "Begin" }]);
  });

  test("hitboxes: a new layer moves off the team's sticky", () => {
    const board = boardOf(diagramSpec({ source: v1 }));
    const plan0 = planDiagramUpdate(diagramSpec({ source: v1 + "\n B --> D[Retry]" }), board, { axis: "y" });
    const d0 = plan0.create[0]!.specs[0]!;
    board.nodes.push({ id: "team9", type: "STICKY", name: "Note", text: "Note", x: d0.x, y: d0.y, w: 240, h: 240 });
    const plan = planDiagramUpdate(diagramSpec({ source: v1 + "\n B --> D[Retry]" }), board, { axis: "y" });
    const d = plan.create[0]!.specs[0]!;
    expect(d.x).toBe(d0.x);
    expect(d.y).toBeGreaterThanOrEqual(d0.y + 240 + 20);
    expect(plan.extent.h).toBe(d.y + d.h);
  });

  test("an unchanged diagram changes nothing", () => {
    const spec = diagramSpec({ source: v1 });
    const plan = planDiagramUpdate(spec, boardOf(spec));
    expect([plan.updates, plan.remove, plan.create, plan.connectors]).toEqual([[], [], [], []]);
  });

  test("sequence diagrams are laid out again; only generated layers go", () => {
    const board = boardOf(diagramSpec({ source: "sequenceDiagram\n A->>B: hi" }));
    board.nodes.push({ id: "team", type: "STICKY", name: "n", text: "n", x: 0, y: 0, w: 10, h: 10 });
    const plan = planDiagramUpdate(diagramSpec({ source: "sequenceDiagram\n A->>B: hi\n B->>A: yo" }), board, { relayout: true });
    expect(plan.remove).toHaveLength(board.nodes.length - 1 + board.connectors.length);
    expect(plan.connectors).toHaveLength(2);
  });
});

describe("reading a board back as Mermaid", () => {
  test("a built flowchart reads back to the same graph", () => {
    const source = "flowchart LR\n A[Start] --> B{OK?}\n B -->|yes| C[Done]\n B -.->|no| A";
    const back = boardToMermaid(boardOf(diagramSpec({ source })));
    const d = parseDiagram(back);
    expect(d.direction).toBe("LR");
    expect(d.nodes.map((n) => [n.id, n.label, n.shape]).sort()).toEqual([["A", "Start", "square"], ["B", "OK?", "diamond"], ["C", "Done", "square"]]);
    expect(d.edges.map((e) => `${e.from}${e.dashed ? "-.->" : "-->"}${e.to}:${e.label ?? ""}`).sort()).toEqual(["A-->B:", "B-->C:yes", "B-.->A:no"]);
  });

  test("hand-made boards get ids from their text, sections become subgraphs", () => {
    const board: Board = {
      id: "r",
      name: "Board",
      type: "SECTION",
      nodes: [
        { id: "s", type: "SECTION", name: "Payments", text: "", x: 0, y: 0, w: 400, h: 300 },
        { id: "1", type: "STICKY", name: "", text: "Pay now", x: 20, y: 60, w: 240, h: 240, section: "s" },
        { id: "2", type: "SHAPE_WITH_TEXT", shape: "ELLIPSE", name: "", text: "Receipt \"sent\"", x: 20, y: 400, w: 100, h: 100 },
      ],
      connectors: [{ id: "c", from: "1", to: "2", label: "ok", dashed: false, arrow: true }],
    };
    const back = boardToMermaid(board);
    expect(back).toContain("subgraph Payments [Payments]");
    expect(back).toContain("PayNow[Pay now]");
    expect(back).toContain('ReceiptSent(("Receipt #quot;sent#quot;"))');
    expect(back).toContain("PayNow -->|ok| ReceiptSent");
    expect(parseDiagram(back).nodes).toHaveLength(2);
  });

  test("sequence diagrams read back as sequence diagrams, with the team's edits", () => {
    const board = boardOf(diagramSpec({ source: "sequenceDiagram\n participant A as Client\n A->>B: hi\n B-->>A: yo" }));
    board.connectors[0]!.label = "hello";
    const m = boardMermaid(board);
    expect(m.kind).toBe("sequence");
    expect(m.source).toBe("sequenceDiagram\n  participant A as Client\n  participant B\n  A->>B: hello\n  B-->>A: yo");
    expect(parseSequence(m.source).steps).toHaveLength(2);
  });
});

test("quotes survive the round trip", () => {
  const d = parseDiagram('flowchart TB\n  R(("Receipt #quot;sent#quot;")); S[Next]');
  expect(d.nodes.map((n) => n.label)).toEqual(['Receipt "sent"', "Next"]);
});
