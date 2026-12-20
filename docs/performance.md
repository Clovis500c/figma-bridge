# Performance: no more frozen Figma

A Figma plugin shares Figma's thread: while plugin code runs synchronously, the canvas cannot repaint or take input.
Every Plugin API call costs ~0.5 ms (create, `appendChild`, setting `fills` is more), so a script that touches
thousands of layers is seconds of work. The bridge cannot make the API faster; it makes sure that work is cut into
slices of ~250 ms, with Figma repainting in between.

## What the plugin does

- **Scripts pause on their own.** Before `run_script` compiles a script, every `for`, `for…of`, `while` and `do`
  loop that runs in an async scope (the script itself, an async function or arrow in it) gets a pause point at the
  start of its body: `if (__fbDue()) await __fbYield();`. It costs one clock read per iteration and yields only
  after 250 ms of work. A body without braces is wrapped only when it is one statement ending with `;` on the
  loop's line. Callbacks of `forEach`, `map` or `sort` cannot `await`: `utils.each(items, fn)` and
  `utils.map(items, fn)` are their pausing versions. No line break is added, so error lines stay right, and code
  the rewrite would break compiles as written. See `plugin/lib/instrument.ts`.
- **Cancel and timeouts stop scripts.** A pause point is also where a script stops after **Cancel** in the plugin or
  its timeout (code `CANCELLED` or `TIMEOUT`); work done before stays in the file.
- **Pauses do not use timers.** While Figma's window is in the background, Chromium clamps chained `setTimeout`
  calls to ~1 s each after the fifth: 30 `setTimeout(0)` took over 30 s, and a 2,000-layer `build` (which pauses
  every 250 ms) ran past its 90 s timeout. A `figma.clientStorage` read is answered by the host as a new task, in
  ~0 ms and unthrottled (60 chained reads: 0 ms each), and lets Figma repaint. `getNodeByIdAsync` and microtasks do
  not yield.
- **Long commands pause too:** `build` (per layer, and while naming the layers by role), `audit`, `describe` and
  `export_code` walk large trees with the same pause.
- **`find` filters by type inside Figma** (`findAllWithCriteria`): 3x faster than `findAll` with a callback on a
  54,000-layer page.
- **Caches stay warm.** Local styles and variables are reloaded only after `run_script` and `design_tokens`, the
  commands that can change them.

## Measuring

`FIGMA_BRIDGE_PROFILE=1` on the server adds a `profile` entry after each tool result, also written to the server
log:

| Field | Meaning |
|---|---|
| `total` | ms as the agent sees it |
| `maxBlockMs` | longest stretch Figma could not repaint during the command |
| `uiIn`, `toPlugin` | decoding the request in the plugin UI, then the hop to the plugin thread |
| `undoBefore`, `undoAfter` | `figma.commitUndo()` around the command (one Ctrl+Z step per command) |
| `compile`, `exec`, `serialize` | `run_script`: compiling the script, running it, turning the result into JSON |
| `buildFonts`, `buildNodes`, `buildNames` | `build`: font loading, layers, role names |
| `loadStyles`, `loadVariables` | reloading local styles and variables when the cache was cold |
| `toUi`, `uiRender`, `base64`, `encode` | the reply: hop to the UI, activity log, image bytes, JSON |
| `transport` | the rest: WebSocket and hub |

`bun run bench` runs the same cases in the open file, on a temporary page it deletes afterwards, and exits with an
error when a case blocks Figma longer than `--max-block` ms (default 600): the regression guard for freezes.
`test/instrument.test.ts` covers the loop rewrite and checks that a 1.2 s busy loop lets a timer run at least every
~300 ms.

## Numbers

Figma desktop on Windows, a 54,000-layer file. "Block" is the longest freeze of the canvas.

| Case | 1.16.0 block | Now: block | Now: total |
|---|---|---|---|
| `run_script`: create 2,000 layers | 5,138 ms | 485 ms | 6.4 s |
| `run_script`: create 3,000 + restyle 5,000 layers | 18,877 ms | 527 ms | 18.6 s |
| `build`: 2,000 layers, Figma in the background | over 90 s (timed out) | 536 ms | 11.3 s |
| `build`: 2,000 layers, Figma in front | 954 ms | 446 ms | 13.9 s |
| `find` TEXT on a 54,000-layer page | 387 ms (`findAll`) | 102 ms | 0.13 s |
| `run_script`: 20,000-item result | 225 ms total | 51 ms | 0.12 s |
| `screenshot`: 2,000-layer frame at 2x | 177 ms total | 57 ms | 0.13 s |

`commitUndo` costs 2 to 9 ms even after 5,000 changes, and reloading styles and variables ~1 ms here: neither was a
cause. `findAll()` on a whole 54,000-layer page (~770 ms) is one API call the plugin cannot split.
