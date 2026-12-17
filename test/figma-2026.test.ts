// Server side of the 2026 Figma APIs: color parsing, spec lint, code generation and Motion tokens.
import { describe, expect, test } from "bun:test";
import { parseCssColor, sourceColorCss } from "../plugin/lib/color";
import { generateCode, type IrNode } from "../src/codegen";
import { lintSpec } from "../src/spec-lint";
import { exportTokenFiles } from "../src/tokens-export";
import { normalizeTokens } from "../src/tokens";

describe("CSS color functions", () => {
  test("oklch, oklab, hsl and display-p3 project to sRGB", () => {
    const red = parseCssColor("oklch(62.8% 0.2577 29.23 / 50%)")!;
    expect(red.source).toEqual({ space: "OKLCH", l: 0.628, c: 0.2577, h: 29.23 });
    expect(red.alpha).toBe(0.5);
    expect(red.rgb.r).toBeCloseTo(1, 2);
    expect(red.rgb.g).toBeCloseTo(0, 2);
    expect(parseCssColor("oklab(1 0 0)")!.rgb.b).toBeCloseTo(1, 3);
    expect(parseCssColor("hsl(120 100% 25%)")!.rgb).toEqual({ r: 0, g: 0.5, b: 0 });
    const p3 = parseCssColor("color(display-p3 1 0 0)")!;
    expect(p3.source.space).toBe("DISPLAY_P3");
    expect(p3.rgb.r).toBe(1); // out of the sRGB gamut: clamped
    expect(parseCssColor("#ff0000")).toBeNull();
    expect(parseCssColor("color(rec2020 1 0 0)")).toBeNull();
  });

  test("sourceColor back to CSS", () => {
    expect(sourceColorCss({ space: "OKLCH", l: 0.5, c: 0.2, h: 260 }, 0.8)).toBe("oklch(0.5 0.2 260 / 0.8)");
    expect(sourceColorCss({ space: "DISPLAY_P3", r: 1, g: 0, b: 0 })).toBe("color(display-p3 1 0 0)");
    expect(sourceColorCss({ space: "SRGB", r: 1, g: 0, b: 0 })).toBeNull();
    expect(sourceColorCss(undefined)).toBeNull();
  });
});

describe("spec lint for the new properties", () => {
  test("accepted, converted, or pointed at the right name", () => {
    const spec: any = {
      layout: "row",
      justifyContent: "space-evenly",
      minWidth: "200px",
      fill: "oklch(0.7 0.1 200)",
      textWrapStyle: "BALANCE",
      noise: true,
      glass: { depth: 10 },
      rotateY: 20,
      perspective: 800,
      animation: "Fade in",
      children: [{ component: "Card", slots: { Content: [{ text: "Hi", colour: "#000" }] } }],
    };
    const { warnings } = lintSpec(spec);
    expect(spec.justify).toBe("evenly");
    expect(spec.minW).toBe(200);
    expect(spec.textWrap).toBe("balance");
    expect(warnings.join("\n")).not.toContain("is not a color");
    expect(warnings.join("\n")).not.toContain("unknown property");
    // Slot contents are linted like children.
    expect(spec.children[0].slots.Content[0].color).toBe("#000");
  });
});

describe("code generation", () => {
  const node: IrNode = {
    id: "1:1", name: "Stage", type: "FRAME", x: 0, y: 0, w: 400, h: 200, sizeH: "fixed", sizeV: "fixed", css: {},
    scene3d: { perspective: 800, preserve3d: true },
    layout: { mode: "row", padding: [0, 0, 0, 0], gap: 0, justify: "SPACE_EVENLY", align: "CENTER" },
    children: [
      { id: "1:2", name: "Card", type: "FRAME", x: 0, y: 0, w: 100, h: 60, sizeH: "fixed", sizeV: "fixed", css: {}, transform3d: { rotateX: 0, rotateY: 30, rotateZ: 0, translateZ: 20, origin: ["50%", "50%"] } },
      { id: "1:3", name: "Title", type: "TEXT", x: 0, y: 0, w: 100, h: 20, sizeH: "fixed", sizeV: "hug", css: {},
        text: { autoResize: "HEIGHT", align: "LEFT", valign: "TOP", truncate: 0, wrap: "balance", segments: [{ text: "Hello", family: "Roboto Flex", style: "Regular", weight: 400, size: 16, axes: { wght: 550, wdth: 90 } }] } },
    ],
  };

  test("CSS: space-evenly, 3D, text-wrap and font axes", () => {
    const css = generateCode(node, { framework: "html", styling: "css", assetPath: (f) => f }).files.map((f) => f.content).join("\n");
    expect(css).toContain("justify-content: space-evenly");
    expect(css).toContain("perspective: 800px");
    expect(css).toContain("transform-style: preserve-3d");
    expect(css).toContain("transform: translateZ(20px) rotateY(30deg)");
    expect(css).toContain("transform-origin: 50% 50%");
    expect(css).toContain("text-wrap: balance");
    expect(css).toContain("font-weight: 550");
    expect(css).toContain('font-variation-settings: "wdth" 90');
  });

  test("Tailwind classes", () => {
    const tw = generateCode(node, { framework: "react", styling: "tailwind", assetPath: (f) => f }).files.map((f) => f.content).join("\n");
    expect(tw).toContain("justify-evenly");
    expect(tw).toContain("text-balance");
    expect(tw).toContain("transform-3d");
  });
});

describe("Motion tokens", () => {
  test("W3C duration and cubicBezier become timing and easing variables", () => {
    const set = normalizeTokens({
      motion: {
        fast: { $type: "duration", $value: "0.15s" },
        standard: { $type: "cubicBezier", $value: [0.2, 0, 0, 1] },
      },
    });
    const vars = Object.fromEntries(set.collections[0]!.variables.map((v) => [v.name, v]));
    expect(vars["motion/fast"]).toMatchObject({ type: "duration", values: { [Object.keys(vars["motion/fast"]!.values)[0]!]: 150 } });
    expect(Object.values(vars["motion/standard"]!.values)[0]).toEqual({ easing: [0.2, 0, 0, 1] });
    expect(vars["motion/standard"]!.type).toBe("easing");
    expect(set.warnings.join("\n")).not.toContain("cubicBezier");
  });

  test("exported as ms durations and cubic-bezier()", () => {
    const data = {
      fileName: "Motion",
      collections: [
        {
          name: "Motion",
          modes: ["Value"],
          variables: [
            { name: "fast", type: "duration" as const, values: { Value: 150 } },
            { name: "standard", type: "easing" as const, values: { Value: "cubic-bezier(0.2, 0, 0, 1)" } },
          ],
        },
      ],
      styles: { colors: [], text: [], effects: [] },
    };
    const files = Object.fromEntries(exportTokenFiles(data as any, ["css", "dtcg"]).files.map((f) => [f.format, f.content]));
    expect(files.css).toContain("--fast: 150ms;");
    expect(files.css).toContain("--standard: cubic-bezier(0.2, 0, 0, 1);");
    const dtcg = JSON.parse(files.dtcg!);
    expect(dtcg.Motion.fast).toMatchObject({ $type: "duration", $value: "150ms" });
    expect(dtcg.Motion.standard).toMatchObject({ $type: "cubicBezier", $value: [0.2, 0, 0, 1] });
  });
});
