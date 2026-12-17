// Plugin side of the 2026 Figma APIs: layout and text options, effects, colors, 3D, slots, shaders, Motion, variables.
import { describe, expect, test } from "bun:test";
import { installFigma, type MockNode, node, page } from "./figma-mock";

const lib = (name: string) => import(`../plugin/lib/${name}`) as Promise<any>;
const { build } = await lib("build");
const { motion } = await lib("motion");
const { easingValue } = await lib("tokens");

const all = (n: MockNode): MockNode[] => [n, ...(n.children ?? []).flatMap(all)];

function setup() {
  const pg = page("Page", []);
  const env = installFigma({ pages: [pg] });
  return { pg, figma: env.figma };
}

describe("build: layout and text", () => {
  test("justify evenly/around, wrap on columns, min/max sizes", async () => {
    const { pg } = setup();
    const r = await build({
      spec: {
        name: "Row",
        layout: "row",
        justify: "evenly",
        minW: 200,
        maxW: 640,
        children: [{ name: "Col", layout: "column", justify: "around", wrap: true, rowGap: 8, maxH: 300 }],
      },
    });
    const [row, col] = all(pg).filter((n) => n.type === "FRAME");
    expect(row!.primaryAxisAlignItems).toBe("SPACE_EVENLY");
    expect(row!.minWidth).toBe(200);
    expect(row!.maxWidth).toBe(640);
    expect(col!.primaryAxisAlignItems).toBe("SPACE_AROUND");
    expect(col!.layoutWrap).toBe("WRAP");
    expect(col!.counterAxisSpacing).toBe(8);
    expect(col!.maxHeight).toBe(300);
    expect(r.warnings ?? []).toEqual([]);
  });

  test("textWrap and variable font weights", async () => {
    const { pg } = setup();
    await build({ spec: { name: "Title", text: "Hello", weight: 550, axes: { wdth: 90 }, textWrap: "balance" } });
    const t = all(pg).find((n) => n.type === "TEXT")!;
    expect(t.textWrapStyle).toBe("BALANCE");
    // 550 loads the nearest named style, the exact weight goes on the wght axis.
    expect(t.fontName).toEqual({ family: "Inter", style: "Semi Bold", variationSettings: { wdth: 90, wght: 550 } });
  });
});

describe("build: effects", () => {
  test("noise, texture, glass, progressive blur, and backgroundBlur on its own", async () => {
    const { pg } = setup();
    await build({
      spec: {
        layout: "column",
        children: [
          { name: "Fx", w: 100, h: 100, noise: { density: 0.3, type: "duo" }, texture: true, glass: { light: 2, depth: 0 }, blur: { radius: 12, direction: "up" } },
          { name: "Frosted", w: 100, h: 100, backgroundBlur: 20 },
        ],
      },
    });
    const fx = all(pg).find((n) => n.name === "Fx")!;
    const types = fx.effects.map((e: any) => e.type);
    expect(types).toEqual(["LAYER_BLUR", "NOISE", "TEXTURE", "GLASS"]);
    expect(fx.effects[0]).toMatchObject({ blurType: "PROGRESSIVE", radius: 12, startRadius: 0, startOffset: { x: 0.5, y: 1 }, endOffset: { x: 0.5, y: 0 } });
    expect(fx.effects[1]).toMatchObject({ noiseType: "DUOTONE", density: 0.3 });
    expect("blendMode" in fx.effects[1]).toBe(false); // Figma rejects it on noise
    expect(fx.effects[1].secondaryColor).toBeDefined();
    expect(fx.effects[3]).toMatchObject({ lightIntensity: 1, depth: 1 });
    // Regression: backgroundBlur used to be ignored unless shadow or blur was set too.
    const frosted = all(pg).find((n) => n.name === "Frosted")!;
    expect(frosted.effects).toEqual([{ type: "BACKGROUND_BLUR", radius: 20, visible: true }]);
  });

  test("blur:null clears effects instead of adding a default blur", async () => {
    const { pg } = setup();
    await build({ spec: { name: "Plain", w: 10, h: 10, blur: null } });
    expect(all(pg).find((n) => n.name === "Plain")!.effects).toEqual([]);
  });
});

describe("build: colors", () => {
  test("oklch and display-p3 fall back to sRGB without figma.util", async () => {
    const { pg } = setup();
    await build({ spec: { name: "Box", w: 10, h: 10, fill: "oklch(0.628 0.2577 29.23)", stroke: "color(display-p3 0 1 0)" } });
    const box = all(pg).find((n) => n.name === "Box")!;
    // oklch(0.628 0.2577 29.23) is CSS red.
    expect(box.fills[0].color.r).toBeCloseTo(1, 2);
    expect(box.fills[0].color.g).toBeCloseTo(0, 2);
    expect(box.strokes[0].color.g).toBeCloseTo(1, 2);
  });

  test("figma.util.rgba keeps the source color space on the paint", async () => {
    const { pg, figma } = setup();
    figma.util = { rgba: (c: any) => ({ r: 0.1, g: 0.2, b: 0.9, a: 1, sourceColor: { space: "OKLCH", l: 0.5, c: 0.2, h: 260 }, input: c }) };
    await build({ spec: { name: "Box", w: 10, h: 10, fill: "oklch(0.5 0.2 260)" } });
    const box = all(pg).find((n) => n.name === "Box")!;
    expect(box.fills[0].color).toEqual({ r: 0.1, g: 0.2, b: 0.9, sourceColor: { space: "OKLCH", l: 0.5, c: 0.2, h: 260 } });
    expect(box.fills[0].opacity).toBe(1);
  });
});

describe("build: 3D", () => {
  test("transform3d on the layer, scene3d on its parent", async () => {
    const { pg, figma } = setup();
    const create = figma.createFrame;
    figma.createFrame = () => Object.assign(create(), { transform3d: { type: "NONE" }, transformOrigin: null, scene3d: null });
    await build({ spec: { name: "Stage", perspective: 800, preserve3d: true, children: [{ name: "Card", w: 100, h: 60, rotateY: 30, translateZ: 20, origin: "center" }] } });
    const stage = all(pg).find((n) => n.name === "Stage")!;
    const card = all(pg).find((n) => n.name === "Card")!;
    expect(stage.scene3d).toEqual({ perspective: 800, preserve3d: true });
    expect(card.transform3d).toEqual({ type: "FIXED_ORDER", translateZ: 20, rotateX: 0, rotateY: 30, rotateZ: 0 });
    expect(card.transformOrigin).toEqual({ x: { unit: "PERCENT", value: 50 }, y: { unit: "PERCENT", value: 50 } });
  });

  test("a single origin value centers the other axis, like CSS", async () => {
    const { pg, figma } = setup();
    const create = figma.createFrame;
    figma.createFrame = () => Object.assign(create(), { transform3d: { type: "NONE" }, transformOrigin: null, scene3d: null });
    await build({ spec: { layout: "row", children: [{ name: "A", rotateX: 10, origin: "bottom" }, { name: "B", rotateX: 10, origin: "left" }, { name: "C", rotateX: 10, origin: 20 }] } });
    const o = (name: string) => all(pg).find((n) => n.name === name)!.transformOrigin;
    expect(o("A")).toEqual({ x: { unit: "PERCENT", value: 50 }, y: { unit: "PERCENT", value: 100 } });
    expect(o("B")).toEqual({ x: { unit: "PERCENT", value: 0 }, y: { unit: "PERCENT", value: 50 } });
    expect(o("C")).toEqual({ x: { unit: "PIXELS", value: 20 }, y: { unit: "PERCENT", value: 50 } });
  });

  test("older Figma: a warning, not a failure", async () => {
    setup();
    const r = await build({ spec: { name: "Card", w: 100, h: 60, rotateX: 10 } });
    expect(r.warnings[0]).toContain("3D transform");
  });
});

describe("build: slots", () => {
  test("a slot inside a component gets its property named and configured", async () => {
    const { pg, figma } = setup();
    const create = figma.createComponent;
    const edits: any[] = [];
    figma.createComponent = () => {
      const comp = create();
      const defs: Record<string, any> = {};
      Object.assign(comp, {
        componentPropertyDefinitions: defs,
        createSlot() {
          defs["Slot#1:0"] = { type: "SLOT" };
          return node("SLOT", { name: "Slot", layoutMode: "NONE", children: [], effects: [] });
        },
        editComponentProperty(key: string, v: any) {
          edits.push([key, v]);
        },
      });
      return comp;
    };
    await build({ spec: { type: "component", name: "Card", layout: "column", children: [{ type: "slot", name: "Content", layout: "column", min: 1, max: 3, children: [{ text: "Placeholder" }] }] } });
    const slot = all(pg).find((n) => n.type === "SLOT")!;
    expect(slot.name).toBe("Content");
    expect(slot.layoutMode).toBe("VERTICAL");
    expect(slot.children!.map((c) => c.type)).toEqual(["TEXT"]);
    expect(edits).toEqual([["Slot#1:0", { name: "Content", slotSettings: { minChildren: 1, maxChildren: 3 } }]]);
  });

  test("a slot without settings sends no empty edit (Figma rejects it)", async () => {
    const { figma } = setup();
    const create = figma.createComponent;
    const edits: any[] = [];
    figma.createComponent = () => {
      const comp = create();
      const defs: Record<string, any> = {};
      let slot: MockNode;
      Object.assign(comp, {
        get componentPropertyDefinitions() {
          // Like Figma: the property follows the slot layer's name.
          return slot ? { [slot.name + "#1:0"]: { type: "SLOT" } } : defs;
        },
        createSlot() {
          slot = node("SLOT", { name: "Slot", children: [], effects: [], componentPropertyReferences: {} });
          Object.defineProperty(slot.componentPropertyReferences, "slotContentId", { enumerable: true, get: () => slot.name + "#1:0" });
          return slot;
        },
        editComponentProperty(key: string, v: any) {
          edits.push([key, v]);
        },
      });
      return comp;
    };
    const r = await build({ spec: { type: "component", name: "Card", children: [{ type: "slot", name: "Content" }] } });
    expect(edits).toEqual([]);
    expect(r.warnings ?? []).toEqual([]);
  });

  test("a slot outside a component is an error with a clear message", async () => {
    setup();
    const r = await build({ spec: { layout: "column", children: [{ type: "slot", name: "Content" }] } });
    expect(r.warnings[0]).toContain("a slot must be inside a component");
  });

  test("instances fill their slots with slots:{Name:[…]}", async () => {
    const { pg } = setup();
    const slot = node("SLOT", { name: "Content", layoutMode: "VERTICAL", children: [] }, [node("TEXT", { name: "Default" })]);
    const inst = node("INSTANCE", { componentProperties: {} }, [slot]);
    inst.findAll = (pred: (n: MockNode) => boolean) => all(inst).slice(1).filter(pred);
    const comp = node("COMPONENT", { name: "Card", createInstance: () => inst });
    pg.appendChild(comp);
    const r = await build({ spec: { component: comp.id, name: "Card A", slots: { content: [{ text: "One" }, { text: "Two" }], Missing: { text: "x" } } } });
    expect(slot.children!.map((c) => c.characters)).toEqual(["One", "Two"]);
    expect(r.warnings.join("\n")).toContain('no slot "Missing"');
  });
});

describe("build: shaders and animation", () => {
  test("fill shaders, effect shaders by name, props by display name", async () => {
    const { pg, figma } = setup();
    const shaders = [
      { id: "s1", name: "Mesh", type: "fill", imported: false },
      { id: "s2", name: "Ripple", type: "effect", imported: true, propertyDefinitions: { p1: { name: "Strength", type: "NUMBER" } } },
    ];
    figma.listAvailableShaders = async () => shaders;
    figma.importShaderById = async (id: string) => ({ ...shaders.find((s) => s.id === id)!, imported: true, propertyDefinitions: { c1: { name: "Tint", type: "COLOR" } } });
    await build({ spec: { name: "Hero", w: 100, h: 100, fill: { shader: "mesh", props: { Tint: "#FF0000" } }, shader: { name: "Ripple", props: { strength: 0.4 } } } });
    const hero = all(pg).find((n) => n.name === "Hero")!;
    expect(hero.fills[0]).toMatchObject({ type: "SHADER", id: "s1", properties: { c1: { r: 1, g: 0, b: 0, a: 1 } } });
    expect(hero.effects).toEqual([{ type: "SHADER", id: "s2", visible: true, properties: { p1: 0.4 } }]);
  });

  test("animation applies a Motion style once the layer exists", async () => {
    const { pg, figma } = setup();
    figma.motion = { figmaAnimationStyles: () => [{ styleId: "fade", name: "Fade in" }] };
    const applied: any[] = [];
    const create = figma.createFrame;
    figma.createFrame = () => Object.assign(create(), { applyAnimationStyle: (id: string, cfg: any) => (applied.push([id, cfg]), "a1") });
    await build({ spec: { name: "Toast", w: 100, h: 40, animation: { style: "fade in", duration: 0.3, delay: 0.1 } } });
    expect(applied).toEqual([["fade", { type: "FIGMA", duration: 0.3, timelineOffset: 0.1 }]]);
    expect(all(pg).some((n) => n.name === "Toast")).toBe(true);
  });
});

describe("motion command", () => {
  test("styles, apply, duration and export", async () => {
    const { pg, figma } = setup();
    figma.motion = { figmaAnimationStyles: () => [{ styleId: "pop", name: "Pop", props: { scale: "1.2" } }], playheadPosition: undefined };
    figma.getLocalCustomAnimationStylesAsync = async () => [{ id: "c1", name: "Brand bounce" }];
    const calls: any[] = [];
    const frame = node("FRAME", {
      name: "Promo",
      animationStyles: [],
      timelines: [{ id: "t1", duration: 2 }],
      applyAnimationStyle: (id: string, cfg: any) => (calls.push(["apply", id, cfg]), "x1"),
      setTimelineDuration: (id: string, d: number) => calls.push(["duration", id, d]),
      getTopLevelFrame() {
        return this;
      },
      exportAsync: async (s: any) => (calls.push(["export", s]), new Uint8Array([1, 2, 3])),
    });
    pg.appendChild(frame);

    const styles = await motion({ action: "styles" });
    expect(styles.styles.map((s: any) => [s.name, s.kind])).toEqual([["Pop", "FIGMA"], ["Brand bounce", "CUSTOM"]]);
    await motion({ action: "apply", nodeId: frame.id, style: "Brand bounce", delay: 0.5 });
    await motion({ action: "duration", nodeId: frame.id, duration: 1.5 });
    const out = await motion({ action: "export", nodeId: frame.id, format: "gif", fps: 30, loop: true, width: 400 });
    expect(calls).toEqual([
      ["apply", "c1", { type: "CUSTOM", timelineOffset: 0.5 }],
      ["duration", "t1", 1.5],
      ["export", { format: "GIF", fps: 30, loopCount: 0, constraint: { type: "WIDTH", value: 400 } }],
    ]);
    expect(out).toMatchObject({ format: "GIF", name: "Promo" });
    expect(out.bytes).toBeInstanceOf(Uint8Array);
  });

  test("Figma's i18n style names read as plain words, with everyday aliases", async () => {
    const { pg, figma } = setup();
    figma.motion = { figmaAnimationStyles: () => [{ styleId: "op", name: "motion.preset_name.opacity" }, { styleId: "ts", name: "motion.preset_name.text_stagger" }] };
    const calls: any[] = [];
    const frame = node("FRAME", { animationStyles: [], applyAnimationStyle: (id: string, cfg: any) => (calls.push([id, cfg]), "x") });
    pg.appendChild(frame);
    const styles = await motion({ action: "styles" });
    expect(styles.styles.map((s: any) => s.name)).toEqual(["opacity", "text stagger"]);
    await motion({ action: "apply", nodeId: frame.id, style: "Fade out", duration: 0.2 });
    await motion({ action: "apply", nodeId: frame.id, style: "text_stagger" });
    expect(calls).toEqual([
      ["op", { type: "FIGMA", duration: 0.2, props: { type: "fadeOut" } }],
      ["ts", { type: "FIGMA" }],
    ]);
  });

  test("a failed video export says what to try", async () => {
    const { pg } = setup();
    const frame = node("FRAME", { name: "Hero", exportAsync: async () => { throw {}; } });
    pg.appendChild(frame);
    await expect(motion({ action: "export", nodeId: frame.id, format: "mp4" })).rejects.toMatchObject({ code: "EXPORT_FAILED" });
  });

  test("unknown style names list what exists", async () => {
    const { pg, figma } = setup();
    figma.motion = { figmaAnimationStyles: () => [{ styleId: "pop", name: "Pop" }] };
    const frame = node("FRAME", { applyAnimationStyle: () => "x" });
    pg.appendChild(frame);
    await expect(motion({ action: "apply", nodeId: frame.id, style: "Slide" })).rejects.toThrow("Available: Pop");
  });
});

describe("variable font axes in describe and export", () => {
  test("the named style's defaults are left out", async () => {
    const { meaningfulAxes } = await lib("util");
    expect(meaningfulAxes({ family: "Inter", style: "Regular", variationSettings: { slnt: 0, wght: 400 } })).toBeNull();
    expect(meaningfulAxes({ family: "Inter", style: "Semi Bold Italic", variationSettings: { slnt: 0, wght: 600, opsz: 14 } })).toBeNull();
    expect(meaningfulAxes({ family: "Inter", style: "Semi Bold", variationSettings: { slnt: -5, wght: 550, wdth: 100 } })).toEqual({ slnt: -5, wght: 550 });
    expect(meaningfulAxes({ family: "Inter", style: "Regular" })).toBeNull();
  });
});

describe("Motion variables", () => {
  test("easing values from keywords, arrays and cubic-bezier()", () => {
    expect(easingValue("ease-in-out")).toEqual({ type: "EASE_IN_AND_OUT" });
    expect(easingValue({ easing: [0.2, 0, 0, 1] })).toEqual({ type: "CUSTOM_CUBIC_BEZIER", easingFunctionCubicBezier: { x1: 0.2, y1: 0, x2: 0, y2: 1 } });
    expect(easingValue("cubic-bezier(0.4, 0, 0.2, 1)").easingFunctionCubicBezier).toEqual({ x1: 0.4, y1: 0, x2: 0.2, y2: 1 });
    expect(() => easingValue("wobbly")).toThrow("expected an easing");
  });
});
