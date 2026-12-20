// export_code {docs:true}: one Markdown page per component, from what Figma knows (properties, variants, tokens
// per variant, accessibility), what the project knows (the code component, parity) and, with a token, the
// version history (a changelog of what changed in the component between saved versions).
import { diffLayer, type RestNode, type RestVersion } from "../rest";
import { type ConnectEntry, type FigmaComponent, figmaUrl, type Spec } from "./connect";
import type { PlannedFile } from "./plan";

export interface ChangelogEntry {
  version: string;
  date: string;
  label?: string;
  author?: string;
  changes: string[];
}

/**
 * What changed in each component between consecutive versions. versions: newest first; nodesAt: the component
 * nodes at each version (from GET /files/:key/nodes?version=). The newest entry compares the last version with now.
 */
export function changelogs(ids: string[], versions: RestVersion[], nodesAt: Map<string, Record<string, RestNode | undefined>>, max = 20): Map<string, ChangelogEntry[]> {
  const out = new Map<string, ChangelogEntry[]>(ids.map((id) => [id, []]));
  // Pairs (older → newer), "now" first.
  const steps = ["now", ...versions.map((v) => v.id)];
  for (let i = 0; i + 1 < steps.length; i++) {
    const newer = nodesAt.get(steps[i]!);
    const older = nodesAt.get(steps[i + 1]!);
    if (!newer || !older) continue;
    // The changes between version i+1 and the one after it were saved in the newer version (i), except for "now".
    const v = i === 0 ? null : versions[i - 1]!;
    for (const id of ids) {
      const a = older[id];
      const b = newer[id];
      if (!a && !b) continue;
      const changes: string[] = [];
      if (!a) changes.push("created");
      else if (!b) changes.push("deleted");
      else {
        const d = diffLayer(a, b, 30);
        if (d.renamed) changes.push(`renamed ${d.renamed}`);
        for (const x of d.added) changes.push(`added ${x.path}`);
        for (const x of d.removed) changes.push(`removed ${x.path}`);
        // Moving a component around the canvas is not a change to the component.
        for (const x of d.changed) {
          const real = (x.changes ?? []).filter((c) => !c.startsWith("moved"));
          if (real.length) changes.push(`${x.path || b.name}: ${real.join(", ")}`);
        }
      }
      if (!changes.length) continue;
      const list = out.get(id)!;
      if (list.length >= max) continue;
      list.push(
        v
          ? { version: v.id, date: v.created_at.slice(0, 10), ...(v.label ? { label: v.label } : {}), ...(v.user?.handle ? { author: v.user.handle } : {}), changes }
          : { version: "now", date: "unsaved", label: "since the last version", changes },
      );
    }
  }
  return out;
}

const cell = (v: unknown) => (v === undefined || v === null || v === "" ? "–" : String(v).replace(/\|/g, "\\|").replace(/\n/g, " "));
const row = (cells: unknown[]) => `| ${cells.map(cell).join(" | ")} |`;
const table = (head: string[], rows: unknown[][]) => [row(head), `|${head.map(() => " --- ").join("|")}|`, ...rows.map(row)].join("\n");
const box = (s: Spec) => `${Math.round(s.width)}×${Math.round(s.height)}`;
/** CSS shorthand: 8, 8 16, or all four sides. */
const pad = (s: Spec) => {
  const p = s.padding;
  if (!p) return undefined;
  if (p.every((x) => x === p[0])) return String(p[0]);
  return p[0] === p[2] && p[1] === p[3] ? `${p[0]} ${p[1]}` : p.join(" ");
};
const radius = (s: Spec) => (Array.isArray(s.radius) ? s.radius.join(" ") : s.radius);
const tokenNames = (s: Spec | undefined) => [...new Set((s?.tokens ?? []).map((t) => `${t.variable ?? t.style}${t.property ? ` (${t.property})` : ""}`))];

export interface DocOptions {
  fileKey?: string;
  /** The component's Code Connect result, when export_code ran in a project. */
  entry?: ConnectEntry;
  changelog?: ChangelogEntry[];
  /** Why there is no changelog (no token, no file key…). */
  changelogNote?: string;
}

export function componentDoc(fc: FigmaComponent, opts: DocOptions = {}): string {
  const out: string[] = [`# ${fc.name}`, ""];
  if (fc.description) out.push(fc.description.trim(), "");
  out.push(`Figma: [${fc.page ? `${fc.page} / ` : ""}${fc.name}](${figmaUrl(opts.fileKey, fc.id)})`);
  const e = opts.entry;
  if (e?.code) out.push(`Code: \`import { ${e.code.name} } from "${e.code.import}"\` (${e.code.file})${e.via ? `, linked by ${e.via}` : ""}`);
  out.push("");

  const props = fc.props.filter((p) => p.type !== "VARIANT" || (p.options?.length ?? 0) > 0);
  if (props.length) {
    out.push("## Properties", "");
    out.push(table(["Property", "Type", "Values", "Default"], props.map((p) => [p.name, p.type.toLowerCase().replace("_", " "), p.options?.join(", "), p.default])));
    out.push("");
  }

  const variants = fc.variants?.filter((v) => v.spec) ?? [];
  if (variants.length) {
    out.push("## Variants", "");
    const axes = Object.keys(variants[0]!.values);
    out.push(table([...axes, "W×H", "Padding", "Gap", "Radius", "Fill", "Tokens"], variants.map((v) => [...axes.map((a) => v.values[a]), box(v.spec!), pad(v.spec!), v.spec!.gap, radius(v.spec!), v.spec!.fill, tokenNames(v.spec).join(", ")])));
    out.push("");
  } else if (fc.spec) {
    const s = fc.spec;
    out.push("## Layout", "", table(["W×H", "Padding", "Gap", "Radius", "Fill"], [[box(s), pad(s), s.gap, radius(s), s.fill]]), "");
  }

  // Tokens: one list, with the variants that use each (all variants: no list).
  const usage = new Map<string, string[]>();
  const sources = variants.length ? variants.map((v) => ({ name: v.name, spec: v.spec })) : [{ name: fc.name, spec: fc.spec }];
  for (const s of sources) for (const t of tokenNames(s.spec)) usage.set(t, [...(usage.get(t) ?? []), s.name]);
  if (usage.size) {
    out.push("## Tokens", "");
    for (const [t, users] of [...usage].sort((a, b) => a[0].localeCompare(b[0]))) out.push(`- \`${t}\`${users.length < sources.length ? `: ${users.join("; ")}` : ""}`);
    out.push("");
  }

  const text = (variants[0]?.spec ?? fc.spec)?.text ?? [];
  if (text.length) {
    out.push("## Text", "");
    out.push(table(["Layer", "Style", "Font", "Size", "Color"], text.map((t) => [t.layer, t.style, t.font, t.size, t.color])));
    out.push("");
  }

  const a11y: string[] = [];
  for (const s of sources) {
    const a = s.spec?.a11y;
    if (!a) continue;
    if (a.minTarget < 24) a11y.push(`${s.name}: target ${a.minTarget}px, under the 24px minimum (WCAG 2.5.8)`);
    if (a.lowestContrast !== undefined && a.lowestContrast < 4.5) a11y.push(`${s.name}: text contrast ${a.lowestContrast.toFixed(2)}:1, under 4.5:1`);
  }
  out.push("## Accessibility", "", ...(a11y.length ? a11y.map((x) => `- ${x}`) : ["- Targets and text contrast pass (24px, 4.5:1)."]), "");

  if (e && (e.drift.length || e.parity?.issues.length || e.parity?.notes.length)) {
    out.push("## Design and code", "");
    for (const d of e.drift) out.push(`- ${d}`);
    for (const i of e.parity?.issues ?? []) out.push(`- ${i.variant ? `${i.variant}: ` : ""}${i.property} is ${i.figma} in Figma, ${i.code} in code`);
    for (const n of e.parity?.notes ?? []) out.push(`- ${n}`);
    out.push("");
  }

  out.push("## Changelog", "");
  if (opts.changelog?.length) {
    for (const c of opts.changelog) {
      out.push(`### ${c.date}${c.label ? ` · ${c.label}` : ""}${c.author ? ` · ${c.author}` : ""}`, "");
      for (const x of c.changes.slice(0, 12)) out.push(`- ${x}`);
      if (c.changes.length > 12) out.push(`- … ${c.changes.length - 12} more`);
      out.push("");
    }
  } else out.push(opts.changelogNote ?? "No change in the versions read.", "");
  return out.join("\n").replace(/\n{3,}/g, "\n\n");
}

const fileName = (name: string) => name.replace(/[/\\]+/g, "-").replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "") || "Component";

/** One page per component and an index, under dir. */
export function planDocs(components: FigmaComponent[], dir: string, opts: { fileKey?: string; entries?: ConnectEntry[]; changelogs?: Map<string, ChangelogEntry[]>; changelogNote?: string }): PlannedFile[] {
  const used = new Set<string>();
  const files: PlannedFile[] = [];
  const index: string[] = ["# Components", "", "Generated by Figma Bridge from the Figma file: run export_code {docs:true} again to refresh.", ""];
  for (const fc of components) {
    let name = fileName(fc.name);
    for (let i = 2; used.has(name.toLowerCase()); i++) name = `${fileName(fc.name)}-${i}`;
    used.add(name.toLowerCase());
    const path = `${dir}/${name}.md`;
    files.push({ path, kind: "code", content: componentDoc(fc, { fileKey: opts.fileKey, entry: opts.entries?.find((x) => x.figma.id === fc.id), changelog: opts.changelogs?.get(fc.id), changelogNote: opts.changelogNote }) });
    index.push(`- [${fc.name}](${name}.md)${fc.variants?.length ? `: ${fc.variants.length} variants` : ""}`);
  }
  files.push({ path: `${dir}/README.md`, kind: "code", content: `${index.join("\n")}\n` });
  return files;
}
