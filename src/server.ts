import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { appendFileSync, mkdirSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { Bridge, BridgeError, callTarget } from "./bridge";
import { iconSvg, searchIcons } from "./icons";
import { imageInfo } from "./image";
import { generateCode, type IrNode } from "./codegen";
import { diagramSpec, parseDiagram } from "./diagram";
import { type Board, boardMermaid, planDiagramUpdate } from "./diagram-sync";
import { buildSpecMarkdown, registerGuides, type ToolDoc, workflowMarkdown } from "./guides";
import { exportRoblox } from "./roblox/export";
import { diffLayer, diffTrees, fileKeyFrom, FigmaRest, type RestNode, threadComments, TOKEN_HELP } from "./rest";
import type { ConnectEntry, FigmaComponent } from "./project/connect";
import { type ChangelogEntry, changelogs, planDocs } from "./project/docs";
import { planConnectExport, planProjectExport, writeMapAdditions, writePlan } from "./project/plan";
import { normalizeTokens } from "./tokens";
import { type ExportData, exportTokenFiles, type Format, FORMATS } from "./tokens-export";
import { importWeb } from "./web/import";
import { pairingEnabled, pairingToken } from "./pairing";
import { syncPlugin } from "./setup";
import { lintSpec } from "./spec-lint";
import { normalizePath, pointsPath } from "./vector-path";
import { deleteSnippet, getSnippet, listSnippets, loadLibrary, saveSnippet, SNIPPETS_DIR } from "./snippets";
import { version as VERSION } from "../package.json";

const PORT = Number(process.env.FIGMA_BRIDGE_PORT) || 3055;
const CHANNEL = process.env.FIGMA_BRIDGE_CHANNEL || "default";
const OUT_DIR = process.env.FIGMA_BRIDGE_OUT || join(tmpdir(), "figma-bridge");
const LOG_FILE = join(OUT_DIR, "bridge.log");
const MAX_OUTPUT_CHARS = 60_000;
const MAX_IMAGE_BYTES = 50 << 20;
const FIGMA_MAX_IMAGE_DIM = 4096;
const VIEW_MAX_DIM = 1568; // larger images are downscaled by the model anyway

mkdirSync(OUT_DIR, { recursive: true });
try {
  if (statSync(LOG_FILE).size > 5 << 20) truncateSync(LOG_FILE, 0);
} catch {}

// stdout is the MCP channel: logs go to stderr and to a file.
function log(line: string) {
  const text = `[${new Date().toISOString().slice(11, 23)}] ${line}`;
  console.error(text);
  try {
    appendFileSync(LOG_FILE, text + "\n");
  } catch {}
}

// Only plugins carrying this machine's token may connect (FIGMA_BRIDGE_PAIRING=0 turns it off).
let PLUGIN_TOKEN: string | undefined;
if (pairingEnabled()) {
  try {
    PLUGIN_TOKEN = pairingToken();
  } catch (e) {
    log(`Could not read or create the pairing token, plugins connect without it: ${(e as Error).message}`);
  }
}

const PROFILE = process.env.FIGMA_BRIDGE_PROFILE === "1";
const bridge = new Bridge({ port: PORT, channel: CHANNEL, version: VERSION, log, pluginToken: PLUGIN_TOKEN, profile: PROFILE });
bridge.start();

// Restarting the AI client updates the Figma plugin too: keep ~/.figma-bridge/plugin in step with this server.
// src/server.ts and dist/server.js both sit one level below the package root.
if (process.env.FIGMA_BRIDGE_PLUGIN_SYNC !== "0") {
  try {
    const target = process.env.FIGMA_BRIDGE_PLUGIN_DIR || join(homedir(), ".figma-bridge", "plugin");
    const status = syncPlugin(join(dirname(fileURLToPath(import.meta.url)), "..", "plugin"), target, VERSION, PLUGIN_TOKEN);
    if (status === "installed" || status === "updated") log(`Figma plugin ${status} to v${VERSION} in ${target}; reopen it in Figma`);
  } catch (e) {
    log(`Could not update the Figma plugin copy: ${(e as Error).message}`);
  }
}

// ─── Result helpers ─────────────────────────────────────────────────────────

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
type ToolResult = { content: Content[]; isError?: boolean };

function json(value: unknown): string {
  const text = JSON.stringify(value);
  if (text === undefined) return "null";
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  return JSON.stringify({
    truncated: true,
    totalChars: text.length,
    note: "Output too large; ask for less (smaller depth, a filter, or ids and names only).",
    preview: text.slice(0, MAX_OUTPUT_CHARS),
  });
}

const ok = (value: unknown): ToolResult => ({ content: [{ type: "text", text: json(value) }] });
const plain = (text: string): ToolResult => ({ content: [{ type: "text", text }] });

function failure(e: unknown): ToolResult {
  const out: Record<string, unknown> = { ok: false, error: (e as Error)?.message ?? String(e) };
  if (e instanceof BridgeError) {
    out.code = e.code;
    for (const key of ["line", "stack", "logs"] as const) if (e.details[key] !== undefined) out[key] = e.details[key];
  }
  return { content: [{ type: "text", text: json(out) }], isError: true };
}

async function track(name: string, summary: string, fn: () => Promise<ToolResult>): Promise<ToolResult> {
  const t0 = performance.now();
  try {
    const result = await fn();
    log(`${name} ok ${Math.round(performance.now() - t0)}ms ${summary}`);
    // FIGMA_BRIDGE_PROFILE=1: the step timings of each plugin command this tool sent, after the result.
    const profiles = PROFILE ? callTarget.getStore()?.profiles : undefined;
    if (profiles?.length) result.content.push({ type: "text", text: JSON.stringify({ profile: profiles }) });
    return result;
  } catch (e) {
    log(`${name} ERROR ${Math.round(performance.now() - t0)}ms ${summary} :: ${(e as Error)?.message ?? e}`);
    return failure(e);
  }
}

const oneLine = (s: string, max = 120) => s.replace(/\s+/g, " ").trim().slice(0, max);

async function readImageSource(source: string): Promise<Uint8Array> {
  const data = /^data:[^,]*?(;base64)?,(.*)$/is.exec(source);
  if (data) return new Uint8Array(data[1] ? Buffer.from(data[2]!, "base64") : Buffer.from(decodeURIComponent(data[2]!)));
  if (/^file:\/\//i.test(source)) source = fileURLToPath(source);
  if (/^https?:\/\//i.test(source)) {
    const res = await fetch(source, { signal: AbortSignal.timeout(30_000), redirect: "follow" });
    if (!res.ok) throw new BridgeError(`Download failed: HTTP ${res.status} for ${source}`, "DOWNLOAD");
    if (Number(res.headers.get("content-length")) > MAX_IMAGE_BYTES) throw new BridgeError("Remote image is too large", "TOO_LARGE");
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > MAX_IMAGE_BYTES) throw new BridgeError("Remote image is too large", "TOO_LARGE");
    return bytes;
  }
  const info = await stat(source).catch(() => null);
  if (!info?.isFile()) throw new BridgeError(`File not found: ${source}`, "BAD_ARGS");
  if (info.size > MAX_IMAGE_BYTES) throw new BridgeError(`Image is larger than ${MAX_IMAGE_BYTES >> 20} MB`, "TOO_LARGE");
  return new Uint8Array(await readFile(source));
}

/** Image bytes as the bridge payload; the plugin UI converts WEBP and oversized images. */
async function imagePayload(source: string) {
  return bytesPayload(await readImageSource(source), source);
}

function bytesPayload(bytes: Uint8Array, source: string) {
  const info = imageInfo(bytes);
  if (!info) throw new BridgeError(`Unsupported image (expected PNG, JPG, WEBP or GIF): ${source}`, "BAD_IMAGE");
  const needsTranscode = info.format === "webp" || Math.max(info.width, info.height) > FIGMA_MAX_IMAGE_DIM;
  return {
    b64: Buffer.from(bytes).toString("base64"),
    mime: info.mime,
    transcode: needsTranscode ? { maxDim: FIGMA_MAX_IMAGE_DIM } : undefined,
  };
}

/** build {type:"diagram", update:sectionId}: changes the layers the diagram made, keeps what the team added. */
async function updateDiagram(spec: Record<string, any>) {
  const board = await bridge.request<Board>("diagram_read", { nodeId: String(spec.update) }, 60_000);
  const key = spec.key ?? board.meta?.key ?? "diagram";
  let expanded: Record<string, any>;
  try {
    expanded = diagramSpec({ ...spec, key, name: spec.name ?? board.name });
  } catch (e) {
    throw new BridgeError((e as Error).message, "BAD_ARGS");
  }
  const kind = expanded.diagram.kind as string;
  const relayout = kind === "sequence" || kind === "gantt";
  const flow = relayout ? undefined : parseDiagram(String(spec.source)).direction;
  const plan = planDiagramUpdate(expanded, board, { relayout, axis: flow ? (flow === "LR" || flow === "RL" ? "y" : "x") : undefined });
  const applied = await bridge.request<{ updated: number; removed: number }>(
    "diagram_apply",
    { updates: plan.updates, remove: plan.remove, grow: { id: board.id, w: Math.max(expanded.w, plan.extent.w + 80), h: Math.max(expanded.h, plan.extent.h + 80) }, meta: { id: board.id, value: expanded.diagram } },
    60_000,
  );
  const ids: Record<string, string> = {};
  for (const n of board.nodes) if (n.key && !plan.remove.includes(n.id)) ids[n.key] = n.id;
  const warnings: string[] = [];
  let created = 0;
  const run = async (specs: Record<string, any>[], parentId: string) => {
    await prepareSpec(specs, "#111111");
    const r = await bridge.request<{ created?: number; keys?: Record<string, string>; warnings?: string[] }>("build", { spec: specs, parentId, select: false }, 90_000);
    Object.assign(ids, r.keys ?? {});
    created += r.created ?? 0;
    warnings.push(...(r.warnings ?? []));
  };
  for (const g of plan.create) await run(g.specs, g.parentId);
  // Connectors last: their ends may be layers that were just made.
  if (plan.connectors.length) await run(plan.connectors.map((c) => ({ ...c, from: ids[c.from] ?? c.from, to: ids[c.to] ?? c.to })), board.id);
  return {
    nodeId: board.id,
    kind,
    kept: plan.kept,
    updated: applied.updated,
    removed: applied.removed,
    created,
    teamLayersKept: plan.teamLayers,
    ...(warnings.length ? { warnings: warnings.slice(0, 50) } : {}),
  };
}

/** Resolves icons and image sources of a build spec on the server (the plugin has no network access). */
async function prepareSpec(spec: unknown, defaultColor: string) {
  const images: Record<string, Awaited<ReturnType<typeof imagePayload>>> = {};
  const jobs: Promise<void>[] = [];
  let n = 0;
  const walk = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(walk);
    // A diagram becomes a section of shapes and connectors before anything else.
    if (String(node.type ?? "").toLowerCase() === "diagram") {
      const expanded = diagramSpec(node);
      for (const k of Object.keys(node)) delete node[k];
      Object.assign(node, expanded);
    }
    // Vectors: any SVG path or a list of points becomes the M/L/Q/C/Z data Figma accepts.
    const kind = String(node.type ?? "").toLowerCase();
    if (kind === "vector" || kind === "path" || (!node.type && (typeof node.d === "string" || Array.isArray(node.points)))) {
      try {
        node.d = Array.isArray(node.points) ? pointsPath(node.points, { closed: !!node.closed, smooth: !!node.smooth }) : normalizePath(String(node.d ?? ""));
      } catch (e) {
        throw new BridgeError(`${node.name ?? "vector"}: ${(e as Error).message}`, "BAD_ARGS");
      }
      node.type = "vector";
      delete node.points;
      delete node.closed;
      delete node.smooth;
    }
    if (node.icon && !node.svg) {
      const size = typeof node.size === "number" ? node.size : 24;
      jobs.push(iconSvg(String(node.icon), size, typeof node.color === "string" ? node.color : defaultColor).then((svg) => void (node.svg = svg)));
    }
    if (node.src && !node.imageKey) {
      const key = `img${n++}`;
      jobs.push(imagePayload(String(node.src)).then((img) => void (images[key] = img)));
      node.imageKey = key;
      delete node.src;
    }
    // Image paints: fill:{image:"https://…", fit:"cover"}.
    for (const field of ["fill", "stroke"]) {
      for (const paint of Array.isArray(node[field]) ? node[field] : [node[field]]) {
        if (!paint || typeof paint !== "object" || typeof paint.image !== "string" || paint.imageKey) continue;
        const key = `img${n++}`;
        jobs.push(imagePayload(paint.image).then((img) => void (images[key] = img)));
        paint.imageKey = key;
        delete paint.image;
      }
    }
    if (Array.isArray(node.children)) node.children.forEach(walk);
    if (Array.isArray(node.variants)) node.variants.forEach(walk);
    if (Array.isArray(node.slides)) node.slides.forEach(walk);
    if (node.base) walk(node.base);
  };
  walk(spec);
  await Promise.all(jobs);
  return images;
}

const safeName = (s: string) => s.replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "node";

// Kept short on purpose: several clients cut server instructions at about 2 000 characters. The details live in
// WORKFLOW and GUIDES, served by the guide tool and the figma-bridge://docs resources.
const INSTRUCTIONS = [
  "Figma Bridge drives the user's Figma desktop app through a local plugin. No rate limits: iterate freely.",
  "1. get_context first, then get_design_system when the file has styles, variables or components: reuse them (style:, var:, {component}) instead of raw values.",
  "2. New UI → build, one call per screen or section, with auto-layout. Existing design → find/describe it first, then build into it (parentId) or run_script.",
  "3. Verify → screenshot {returnImage:true} and audit, then fix. To reproduce a mockup: compare {nodeId, reference}, fix the largest regions, compare again until mismatchPercent stops dropping.",
  "4. checkpoint {action:'save'} before risky edits to existing work. Each command is one Ctrl+Z step for the user.",
  "Read build's warnings: they name every property it ignored or converted, with the right name.",
  "Long run_script work: for…of loops or await utils.each(items, fn), never forEach over thousands of layers: loops pause on their own so Figma never freezes.",
  "Name every layer by its role (Header, CardList, Title, PrimaryButton; components as Category/Variant), never Frame 12: names become class names in code.",
  "Target unclear → wait_for_selection. No file connected → ask the user to run Plugins → Development → Figma Bridge in Figma; versionMismatch in list_sessions → ask them to reopen it.",
  "Full reference: the guide tool, topics workflow, build-spec, run-script, code, figjam-slides, naming, roblox.",
];

/** The long form of the workflow, for the guide tool and the workflow resource. */
const WORKFLOW = [
  "1. get_context, then get_design_system when the file has styles, variables or components: reuse them instead of raw values. find locates layers by name, text, type, style or component across pages.",
  "2. New UI → build (one call per screen or section, with auto-layout; grid, rich text spans, component sets with variants, prototype reactions). Editing existing design → describe it first, then build into it (parentId) or run_script.",
  "3. Design system → design_tokens writes variables (with Light/Dark modes) and styles from simple JSON, W3C tokens or a Tailwind theme; build uses them via var:, style: and modes. design_tokens {action:'export'} writes them back as CSS, Tailwind, SCSS, TS or DTCG. design_tokens {action:'sync', path} brings code-side changes back (renames, new tokens, values, aliases).",
  "4. Verify → screenshot with returnImage:true, and audit to catch contrast, overflow and naming issues. Fix, then check again. audit {scope:'design-system'} scores the file's design system; audit {fix:true} binds raw values to variables and styles.",
  "Reproduce a mockup or screenshot: build it at the mockup's size → compare {nodeId, reference, returnImage:true} → fix the largest regions → compare again until mismatchPercent stops dropping.",
  "5. Before risky changes to existing work → checkpoint {action:'save'}; restore if the result is worse, or checkpoint {action:'diff'} to list what changed since (layers added, removed, changed; no token needed). Each command is one Ctrl+Z step for the user.",
  "build checks the spec before running it: CSS-style names (borderRadius, backgroundColor, fontSize), units (\"16px\"), \"100%\" sizes and rgb() colors are converted and reported; unknown properties are reported with the closest valid name. Fix the spec when warnings say something was ignored.",
  "Existing website or HTML → import_web turns it into editable auto-layout frames (one per viewport); then compare against the returned reference screenshot.",
  "When the target is unclear, wait_for_selection asks the user to pick it in Figma. prototype links screens, annotate leaves Dev Mode notes, export_code turns a frame into code; give it projectPath to reuse the project's components and tokens. export_code {connect:true} links components to code (Code Connect, drift, parity) and {docs:true} writes a page per component (guide code).",
  "FigJam: build {type:'diagram', source:<Mermaid>} lays out flowchart, state, ER, sequence and gantt diagrams with layers that never overlap; the same spec with update:'<section id>' changes it in place, keeps the team's stickies and moves new layers off them; describe {nodeId, format:'mermaid'} reads any board back.",
  "Drawing: build vectors take SVG paths or points, text on a path, variable-width strokes, brushes and hand-drawn wobble (guide build-spec).",
  "Long work never freezes Figma: run_script loops and long commands (build, audit, describe, export_code) pause every 250 ms so the canvas keeps repainting. In run_script, write for…of or await utils.each(items, fn) instead of forEach for thousands of layers (guide run-script).",
  "Icons: search_icons, then insert_icon or {icon:'set:name'} in build. Save helpers you will reuse with the snippets tool.",
  "The user can cancel a command from the plugin (code CANCELLED): build stops, a script may still finish, so check the file before retrying.",
  "With FIGMA_TOKEN set: comments reads and posts file comments pinned to layers, versions lists the history and diffs a version against now.",
  "Prompts new-screen, apply-design-system, reproduce-screenshot, import-website, figma-to-code, audit-and-fix and figma-to-roblox are ready-made workflows.",
  "If no file is connected, tell the user to run Plugins → Development → Figma Bridge in Figma (Ctrl+Alt+P re-runs it). If list_sessions reports versionMismatch, ask them to reopen or update the plugin. If the error mentions the pairing token, ask them to close and reopen the plugin.",
];

const RUN_SCRIPT_GUIDE = [
  "run_script runs the body of an async function in the plugin main thread: `figma` global, top-level await, `return` a small JSON value (nodes come back as {id,name,type}). console.log is returned as `logs`.",
  "Helpers: utils.loadFonts('Inter:Bold', …), utils.node(id), utils.page(name), utils.hex('#hex'), utils.solid('#hex', opacity?), utils.build(spec, {parentId}), utils.describe(nodeOrId, depth), await utils.each(items, fn) / utils.map(items, fn).",
  "Freezes: the plugin shares Figma's thread, so synchronous work freezes the canvas. Every for / for…of / while / do loop of the script (and of async functions in it) pauses on its own every 250 ms, so Figma keeps repainting. Callbacks of forEach, map, filter or sort cannot pause: for long lists write a for…of loop or await utils.each(nodes, fn) instead. A one-line loop body without braces pauses only when it ends with ';'.",
  "A single big API call (findAll on a huge page, exportAsync) cannot be split: prefer findAllWithCriteria({types}), and a node or page instead of the whole file.",
  "lib.<name>(args) runs a snippet saved with the snippets tool: save anything you write twice.",
  "Rules: load fonts before editing text; pages load on demand (await figma.setCurrentPageAsync / getNodeByIdAsync); keep results small (ids and names, not whole nodes).",
  "Errors come back as {ok:false, error, line, stack}. Cancel in the plugin or a timeout stops the script at its next loop pause; work done before stays in the file, so check it before retrying.",
  "Prefer build for new layouts: one declarative call instead of many imperative steps.",
  "Recent Plugin API (2026) you may not know: componentNode.createSlot() / SlotNode; figma.listAvailableShaders() + importShaderById() and {type:'SHADER'} paints/effects; figma.motion.figmaAnimationStyles(), node.applyAnimationStyle(styleId, {duration}), node.timelines, exportAsync({format:'MP4'|'GIF'|'WEBM'}); fontName.variationSettings + figma.getFontFamilyVariationAxes(family); textWrapStyle 'BALANCE'|'PRETTY'; primaryAxisAlignItems 'SPACE_EVENLY'|'SPACE_AROUND'; layoutWrap on vertical frames; figma.util.rgba('oklch(…)') keeps sourceColor; node.transform3d / transformOrigin / scene3d (beta); NOISE, TEXTURE, GLASS and progressive blur effects; variables of type TIMING and EASING.",
];

const NAMING_GUIDE = [
  "Give every layer you create a professional name for its role, as a design system or a developer would: Screen, Header, Navbar, Sidebar, Section, Container, Card, CardList, Row, Grid, Title, Subtitle, Description, Label, Price, PrimaryButton, Icon, Avatar, Badge, Input, Divider, Background.",
  "Components: Category/Variant (Button/Primary, Icon/Search). Never leave Frame 12, Rectangle 3 or a text named after its content.",
  "Names become class and component names in export_code and instance names in export_roblox. build names unnamed layers by role, and audit {fix:true} renames default names.",
];

const CODE_GUIDE = [
  "export_code {projectPath, nodeId} writes nothing: read the plan (stack, components used, unmatched instances, token sources), then call again with write:true.",
  "Instances become the project's components when names match (Button, AppButton, UserAvatar for Avatar), through figma-bridge.map.json, or through the project's Code Connect files (*.figma.tsx): a link by node id survives renames.",
  "export_code {projectPath, connect:true} links the file's components (nodeId: a page, section or set limits it) to code. React projects get Name.figma.tsx Code Connect files; Vue and Svelte get figma-bridge.map.json entries. write:true adds them; existing files are kept unless overwrite:true; map entries already there are never changed.",
  "connect statuses: connected (a Code Connect file or map entry already links it), new (matched by name, file planned), unmapped (no code component: map it or rename it), ignored (map entry with ignore:true). coverage.percent counts connected + new; codeOnly lists project components no Figma component maps to.",
  "drift: Figma properties or variant options with no code prop or value, code values no Figma variant shows, required code props with no Figma property, and Code Connect files that read properties or options Figma no longer has (or miss new ones). Fix it in Figma or code, or add figma-bridge.map.json props/values.",
  "parity, per resting variant (hover and pressed are skipped): height, padding (only the sides code sets), gap, radius, font size and weight, read from cva/Tailwind classes, a Vue/Svelte <style>, styled-components or Name.module.css. Notes flag Figma variables with no project token of the same name, raw colors that are no token, targets under 24px, text contrast under 4.5:1 and clickable <div>s.",
  "After connect write:true, publish to Dev Mode from the project: npx figma connect publish (needs @figma/code-connect and a Figma access token). Without the file key (plugins installed from the Community don't get it) URLs say FILE_KEY: replace it with the key from the file's link.",
  "export_code {docs:true} writes one Markdown page per component and an index: properties, a variants table (size, padding, gap, radius, fill, tokens), tokens with the variants that use them, text styles, accessibility, and with projectPath the code import, drift and parity. With FIGMA_TOKEN, a changelog: what changed in each component between the last versions (history, default 10), moves on the canvas left out. projectPath + write:true puts the pages in outDir (default docs/components); existing pages are kept unless overwrite:true.",
];

const ROBLOX_GUIDE = [
  "export_roblox turns a frame into a ScreenGui (.rbxmx + Luau for execute_luau + PNG assets), in scale only (no offsets) with PascalCase names (ShopGui, ItemCard, TitleLabel, BuyButton).",
  "With a Roblox Studio MCP: upload the assets (unless upload:true did it), replace the rbxassetid://PENDING_n placeholders in the Luau, run it with execute_luau and check a Studio screenshot against screenshot {returnImage:true} of the frame.",
  "Roblox UI written by hand follows the same rules: UDim2.fromScale, scale padding and gaps, UIStroke ScaledSize, TextScaled + UITextSizeConstraint, UIAspectRatioConstraint on the root, PascalCase role names.",
  "The figma-to-roblox prompt is the whole workflow.",
];

/** Every node type and property: the build-spec guide. The tool description leaves out FigJam and Slides. */
const BUILD_SPEC = `Create a whole layout in ONE call from a declarative spec. Fonts load automatically, icons are fetched, images loaded. Much faster and safer than run_script for new UI.
Node: {type?, name?, ...props, children?: Node[]}. Name layers by role (Header, Card, CardList, Title, Description, PrimaryButton, Icon); unnamed layers get a role name (Container, Row, Card, Title, Label, Button, Icon, Divider…). type is inferred (text/spans→text, icon→icon, src→image, component→instance, variants→componentSet, else frame). Types: frame, component, componentSet, slot, text, rect, ellipse, line, vector (paths, text on a path, brushes: guide build-spec), icon, image, svg, instance.
FRAME: layout "row"|"column"|"grid" (auto-layout; omit for free positioning), gap (number|"auto"), padding (n | [v,h] | [t,r,b,l]), align (cross axis: start|center|end|baseline), justify (main axis: start|center|end|between|evenly|around), wrap (rows and columns), rowGap, clip. Frames have no fill unless set.
GRID: layout:"grid", columns (count | tracks like [200,"1fr","2fr","hug"]), rows (same; default: enough rows, hugging), columnGap, rowGap (or gap). Children: span:[rows,cols] or colSpan/rowSpan, cellAlign/cellValign. Give the grid a w for "fr" columns.
SIZE: w / h: number (fixed) | "fill" (stretch inside an auto-layout parent) | "hug". Auto-layout frames hug by default. grow:true. minW/maxW/minH/maxH (auto-layout frames and their children). absolute:true with x/y inside auto-layout; x/y for children of free frames.
TEXT: text, font ("Inter" | "Inter:Bold"), weight (400|500|600|700, a style name, or 550 on variable fonts), axes ({wdth:90, slnt:-10} on variable fonts, see list_fonts), size, color, lineHeight (1.5 | 24 | "150%"), letterSpacing (px | "2%"), align (left|center|right|justify), case (upper|lower|title), decoration (underline|strike), maxLines, textWrap (balance|pretty), textStyle "style:Name". Give w:"fill" or a number to wrap text.
RICH TEXT: spans:[{text:"Read the "},{text:"docs",weight:600,color:"#0D99FF",link:"https://…"}] instead of text; a span may set font, weight, size, color, decoration, case, link.
PAINT (fill, stroke, color): "#RRGGBB[AA]", "oklch(0.62 0.19 255)", "color(display-p3 1 0.2 0.1)", "hsl(…)" (the color space is kept), "style:<paint style>", "var:<color variable>", {gradient:["#a","#b"], angle:90, type?:"radial"}, {image:"https://…"|path, fit:"fill"|"fit"|"crop"|"tile"}, {shader:"<shader>", props:{…}}, null, or an array (last on top). stroke + strokeWidth (n | [t,r,b,l]) + strokeAlign (inside|center|outside) + strokeDash [dash,gap].
EFFECTS: radius (n | [tl,tr,br,bl] | "var:x"), opacity, shadow (true | {x,y,blur,spread,color} | [...] | "style:Name"), blur / backgroundBlur (n | progressive {radius, start, direction:"down"|"up"|"left"|"right"}), noise (true | {size, density, color, type:"mono"|"duo"|"multi"}), texture (true | {size, radius}), glass (true | {light, refraction, depth, dispersion, frost}), shader ("<shader>" | {name, props}: get_design_system include:["shaders"]), rotation, visible.
3D (beta): rotateX/rotateY/rotateZ (degrees), translateZ, origin ("center" | ["50%","0%"]); perspective (px) and preserve3d on the parent frame. MOTION: animation:"<style>" | {style, duration, delay} (see the motion tool).
VECTOR (editable paths, Figma Draw): {type:"vector", d:"M0 0 C40 0 60 80 100 80" (any SVG path: relative, arcs, S/T are converted) | points:[[0,0],[50,40],[100,0]] + smooth?:true (a curve through the points) + closed?, windingRule?:"evenodd", stroke, strokeWidth, cap?:"round"; fill only when closed}. Text on a path: textPath:{text:"…", font?, size?, start?:0..1, segment?:0} (fill/color then color the text). Any vector, line or shape: strokeProfile:"taper"|"wedge"|"eye"|"quarter-taper"|"mirrored-taper"|[[position,width],…] (variable width, width as a fraction of strokeWidth), brush:"heist"|"noir"|"epic"|"bubblegum"|"shoegaze"|… | {name, direction?, gap?, wiggle?, sizeJitter?, angularJitter?, rotation?}, dynamic:{frequency?, wiggle?, smoothen?} (hand-drawn wobble). Pattern fill: fill:{pattern:"<key or node id of the tile>", tile?:"rect"|"hex"|"vertical-hex", scale?, spacing?:[x,y], align?} (Figma 2026 builds may refuse pattern fills from plugins: a warning). Open paths get a centered stroke. Older Figma: a warning, the path is still drawn.
ICON: {icon:"lucide:house", size:20, color:"#111"} (any Iconify set). IMAGE: {src:"C:/img.png" | "https://…", w, h, fit:"fill"|"fit"|"crop"|"tile"}. SVG: {svg:"<svg…>"}.
INSTANCE: {component:"Button" | node id | library key, props:{Variant:"Primary", Label:"Buy"}, text:{"Label layer name":"Buy"}, slots:{"Content":[…nodes]}}.
SLOT: {type:"slot", name:"Content", layout, children (default content), min?, max?, stretch?} inside a component: a freeform area that instances fill with slots:{Content:[…]}.
COMPONENT SET: {type:"componentSet", name:"Button", base:{shared frame spec}, variants:[{props:{Variant:"Primary",Size:"M"}, fill:"#0D99FF", children:[…]}, …], properties:{Label:"Button", "Show icon":{type:"boolean",default:true}, Icon:{type:"instance",default:"Icon/Star"}}}. One component per variant, combined as variants.
On a layer inside a component: bind:"Label" links a text to a text property (created if missing); bind:{visible:"Show icon"} or {mainComponent:"Icon"} for the others. type:"component" takes properties too.
PROTOTYPE: reactions:[{trigger:"click", action:"navigate", to:"Details", transition:"smart", duration:300}] on any layer (see the prototype tool).
SECTION: {type:"section", name, children (placed with x/y), w?, h?} (wraps its children when no size).
FIGJAM files: {type:"sticky", text, color:"yellow"|"blue"|…|"#hex", wide?}, {type:"shape", shape:"rounded"|"square"|"ellipse"|"diamond"|"database"|"hexagon"|…, text, w, h, fill, stroke}, {type:"connector", from, to, label?, line:"elbowed"|"straight"|"curved", dashed?, endArrow?:"arrow"|"none"} (from/to: layer name, key or id; any node can set key:"a"), {type:"table", rows:[["Name","Role"],["Ada","Eng"]]}, {type:"codeBlock", code, language:"typescript"}.
DIAGRAM (FigJam): {type:"diagram", source:"flowchart LR\\n A[Start] --> B{Valid?}\\n B -->|yes| C(Done)\\n B -.->|no| A", as?:"shapes"|"stickies", name?} lays out Mermaid: flowchart (shapes [] () {} (()) [()] {{}}, edges --> --- -.-> ==> with |labels|, subgraphs → sections), stateDiagram-v2 ([*], composite states, <<choice>>), erDiagram (attributes, cardinalities), sequenceDiagram (participants, messages, notes) and gantt (YYYY-MM-DD, durations, after, done/active/crit/milestone). Update in place: same spec plus update:"<section id>": changes only the layers the diagram made, keeps the team's stickies and links. Layers never overlap: a subgraph's section moves clear of nodes outside it, and an update moves new layers off what stays (the team's stickies, nodes they moved). Read back: describe {nodeId, format:"mermaid"}.
SLIDES files: {slides:[{name, fill?, children:[…]}, …]} or {type:"slide", …}: one 1920×1080 slide per entry, children placed with x/y or auto-layout.
gap/padding/radius accept "var:<number variable>". MODES: modes:{"Theme":"Dark"} sets a collection's variable mode on a frame and its children.
Example: {"name":"Card","layout":"column","w":320,"padding":24,"gap":12,"fill":"#FFFFFF","radius":16,"shadow":true,"children":[{"text":"Pro plan","size":20,"weight":600},{"text":"Everything you need","color":"#6B7280","w":"fill"},{"layout":"row","gap":8,"align":"center","children":[{"icon":"lucide:check","size":16,"color":"#16A34A"},{"text":"Unlimited projects"}]}]}
Returns {rootId, ids:{layerName:id}, created, warnings}. warnings lists every property that was ignored (with the closest valid name) or converted from CSS habits (borderRadius → radius, "16px" → 16): read it. The result is selected and zoomed to unless select:false.`;

const BOARD_LINES = BUILD_SPEC.split("\n").filter((l) => /^(FIGJAM files|DIAGRAM \(FigJam\)|SLIDES files|VECTOR \(editable paths, Figma Draw\)):/.test(l));
const BUILD_DESCRIPTION = BUILD_SPEC.split("\n")
  .map((l) => (l === BOARD_LINES[0] ? 'FIGJAM and SLIDES: stickies, shapes, connectors, tables, code blocks, Mermaid diagrams and slides, see guide {topic:"figjam-slides"}.' : l))
  .filter((l) => !BOARD_LINES.includes(l))
  .join("\n");

const bullets = (title: string, lines: string[]) => [`# ${title}`, "", ...lines.map((l) => `- ${l}`), ""].join("\n");

/** Guide topics, served by the guide tool. */
const GUIDES: Record<string, () => string> = {
  workflow: () => workflowMarkdown([INSTRUCTIONS[0]!, ...WORKFLOW, ...NAMING_GUIDE], toolDocs),
  "build-spec": () => buildSpecMarkdown(BUILD_SPEC),
  "run-script": () => bullets("run_script", RUN_SCRIPT_GUIDE),
  "figjam-slides": () => buildSpecMarkdown(["Nodes for FigJam boards and Slides decks, used in build like any other node.", ...BOARD_LINES].join("\n")),
  naming: () => bullets("Layer names", NAMING_GUIDE),
  code: () => bullets("Design to code (export_code)", CODE_GUIDE),
  roblox: () => bullets("Figma to Roblox", ROBLOX_GUIDE),
};

// ─── MCP server ─────────────────────────────────────────────────────────────

const server = new McpServer(
  { name: "figma-bridge", version: VERSION },
  {
    instructions: INSTRUCTIONS.join("\n"),
  },
);

// Every tool takes an optional {file}: the call goes to that connected file without changing the selected one,
// so an agent can work on several files at once (calls to different files run in parallel).
const SESSION_TOOLS = new Set(["list_sessions", "select_session", "guide"]);
// FIGMA_BRIDGE_DISABLE_TOOLS=export_roblox,comments hides tools a user never needs, to keep the agent's context small.
const DISABLED_TOOLS = new Set((process.env.FIGMA_BRIDGE_DISABLE_TOOLS ?? "").split(/[\s,]+/).filter(Boolean));
const registerTool = server.registerTool.bind(server) as (...args: any[]) => unknown;
const toolDocs: ToolDoc[] = [];
(server as any).registerTool = (name: string, config: { title?: string; description?: string; inputSchema?: Record<string, z.ZodTypeAny> }, handler: (args: any, extra: unknown) => unknown) => {
  if (DISABLED_TOOLS.has(name) && name !== "guide") return;
  toolDocs.push({ name, title: config.title, description: config.description ?? "" });
  if (SESSION_TOOLS.has(name)) return registerTool(name, config, handler);
  const inputSchema = {
    ...config.inputSchema,
    file: z.string().optional().describe("Target file name or session id when several files are connected (default: the selected file)"),
  };
  return registerTool(name, { ...config, inputSchema }, (args: Record<string, unknown>, extra: unknown) => {
    const { file, ...rest } = args ?? {};
    return callTarget.run({ file: typeof file === "string" && file ? file : undefined }, () => handler(rest, extra));
  });
};

server.registerTool(
  "run_script",
  {
    title: "Run Figma Plugin API script",
    description:
      "Execute JavaScript in the Figma plugin main thread (full Plugin API via `figma`). The code is the body of an async " +
      "function: use top-level await and `return` the output (JSON-serialized; a single expression is returned automatically). " +
      "Helpers: utils.loadFonts, utils.node, utils.page, utils.hex, utils.solid, utils.build, utils.describe, utils.each, utils.map; lib.<snippet>(args). " +
      "Loops pause every 250 ms so Figma never freezes: for long lists use for…of or await utils.each(items, fn), not forEach/map callbacks. " +
      "console.log is captured. On error returns {ok:false, error, line, stack}. Prefer build for creating new layouts. " +
      "Load fonts before editing text; pages load on demand (await figma.setCurrentPageAsync / getNodeByIdAsync); return ids and names, not whole nodes. " +
      "Cancel in the plugin (code CANCELLED) or a timeout stops the script at its next loop iteration: check the file before retrying.",
    inputSchema: {
      code: z.string().min(1).describe("Script body, e.g. `const f = figma.createFrame(); f.name = 'Card'; return f.id`"),
      timeoutMs: z.number().int().min(1_000).max(120_000).optional().describe("Default 30000, max 120000"),
    },
  },
  ({ code, timeoutMs }) =>
    track("run_script", oneLine(code), async () => {
      const t0 = performance.now();
      const { hash, lib } = loadLibrary();
      const run = () => bridge.request<{ result: unknown; logs?: string[] }>("run_script", { code, lib, libHash: hash }, timeoutMs ?? 30_000);
      // The hub drops the sources once a plugin holds this hash; a plugin that lost them answers NEED_LIB before
      // running anything, and the hub forgets the hash, so the retry carries them.
      const out = await run().catch((e) => {
        if (e instanceof BridgeError && e.code === "NEED_LIB") return run();
        throw e;
      });
      return ok({ ok: true, result: out.result ?? null, ...(out.logs ? { logs: out.logs } : {}), ms: Math.round(performance.now() - t0) });
    }),
);

server.registerTool(
  "build",
  {
    title: "Build a layout from a JSON spec",
    description: BUILD_DESCRIPTION,
    inputSchema: {
      // A plain open object keeps the schema portable (Gemini/Antigravity reject propertyNames and anyOf on some versions).
      spec: z.object({}).passthrough().describe("Root node: {name, layout, children:[...], ...}. Several roots: wrap them in a frame or call build again."),
      parentId: z.string().optional().describe("Parent frame (default: current page)"),
      x: z.number().optional().describe("Position of the root on the page (default: viewport center)"),
      y: z.number().optional(),
      defaults: z
        .object({ font: z.string().optional(), color: z.string().optional(), size: z.number().optional() })
        .optional()
        .describe('Default text font family, color and size, e.g. {"font":"Inter","color":"#111111","size":14}'),
      select: z.boolean().optional().describe("Select and zoom to the result (default true)"),
    },
  },
  (args) =>
    track("build", typeof (args.spec as any).name === "string" ? (args.spec as any).name : "spec", async () => {
      const root = args.spec as Record<string, any>;
      if (String(root.type ?? "").toLowerCase() === "diagram" && typeof root.update === "string") return ok(await updateDiagram(root));
      // Before prepareSpec, which swaps src and icon for image data and SVG markup.
      let lint: { warnings: string[] } = { warnings: [] };
      try {
        lint = lintSpec(args.spec);
      } catch (e) {
        log(`spec check failed: ${(e as Error).message}`); // never block a build on the checker itself
      }
      const images = await prepareSpec(args.spec, args.defaults?.color ?? "#111111");
      const out = await bridge.request<Record<string, unknown>>("build", { ...args, images }, 90_000);
      const warnings = [...lint.warnings, ...((out?.warnings as string[] | undefined) ?? [])];
      return ok(warnings.length ? { ...out, warnings } : out);
    }),
);

server.registerTool(
  "describe",
  {
    title: "Outline a node tree",
    description:
      "Compact outline of a node and its children, one line per layer: type, name, id, size, auto-layout, fills, text, font, " +
      "styles, variables, component info. Default target: selection, else the current page. Use it before editing an existing design. " +
      'format:"mermaid" reads a FigJam board or section (shapes, stickies, connectors, sections) back as Mermaid.',
    inputSchema: {
      nodeId: z.string().optional(),
      format: z.enum(["outline", "mermaid"]).optional().describe('"mermaid": a FigJam diagram as Mermaid source'),
      depth: z.number().int().min(0).max(12).optional().describe("Levels of children, default 3"),
      maxNodes: z.number().int().min(10).max(2000).optional().describe("Default 300"),
    },
  },
  (args) =>
    track("describe", args.nodeId ?? "(selection)", async () => {
      if (args.format === "mermaid") {
        const board = await bridge.request<Board & { truncated?: boolean }>("diagram_read", { nodeId: args.nodeId }, 60_000);
        const m = boardMermaid(board);
        return ok({ nodeId: board.id, name: board.name, ...m, ...(board.truncated ? { truncated: true } : {}) });
      }
      const r = await bridge.request<{ outline: string; nodes: number; truncated: boolean }>("describe", args, 30_000);
      return plain(r.outline + (r.truncated ? `\n(truncated after ${r.nodes} layers: use a nodeId, lower depth or raise maxNodes)` : ""));
    }),
);

server.registerTool(
  "find",
  {
    title: "Find layers",
    description:
      "Search layers across all pages (or one page / subtree) by name, text content, type, style name or component. " +
      'Strings match as case-insensitive substrings, or as a regex when written "/pattern/flags". Filters combine (AND). ' +
      "Returns {total, matches:[{id, name, type, page, path, text?}], truncated}. Use it to locate layers before describe, build into them or run_script.",
    inputSchema: {
      name: z.string().optional().describe('Layer name, e.g. "button" or "/^Card \\d+$/"'),
      text: z.string().optional().describe("Text content of TEXT layers"),
      type: z.array(z.string()).optional().describe('Node types, e.g. ["FRAME","INSTANCE","TEXT","COMPONENT","COMPONENT_SET","SECTION"]'),
      style: z.string().optional().describe("Name of a paint, text or effect style the layer uses"),
      component: z.string().optional().describe("Instances of this component or component set (name, id or key)"),
      pageId: z.string().optional().describe("Only this page"),
      parentId: z.string().optional().describe("Only inside this layer"),
      limit: z.number().int().min(1).max(500).optional().describe("Max matches returned, default 50"),
    },
  },
  (args) =>
    track("find", oneLine(JSON.stringify(args)), async () => ok(await bridge.request("find", args, 60_000))),
);

server.registerTool(
  "get_design_system",
  {
    title: "List styles, variables and components",
    description:
      "The file's local color/text/effect styles, variables (with default-mode values) and components (with variant props). " +
      "Reuse them in build via \"style:Name\", \"var:Name\" and {component:\"Name\"}.",
    inputSchema: {
      include: z
        .array(z.enum(["colors", "text", "effects", "variables", "components", "shaders", "animations"]))
        .optional()
        .describe('Default: colors, text, effects, variables, components. "shaders" and "animations" (Motion styles) are opt-in'),
      limit: z.number().int().min(1).max(2000).optional().describe("Max items per list, default 300"),
    },
  },
  (args) => track("get_design_system", (args.include ?? ["all"]).join(","), async () => ok(await bridge.request("get_design_system", args, 60_000))),
);

server.registerTool(
  "design_tokens",
  {
    title: "Write or export the design system",
    description: `WRITE (give tokens): create or update variable collections (with modes such as Light/Dark) and paint, text and effect styles. Idempotent: matched by name, so re-run it to change values. Returns counts of created and updated items.
Accepted formats (auto-detected, or set format):
SIMPLE: {"collections":[{"name":"Theme","modes":["Light","Dark"],"variables":{"color/primary":{"Light":"#0D99FF","Dark":"#2AA5FF"},"space/md":16,"radius/card":12,"color/link":"{color/primary}","flag/beta":true,"font/body":"Inter"}}],
 "styles":{"colors":{"Brand/Primary":"var:color/primary","Brand/Hero":{"gradient":["#0D99FF","#7C3AED"]}},"text":{"Heading/H1":{"font":"Inter","weight":700,"size":32,"lineHeight":1.2,"letterSpacing":"-1%"}},"effects":{"Shadow/Card":{"y":4,"blur":16,"color":"#0000001F"}}}}
 A scalar applies to every mode; an object keys values by mode. "{name}" or "var:name" is an alias. Detailed form: {"type":"color|number|string|boolean","values":{...},"description","scopes":["FRAME_FILL",...]}.
W3C: design tokens with $value/$type (color, dimension, number, fontFamily, fontWeight, duration, typography → text style, shadow → effect style, gradient → paint style). Values go to \`mode\`; $extensions.modes {"Dark": value} adds other modes.
TAILWIND: {theme:{colors, spacing, borderRadius, fontSize, extend}} → color/*, spacing/*, radius/*, font-size/* variables and text/* styles.
Use them in build with "var:color/primary", "style:Heading/H1", and modes:{"Theme":"Dark"} on a frame.
EXPORT (action:"export"): every local variable (all modes, aliases kept as references) and style → formats: dtcg (W3C DTCG JSON, re-importable with its collections and modes), css (custom properties, one block per mode: [data-theme="dark"]), tailwind (v3 preset + tokens.css), tailwind4 (@theme), scss, ts (typed const), json (the SIMPLE format above). Writes the files into path (a folder) or returns their text. Re-exporting an unchanged file gives identical files.
Example: {"action":"export","formats":["css","tailwind4","ts"],"path":"C:/app/src/styles"}
SYNC (action:"sync", path: a token JSON file in the project, e.g. the dtcg export): applies code-side changes back to Figma. DTCG exports keep each variable's id, so a token renamed in code renames its variable; new tokens are created, values and aliases updated; aliases may name library variables (imported). Returns changed, and missing: variables of the synced collections the file no longer lists. They are deleted only with deleteMissing:true (bound layers lose the binding): show the list to the user first. Library collections are never copied locally: sync them in the library file (file argument).`,
    inputSchema: {
      tokens: z.object({}).passthrough().optional().describe("Tokens to write, in one of the formats above"),
      action: z.enum(["write", "export", "sync"]).optional().describe("Default: write when tokens are given, else export"),
      format: z.enum(["auto", "simple", "w3c", "tailwind"]).optional().describe("Input format for write, default auto"),
      collection: z.string().optional().describe('Collection for W3C/Tailwind tokens (default "Tokens" / "Tailwind")'),
      mode: z.string().optional().describe('Mode that receives W3C/Tailwind values (default "Default")'),
      formats: z.array(z.enum(FORMATS)).optional().describe('Export formats, default ["dtcg","css"]'),
      path: z.string().optional().describe("Export: folder (created if missing), or a file path for one format; omit to get the text back. Sync: the token file to read"),
      deleteMissing: z.boolean().optional().describe("Sync: delete the variables the file no longer lists (after the user confirmed the missing list)"),
      collections: z.array(z.string()).optional().describe("Export only these collections"),
      modeSelector: z.string().optional().describe('CSS selector for non-default modes, default [data-theme="{mode}"] ({collection} also works)'),
    },
  },
  (args) =>
    track("design_tokens", args.action ?? (args.tokens ? args.format ?? "auto" : "export"), async () => {
      if ((args.action ?? (args.tokens ? "write" : "export")) === "export") {
        const data = await bridge.request<ExportData>("export_tokens", { collections: args.collections }, 60_000);
        const formats = args.formats?.length ? args.formats : (["dtcg", "css"] as Format[]);
        const { files, warnings } = exportTokenFiles(data, formats, { modeSelector: args.modeSelector });
        const counts = { collections: data.collections.length, variables: data.collections.reduce((n, c) => n + c.variables.length, 0), paintStyles: data.styles.colors.length, textStyles: data.styles.text.length, effectStyles: data.styles.effects.length };
        if (!args.path) {
          const text = files.map((f) => `=== ${f.path} ===\n${f.content}`).join("\n");
          return { content: [{ type: "text", text: json({ counts, files: files.map((f) => f.path), ...(warnings.length ? { warnings } : {}) }) }, { type: "text", text: text.length > MAX_OUTPUT_CHARS ? text.slice(0, MAX_OUTPUT_CHARS) + "\n… truncated: give path to write the files" : text }] };
        }
        const single = files.length === 1 && /\.[a-z0-9]+$/i.test(args.path);
        const written = [];
        for (const f of files) {
          const target = single ? args.path : join(args.path, f.path);
          written.push({ format: f.format, path: target, status: await writeIfChanged(target, f.content) });
        }
        return ok({ counts, files: written, ...(warnings.length ? { warnings } : {}) });
      }
      if (args.action === "sync") {
        if (!args.path) throw new BridgeError("sync needs path: the token JSON file to apply (for example the dtcg file design_tokens exported).", "BAD_ARGS");
        let tokens: Record<string, unknown>;
        try {
          tokens = JSON.parse(await readFile(args.path, "utf8"));
        } catch (e) {
          throw new BridgeError(`Cannot read ${args.path} as JSON: ${(e as Error).message}`, "BAD_ARGS");
        }
        const set = normalizeTokens(tokens, args);
        const r = await bridge.request<Record<string, unknown>>("design_tokens", { collections: set.collections, styles: set.styles, warnings: set.warnings, sync: true, deleteMissing: !!args.deleteMissing }, 120_000);
        if (r.missing) r.next = "These variables are not in the file any more. Confirm with the user, then sync again with deleteMissing:true to delete them.";
        return ok(r);
      }
      if (!args.tokens) throw new BridgeError("Give tokens to write, or action:\"export\".", "BAD_ARGS");
      const set = normalizeTokens(args.tokens as Record<string, unknown>, args);
      return ok(await bridge.request("design_tokens", { collections: set.collections, styles: set.styles, warnings: set.warnings }, 120_000));
    }),
);

/** Writes a file only when its content changed; returns what happened. */
async function writeIfChanged(path: string, content: string): Promise<"created" | "updated" | "unchanged"> {
  const before = await readFile(path, "utf8").catch(() => null);
  if (before === content) return "unchanged";
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  return before === null ? "created" : "updated";
}

server.registerTool(
  "audit",
  {
    title: "Check a design or the whole design system",
    description:
      "scope \"layers\" (default) lints a node (default: selection, else the page): low text contrast (WCAG AA), text overflowing its container, clipped layers, " +
      "missing fonts, tiny text, frames without auto-layout, spacing off the 4 px grid, fractional sizes, default layer names, too many fonts or font sizes. " +
      "Returns issues with nodeId, severity and message.\n" +
      "scope \"design-system\" scores the whole file (or nodeId) from 0 to 100, overall and per category: tokens (raw colors, spacing and radii vs variables and styles), " +
      "contrast, typography (text using text styles), components (detached-looking frames, heavily overridden instances), styles (duplicate or unused styles, variables and components), " +
      "naming (default layer names, token naming convention). Returns the scores and concrete issues.\n" +
      "fix:true applies safe fixes to nodeId / the selection / the page, as one undo step: binds raw colors to the closest color variable (same value or ΔE < 2, as the layer's mode sees it), " +
      "spacing, padding and radii to number variables with the same value, applies text styles that match exactly, and renames default layer names from their content. " +
      'Returns {fixed, changes:[{nodeId, fix, from, to}]} plus the report after fixing. fixes limits it, e.g. ["colors","names"]. Example: {"scope":"design-system"} then {"fix":true}.',
    inputSchema: {
      nodeId: z.string().optional(),
      scope: z.enum(["layers", "design-system"]).optional().describe("Default layers"),
      rules: z
        .array(z.string())
        .optional()
        .describe("layers scope only: contrast, text-overflow, clipped, missing-font, tiny-text, no-auto-layout, off-grid, fractional, default-name, empty, font-sprawl, type-scale"),
      fix: z.boolean().optional().describe("Apply the safe fixes, then report"),
      fixes: z.array(z.enum(["colors", "numbers", "textStyles", "names"])).optional().describe("Only these fixes (implies fix)"),
    },
  },
  (args) =>
    track("audit", `${args.scope ?? "layers"}${args.fix || args.fixes ? " fix" : ""} ${args.nodeId ?? ""}`, async () => ok(await bridge.request("audit", args, 120_000))),
);

server.registerTool(
  "screenshot",
  {
    title: "Export a node to an image file",
    description:
      "Export a node (default: the first selected node) to PNG/JPG. The file is written to a temp folder and " +
      "{path, width, height} is returned. Set returnImage:true to also see the image directly (downscaled to 1568 px unless maxDimension is set).",
    inputSchema: {
      nodeId: z.string().optional().describe("Node to export; defaults to the current selection"),
      scale: z.number().min(0.01).max(4).optional().describe("Export scale, default 1"),
      format: z.enum(["PNG", "JPG"]).optional(),
      maxDimension: z.number().int().min(16).max(8192).optional().describe("Cap the longest side in pixels"),
      returnImage: z.boolean().optional().describe("Also return the image as MCP image content"),
    },
  },
  ({ nodeId, scale, format, maxDimension, returnImage }) =>
    track("screenshot", nodeId ?? "(selection)", async () => {
      const r = await bridge.request<{ bytesB64: string; format: "PNG" | "JPG"; name: string; nodeId: string }>(
        "screenshot",
        { nodeId, scale, format, maxDimension: maxDimension ?? (returnImage ? VIEW_MAX_DIM : undefined) },
        60_000,
      );
      const bytes = Buffer.from(r.bytesB64, "base64");
      const info = imageInfo(bytes);
      const ext = r.format === "JPG" ? "jpg" : "png";
      const path = join(OUT_DIR, `${safeName(r.name)}-${safeName(r.nodeId)}-${Date.now()}.${ext}`);
      await writeFile(path, bytes);
      const meta = { path, nodeId: r.nodeId, name: r.name, width: info?.width, height: info?.height, bytes: bytes.length };
      const content: Content[] = [{ type: "text", text: json(meta) }];
      if (returnImage) content.push({ type: "image", data: r.bytesB64, mimeType: ext === "jpg" ? "image/jpeg" : "image/png" });
      return { content };
    }),
);

server.registerTool(
  "motion",
  {
    title: "Animate layers with Figma Motion",
    description:
      "Figma Motion (Figma Design). action: styles (animation styles: Figma's own and the file's custom ones) | get (a layer's applied styles " +
      "and timelines) | apply (style by name, optional duration/delay in seconds, props) | remove (appliedId, or every style) | duration " +
      "(set the layer's timeline length) | export (the animated top-level frame as an mp4, gif or webm file). " +
      'In build, animation:"Style name" or {style, duration, delay} applies a style while creating the layer.',
    inputSchema: {
      action: z.enum(["styles", "get", "apply", "remove", "duration", "export"]),
      nodeId: z.string().optional().describe("Layer (default: the first selected layer); not needed for styles"),
      style: z.string().optional().describe("apply: animation style name or id (from action:styles)"),
      duration: z.number().min(0).max(600).optional().describe("Seconds: the style's duration (apply) or the timeline's length (duration)"),
      delay: z.number().min(0).max(600).optional().describe("apply: offset on the timeline, in seconds"),
      props: z.object({}).passthrough().optional().describe("apply: style properties (names from action:styles)"),
      appliedId: z.string().optional().describe("remove: one applied style (from action:get); default: all"),
      timelineId: z.string().optional().describe("duration: timeline id (default: the layer's first)"),
      format: z.enum(["mp4", "gif", "webm"]).optional().describe("export: default mp4"),
      fps: z.number().int().min(1).max(60).optional().describe("export: frames per second (mp4/webm: 12, 24, 30 or 60; gif: up to 30)"),
      quality: z.enum(["low", "medium", "high"]).optional().describe("export: mp4/webm quality"),
      width: z.number().int().min(16).max(4096).optional().describe("export: output width in pixels"),
      loop: z.number().int().min(0).optional().describe("export gif: 0 loops forever, n loops n times"),
    },
  },
  (args) =>
    track("motion", `${args.action} ${args.nodeId ?? ""}`.trim(), async () => {
      if (args.action !== "export") return ok(await bridge.request("motion", args, 60_000));
      const r = await bridge.request<{ bytesB64: string; format: string; name: string; nodeId: string }>("motion", args, 300_000);
      const bytes = Buffer.from(r.bytesB64, "base64");
      const path = join(OUT_DIR, `${safeName(r.name)}-${safeName(r.nodeId)}-${Date.now()}.${r.format.toLowerCase()}`);
      await writeFile(path, bytes);
      return ok({ path, nodeId: r.nodeId, name: r.name, format: r.format, bytes: bytes.length });
    }),
);

server.registerTool(
  "compare",
  {
    title: "Compare a layer with a reference image",
    description:
      "Pixel-diff a layer against a reference image (mockup, screenshot) from a local path or URL. The layer is exported at the " +
      "reference's resolution (or scale), the reference is resized to match, and differing pixels are counted. Returns " +
      "{mismatchPercent, regions:[{x, y, width, height, mismatchPercent}] in layer coordinates (largest first), heatmapPath}. " +
      "returnImage:true also shows reference and result side by side. Use it to reproduce a mockup: build → compare → fix the largest regions → compare again.",
    inputSchema: {
      nodeId: z.string().optional().describe("Layer to compare (default: the first selected layer)"),
      reference: z.string().min(1).describe("Reference image: local path or http(s) URL (PNG, JPG, WEBP, GIF)"),
      scale: z.number().min(0.05).max(4).optional().describe("Export scale; default: match the reference width"),
      threshold: z.number().min(0).max(1).optional().describe("Per-pixel color distance that counts as different, default 0.1"),
      returnImage: z.boolean().optional().describe("Also return reference and result side by side"),
    },
  },
  (args) =>
    track("compare", `${args.nodeId ?? "(selection)"} vs ${oneLine(args.reference, 80)}`, async () => {
      const refBytes = await readImageSource(args.reference);
      const info = imageInfo(refBytes);
      if (!info) throw new BridgeError(`Unsupported reference image (expected PNG, JPG, WEBP or GIF): ${args.reference}`, "BAD_IMAGE");
      const shot = await bridge.request<{ bytesB64: string; scale: number; offset: { x: number; y: number }; name: string; nodeId: string }>(
        "screenshot",
        { nodeId: args.nodeId, scale: args.scale, width: Math.min(info.width, 2400), format: "PNG", maxDimension: 4096 },
        60_000,
      );
      const diff = await bridge.request<{
        width: number;
        height: number;
        mismatch: number;
        regions: { x: number; y: number; width: number; height: number; mismatch: number }[];
        totalRegions: number;
        reference: { width: number; height: number };
        heatmap: string;
        sideBySide?: string;
      }>(
        "compare_images",
        { actual: shot.bytesB64, reference: Buffer.from(refBytes).toString("base64"), referenceMime: info.mime, threshold: args.threshold, sideBySide: !!args.returnImage },
        90_000,
      );
      const pct = (v: number) => Math.round(v * 10_000) / 100;
      const toLayer = (v: number, axis: "x" | "y") => Math.round((v / shot.scale + shot.offset[axis]) * 10) / 10;
      const heatmapPath = join(OUT_DIR, `compare-${safeName(shot.name)}-${Date.now()}.png`);
      await writeFile(heatmapPath, Buffer.from(diff.heatmap, "base64"));
      const refRatio = diff.reference.width / diff.reference.height;
      const ratio = diff.width / diff.height;
      const result: Record<string, unknown> = {
        nodeId: shot.nodeId,
        mismatchPercent: pct(diff.mismatch),
        regions: diff.regions.map((r) => ({
          x: toLayer(r.x, "x"),
          y: toLayer(r.y, "y"),
          width: Math.round((r.width / shot.scale) * 10) / 10,
          height: Math.round((r.height / shot.scale) * 10) / 10,
          mismatchPercent: pct(r.mismatch),
        })),
        totalRegions: diff.totalRegions,
        compared: { width: diff.width, height: diff.height, scale: Math.round(shot.scale * 1000) / 1000 },
        reference: diff.reference,
        heatmapPath,
      };
      if (Math.abs(refRatio - ratio) / ratio > 0.03) {
        result.warning = `Aspect ratios differ (reference ${refRatio.toFixed(3)}, layer ${ratio.toFixed(3)}): the reference was stretched. Match the layer size to the mockup first.`;
      }
      if (diff.sideBySide) {
        result.sideBySidePath = heatmapPath.replace(/\.png$/, "-side.png");
        await writeFile(result.sideBySidePath as string, Buffer.from(diff.sideBySide, "base64"));
      }
      const content: Content[] = [{ type: "text", text: json(result) }];
      if (diff.sideBySide) content.push({ type: "image", data: diff.sideBySide, mimeType: "image/png" });
      return { content };
    }),
);

server.registerTool(
  "import_web",
  {
    title: "Import a website or HTML as editable layers",
    description: `Render a web page in the user's Chrome or Edge and rebuild it as editable Figma layers: flex and grid become auto-layout (checked against the page, else free positioning), margins become spacing, text keeps font, weight, size, line height, letter spacing, color and links, plus borders, radii, shadows, gradients, opacity, images and inline SVG. Layers get semantic names (Header, Nav, Card, Button…).
One frame per viewport width, side by side. Web fonts map to fonts installed in Figma (substitutions are reported). Canvas, video and native form controls are imported as pictures.
Give exactly one of url, html (a full document or a fragment) or path (local .html file). selector imports one element only, e.g. "#pricing".
Returns {frames:[{viewport, rootId, layers, reference}], fontSubstitutions, warnings}. reference is a screenshot of the page: run compare {nodeId: rootId, reference} to check the result and fix the differences.
Example: {"url":"https://example.com","viewports":[1440,390]}`,
    inputSchema: {
      url: z.string().optional().describe("http(s) or file:// URL"),
      html: z.string().optional().describe("HTML markup to render"),
      path: z.string().optional().describe("Local .html file"),
      viewports: z.array(z.number().int().min(240).max(3840)).max(4).optional().describe("Widths in px, default [1440, 390]"),
      selector: z.string().optional().describe("CSS selector of the only element to import"),
      parentId: z.string().optional().describe("Frame or section that receives the frames (default: current page)"),
      name: z.string().optional().describe("Frame name prefix (default: the page title)"),
      maxHeight: z.number().int().min(200).max(30000).optional().describe("Import at most this many px from the top, default 12000"),
      waitMs: z.number().int().min(0).max(30000).optional().describe("Extra wait after load for slow pages, default 0"),
    },
  },
  (args) =>
    track("import_web", oneLine(args.url ?? args.path ?? `${args.html?.length ?? 0} chars of HTML`, 80), async () => {
      const fonts = await bridge.request<{ families: { family: string; styles: string[] }[] }>("list_fonts", { limit: 100_000 }, 30_000);
      const html = args.html !== undefined && !/<html[\s>]/i.test(args.html) ? `<!doctype html><html><head><meta charset="utf-8"></head><body>${args.html}</body></html>` : args.html;
      const result = await importWeb(
        { ...args, html },
        { fonts: fonts.families, readLocal: readImageSource, imageFormat: (b) => imageInfo(b)?.format ?? null },
      );
      // Frames go side by side, starting at the viewport center (or the parent's origin).
      let x = 0;
      let y = 0;
      if (!args.parentId) {
        const ctx = await bridge.request<{ viewport: { center: { x: number; y: number } } }>("get_context", {}, 15_000);
        x = Math.round(ctx.viewport.center.x - (result.viewports[0]?.width ?? 0) / 2);
        y = Math.round(ctx.viewport.center.y - Math.min(result.viewports[0]?.height ?? 0, 900) / 2);
      }
      const frames: Record<string, unknown>[] = [];
      const warnings = [...result.warnings];
      for (const v of result.viewports) {
        const images: Record<string, ReturnType<typeof bytesPayload>> = {};
        for (const [key, bytes] of Object.entries(v.images)) {
          try {
            images[key] = bytesPayload(bytes, key);
          } catch (e) {
            warnings.push(`${key}: ${(e as Error).message}`);
          }
        }
        const built = await bridge.request<{ rootId: string; created: number; warnings?: string[] }>(
          "build",
          { spec: v.spec, images, parentId: args.parentId, x, y, select: false, label: "Web import" },
          120_000,
        );
        let reference: string | undefined;
        if (v.screenshot) {
          reference = join(OUT_DIR, `import-${safeName(v.title || "page")}-${v.viewport}-${Date.now()}.png`);
          await writeFile(reference, v.screenshot);
        }
        frames.push({ viewport: v.viewport, rootId: built.rootId, name: v.spec.name, layers: built.created, size: { width: v.width, height: v.height }, reference });
        for (const w of built.warnings ?? []) if (warnings.length < 60) warnings.push(w);
        x += Math.ceil(v.width) + 120;
      }
      const ids = frames.map((f) => f.rootId).filter(Boolean);
      if (!args.parentId && ids.length) {
        await bridge
          .request("run_script", {
            code: `const ns = []; for (const id of ${JSON.stringify(ids)}) { const n = await figma.getNodeByIdAsync(id); if (n) ns.push(n); } figma.currentPage.selection = ns; figma.viewport.scrollAndZoomIntoView(ns); return ns.length`,
          })
          .catch(() => {});
      }
      return ok({
        frames,
        ...(Object.keys(result.substitutions).length ? { fontSubstitutions: result.substitutions } : {}),
        ...(warnings.length ? { warnings: warnings.slice(0, 60) } : {}),
      });
    }),
);

server.registerTool(
  "prototype",
  {
    title: "Prototype links and flows",
    description: `Wire prototype interactions between frames, set flow starting points, or list them (no arguments → list for the current page).
links: [{from, to?, trigger?, action?, transition?, duration?, easing?, direction?, delay?, url?}]
 from: layer id or name; to: id or name of a top-level frame (a screen). trigger: click (default) | hover | press | drag | after (delay ms) | mouse-enter | mouse-leave.
 action: navigate (default with to) | overlay | swap | scroll-to | change-to (variants) | back | close | url.
 transition: instant (default) | dissolve | smart | move-in | move-out | push | slide-in | slide-out (+ direction left|right|top|bottom, or "push-left"); duration ms (default 300); easing: ease-out (default) | ease-in | ease-in-out | linear | gentle | quick | bouncy | slow.
flows: [{nodeId (top-level frame id or name), name?}] start points of the prototype on the current page.
Links are added to existing interactions unless replace:true; clear:[ids] removes all interactions of those layers. Inside build, use reactions:[{trigger, action, to:"<layer name in the spec>", …}] on any layer.`,
    inputSchema: {
      links: z.array(z.object({}).passthrough()).optional(),
      flows: z.array(z.object({}).passthrough()).optional(),
      clear: z.array(z.string()).optional().describe("Layer ids whose interactions are removed first"),
      replace: z.boolean().optional().describe("Replace the interactions of each linked layer instead of adding"),
      list: z.boolean().optional().describe("Also return the interactions after the change"),
      nodeId: z.string().optional().describe("Limit the listing to this layer and its children"),
    },
  },
  (args) =>
    track("prototype", `${args.links?.length ?? 0} links, ${args.flows?.length ?? 0} flows`, async () => ok(await bridge.request("prototype", args, 60_000))),
);

server.registerTool(
  "annotate",
  {
    title: "Dev Mode annotations",
    description:
      "Add, list or clear Dev Mode annotations, the notes developers see on layers. " +
      'add: {nodeId, label (markdown), properties?: ["width","height","fills","cornerRadius","padding","itemSpacing","fontSize","textStyleId",…] pinned as live values, category? (e.g. "Interaction", created if missing), color?}. ' +
      "list: {nodeId? | pageId?} returns the annotations of a layer and its children, or of a page (default: current page). clear: {nodeId}.",
    inputSchema: {
      action: z.enum(["add", "list", "clear"]).optional().describe("Default: add when label/properties are given, else list"),
      nodeId: z.string().optional(),
      pageId: z.string().optional().describe("list only"),
      label: z.string().max(5000).optional().describe("Markdown text of the note"),
      properties: z
        .array(z.string())
        .optional()
        .describe(
          "width, height, maxWidth, minWidth, maxHeight, minHeight, fills, strokes, effects, strokeWeight, cornerRadius, textStyleId, textAlignHorizontal, fontFamily, fontStyle, fontSize, fontWeight, lineHeight, letterSpacing, itemSpacing, padding, layoutMode, alignItems, opacity, mainComponent",
        ),
      category: z.string().optional().describe("Category label, e.g. Development, Interaction, Accessibility"),
      color: z.enum(["yellow", "orange", "red", "pink", "violet", "blue", "teal", "green"]).optional().describe("Color of a new category"),
      replace: z.boolean().optional().describe("Replace the layer's annotations instead of adding one"),
    },
  },
  (args) => track("annotate", `${args.action ?? (args.label ? "add" : "list")} ${args.nodeId ?? ""}`, async () => ok(await bridge.request("annotate", args, 30_000))),
);

server.registerTool(
  "export_code",
  {
    title: "Export a layer to code",
    description:
      "Generate front-end code from a frame or component (default: selection). Auto-layout becomes flexbox, grid auto-layout CSS grid, fill/hug sizing flex rules, " +
      "text semantic tags (h1–h3, p, a), layers named button/nav/header/footer/section… the matching tags; colors, borders, radii and shadows come from Figma's own CSS. " +
      "Images and icons become asset files.\n" +
      "WITH projectPath (the root of the user's app): detects the stack from package.json and config files (React, Next, Vue, Nuxt, Svelte, React Native; Tailwind v3/v4, " +
      "CSS modules, styled-components, plain CSS; shadcn/ui, MUI, Chakra; TypeScript and path aliases), indexes the project's components and their props, and generates a " +
      "component that imports and uses them: a Figma instance of Button with Variant=Secondary becomes <Button variant=\"secondary\">Label</Button>. Colors use the project's " +
      "tokens (bg-primary, var(--color-primary)) and the root stretches up to its design width. Explicit mappings go in figma-bridge.map.json at the project root: " +
      '{"components":{"Figma name":{"import":"@/components/x","name":"X","default":false,"props":{"Figma prop":"codeProp" | {"prop":"codeProp","values":{"Figma value":"code value"}}}}}}. ' +
      "Returns the file plan (paths and code) and the assets; nothing is written to the project unless write:true (existing files are kept unless overwrite:true).\n" +
      "CONNECT (projectPath + connect:true): links the file's components (or those inside nodeId) to the project's components. Generates Code Connect files (React: Name.figma.tsx with " +
      "figma.enum/boolean/string props) or figma-bridge.map.json entries, reads the Code Connect files already in the project (export_code uses them too), and reports coverage, " +
      "drift (Figma properties or options with no code prop or value, required code props with no Figma property, Code Connect files out of date) and design-code parity " +
      "(height, padding, gap, radius, font size and weight per variant against cva/Tailwind classes or CSS; variables without a project token; raw colors; target size and contrast).\n" +
      "DOCS (docs:true): one Markdown page per component (or those inside nodeId) and an index: properties, variants with size, padding, radius, fill and tokens, tokens per variant, " +
      "text styles, accessibility, the code component and parity (with projectPath), and a changelog from the file's version history (needs FIGMA_TOKEN). " +
      "Written to outDir (default docs/components) with projectPath + write:true, else to a temp folder.\n" +
      "WITHOUT projectPath: framework and styling as given (default html + css), files written to a temp folder. Name layers well: names become class and component names.",
    inputSchema: {
      nodeId: z.string().optional(),
      projectPath: z.string().optional().describe("Root folder of the project (where package.json is)"),
      framework: z.enum(["html", "react", "vue", "svelte", "react-native"]).optional().describe("Default: detected from the project, else html"),
      styling: z.enum(["css", "tailwind", "css-modules", "styled-components"]).optional().describe("Default: detected from the project, else css"),
      name: z.string().optional().describe("Component name (default: the layer name)"),
      outDir: z.string().optional().describe("projectPath only: folder for the component, relative to the project (default: its components folder)"),
      write: z.boolean().optional().describe("projectPath only: write the files into the project"),
      overwrite: z.boolean().optional().describe("With write: replace existing files that differ"),
      connect: z.boolean().optional().describe("projectPath only: link components to code (Code Connect), with coverage, drift and parity. nodeId limits it to the components inside"),
      docs: z.boolean().optional().describe("Component documentation in Markdown, one page per component; nodeId limits it to the components inside"),
      history: z.number().int().min(0).max(30).optional().describe("docs: versions read for the changelog, default 10 (0: none)"),
    },
  },
  ({ nodeId, projectPath, framework, styling, name, outDir, write, overwrite, connect, docs, history }) =>
    track("export_code", `${nodeId ?? "(selection)"} ${projectPath ?? `${framework ?? "html"}/${styling ?? "css"}`}${connect ? " connect" : ""}${docs ? " docs" : ""}`, async () => {
      if (docs) return ok(await exportDocs({ nodeId, projectPath, outDir, write, overwrite, framework, history }));
      if (connect) {
        if (!projectPath) throw new BridgeError("connect needs projectPath: the root of the app whose components the design maps to.", "BAD_ARGS");
        const specs = await bridge.request<{ components: FigmaComponent[]; truncated: boolean }>("component_specs", { nodeId, detail: true, variants: true }, 180_000);
        const session = await bridge.current().catch(() => null);
        const plan = planConnectExport(projectPath, specs.components, { fileKey: session?.fileKey, outDir, framework: framework === "html" ? undefined : framework });
        const written = write ? writePlan(projectPath, plan.files, !!overwrite) : null;
        const mapWritten = write ? writeMapAdditions(projectPath, plan.mapAdditions) : null;
        const meta = {
          stack: { framework: plan.stack.framework, styling: plan.stack.styling, ui: plan.stack.ui },
          coverage: plan.coverage,
          components: plan.entries.map((e) => ({
            ...e,
            ...(e.parity && !e.parity.issues.length && !e.parity.notes.length ? { parity: { checked: e.parity.checked, ok: true } } : {}),
          })),
          files: plan.files.map((f) => ({ path: f.path, ...(written ? { status: written.find((w) => w.path === f.path)?.status } : {}) })),
          ...(Object.keys(plan.mapAdditions).length ? { mapAdditions: plan.mapAdditions } : {}),
          ...(mapWritten ? { mapFile: mapWritten } : plan.mapFile ? { mapFile: plan.mapFile } : {}),
          written: !!write,
          ...(specs.truncated ? { truncated: "Only the first 300 components: pass nodeId (a page or section) for the rest." } : {}),
          ...(plan.warnings.length ? { warnings: plan.warnings } : {}),
          next: write
            ? "Publish the Code Connect files to Dev Mode with: npx figma connect publish (needs @figma/code-connect and a FIGMA_ACCESS_TOKEN). Fix the drift and parity issues in design or code, then run connect again."
            : "Review the plan, then call again with write:true to add the files to the project. Unmapped components: add them to figma-bridge.map.json or rename them to match.",
        };
        let text = plan.files.map((f) => `=== ${f.path} ===\n${f.content}`).join("\n");
        if (text.length > MAX_OUTPUT_CHARS) text = text.slice(0, MAX_OUTPUT_CHARS) + "\n… truncated";
        return { content: [{ type: "text", text: json(meta) }, ...(text ? [{ type: "text" as const, text }] : [])] };
      }
      const r = await bridge.request<{ tree: IrNode; assets: Record<string, { b64?: string; svg?: string }>; nodes: number; truncated: boolean; warnings: string[] }>(
        "export_tree",
        { nodeId },
        120_000,
      );
      const dir = join(OUT_DIR, `export-${safeName(r.tree.name)}-${Date.now()}`);
      const finalName: Record<string, string> = {};
      const assetBytes: Record<string, Uint8Array> = {};
      for (const [file, a] of Object.entries(r.assets)) {
        const bytes = a.svg !== undefined ? Buffer.from(a.svg) : Buffer.from(a.b64 ?? "", "base64");
        const ext = a.svg !== undefined ? "svg" : imageInfo(bytes)?.format.replace("jpeg", "jpg") ?? "png";
        finalName[file] = file.replace(/\.[a-z]+$/, `.${ext}`);
        assetBytes[finalName[file]!] = bytes;
      }
      const tree = renameAssets(r.tree, finalName);
      const warnings = [...r.warnings];
      if (r.truncated) warnings.push(`Stopped after ${r.nodes} layers: export a smaller frame for the rest.`);

      if (projectPath) {
        const plan = planProjectExport(projectPath, tree, assetBytes, { framework, styling, name, outDir });
        // A copy of the plan always goes to the temp folder, so it can be inspected without touching the project.
        for (const f of plan.files) {
          mkdirSync(dirname(join(dir, f.path)), { recursive: true });
          writeFileSync(join(dir, f.path), typeof f.content === "string" ? f.content : Buffer.from(f.content));
        }
        const written = write ? writePlan(projectPath, plan.files, !!overwrite) : null;
        const s = plan.stack;
        const meta = {
          stack: { kind: s.kind, framework: s.framework, styling: s.styling, tailwind: s.tailwind, ui: s.ui, typescript: s.typescript, componentsDir: s.componentsDir },
          files: plan.files.filter((f) => f.kind === "code").map((f) => ({ path: f.path, ...(written ? { status: written.find((w) => w.path === f.path)?.status } : {}) })),
          assets: plan.files.filter((f) => f.kind === "asset").map((f) => ({ path: f.path, ...(written ? { status: written.find((w) => w.path === f.path)?.status } : {}) })),
          written: !!write,
          preview: dir,
          components: plan.components,
          tokens: plan.tokens,
          ...(plan.mapFile ? { mapFile: plan.mapFile } : {}),
          layers: r.nodes,
          ...(warnings.length + plan.warnings.length ? { warnings: [...warnings, ...plan.warnings].slice(0, 40) } : {}),
          ...(write ? {} : { next: "Review the code, then call export_code again with write:true to add it to the project." }),
        };
        let text = plan.files.filter((f) => f.kind === "code").map((f) => `=== ${f.path} ===\n${f.content}`).join("\n");
        if (text.length > MAX_OUTPUT_CHARS) text = text.slice(0, MAX_OUTPUT_CHARS) + `\n… truncated: the full code is in ${dir}`;
        return { content: [{ type: "text", text: json(meta) }, { type: "text", text }] };
      }

      mkdirSync(join(dir, "assets"), { recursive: true });
      for (const [file, bytes] of Object.entries(assetBytes)) writeFileSync(join(dir, "assets", file), bytes);
      const fw = framework ?? "html";
      const code = generateCode(tree, { framework: fw, styling: styling ?? "css", assetPath: (f) => `assets/${f}` });
      for (const f of code.files) writeFileSync(join(dir, f.path), f.content);
      warnings.push(...code.warnings);
      const meta = {
        dir,
        files: code.files.map((f) => f.path),
        assets: Object.keys(assetBytes).map((f) => `assets/${f}`),
        fonts: code.fonts,
        layers: r.nodes,
        ...(warnings.length ? { warnings } : {}),
      };
      let text = code.files.map((f) => `=== ${f.path} ===\n${f.content}`).join("\n");
      if (text.length > MAX_OUTPUT_CHARS) text = text.slice(0, MAX_OUTPUT_CHARS) + `\n… truncated: the full code is in ${dir}`;
      return { content: [{ type: "text", text: json(meta) }, { type: "text", text }] };
    }),
);

/** export_code {docs:true}: Markdown pages for the file's components. */
async function exportDocs(a: { nodeId?: string; projectPath?: string; outDir?: string; write?: boolean; overwrite?: boolean; framework?: string; history?: number }) {
  const specs = await bridge.request<{ components: FigmaComponent[]; truncated: boolean }>("component_specs", { nodeId: a.nodeId, detail: true, variants: true }, 180_000);
  if (!specs.components.length) throw new BridgeError("No components found: select a page, section or component set, or pass nodeId.", "NOT_FOUND");
  const session = await bridge.current().catch(() => null);
  const warnings: string[] = [];
  let entries: ConnectEntry[] | undefined;
  if (a.projectPath) {
    const plan = planConnectExport(a.projectPath, specs.components, { fileKey: session?.fileKey, framework: a.framework === "html" ? undefined : (a.framework as never) });
    entries = plan.entries;
  }
  // The changelog compares the components at each saved version, newest first.
  let logs: Map<string, ChangelogEntry[]> | undefined;
  let changelogNote: string | undefined;
  const history = a.history ?? 10;
  if (!history) changelogNote = "Changelog not read (history:0).";
  else if (!process.env.FIGMA_TOKEN) changelogNote = "No changelog: set FIGMA_TOKEN to read the file's version history.";
  else {
    try {
      const { rest, key } = await restContext();
      const ids = specs.components.map((c) => c.id);
      const versions = await rest.versions(key, history);
      const nodesAt = new Map<string, Record<string, any>>([["now", await rest.nodes(key, ids)]]);
      for (const v of versions) nodesAt.set(v.id, await rest.nodes(key, ids, v.id));
      logs = changelogs(ids, versions, nodesAt);
    } catch (e) {
      changelogNote = `No changelog: ${(e as Error).message}`;
      warnings.push(changelogNote);
    }
  }
  const dir = (a.outDir ?? "docs/components").replace(/\\/g, "/").replace(/\/$/, "");
  const files = planDocs(specs.components, dir, { fileKey: session?.fileKey, entries, changelogs: logs, changelogNote });
  let written: { path: string; status: string }[] | null = null;
  let preview: string | undefined;
  if (a.projectPath && a.write) written = writePlan(a.projectPath, files, !!a.overwrite);
  else {
    preview = join(OUT_DIR, `docs-${Date.now()}`);
    for (const f of files) {
      mkdirSync(dirname(join(preview, f.path)), { recursive: true });
      writeFileSync(join(preview, f.path), f.content);
    }
  }
  return {
    components: specs.components.length,
    files: files.map((f) => ({ path: f.path, ...(written ? { status: written.find((w) => w.path === f.path)?.status } : {}) })),
    ...(preview ? { preview } : {}),
    changelog: logs ? { versions: history, components: [...logs.values()].filter((l) => l.length).length } : changelogNote,
    ...(specs.truncated ? { truncated: "Only the first 300 components: pass nodeId (a page or section) for the rest." } : {}),
    ...(warnings.length ? { warnings } : {}),
    sample: String(files[0]?.content ?? "").slice(0, 2500),
    ...(a.projectPath && !a.write ? { next: "Call again with write:true to add the pages to the project (existing pages are kept unless overwrite:true)." } : {}),
  };
}

/** Asset file names in the tree, after the server picked their real extension. */
function renameAssets(n: IrNode, names: Record<string, string>): IrNode {
  const out: IrNode = { ...n };
  if (n.asset) out.asset = { ...n.asset, file: names[n.asset.file] ?? n.asset.file };
  if (n.bgImage) out.bgImage = { ...n.bgImage, file: names[n.bgImage.file] ?? n.bgImage.file };
  if (n.children) out.children = n.children.map((c) => renameAssets(c, names));
  return out;
}

server.registerTool(
  "get_css",
  {
    title: "CSS of a node",
    description: "CSS properties Figma generates for a node (default: selection), optionally for its direct children too. Useful for design → code.",
    inputSchema: { nodeId: z.string().optional(), children: z.boolean().optional() },
  },
  (args) => track("get_css", args.nodeId ?? "(selection)", async () => ok(await bridge.request("get_css", args, 30_000))),
);

server.registerTool(
  "place_image",
  {
    title: "Place a local or remote image",
    description:
      "Load an image (PNG/JPG/WEBP/GIF) from a local path or URL and use it as an image fill: on an existing node (nodeId), " +
      "or on a new rectangle (default: native size, centered in the viewport). WEBP and images over 4096 px are converted automatically.",
    inputSchema: {
      path: z.string().optional().describe("Local file path"),
      url: z.string().url().optional().describe("http(s) URL to download"),
      nodeId: z.string().optional().describe("Existing node that receives the image fill"),
      parentId: z.string().optional().describe("Parent for the new rectangle (default: current page)"),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().positive().optional().describe("If only one of width/height is given, the aspect ratio is kept"),
      height: z.number().positive().optional(),
      scaleMode: z.enum(["FILL", "FIT", "CROP", "TILE"]).optional().describe("Default FILL"),
      name: z.string().optional(),
    },
  },
  (args) =>
    track("place_image", args.path ?? args.url ?? "", async () => {
      if (!!args.path === !!args.url) throw new BridgeError("Give exactly one of `path` or `url`.", "BAD_ARGS");
      const img = await imagePayload((args.path ?? args.url)!);
      const { path, url, ...rest } = args;
      return ok(await bridge.request("place_image", { ...rest, bytesB64: img.b64, mime: img.mime, transcode: img.transcode }, 60_000));
    }),
);

server.registerTool(
  "import_svg",
  {
    title: "Import SVG as vector nodes",
    description: "Create editable vector nodes from an SVG file or string (figma.createNodeFromSvg). Returns {nodeId, width, height}.",
    inputSchema: {
      path: z.string().optional().describe("Local .svg file"),
      svgString: z.string().optional().describe("Raw SVG markup"),
      x: z.number().optional(),
      y: z.number().optional(),
      parentId: z.string().optional(),
      name: z.string().optional(),
    },
  },
  ({ path, svgString, ...rest }) =>
    track("import_svg", path ?? `${svgString?.length ?? 0} chars`, async () => {
      if (!!path === !!svgString) throw new BridgeError("Give exactly one of `path` or `svgString`.", "BAD_ARGS");
      const svg = path ? await readFile(path, "utf8") : svgString!;
      return ok(await bridge.request("import_svg", { svg, ...rest }));
    }),
);

server.registerTool(
  "insert_icon",
  {
    title: "Insert an icon",
    description:
      'Insert an icon as editable vectors from any Iconify set: "lucide:house", "tabler:user", "ph:heart", "material-symbols:search", ' +
      '"heroicons:bell", "mdi:github", "simple-icons:figma" (brand logos). Use search_icons to find names. Inside build, use {icon:"set:name"} instead.',
    inputSchema: {
      name: z.string().describe('"set:name", e.g. "lucide:settings" (a bare name uses Lucide)'),
      size: z.number().int().min(8).max(512).optional().describe("Height in px, default 24"),
      color: z.string().optional().describe("Hex color for monochrome icons, default #111111"),
      parentId: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      layerName: z.string().optional().describe('Default "icon/<name>"'),
    },
  },
  (args) =>
    track("insert_icon", args.name, async () => {
      const svg = await iconSvg(args.name, args.size ?? 24, args.color ?? "#111111");
      return ok(await bridge.request("import_svg", { svg, name: args.layerName ?? `icon/${args.name}`, parentId: args.parentId, x: args.x, y: args.y }));
    }),
);

server.registerTool(
  "search_icons",
  {
    title: "Search icons",
    description:
      "Search 200 000+ open-source icons (Iconify). Returns names like \"lucide:shopping-cart\" to use with insert_icon or build. " +
      "Pass prefix to stay in one consistent set (lucide, tabler, ph, material-symbols, heroicons, mdi, simple-icons).",
    inputSchema: {
      query: z.string().min(1),
      prefix: z.string().optional().describe("Icon set, e.g. lucide"),
      limit: z.number().int().min(1).max(100).optional().describe("Default 24"),
    },
  },
  (args) => track("search_icons", args.query, async () => ok({ icons: await searchIcons(args.query, args.prefix, args.limit ?? 24) })),
);

server.registerTool(
  "get_context",
  {
    title: "Current Figma context",
    description:
      "Start here. File name, pages (id/name), current page, selection (ids, names, bounds) and viewport of the connected file. " +
      "Workflow: get_design_system (or design_tokens to create one) → build (new UI) or find/describe + run_script (edits) → " +
      "screenshot returnImage:true + audit, or compare against a mockup → fix. Unsure what the user means? wait_for_selection.",
    inputSchema: {},
  },
  () => track("get_context", "", async () => ok(await bridge.request("get_context", {}, 15_000))),
);

server.registerTool(
  "wait_for_selection",
  {
    title: "Wait for the user to select layers",
    description:
      "Ask the user to select something in Figma and wait for it. The plugin shows a banner \"Your agent is waiting: <message>\" " +
      "with a Cancel button. Resolves as soon as the selection changes to a non-empty one, with {page, count, selection:[{id, name, type, bounds}], timedOut}. " +
      "Use it when the target is ambiguous (\"which card should I restyle?\") instead of guessing.",
    inputSchema: {
      message: z.string().max(200).optional().describe('Shown to the user, e.g. "Select the card to restyle"'),
      timeoutMs: z.number().int().min(1_000).max(120_000).optional().describe("Default 60000, max 120000"),
    },
  },
  ({ message, timeoutMs }) =>
    track("wait_for_selection", message ?? "", async () => {
      const ms = timeoutMs ?? 60_000;
      return ok(await bridge.request("wait_for_selection", { message, timeoutMs: ms }, ms));
    }),
);

server.registerTool(
  "list_fonts",
  {
    title: "List available fonts",
    description:
      "Fonts available in Figma, grouped by family with their styles. Use `filter` (case-insensitive substring of the family): " +
      "filtered results also list a variable font's axes (wght, wdth, slnt…), usable in build as weight:550 or axes:{wdth:90}.",
    inputSchema: {
      filter: z.string().optional(),
      limit: z.number().int().min(1).max(2000).optional().describe("Max families, default 100"),
    },
  },
  ({ filter, limit }) =>
    track("list_fonts", filter ?? "", async () => ok(await bridge.request("list_fonts", { filter, limit: limit ?? 100 }, 30_000))),
);

server.registerTool(
  "checkpoint",
  {
    title: "Save or restore a copy of layers",
    description:
      'Safety net for edits. action "save": copies nodeIds (default: selection) to a "⟲ Bridge checkpoints" page and returns a checkpointId. ' +
      '"restore": puts the saved copies back in place of the current layers (id, default "latest"; restored layers get new ids). ' +
      '"list": saved checkpoints. "delete": removes one (id) or all (id:"all", also removes the page). ' +
      '"diff": what changed since the checkpoint (id, default "latest"): layers added, removed and changed (text, size, position, fill, stroke, radius, opacity, gap, padding, font, visibility, type), matched by name path. No token needed; for saved Figma versions use versions diff.',
    inputSchema: {
      action: z.enum(["save", "restore", "list", "delete", "diff"]),
      nodeIds: z.array(z.string()).optional(),
      id: z.string().optional(),
      label: z.string().optional().describe("Short note, e.g. 'before dark mode'"),
    },
  },
  (args) =>
    track("checkpoint", `${args.action} ${args.id ?? args.label ?? ""}`, async () => {
      if (args.action !== "diff") return ok(await bridge.request("checkpoint", args, 60_000));
      const r = await bridge.request<{ checkpointId: string; label: string; savedAt: string; items: { name: string; id: string; before: RestNode; after: RestNode | null }[] }>("checkpoint", args, 120_000);
      return ok({
        checkpointId: r.checkpointId,
        label: r.label || undefined,
        savedAt: r.savedAt,
        layers: r.items.map((it) => {
          if (!it.after) return { name: it.name, id: it.id, deleted: true };
          return { name: it.name, id: it.id, ...diffLayer(it.before, it.after) };
        }),
      });
    }),
);

server.registerTool(
  "snippets",
  {
    title: "Manage reusable script functions",
    description:
      "A library of your own helpers, available in every run_script as `await lib.<name>(args)`. A snippet is the body of an async " +
      "function with figma, utils, lib, console and args in scope; `return` its result. Actions: list, get (name), save (name, code, " +
      "description, usage), delete (name). Save anything you write twice (buttons, cards, naming passes…). Stored in " +
      SNIPPETS_DIR,
    inputSchema: {
      action: z.enum(["list", "get", "save", "delete"]),
      name: z.string().optional().describe("JS identifier, e.g. primaryButton"),
      code: z.string().optional(),
      description: z.string().optional(),
      usage: z.string().optional().describe('e.g. await lib.primaryButton({ label: "Buy", parentId })'),
    },
  },
  (args) =>
    track("snippets", `${args.action} ${args.name ?? ""}`, async () => {
      const need = (v: string | undefined, what: string) => {
        if (!v) throw new BridgeError(`\`${what}\` is required for ${args.action}.`, "BAD_ARGS");
        return v;
      };
      switch (args.action) {
        case "list":
          return ok({ snippets: listSnippets(), folder: SNIPPETS_DIR });
        case "get":
          return plain(getSnippet(need(args.name, "name")));
        case "save":
          return ok({ saved: need(args.name, "name"), path: saveSnippet(args.name!, need(args.code, "code"), args.description, args.usage) });
        case "delete":
          deleteSnippet(need(args.name, "name"));
          return ok({ deleted: args.name });
      }
    }),
);

server.registerTool(
  "export_roblox",
  {
    title: "Export a frame to Roblox UI",
    description:
      "Turn a Figma frame (default: selection) into Roblox UI that looks the same: a .rbxmx model (a ScreenGui, or a Frame with asRootFrame), an equivalent Luau builder " +
      "script for execute_luau (creates the UI under PARENT, default StarterGui, replaces a previous copy with the same name, returns the root), and the PNG assets.\n" +
      "Everything is in SCALE by default: sizes, positions, UIPadding, list gaps, grid cells, UICorner, UIStroke (StrokeSizingMode ScaledSize) and UIShadow are relative, " +
      "text uses TextScaled with a UITextSizeConstraint, and nothing is in offset. Instances get professional PascalCase names (ShopGui, ItemCard, TitleLabel, BuyButton, CoinIcon, " +
      "CardList, Header): the layer's own name, or its role when Figma named it (Frame 12 → Card, Container, Row…).\n" +
      "Frames become Frames with UICorner, UIStroke, UIGradient, UIShadow, UIPadding; auto-layout becomes UIListLayout (UIFlexItem for fill) or UIGridLayout; " +
      "constraints become AnchorPoint + UDim2; text becomes TextLabel with FontFace (Inter → Builder Sans…), RichText for mixed styles; clickable or " +
      "*Button layers become TextButton/ImageButton. What Roblox can't draw (vectors, icons, blurs, several fills, radial gradients) is rasterized at 2×; panels whose background " +
      "can't be native become 9-slice images with their content on top.\n" +
      "mode: scale (default, recommended); offset (pixels) or hybrid (pixels inside auto-layout) only when the user asks for them. " +
      "Assets: with upload:true and ROBLOX_API_KEY + ROBLOX_CREATOR_ID set, pictures are uploaded through Open Cloud and their ids written in; otherwise each asset has a " +
      "placeholder (rbxassetid://PENDING_n): upload the files with your Roblox Studio tools (e.g. upload_image), replace the placeholders in the Luau, run it with execute_luau and check a Studio screenshot. " +
      'Example: {"nodeId":"12:34"}. Workflow and rules for hand-written Roblox UI: guide {topic:"roblox"}.',
    inputSchema: {
      nodeId: z.string().optional(),
      mode: z.enum(["scale", "offset", "hybrid"]).optional().describe("Default scale (no offsets); offset or hybrid only if the user asks"),
      targetResolution: z.array(z.number().int().min(100).max(8000)).length(2).optional().describe("Screen size the UI is designed for, default [1920, 1080]"),
      rasterize: z.enum(["auto", "none", "all"]).optional().describe("auto (default): pictures only where Roblox can't draw it; none: approximate instead; all: every styled layer"),
      outDir: z.string().optional().describe("Folder for the files (default: a new temp folder)"),
      upload: z.boolean().optional().describe("Upload the pictures through Open Cloud (needs ROBLOX_API_KEY and ROBLOX_CREATOR_ID)"),
      asRootFrame: z.boolean().optional().describe("Root is a Frame instead of a ScreenGui"),
      textScaled: z.boolean().optional().describe("TextScaled on labels in offset or hybrid mode (always on in scale mode)"),
      fonts: z.object({}).passthrough().optional().describe('Figma family → Roblox family or rbxasset URL, e.g. {"Inter":"GothamSSm"}'),
      parent: z.string().optional().describe('Luau expression for the parent, default game:GetService("StarterGui")'),
    },
  },
  (args) =>
    track("export_roblox", `${args.nodeId ?? "(selection)"} ${args.mode ?? "scale"}`, async () => {
      const r = await exportRoblox(
        { ...args, targetResolution: args.targetResolution as [number, number] | undefined, fonts: args.fonts as Record<string, string> | undefined },
        { request: (m, p, t) => bridge.request(m, p, t), outDir: OUT_DIR },
      );
      let luau = r.luau;
      if (luau.length > MAX_OUTPUT_CHARS) luau = luau.slice(0, MAX_OUTPUT_CHARS) + `\n-- … truncated: the full script is in ${r.result.luau}`;
      return { content: [{ type: "text", text: json(r.result) }, { type: "text", text: luau }] };
    }),
);

// ─── Optional REST features (FIGMA_TOKEN) ───────────────────────────────────

/** Token, file key (fileUrl, else the connected file's) and the plugin session of that file, if connected. */
async function restContext(fileUrl?: string) {
  const token = process.env.FIGMA_TOKEN;
  if (!token) throw new BridgeError(TOKEN_HELP, "NO_TOKEN");
  const session = await bridge.current().catch(() => null);
  let key = fileUrl ? fileKeyFrom(fileUrl) : null;
  if (fileUrl && !key) throw new BridgeError(`Not a Figma file link or key: ${fileUrl}`, "BAD_ARGS");
  key ??= session?.fileKey ?? null;
  if (!key) {
    throw new BridgeError(
      "Unknown file key: the plugin can't read it here (Figma gives it only to development and private plugins). Pass fileUrl: the file's link (Share → Copy link).",
      "NO_FILE_KEY",
    );
  }
  return { rest: new FigmaRest(token), key, session: session?.fileKey === key ? session : null };
}

/** Layer names for node ids, when the file is open in the plugin. */
async function layerNames(session: unknown, ids: string[]): Promise<Record<string, { name: string; type: string; page?: string }>> {
  if (!session || !ids.length) return {};
  return bridge.request("node_info", { ids: [...new Set(ids)] }, 20_000).catch(() => ({}));
}

server.registerTool(
  "comments",
  {
    title: "Read and write file comments",
    description:
      "Figma comments through the REST API (needs FIGMA_TOKEN; without it, returns how to set one). " +
      "list: open threads with their replies and the layer each is pinned to (includeResolved for all). " +
      "post: {message, nodeId?} pinned to a layer (x/y offset inside it), or on the file. reply: {commentId, message}. " +
      "resolve: Figma's API cannot resolve comments, so this replies \"✓ Resolved\" (or message) and the user clicks Resolve. delete: {commentId} (your own comments). " +
      "The file is the connected one, or fileUrl. Example: {\"action\":\"post\",\"nodeId\":\"12:34\",\"message\":\"Contrast is 2.8:1 here\"}",
    inputSchema: {
      action: z.enum(["list", "post", "reply", "resolve", "delete"]).optional().describe("Default list"),
      fileUrl: z.string().optional().describe("File link or key (default: the connected file)"),
      nodeId: z.string().optional().describe("post: layer to pin the comment to"),
      x: z.number().optional().describe("post: offset inside the layer, px"),
      y: z.number().optional(),
      message: z.string().max(5000).optional(),
      commentId: z.string().optional().describe("reply, resolve, delete"),
      includeResolved: z.boolean().optional().describe("list: include resolved threads"),
    },
  },
  (args) =>
    track("comments", `${args.action ?? "list"} ${args.commentId ?? args.nodeId ?? ""}`, async () => {
      const { rest, key, session } = await restContext(args.fileUrl);
      const action = args.action ?? "list";
      const need = (v: string | undefined, what: string) => {
        if (!v) throw new BridgeError(`\`${what}\` is required for ${action}.`, "BAD_ARGS");
        return v;
      };
      if (action === "list") {
        const threads = threadComments(await rest.comments(key), !!args.includeResolved);
        const names = await layerNames(session, threads.map((t) => t.nodeId).filter((x): x is string => !!x));
        return ok({
          fileKey: key,
          open: threads.filter((t) => !t.resolvedAt).length,
          threads: threads.map((t) => (t.nodeId && names[t.nodeId] ? { ...t, layer: names[t.nodeId] } : t)),
        });
      }
      if (action === "post") {
        const c = await rest.postComment(key, need(args.message, "message"), { nodeId: args.nodeId, offset: args.nodeId ? { x: args.x ?? 0, y: args.y ?? 0 } : undefined });
        return ok({ posted: c.id, nodeId: args.nodeId ?? null });
      }
      if (action === "reply") {
        const c = await rest.postComment(key, need(args.message, "message"), { replyTo: need(args.commentId, "commentId") });
        return ok({ replied: c.id, to: args.commentId });
      }
      if (action === "resolve") {
        const c = await rest.postComment(key, args.message ?? "✓ Resolved", { replyTo: need(args.commentId, "commentId") });
        return ok({ replied: c.id, to: args.commentId, note: "Figma's REST API has no way to resolve a comment: a reply says it is resolved; ask the user to click Resolve." });
      }
      await rest.deleteComment(key, need(args.commentId, "commentId"));
      return ok({ deleted: args.commentId });
    }),
);

server.registerTool(
  "versions",
  {
    title: "File versions and what changed",
    description:
      "Version history through the REST API (needs FIGMA_TOKEN). list: saved versions (id, label, description, author, date). " +
      "diff: {versionId} compares that version with now (or with toVersionId) and lists layers added, removed and changed (text, size, position, fill, visibility, type), matched by their name path. " +
      "Scope: nodeId, else the current page of the connected file, else every page. The file is the connected one, or fileUrl. " +
      'Example: {"action":"diff","versionId":"1234567890"}',
    inputSchema: {
      action: z.enum(["list", "diff"]).optional().describe("Default list"),
      fileUrl: z.string().optional().describe("File link or key (default: the connected file)"),
      versionId: z.string().optional().describe("diff: the older version"),
      toVersionId: z.string().optional().describe("diff: the newer version (default: now)"),
      nodeId: z.string().optional().describe("diff: only this layer and its children"),
      limit: z.number().int().min(1).max(200).optional().describe("list: max versions, default 30; diff: max items per list, default 200"),
    },
  },
  (args) =>
    track("versions", `${args.action ?? "list"} ${args.versionId ?? ""}`, async () => {
      const { rest, key, session } = await restContext(args.fileUrl);
      if ((args.action ?? "list") === "list") {
        const list = await rest.versions(key, args.limit ?? 30);
        return ok({
          fileKey: key,
          versions: list.map((v) => ({ id: v.id, createdAt: v.created_at, ...(v.label ? { label: v.label } : {}), ...(v.description ? { description: v.description } : {}), author: v.user?.handle })),
        });
      }
      if (!args.versionId) throw new BridgeError("`versionId` is required for diff: call versions {action:\"list\"} first.", "BAD_ARGS");
      let ids: string[];
      if (args.nodeId) ids = [args.nodeId];
      else if (session?.pageId) ids = [session.pageId];
      else ids = [...new Set([...(await rest.pages(key, args.versionId)), ...(await rest.pages(key, args.toVersionId))].map((p) => p.id))];
      const [before, after] = await Promise.all([rest.nodes(key, ids, args.versionId), rest.nodes(key, ids, args.toVersionId)]);
      const empty = (id: string, name: string) => ({ id, name, type: "PAGE", children: [] });
      const results = ids.map((id) => {
        const b = before[id];
        const a = after[id];
        const name = (a ?? b)?.name ?? id;
        const d = diffTrees(b ?? empty(id, name), a ?? empty(id, name), args.limit ?? 200);
        return { id, name, ...(b ? {} : { note: "did not exist in the older version" }), ...(a ? {} : { note: "no longer exists" }), ...d };
      });
      return ok({ fileKey: key, from: args.versionId, to: args.toVersionId ?? "now", scopes: results });
    }),
);

server.registerTool(
  "list_sessions",
  {
    title: "List connected Figma files",
    description:
      "Figma files that currently have the plugin open (with their editor: figma, figjam or slides), plus bridge status. With several files, " +
      "select_session picks the default one, or pass file:\"<name>\" to any tool to target a file for that call only.",
    inputSchema: {},
  },
  () =>
    track("list_sessions", "", async () => {
      const sessions = await bridge.sessions().catch(() => []);
      const selected = bridge.selection.id;
      return ok({
        bridge: { mode: bridge.mode, port: bridge.port, channel: bridge.channel, ...(bridge.lastError ? { error: bridge.lastError } : {}) },
        sessions: sessions.map((s) => ({
          id: s.id,
          fileName: s.fileName,
          page: s.page,
          pluginVersion: s.version,
          editor: s.editorType,
          ...(s.version && s.version !== VERSION
            ? { versionMismatch: `Plugin v${s.version}, server v${VERSION}: ask the user to reopen the plugin in Figma, or update it.` }
            : {}),
          connectedSeconds: Math.round((Date.now() - s.connectedAt) / 1000),
          selected: s.id === selected || undefined,
        })),
        ...(sessions.length ? {} : { hint: "Open the Figma Bridge plugin in Figma to connect a file." }),
      });
    }),
);

server.registerTool(
  "select_session",
  {
    title: "Choose which Figma file to drive",
    description: "Select the target file by name (exact or unique partial match) or session id when several files are connected.",
    inputSchema: { name: z.string().min(1).describe("File name or session id") },
  },
  ({ name }) =>
    track("select_session", name, async () => {
      const s = await bridge.select(name);
      return ok({ selected: { id: s.id, fileName: s.fileName, page: s.page } });
    }),
);

registerGuides(server, { guides: GUIDES, tools: () => toolDocs });

await server.connect(new StdioServerTransport());
log(`Figma Bridge MCP ${VERSION} ready (port ${PORT}, channel ${CHANNEL}, files in ${OUT_DIR})`);

const shutdown = () => process.exit(0);
process.stdin.on("close", shutdown);
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
