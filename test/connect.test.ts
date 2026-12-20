import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { indexComponents } from "../src/project/components";
import { cssBox, cvaClasses, type FigmaComponent, planConnect, readConnections, tailwindBox } from "../src/project/connect";
import { detectStack } from "../src/project/detect";
import { planProjectExport } from "../src/project/plan";
import { loadTokens } from "../src/project/tokens";
import { installFigma, node, page, solid } from "./figma-mock";

const NEXT = join(import.meta.dir, "fixtures", "projects", "next-shadcn");
const VUE = join(import.meta.dir, "fixtures", "projects", "vue-modules");

const spec = (o: Record<string, unknown> = {}) => ({ width: 80, height: 36, layout: "row", padding: [8, 16, 8, 16], gap: 8, radius: 6, fill: "#0D99FF", text: [{ layer: "x/Label", text: "Go", font: "Inter", style: "Medium", size: 14, color: "#FFFFFF", contrast: 3 }], a11y: { minTarget: 36, lowestContrast: 3 }, ...o });

const button: FigmaComponent = {
  id: "10:1",
  name: "Button",
  type: "COMPONENT_SET",
  page: "Kit",
  props: [
    { name: "Variant", key: "Variant", type: "VARIANT", options: ["Primary", "Secondary", "Ghost", "Fancy"] },
    { name: "Size", key: "Size", type: "VARIANT", options: ["Small", "Medium"] },
    { name: "State", key: "State", type: "VARIANT", options: ["Default", "Hover", "Disabled"] },
    { name: "Label", key: "Label#1:2", type: "TEXT", default: "Button" },
    { name: "Show icon", key: "Show icon#1:3", type: "BOOLEAN", default: false },
  ],
  variants: [
    { id: "10:2", name: "Variant=Primary, Size=Medium, State=Default", values: { Variant: "Primary", Size: "Medium", State: "Default" }, spec: spec() },
    // Code says h-8 px-3: Figma's small button is 28 high with 12px sides, so height differs.
    { id: "10:3", name: "Variant=Primary, Size=Small, State=Default", values: { Variant: "Primary", Size: "Small", State: "Default" }, spec: spec({ height: 28, padding: [4, 12, 4, 12] }) },
    { id: "10:4", name: "Variant=Primary, Size=Medium, State=Hover", values: { Variant: "Primary", Size: "Medium", State: "Hover" }, spec: spec({ height: 99 }) },
  ],
};
const badge: FigmaComponent = {
  id: "20:1",
  name: "Badge",
  type: "COMPONENT_SET",
  props: [
    { name: "Type", key: "Type", type: "VARIANT", options: ["Default", "Outline", "Danger"] },
    { name: "Label", key: "Label#2:1", type: "TEXT" },
  ],
};
const avatar: FigmaComponent = { id: "30:1", name: "Avatar", type: "COMPONENT_SET", props: [{ name: "Size", key: "Size", type: "VARIANT", options: ["Small", "Large"] }] };
const chart: FigmaComponent = { id: "40:1", name: "Chart/Legacy", type: "COMPONENT", props: [] };

describe("code connect", () => {
  const stack = detectStack(NEXT);
  const index = indexComponents(stack);
  const tokens = loadTokens(stack);

  test("reads existing Code Connect files", () => {
    const [c] = readConnections(NEXT);
    expect(c).toMatchObject({ file: "src/components/ui/badge.figma.tsx", nodeId: "20:1", name: "Badge", import: "@/components/ui/badge" });
    expect(c!.props).toEqual([
      { name: "Type", kind: "enum", options: ["Default", "Outline", "Neutral"] },
      { name: "Label", kind: "string", options: undefined },
    ]);
  });

  test("generates files, coverage and drift", () => {
    const plan = planConnect(stack, index, {}, tokens, [button, badge, avatar, chart], { fileKey: "KEY" });
    const byName = Object.fromEntries(plan.entries.map((e) => [e.figma.name, e]));
    expect(byName.Button!.status).toBe("new");
    expect(byName.Badge!.status).toBe("connected");
    expect(byName.Badge!.via).toBe("src/components/ui/badge.figma.tsx");
    expect(byName.Avatar!.status).toBe("new");
    expect(byName["Chart/Legacy"]!.status).toBe("unmapped");
    expect(plan.coverage).toMatchObject({ figma: 4, connected: 1, new: 2, unmapped: 1, percent: 75 });

    const file = plan.files.find((f) => f.path === "src/components/Button.figma.tsx")!.content as string;
    expect(file).toContain(`import { Button } from "@/components/ui/button";`);
    expect(file).toContain(`figma.connect(Button, "https://www.figma.com/design/KEY/?node-id=10-1"`);
    expect(file).toContain(`variant: figma.enum("Variant", { "Primary": "default", "Secondary": "secondary", "Ghost": "ghost" })`);
    expect(file).toContain(`size: figma.enum("Size", { "Small": "sm", "Medium": "default" })`);
    expect(file).toContain(`children: figma.string("Label")`);
    expect(file).toContain(`<Button variant={props.variant} size={props.size}>{props.children}</Button>`);
    expect(plan.files.find((f) => f.path === "src/components/UserAvatar.figma.tsx")!.content).toContain("import UserAvatar from");

    expect(byName.Button!.drift).toContain("Variant: no variant value for Fancy (code has default, destructive, outline, secondary, ghost, link)");
    expect(byName.Button!.drift.some((d) => d.startsWith("variant: code values destructive, outline, link"))).toBe(true);
    expect(byName.Badge!.drift).toContain("src/components/ui/badge.figma.tsx: Type option Neutral no longer in Figma");
    expect(byName.Badge!.drift).toContain("src/components/ui/badge.figma.tsx: Figma Type option Danger not mapped yet");
    expect(byName.Avatar!.drift).toContain(`required code prop "initials" has no Figma property`);
  });

  test("parity per variant against cva classes; hover variants skipped", () => {
    const plan = planConnect(stack, index, {}, tokens, [button]);
    const p = plan.entries[0]!.parity!;
    expect(p.checked).toBeGreaterThan(6);
    // Medium: h-9 px-4 py-2 gap-2 rounded-md text-sm font-medium matches; Small: h-8 px-3 (no py) vs 28 high.
    expect(p.issues).toEqual([{ property: "height", figma: 28, code: 32, variant: "Variant=Primary, Size=Small, State=Default" }]);
    expect(p.notes.some((n) => n.startsWith("a11y: text contrast 3:1"))).toBe(true);
    expect(p.notes.some((n) => n.includes("#0D99FF is a raw color"))).toBe(false); // --brand is #0D99FF
  });

  test("other frameworks get map file entries; export_code uses Code Connect links", () => {
    const vue = detectStack(VUE);
    const plan = planConnect(vue, indexComponents(vue), {}, loadTokens(vue), [{ id: "5:1", name: "Button", type: "COMPONENT_SET", props: [{ name: "Variant", key: "Variant", type: "VARIANT", options: ["Primary"] }] }]);
    expect(plan.files).toEqual([]);
    expect(plan.mapAdditions.Button).toMatchObject({ nodeId: "5:1", name: "AppButton" });

    // A Figma "Pill" instance whose main component is 20:1 maps to Badge through badge.figma.tsx.
    const tree: any = { id: "1:1", name: "Card", type: "FRAME", x: 0, y: 0, w: 200, h: 40, sizeH: "fixed", sizeV: "hug", css: {}, children: [{ id: "1:2", name: "Pill", type: "INSTANCE", x: 0, y: 0, w: 50, h: 20, sizeH: "hug", sizeV: "hug", css: {}, component: { name: "Pill", id: "20:1", props: {}, text: "New" }, children: [] }] };
    const out = planProjectExport(NEXT, tree, {});
    expect(out.components.used).toEqual([{ figma: "Pill", code: "Badge (@/components/ui/badge)" }]);
  });

  test("class and CSS parsers", () => {
    expect(cvaClasses(`const x = cva("a b", { variants: { size: { sm: "h-8", lg: 'h-10' } }, defaultVariants: { size: "sm" } })`)).toEqual({ base: "a b", variants: { size: { sm: "h-8", lg: "h-10" } }, defaults: { size: "sm" } });
    expect(tailwindBox("h-9 px-4 py-2 gap-1.5 rounded-lg text-sm font-semibold hover:h-10 md:px-8", stack, tokens)).toMatchObject({ height: 36, padding: [8, 16, 8, 16], gap: 6, radius: 10, fontSize: 14, fontWeight: 600 });
    expect(cssBox(".b { padding: 8px 12px; border-radius: 0.5rem; min-height: 40px; font-weight: 500 }")).toMatchObject({ padding: [8, 12, 8, 12], radius: 8, height: 40, fontWeight: 500 });
  });
});

describe("component_specs (plugin)", async () => {
  // Loaded at run time: plugin modules are typed against the Figma typings, not Bun's.
  const lib = (name: string) => import(`../plugin/lib/${name}`) as Promise<any>;
  const { componentSpecs } = await lib("components");
  const { invalidateCaches } = await lib("util");

  test("lists sets with their property keys and variant specs", async () => {
    invalidateCaches();
    const label = node("TEXT", { name: "Label", characters: "Buy", fontName: { family: "Inter", style: "Semi Bold" }, fontSize: 14, fills: [solid("#FFFFFF")] });
    const v1 = node("COMPONENT", { name: "Size=Medium", width: 96, height: 40, layoutMode: "HORIZONTAL", paddingTop: 10, paddingRight: 16, paddingBottom: 10, paddingLeft: 16, itemSpacing: 8, cornerRadius: 8, fills: [solid("#0D99FF")], variantProperties: { Size: "Medium" } }, [label]);
    v1.boundVariables = { itemSpacing: { type: "VARIABLE_ALIAS", id: "v1" } };
    const v2 = node("COMPONENT", { name: "Size=Small", width: 20, height: 20, cornerRadius: 4, fills: [solid("#0D99FF")], variantProperties: { Size: "Small" } });
    const set = node("COMPONENT_SET", { name: "Button", key: "k1", description: "Primary action", defaultVariant: v1, componentPropertyDefinitions: { Size: { type: "VARIANT", variantOptions: ["Medium", "Small"], defaultValue: "Medium" }, "Label#1:2": { type: "TEXT", defaultValue: "Buy" } } }, [v1, v2]);
    installFigma({ pages: [page("Kit", [set])], collections: [{ id: "c", name: "T", modes: [{ modeId: "m", name: "L" }], defaultModeId: "m" }], variables: [{ id: "v1", name: "space/2", resolvedType: "FLOAT", valuesByMode: { m: 8 }, variableCollectionId: "c" }] });

    const r = await componentSpecs({ detail: true, variants: true });
    const c = r.components[0];
    expect(c).toMatchObject({ name: "Button", type: "COMPONENT_SET", page: "Kit", description: "Primary action", defaultVariant: "Size=Medium" });
    expect(c.props).toEqual([
      { name: "Size", key: "Size", type: "VARIANT", options: ["Medium", "Small"], default: "Medium" },
      { name: "Label", key: "Label#1:2", type: "TEXT", default: "Buy" },
    ]);
    expect(c.spec).toMatchObject({ width: 96, height: 40, layout: "row", padding: [10, 16, 10, 16], gap: 8, radius: 8, fill: "#0D99FF", a11y: { minTarget: 40 } });
    expect(c.spec.text[0]).toMatchObject({ layer: "Size=Medium/Label", size: 14, style: "Semi Bold", color: "#FFFFFF" });
    expect(c.spec.tokens).toEqual([{ layer: "Size=Medium", property: "itemSpacing", variable: "space/2" }]);
    expect(c.variants[1]).toMatchObject({ name: "Size=Small", values: { Size: "Small" }, spec: { width: 20, height: 20, radius: 4 } });
    expect(c.variants[0].spec).toMatchObject({ layout: "row", padding: [10, 16, 10, 16] });
  });
});
