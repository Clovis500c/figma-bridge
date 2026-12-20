import { describe, expect, test } from "bun:test";
import type { FigmaComponent } from "../src/project/connect";
import { changelogs, componentDoc, planDocs } from "../src/project/docs";
import type { RestNode } from "../src/rest";

const button: FigmaComponent = {
  id: "1:2",
  name: "Button",
  type: "COMPONENT_SET",
  page: "Components",
  description: "Triggers an action.",
  props: [
    { name: "Variant", key: "Variant", type: "VARIANT", options: ["Primary", "Ghost"], default: "Primary" },
    { name: "Size", key: "Size", type: "VARIANT", options: ["Small", "Default"], default: "Default" },
    { name: "Label", key: "Label#1:0", type: "TEXT", default: "Button" },
  ],
  variants: [
    {
      id: "1:3",
      name: "Variant=Primary, Size=Default",
      values: { Variant: "Primary", Size: "Default" },
      spec: { width: 96, height: 40, padding: [8, 16, 8, 16], gap: 8, radius: 8, fill: "#0D99FF", tokens: [{ layer: "Button", property: "fill", variable: "color/primary" }, { layer: "Button", property: "radius", variable: "radius/md" }], text: [{ layer: "Label", text: "Button", font: "Inter Semi Bold", size: 14, color: "#FFFFFF", contrast: 3.1 }], a11y: { minTarget: 40, lowestContrast: 3.1 } },
    },
    {
      id: "1:4",
      name: "Variant=Ghost, Size=Small",
      values: { Variant: "Ghost", Size: "Small" },
      spec: { width: 80, height: 20, padding: [4, 12, 4, 12], radius: 8, tokens: [{ layer: "Button", property: "radius", variable: "radius/md" }], a11y: { minTarget: 20 } },
    },
  ],
};

describe("component docs", () => {
  test("a page lists properties, variants, tokens per variant and accessibility", () => {
    const md = componentDoc(button, {
      fileKey: "KEY",
      entry: { figma: { id: "1:2", name: "Button" }, status: "connected", via: "src/button.figma.tsx", code: { name: "Button", file: "src/components/ui/button.tsx", import: "@/components/ui/button" }, drift: [], parity: { checked: 4, issues: [{ property: "height", figma: 20, code: 32, variant: "Size=Small" }], notes: [] } },
    });
    expect(md).toStartWith("# Button\n\nTriggers an action.\n");
    expect(md).toContain("https://www.figma.com/design/KEY/?node-id=1-2");
    expect(md).toContain('`import { Button } from "@/components/ui/button"`');
    expect(md).toContain("| Variant | variant | Primary, Ghost | Primary |");
    expect(md).toContain("| Primary | Default | 96×40 | 8 16 | 8 | 8 | #0D99FF | color/primary (fill), radius/md (radius) |");
    // radius/md is in every variant; color/primary only in one.
    expect(md).toContain("- `radius/md (radius)`\n");
    expect(md).toContain("- `color/primary (fill)`: Variant=Primary, Size=Default");
    expect(md).toContain("Variant=Ghost, Size=Small: target 20px, under the 24px minimum");
    expect(md).toContain("contrast 3.10:1, under 4.5:1");
    expect(md).toContain("- Size=Small: height is 20 in Figma, 32 in code");
    expect(md).toContain("## Changelog\n\nNo change in the versions read.");
  });

  test("pages get safe, unique file names and an index", () => {
    const files = planDocs([button, { ...button, id: "9:9", name: "Button" }, { ...button, id: "5:5", name: "Forms/Input field", variants: [] }], "docs/components", {});
    expect(files.map((f) => f.path)).toEqual(["docs/components/Button.md", "docs/components/Button-2.md", "docs/components/Forms-Input-field.md", "docs/components/README.md"]);
    expect(String(files[3]!.content)).toContain("- [Forms/Input field](Forms-Input-field.md)");
  });
});

describe("changelog from versions", () => {
  const node = (over: Partial<RestNode> = {}): RestNode => ({
    id: "1:2",
    name: "Button",
    type: "COMPONENT_SET",
    absoluteBoundingBox: { x: 0, y: 0, width: 96, height: 40 },
    children: [{ id: "1:3", name: "Label", type: "TEXT", characters: "Button", absoluteBoundingBox: { x: 16, y: 8, width: 60, height: 20 } }],
    ...over,
  });
  const versions = [
    { id: "v3", created_at: "2026-12-01T10:00:00Z", label: "Radius update", user: { handle: "ada" } },
    { id: "v2", created_at: "2026-11-01T10:00:00Z" },
    { id: "v1", created_at: "2026-10-01T10:00:00Z" },
  ];

  test("each version lists what it changed in the component; moves are not changes", () => {
    const nodesAt = new Map<string, Record<string, RestNode | undefined>>([
      ["now", { "1:2": node({ cornerRadius: 12, absoluteBoundingBox: { x: 500, y: 0, width: 96, height: 40 } }) }],
      ["v3", { "1:2": node({ cornerRadius: 12 }) }],
      ["v2", { "1:2": node({ cornerRadius: 8 }) }],
      ["v1", {}],
    ]);
    const log = changelogs(["1:2"], versions, nodesAt).get("1:2")!;
    // now vs v3: only moved → no entry. v3 vs v2: radius. v2 vs v1: created.
    expect(log).toEqual([
      { version: "v3", date: "2026-12-01", label: "Radius update", author: "ada", changes: ["Button: radius 8 → 12"] },
      { version: "v2", date: "2026-11-01", changes: ["created"] },
    ]);
    const md = componentDoc(button, { changelog: log });
    expect(md).toContain("### 2026-12-01 · Radius update · ada\n\n- Button: radius 8 → 12");
  });

  test("unsaved changes show as 'since the last version'", () => {
    const nodesAt = new Map<string, Record<string, RestNode | undefined>>([
      ["now", { "1:2": node({ children: [] }) }],
      ["v3", { "1:2": node() }],
    ]);
    expect(changelogs(["1:2"], versions.slice(0, 1), nodesAt).get("1:2")).toEqual([{ version: "now", date: "unsaved", label: "since the last version", changes: ["removed Button/Label"] }]);
  });
});
