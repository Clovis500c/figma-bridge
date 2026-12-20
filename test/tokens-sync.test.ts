import { expect, test } from "bun:test";
import { normalizeTokens } from "../src/tokens";
import { exportTokenFiles } from "../src/tokens-export";
import { hex, installFigma, page } from "./figma-mock";

// Loaded at run time: plugin modules are typed against the Figma typings, not Bun's.
const lib = (name: string) => import(`../plugin/lib/${name}`) as Promise<any>;
const { designTokens } = await lib("tokens");
const { invalidateCaches } = await lib("util");

function setup() {
  invalidateCaches();
  return installFigma({
    pages: [page("P", [])],
    collections: [{ id: "c1", name: "Theme", modes: [{ modeId: "m1", name: "Light" }], defaultModeId: "m1" }],
    variables: [
      { id: "v1", name: "color/primary", resolvedType: "COLOR", valuesByMode: { m1: hex("#0D99FF", 1) }, variableCollectionId: "c1" },
      { id: "v2", name: "color/old", resolvedType: "COLOR", valuesByMode: { m1: hex("#FF0000", 1) }, variableCollectionId: "c1" },
      { id: "v3", name: "space/md", resolvedType: "FLOAT", valuesByMode: { m1: 16 }, variableCollectionId: "c1" },
    ],
    library: [{ key: "L1", name: "Brand", libraryName: "Brand kit", variables: [{ key: "k-blue", name: "brand/blue", resolvedType: "COLOR" }] }],
  });
}

const theme = (variables: unknown[]) => [{ name: "Theme", modes: ["Light"], variables }];

test("sync renames by id, updates, aliases a library variable and reports what is missing", async () => {
  const { variables } = setup();
  const r = await designTokens({
    sync: true,
    collections: theme([
      { id: "v1", name: "color/brand", type: "color", values: { Light: "#0D99FF" } },
      { name: "space/md", values: { "*": 24 } },
      { name: "color/link", values: { "*": { alias: "brand/blue" } } },
    ]),
  });
  expect(variables.find((v) => v.id === "v1")!.name).toBe("color/brand");
  expect(r.counts.variables).toMatchObject({ created: 1, renamed: 1 });
  expect(r.changed).toEqual(["color/primary → color/brand", "space/md", "color/link (new)"]);
  expect(r.missing).toEqual(["Theme/color/old"]);
  expect(variables.some((v) => v.name === "color/old")).toBe(true);
  const link = variables.find((v) => v.name === "color/link")!;
  expect(link.valuesByMode.m1).toEqual({ type: "VARIABLE_ALIAS", id: "lib-k-blue" });

  // Nothing changed: nothing reported. Then the confirmed deletion.
  const again = await designTokens({ sync: true, collections: theme([{ id: "v1", name: "color/brand", type: "color", values: { Light: "#0D99FF" } }, { name: "space/md", values: { "*": 24 } }, { name: "color/link", values: { "*": { alias: "brand/blue" } } }]) });
  expect(again.changed).toEqual([]);
  const del = await designTokens({ sync: true, deleteMissing: true, collections: theme([{ name: "space/md", values: { "*": 24 } }]) });
  expect(del.deleted).toEqual(["Theme/color/brand", "Theme/color/old", "Theme/color/link"]);
  expect(variables.map((v) => v.name)).toEqual(["space/md"]);
});

test("a library collection is never copied locally; a taken name is not renamed", async () => {
  setup();
  const r = await designTokens({ sync: true, collections: [{ name: "Brand", modes: ["Default"], variables: [{ name: "brand/blue", type: "color", values: { "*": "#0000FF" } }] }] });
  expect(r.library).toEqual(["Brand"]);
  expect(r.counts.collections.created).toBe(0);
  expect(r.warnings[0]).toContain("library collection");

  const taken = await designTokens({ sync: true, collections: theme([{ id: "v1", name: "space/md", type: "color", values: { Light: "#0D99FF" } }]) });
  expect(taken.warnings.some((w: string) => w.includes("that name is taken"))).toBe(true);
});

test("DTCG exports keep variable ids, and imports read them back", () => {
  const data = { collections: [{ name: "Theme", modes: ["Light"], variables: [{ name: "color/primary", id: "VariableID:1:2", type: "color" as const, values: { Light: "#0D99FF" } }] }], styles: { colors: [], text: [], effects: [] } };
  const [file] = exportTokenFiles(data as any, ["dtcg"]).files;
  const parsed = JSON.parse(file!.content);
  expect(parsed.Theme.color.primary.$extensions["figma-bridge"]).toEqual({ id: "VariableID:1:2" });
  expect(normalizeTokens(parsed).collections[0]!.variables[0]).toMatchObject({ name: "color/primary", id: "VariableID:1:2" });
});
