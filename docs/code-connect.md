# Code Connect, drift and parity

`export_code {projectPath, connect: true}` links the Figma file's components to the components of the app at
`projectPath`, and checks that both still say the same thing. It reads the project (nothing is executed) and the
components in Figma: the whole file, or only those inside `nodeId` (a page, a section or a component set).

```text
export_code { projectPath: "C:/code/shop", connect: true }              # plan and report
export_code { projectPath: "C:/code/shop", connect: true, write: true }  # add the files
```

## Links

Each Figma component (or component set) is matched to a code component:

1. a Code Connect file already in the project (`*.figma.tsx`, `*.figma.ts`…) whose URL names the component's node id;
2. an entry of `figma-bridge.map.json` (by `nodeId`, then by name);
3. the component index `export_code` already builds: same name, or a prefixed one (`AppButton`, `UserAvatar`), the
   candidate whose props cover the most Figma properties winning.

For React and React Native, a new link becomes a Code Connect file next to the components:

```tsx
import figma from "@figma/code-connect";
import { Button } from "@/components/ui/button";

figma.connect(Button, "https://www.figma.com/design/KEY/?node-id=10-1", {
  props: {
    variant: figma.enum("Variant", { "Primary": "default", "Secondary": "secondary", "Ghost": "ghost" }),
    size: figma.enum("Size", { "Small": "sm", "Medium": "default" }),
    disabled: figma.enum("State", { "Disabled": true }),
    children: figma.string("Label"),
  },
  example: (props) => <Button variant={props.variant} size={props.size} disabled={props.disabled}>{props.children}</Button>,
});
```

Variant values are translated the same way `export_code` translates instances (Primary → default, Small → sm…).
Interaction states (Hover, Pressed) are left to CSS; a Disabled state sets `disabled`. "Show icon" style booleans,
which only show or hide a layer, are not props. Publish the files to Dev Mode with `npx figma connect publish`.

Vue and Svelte have no Code Connect parser, so the links go to `figma-bridge.map.json` instead (with the node id and
the property names). Existing entries are never changed.

`export_code` (without `connect`) uses all these links: an instance of a connected component becomes that code
component even when its Figma name says nothing like it.

## Report

```json
{
  "coverage": { "figma": 4, "connected": 1, "new": 2, "unmapped": 1, "percent": 75, "codeOnly": ["DatePicker (src/components/date-picker.tsx)"] },
  "components": [
    { "figma": { "id": "10:1", "name": "Button" }, "status": "new", "via": "src/components/Button.figma.tsx",
      "drift": ["Variant: no variant value for Fancy (code has default, destructive, outline, secondary, ghost, link)"],
      "parity": { "checked": 14, "issues": [{ "property": "height", "figma": 30, "code": 32, "variant": "Variant=Primary, Size=Small" }], "notes": [] } }
  ]
}
```

- **coverage**: connected (already linked), new (planned now), unmapped (no code component found). `codeOnly` lists
  project components no Figma component maps to.
- **drift**: Figma properties or options with no code prop or value; code values no Figma variant shows; required
  code props with no Figma property; Code Connect files that read a property or option Figma no longer has, or miss a
  new one.
- **parity**: for each resting variant, the variant's height, padding, gap, radius, font size and weight against the
  code for the same prop values: `cva` variants and Tailwind classes (the project's own radius tokens included), a
  Vue or Svelte `<style>`, styled-components, or a `Name.module.css` next to the component. Only the padding sides
  the code sets are compared. Notes flag Figma variables with no project token of the same name, raw colors that
  match no token, targets under 24 px (WCAG 2.5.8), text contrast under 4.5:1, and clickable `<div>`s in the code.

## Limits

- Code values are read from the source text, not computed: a class built at run time, a theme function or CSS-in-JS
  with variables is not seen. Variant-specific CSS outside `cva` is not read (the first rule stands for the whole
  component).
- Library components (MUI, Chakra) are linked but not compared: their styles live in the library.
- The plugin gets the file key only when it runs as a development or private plugin; otherwise the URLs say
  `FILE_KEY`.
