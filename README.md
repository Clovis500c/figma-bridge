# Figma Bridge

[![CI](https://github.com/Clovis500c/figma-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/Clovis500c/figma-bridge/actions/workflows/ci.yml)
[![M8ven Verified](https://m8ven.ai/badge/mcp/clovis500c-figma-bridge-12c1xn?variant=verified)](https://m8ven.ai/mcp/clovis500c-figma-bridge-12c1xn?s=readme)

**Let any AI agent design in the Figma desktop app, with no rate limits.**

Figma Bridge is a local [MCP](https://modelcontextprotocol.io) server plus a Figma plugin. Your agent gets full read and
write access to the open file through the Plugin API, not the web API: no tokens, no quotas. (A token is only needed
for the optional comments and version history tools.)

Works with **Claude Code**, **Claude Desktop**, **Codex**, **Antigravity**, **Gemini CLI**, **Cursor**, **Windsurf**
and any other MCP client.

<p align="center"><img src="docs/plugin.png" alt="Figma Bridge plugin" width="620"></p>

<!-- Demo: record it with docs/record-demo.md, save it as docs/demo.gif, then uncomment.
<p align="center"><img src="docs/demo.gif" alt="An agent building, importing and exporting with Figma Bridge" width="720"></p>
-->

## Installation

Requires [Node.js](https://nodejs.org) 20+ and the Figma **desktop** app.

1. Run:

   ```bash
   npx @clovis500c/figma-bridge setup
   ```

   It adds Figma Bridge to every AI client installed on your machine (originals are backed up), copies the Figma
   plugin to `~/.figma-bridge/plugin` and prints the path of its manifest.

2. In Figma: **Plugins → Development → Import plugin from manifest…** and select that `manifest.json`.

3. Restart your AI client, open a Figma file and run **Plugins → Development → Figma Bridge**. A green **Live** badge means it's connected.

**Updates are automatic:** each time your AI client starts, it runs the latest release and refreshes the plugin. Reopen the plugin in Figma when it shows **Update installed**.
To review each release yourself instead, run `npx @clovis500c/figma-bridge setup --pin`: your clients then run that exact version until you run setup again.

<details>
<summary>With Bun instead of npm</summary>

Download the [latest release](https://github.com/Clovis500c/figma-bridge/releases/latest), unzip it, and run in that folder:

```bash
bun install
bun run setup
```

Then import the `manifest.json` it prints (in `~/.figma-bridge/plugin`) in Figma as in step 2.

</details>

<details>
<summary>Manual configuration</summary>

`npx @clovis500c/figma-bridge setup --print` prints these snippets. To target one client: `setup --client codex`.

Most clients (`mcpServers` in their JSON config):

```json
{
  "mcpServers": {
    "FigmaBridge": {
      "command": "npx",
      "args": ["-y", "@clovis500c/figma-bridge"]
    }
  }
}
```

On Windows, use `"command": "cmd"` and `"args": ["/c", "npx", "-y", "@clovis500c/figma-bridge"]`.

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.FigmaBridge]
command = 'npx'
args = ['-y', '@clovis500c/figma-bridge']
startup_timeout_sec = 60
```

| Client | Config file |
|---|---|
| Claude Code | `~/.claude.json` |
| Claude Desktop | `%APPDATA%\Claude\claude_desktop_config.json` |
| Codex | `~/.codex/config.toml` |
| Antigravity | `~/.gemini/antigravity/mcp_config.json` (or **Manage MCP Servers → View raw config**) |
| Gemini CLI | `~/.gemini/settings.json` |
| Cursor | `~/.cursor/mcp.json` |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` |

</details>

## How it compares

| | Figma Bridge | [figma-console-mcp](https://github.com/southleft/figma-console-mcp) | [Figwright](https://github.com/awdr74100/figwright) | [Figma MCP server](https://help.figma.com/hc/en-us/articles/39216419318551-Get-started-with-the-Figma-MCP-server) (official) |
|---|---|---|---|---|
| Setup | `npx … setup` configures every AI client found and installs the plugin | npx, a personal access token, plugin import (or Cloud Mode for web clients) | Plugin zip import, MCP config | OAuth (remote) or the desktop app |
| Figma plan or seat | Any, free included | Any, free included | Any, free included | Starter plan, View or Collab seat: 6 tool calls a month. Writing to the canvas: remote server only, free during the beta |
| API token | Not needed (only for comments and versions) | Required | Not needed | OAuth sign-in |
| Tools | 30 | 158 (loaded in toolsets) | 147 | 16 |
| Whole layout in one call | ✓ `build` spec (auto-layout, grid, variants, prototype) | Component sets from a variant matrix | A `batch` tool for many edits | — |
| Pixel diff against a mockup | ✓ `compare`, with heatmap | — | Diff against a saved baseline | — |
| Checkpoints to roll back | ✓ | — | — | — |
| Website or HTML → editable layers | ✓ any URL, HTML or file, several widths | ✓ live site, localhost or HTML, several widths | — | Capture a web page (rolling out) |
| Code that uses your components and tokens | ✓ React, Next, Vue, Svelte, React Native | Code Connect files and design-code parity checks | ✓ | ✓ with Code Connect |
| Token export | DTCG, CSS, Tailwind v3/v4, SCSS, TS, JSON | 10 formats | — | — |
| FigJam and Slides | ✓ boards, Mermaid diagrams, decks | ✓ | FigJam, partly | FigJam project plan boards (skill) |
| Figma Motion and slots | ✓ animation styles, MP4/GIF/WEBM export, slots | ✓ | Motion (keyframes, presets), MP4/GIF/WebM export | — |
| Figma → Roblox UI | ✓ native UI objects, `.rbxmx` + Luau, Open Cloud upload | — | — | — |
| Figma stays responsive during long jobs | ✓ scripts and builds yield on their own: creating 2,000 layers freezes the canvas 485 ms at most ([numbers](docs/performance.md)) | — | Long reads yield every ~40 ms | — |
| Vector drawing | ✓ SVG paths or points, text on a path, variable-width, brush and dynamic strokes, pattern fills | SVG import | ✓ paths, text on a path, brushes, patterns | SVG upload |
| Mermaid in FigJam | ✓ flowchart, state, ER, sequence, gantt; updated in place keeping the team's additions; read back as Mermaid | ✓ six types, redraw in place, read back | — | ✓ six types |
| Code Connect and design-code parity | ✓ generated files, coverage, drift, parity per variant | ✓ | — | Mapping and suggestions |
| Tokens edited in code back into Figma | ✓ `design_tokens sync`: renames by id, aliases, prune | ✓ | — | — |
| What changed since… | ✓ a checkpoint (no token) or a version | ✓ a version | ✓ a saved baseline | — |
| Component docs | ✓ Markdown per component with tokens per variant and a changelog | ✓ | — | — |

Based on each project's documentation in December 2026 (the official server's tool count: October 2026); "—" means
it isn't documented there. Corrections are welcome in an issue.

## Features

- **Fewer, more powerful tools**: 30 tools, each doing a whole job (a layout, a token sync, a code export), so their definitions take about 12,600 tokens of each request instead of loading 150 small ones, and the server instructions stay under 2,000 characters.
- **Figma doesn't freeze**: long scripts and builds give Figma the hand back on their own, every few dozen milliseconds, and report their progress ([numbers](docs/performance.md)).
- **Build whole layouts in one call** from a JSON spec: auto-layout and grid, rich text, icons, images, component sets with variants and properties, prototype links, and professional layer names (Header, Card, Title, PrimaryButton) ([naming](docs/naming.md)). The spec is checked first: CSS habits (`borderRadius`, `"16px"`, `rgb()`, `"100%"`) are converted and unknown properties come back as warnings with the right name, so nothing is silently ignored.
- **Figma's 2026 features in the spec**: component slots (and filling them in instances), Motion animation styles with MP4/GIF/WEBM export, shaders, noise/texture/glass effects and progressive blur, OKLCH and Display P3 colors that keep their color space, variable font axes, balanced text wrap, `space-evenly`/`space-around`, min/max sizes and 3D transforms. `export_code` and token export carry them through (CSS `text-wrap`, `font-variation-settings`, 3D `transform`, `cubic-bezier()` and duration tokens). They need a recent Figma desktop app: an older one leaves them out with a warning, or reports them as unsupported.
- **Draw**: editable vectors from SVG path data or a list of points (smooth curves included), text on a path, and Figma Draw strokes (variable width, brushes, hand-drawn wobble) and pattern fills.
- **Import any website or HTML** as editable auto-layout frames, one per viewport ([details](docs/import-web.md)).
- **Round-trip the design system**: write variables with Light/Dark modes and styles from JSON, W3C tokens or Tailwind; export them to DTCG, CSS, Tailwind v3/v4, SCSS or TypeScript, and sync changes made in code back into Figma: renames by id, new values and aliases, deletions only when asked ([details](docs/design-system.md)).
- **Score and fix design system health**: token coverage, contrast, text styles, detached instances, duplicates, naming, with safe automatic fixes.
- **Read existing designs** compactly, search every page, and reuse the file's design system.
- **Check its own work** with screenshots, a design audit, and a pixel diff against a mockup.
- **Hand off to your codebase**: export a frame into your project with its own components, tokens and stack (React, Next, Vue, Svelte, React Native; Tailwind, CSS modules, styled-components; shadcn, MUI, Chakra) ([details](docs/export-code.md)), plus Dev Mode annotations. Link components with Code Connect and check design-code parity per variant ([details](docs/code-connect.md)), and generate component docs with a changelog from the version history.
- **See what changed**: since a checkpoint (no token needed) or between versions, layer by layer: text, size, fill, stroke, radius, padding, gap, font, renames.
- **Ship to Roblox**: turn a frame into native Roblox UI (ScreenGui, UIListLayout, UICorner, UIStroke, UIShadow, 9-slice panels), all in scale with professional names, as an `.rbxmx` model and a Luau script for a Roblox Studio MCP, with optional asset upload ([details](docs/roblox.md)).
- **Figma Design, FigJam and Slides**: stickies, shapes, connectors, tables, Mermaid diagrams (flowchart, state, ER, sequence, gantt) updated in place without losing the team's additions and read back as Mermaid, and slide decks; several files at once ([details](docs/figjam-slides.md)).
- **200 000+ icons** through Iconify, checkpoints to roll back, and a library of reusable scripts.
- **Zero-friction connection**: the plugin connects and reconnects on its own. Each AI command is one Ctrl+Z step, and you can cancel it from the plugin.

## Usage

Keep the plugin open (the **—** button collapses it to a thin bar) and ask your agent, for example:

> Design a mobile sign-in screen from scratch on a new page: logo, email and password fields, a primary button and a "Forgot password?" link.

> Import https://example.com/pricing at desktop and mobile widths, then rename the layers and use our text styles.

> Export the selected card into C:\code\my-app using our existing components, then write it.

> Audit our design system, fix what can be fixed safely, and tell me the score before and after.

> Give the hero card a glass effect and a subtle entrance animation, then export the animation as an MP4.

Clients that support MCP prompts also offer ready-made workflows: **new-screen**, **apply-design-system**,
**reproduce-screenshot**, **import-website**, **figma-to-code**, **audit-and-fix** and **figma-to-roblox**. Ready-made specs and tokens are
in [examples/](examples).

A running command has a **Cancel** button: `build` stops at the next layer and a script at its next loop iteration.

To reopen the plugin later, use **Ctrl+Alt+P** or the **Figma Bridge** button in the right panel.

## Tools

| Tool | Purpose |
|---|---|
| `build` | Create a layout in one call: grid, rich text, variants, slots, effects, shaders, animations, reactions, vectors; FigJam boards and Mermaid diagrams (updated in place); slides |
| `motion` | Figma Motion: list animation styles, apply or remove them, set timeline length, export the animation to MP4, GIF or WEBM |
| `import_web` | Rebuild a website or HTML as editable layers, one frame per viewport |
| `run_script` | Run any Figma Plugin API code |
| `describe` | Compact outline of existing layers; a FigJam board as Mermaid |
| `find` | Search layers on every page by name, text, type, style or component |
| `get_design_system` | Local styles, variables and components; shaders and Motion animation styles on request |
| `design_tokens` | Write variables (with modes) and styles from JSON, W3C tokens or Tailwind, durations and easings included; export them to DTCG, CSS, Tailwind, SCSS or TS; sync code-side changes back |
| `audit` | Lint layers, score the design system's health, and apply safe fixes |
| `screenshot` | Export a layer to an image (optionally shown to the agent) |
| `compare` | Pixel-diff a layer against a reference image, with a heatmap |
| `wait_for_selection` | Ask the user to select layers and wait for it |
| `prototype` | Link frames (click, hover, transitions) and set flow starting points |
| `annotate` | Add, list or clear Dev Mode annotations |
| `export_code` | Export a frame to code; with `projectPath`, code that uses the project's components and tokens; Code Connect and parity; component docs |
| `export_roblox` | Export a frame to Roblox UI in scale: `.rbxmx`, a Luau builder script and PNG assets, optionally uploaded |
| `insert_icon` · `search_icons` | Iconify icons as editable vectors |
| `place_image` · `import_svg` | Images from disk or URL, SVG as vectors |
| `checkpoint` | Save layers, restore them, or list what changed since |
| `snippets` | Reusable script functions (`lib.name()` in scripts) |
| `get_context` · `get_css` · `list_fonts` | File info, generated CSS, installed fonts with their variable axes |
| `comments` · `versions` | Optional, with a Figma token: read, post and answer comments; version history and diffs ([setup](docs/rest.md)) |
| `list_sessions` · `select_session` | Choose a file when several are open (or pass `file` to any tool) |
| `guide` | Reference docs the agent reads on demand: workflow, full build spec, run_script, FigJam and Slides, naming, Roblox |

Each tool describes its parameters to the agent, which needs no extra instructions. The server's instructions stay
under 2 000 characters (some clients cut longer ones); the details are one `guide` call away. To hide tools you never
use, list them in `FIGMA_BRIDGE_DISABLE_TOOLS`, e.g. `export_roblox,comments,versions`.

## Troubleshooting

| Plugin status | Fix |
|---|---|
| **Offline** | The MCP server isn't running: start or restart your AI client and check that `FigmaBridge` is enabled. |
| **Port busy** | Another program uses port 3055. Close it; the plugin reconnects. |
| **Update installed** | A newer version was installed: click **Reopen**, then run the plugin again (Ctrl+Alt+P). |
| **Older server** | Your AI client still runs an older release: restart it. |
| "reopen this plugin to pair it" | The plugin copy doesn't have this machine's pairing token: close and reopen it. If you imported it from another folder, import `~/.figma-bridge/plugin/manifest.json` instead. |

Logs, screenshots, comparison heatmaps and exported code are written to `%TEMP%\figma-bridge`.
`import_web` uses your installed Chrome or Edge; set `FIGMA_BRIDGE_BROWSER` to use another Chromium-based browser.

## Development

```bash
bun install       # also builds the plugin and dist/server.js
bun run build     # plugin/code.ts → plugin/code.js, src/cli.ts → dist/server.js (Node)
bun run check     # type-check server and plugin, reject syntax Figma cannot run
bun test          # unit tests (bridge, setup, schemas, spec checks, tokens, code generation, web import, Roblox,
                  # and the plugin against a mocked Figma: FigJam, health, 2026 features)
bun run test      # end-to-end test against an open Figma file
```

To release, change `version` in `package.json` and `server.json` in your PR and merge it: the **Release** workflow
starts on its own, publishes to npm and creates the GitHub release, and every AI client runs the new version at its
next start (npx `@latest`). A PR that leaves the version alone (code, docs, this README) releases nothing.
**Actions → Release → Run workflow** on `main` still works by hand. Directory listings (MCP Registry, Glama, Smithery, LobeHub) are
described in [docs/publishing.md](docs/publishing.md).

Options: `FIGMA_BRIDGE_PORT` (default `3055`), `FIGMA_BRIDGE_CHANNEL`, `FIGMA_BRIDGE_OUT`, `FIGMA_BRIDGE_SNIPPETS`,
`FIGMA_BRIDGE_BROWSER`, `FIGMA_BRIDGE_DISABLE_TOOLS`, `FIGMA_BRIDGE_PLUGIN_SYNC=0` to stop refreshing the installed
plugin copy at each start (`FIGMA_BRIDGE_PLUGIN_DIR` to move it), `FIGMA_TOKEN` for the optional REST tools, and
`ROBLOX_API_KEY` + `ROBLOX_CREATOR_ID` for Roblox asset upload. `FIGMA_BRIDGE_PROFILE=1` adds each command's step timings and its
longest freeze of Figma to tool results; `bun run bench` measures them in the open file (see [docs/performance.md](docs/performance.md)).

The server listens on `127.0.0.1` only, and browsers can't send it commands. A web page can't pose as the plugin
either: a sandboxed iframe sends the same `Origin: null` as Figma's plugin UI, so the hub also requires a pairing token
that only the installed copy in `~/.figma-bridge/plugin` carries (written by setup and refreshed at each server start;
the token itself is in `~/.figma-bridge/pairing-token`). To run the plugin straight from a clone's `plugin/` folder,
set `FIGMA_BRIDGE_PAIRING=0` for the server, or import `~/.figma-bridge/plugin/manifest.json`, which the server keeps
in step with your build.
