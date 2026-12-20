// Freeze benchmark in the open Figma file: `bun run bench` (plugin running, like `bun run test`).
// Works on a temporary page it deletes at the end; the file's first page is only read (findAll, find).
// For each case it prints the wall time seen by the agent, the longest stretch Figma could not repaint
// (blockMs) and the plugin's step timings (FIGMA_BRIDGE_PROFILE=1). Exits 1 when a case blocks Figma
// longer than --max-block ms (default 600): the regression guard for script freezes.
//   bun run bench [--max-block 600] [--json out.json] [--only create,modify]
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
};
const MAX_BLOCK = Number(arg("--max-block") ?? 600);
const ONLY = arg("--only")?.split(",");

const client = new Client({ name: "figma-bridge-bench", version: "1.0.0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: ["run", join(import.meta.dir, "..", "src", "server.ts")],
    stderr: "ignore",
    env: { ...process.env, FIGMA_BRIDGE_PROFILE: "1", FIGMA_BRIDGE_PLUGIN_SYNC: "0", FIGMA_BRIDGE_SNIPPETS: join(tmpdir(), `figma-bridge-bench-${process.pid}`) } as Record<string, string>,
  }),
);

type Call = { data: any; profile?: any; ms: number; isError: boolean };
async function call(name: string, args: Record<string, unknown>, timeoutMs = 120_000): Promise<Call> {
  const t0 = performance.now();
  const res = (await client.callTool({ name, arguments: args }, undefined, { timeout: timeoutMs })) as { content: { type: string; text?: string }[]; isError?: boolean };
  const texts = res.content.filter((c) => c.type === "text").map((c) => c.text ?? "");
  const parse = (t: string) => {
    try {
      return JSON.parse(t);
    } catch {
      return { text: t };
    }
  };
  const profile = texts.map(parse).find((d) => d && Array.isArray(d.profile))?.profile?.[0];
  return { data: parse(texts[0] ?? "null"), profile, ms: Math.round(performance.now() - t0), isError: !!res.isError };
}

// Measured from inside the script as well, so the numbers compare with plugins that cannot profile.
// Ticks through clientStorage, not setTimeout: Figma clamps chained timers to ~1 s in the background.
const METER = "let __l = Date.now(), __max = 0, __on = true; (function __t() { const n = Date.now(); if (n - __l > __max) __max = n - __l; __l = n; if (__on) figma.clientStorage.getAsync('figma-bridge-yield').then(__t, __t); })();";
const STOP = "__on = false; __max = Math.max(__max, Date.now() - __l);";
const script = (body: string) => `${METER}\n${body}\n${STOP}\nreturn Object.assign({ blockMs: __max }, typeof out === "object" ? out : {});`;

for (;;) {
  const { data } = await call("list_sessions", {});
  if (data.sessions?.length) {
    console.log(`Figma: ${data.sessions[0].fileName} (plugin v${data.sessions[0].pluginVersion})\n`);
    break;
  }
  console.log("… Waiting for Figma: run Plugins → Development → Figma Bridge");
  await Bun.sleep(2000);
}

const setup = await call("run_script", { code: `const p = figma.createPage(); p.name = "⚙ Figma Bridge bench (temp)"; return p.id` });
if (setup.isError) throw new Error(JSON.stringify(setup.data));
const PAGE = setup.data.result as string;
const page = `(await figma.getNodeByIdAsync(${JSON.stringify(PAGE)}))`;

// guard:false — one Figma API call the plugin cannot split; reported, not held to --max-block.
const CASES: { key: string; label: string; tool: string; guard?: boolean; args: () => Record<string, unknown> }[] = [
  {
    key: "create",
    label: "run_script: create 2,000 nodes",
    tool: "run_script",
    args: () => ({
      code: script(`const pg = ${page}; const root = figma.createFrame(); root.name = "Grid"; root.resize(600, 480); pg.appendChild(root);
for (let i = 0; i < 2000; i++) { const r = figma.createRectangle(); r.resize(10, 10); r.x = (i % 50) * 12; r.y = Math.floor(i / 50) * 12; root.appendChild(r); }
const out = { gridId: root.id };`),
    }),
  },
  {
    key: "modify",
    label: "run_script: modify 5,000 nodes",
    tool: "run_script",
    args: () => ({
      code: script(`const pg = ${page}; const more = figma.createFrame(); more.name = "More"; pg.appendChild(more);
for (let i = 0; i < 3000; i++) more.appendChild(figma.createRectangle());
const t0 = Date.now(); const rects = pg.findAllWithCriteria({ types: ["RECTANGLE"] });
for (const r of rects) { r.fills = [{ type: "SOLID", color: { r: 0.2, g: 0.5, b: 1 } }]; r.cornerRadius = 2; }
const out = { modified: rects.length, modifyMs: Date.now() - t0 };`),
    }),
  },
  {
    key: "findall",
    label: "run_script: findAll on the first page",
    tool: "run_script",
    guard: false,
    args: () => ({ code: script(`const all = figma.root.children[0].findAll(); const out = { nodes: all.length };`) }),
  },
  {
    key: "find",
    label: "find: TEXT layers of the first page",
    tool: "find",
    args: () => ({ type: ["TEXT"], pageId: "$FIRST", limit: 50 }),
  },
  {
    key: "json",
    label: "run_script: 20,000-item result",
    tool: "run_script",
    args: () => ({ code: `const out = []; for (let i = 0; i < 20000; i++) out.push({ id: "1:" + i, name: "Layer " + i, x: i * 1.5, tags: ["a", "b"] }); return out;` }),
  },
  {
    key: "png",
    label: "screenshot: 2,000-node frame at 2x",
    tool: "screenshot",
    args: () => ({ nodeId: gridId || "skip: run with the create case", scale: 2 }),
  },
  {
    key: "build",
    label: "build: 2,000 layers",
    tool: "build",
    args: () => ({
      parentId: PAGE,
      x: 0,
      y: 600,
      select: false,
      spec: { name: "Board", layout: "column", gap: 2, children: Array.from({ length: 40 }, (_, r) => ({ name: `Row${r}`, layout: "row", gap: 2, children: Array.from({ length: 49 }, () => ({ type: "rect", w: 10, h: 10, fill: "#3366FF" })) })) },
    }),
  },
];

let gridId = "";
let firstPage = "";
const rows: any[] = [];
try {
  firstPage = (await call("get_context", {})).data.pages[0].id;
  // Loading the page is Figma's own work, not what is measured.
  await call("run_script", { code: `await figma.root.children[0].loadAsync(); return true` });
  for (const c of CASES) {
    if (ONLY && !ONLY.includes(c.key)) continue;
    const args = c.args();
    if (args.pageId === "$FIRST") args.pageId = firstPage;
    const r = await call(c.tool, args);
    if (c.key === "create") gridId = r.data.result?.gridId ?? "";
    const p = r.profile ?? {};
    const blockMs = Math.max(Number(p.maxBlockMs) || 0, Number(r.data.result?.blockMs) || 0);
    rows.push({ case: c.key, label: c.label, guard: c.guard !== false, ok: !r.isError, totalMs: r.ms, blockMs, profile: r.profile ?? null, error: r.isError ? r.data.error ?? r.data : undefined });
    const steps = r.profile
      ? Object.entries(r.profile)
          .filter(([k, v]) => typeof v === "number" && !["total", "maxBlockMs"].includes(k))
          .map(([k, v]) => `${k} ${v}`)
          .join(" · ")
      : "(no plugin profile: plugin older than this server)";
    console.log(`${r.isError ? "✘" : blockMs > MAX_BLOCK && c.guard !== false ? "!" : "✔"} ${c.label.padEnd(40)} total ${String(r.ms).padStart(6)} ms   block ${String(blockMs).padStart(6)} ms`);
    console.log(`    ${r.isError ? JSON.stringify(r.data).slice(0, 300) : steps}`);
  }
} finally {
  // Figma may still be busy with the last case: retry until the page is gone.
  for (let attempt = 1; ; attempt++) {
    const r = await call("run_script", { code: `const p = ${page}; if (p) p.remove(); return !p || p.removed` }).catch((e) => ({ isError: true, data: String(e) }) as Call);
    if (!r.isError && r.data.result === true) break;
    if (attempt === 3) {
      console.log(`✘ Could not delete the bench page ${PAGE}: delete "⚙ Figma Bridge bench (temp)" by hand. ${JSON.stringify(r.data).slice(0, 200)}`);
      break;
    }
    await Bun.sleep(2000);
  }
}

const arg_json = arg("--json");
if (arg_json) writeFileSync(arg_json, JSON.stringify(rows, null, 2));
const slow = rows.filter((r) => r.ok && r.guard && r.blockMs > MAX_BLOCK);
const failed = rows.filter((r) => !r.ok);
console.log(`\n${slow.length ? `${slow.length} case(s) blocked Figma longer than ${MAX_BLOCK} ms: ${slow.map((r) => r.case).join(", ")}` : `No case blocked Figma longer than ${MAX_BLOCK} ms.`}`);
await client.close();
process.exit(slow.length || failed.length ? 1 : 0);
