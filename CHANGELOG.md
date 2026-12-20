# Changelog

What changed in each release. Releases before 1.17.0 are listed on [GitHub](https://github.com/Clovis500c/figma-bridge/releases).

## 1.17.0

Figma no longer freezes during big scripts, and Figma Bridge gains Code Connect, two-way token sync, checkpoint
diffs, vector drawing, more Mermaid diagrams in FigJam and component docs. Still 30 tools: the new features extend
existing ones.

Reopen the plugin in Figma after updating (Plugins → Development → Figma Bridge): `list_sessions` reports
`versionMismatch` until you do.

### Figma stays responsive

- `run_script` loops (`for`, `for…of`, `while`, `do`) pause on their own every 250 ms, so the canvas keeps repainting.
  `utils.each` and `utils.map` are the pausing versions of `forEach` and `map`.
- Cancel in the plugin and timeouts stop a script at its next pause.
- Pauses no longer use timers, which Chromium slows to about 1 s each while Figma is in the background: a 2,000-layer
  `build` in the background used to time out after 90 s, and now finishes in 11 s.
- `build`, `audit`, `describe` and `export_code` pause while they walk large trees.
- `find` filters by type inside Figma: 3 times faster on a 54,000-layer page.
- Styles and variables stay cached between commands that cannot change them.
- `FIGMA_BRIDGE_PROFILE=1` times each step of a command, and `bun run bench` fails when a case freezes Figma
  longer than 600 ms. See [docs/performance.md](docs/performance.md).

| Longest freeze | 1.16.0 | 1.17.0 |
|---|---|---|
| Create 2,000 layers | 5.1 s | 0.49 s |
| Create 3,000 and restyle 5,000 layers | 18.9 s | 0.53 s |
| `build` of 2,000 layers, Figma in the background | timed out after 90 s | 0.54 s |

### Design and code

- `export_code {connect:true}` links the file's components to code: Code Connect files (`*.figma.tsx`) for React,
  `figma-bridge.map.json` entries for Vue and Svelte. It reports coverage, drift (properties and variants that differ
  between Figma and code) and parity (height, padding, gap, radius and type per variant, compared with the code's
  styles). See [docs/code-connect.md](docs/code-connect.md).
- `export_code {docs:true}` writes a Markdown page per component: properties, a variants table, tokens, text styles,
  accessibility notes and, with `FIGMA_TOKEN`, a changelog from the file's versions.
- `design_tokens {action:"sync", path}` brings code-side token changes back into Figma: a token renamed in code
  renames its variable (DTCG exports keep each variable's id), new tokens are created, values and aliases updated,
  aliases may point at library variables. Variables missing from the file are listed, and deleted only with
  `deleteMissing:true`.

### See what changed

- `checkpoint {action:"diff"}` lists what changed since a checkpoint: layers added, removed and changed (text, size,
  position, fills, strokes, radius, opacity, spacing, font, visibility), renames included. No token needed.

### Drawing

- `build` vectors take any SVG path (`d`) or a list of points (`smooth` for a curve through them), editable in Figma.
- Text on a path (`textPath`), variable-width strokes (`strokeProfile`), Figma Draw brushes (`brush`) and hand-drawn
  wobble (`dynamic`). Open paths get a centered stroke.
- Pattern fills are supported where Figma allows them; the current Figma build refuses them from plugins, which gives
  a warning and keeps the default fill.

### FigJam diagrams

- `{type:"diagram"}` now reads state diagrams, ER diagrams, sequence diagrams and gantt charts, besides flowcharts.
- Update in place: the same spec with `update:"<section id>"` changes only the layers the diagram made. The team's
  stickies, moves and renames stay.
- Layers never overlap: a subgraph's section moves clear of nodes outside it, and an update moves new layers off what
  stays.
- Edges that go back up the flow, or skip a row with a node in the way, go round the side instead of through shapes.
  Left-to-right diagrams leave room for long edge labels.
- `describe {nodeId, format:"mermaid"}` reads any board back as Mermaid, hand-drawn ones included.

### Fixes

- Connector labels in FigJam: a new connector has no font, so every labelled edge failed. Labels now use FigJam's
  default font, and a connector that fails is removed instead of left on the board.
- Connectors between two nodes of a nested section were drawn in the wrong place.

### Docs

- The server instructions and the `guide` tool cover the new features, and how to keep long scripts from freezing
  Figma.
- [docs/web-clients.md](docs/web-clients.md): a design proposal for using Figma Bridge from web AI clients without
  Node. Not implemented.
