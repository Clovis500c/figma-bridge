// Figma Motion (Plugin API 1.130+): animation styles on layers, timelines and video export.
import { codeError, getNode, round } from "./util";

function motionApi(): any {
  const m = (figma as any).motion;
  if (!m || typeof m.figmaAnimationStyles !== "function") throw codeError("Motion needs a newer Figma version (Plugin API 1.130+)", "UNSUPPORTED");
  return m;
}

/** Figma names its styles with i18n keys ("motion.preset_name.opacity"): "opacity" for people and agents. */
export function friendlyName(name: string): string {
  return String(name)
    .replace(/^motion\.preset_name\./, "")
    .replace(/_/g, " ");
}

const norm = function (s: string): string {
  return friendlyName(s).toLowerCase().replace(/[\s_-]+/g, "");
};

/** Everyday names → a Figma style and the props that make it do that. */
const ALIASES: { [name: string]: { style: string; props: any } } = {
  fadein: { style: "opacity", props: { type: "fadeIn" } },
  fadeout: { style: "opacity", props: { type: "fadeOut" } },
  fade: { style: "opacity", props: { type: "fadeIn" } },
  slidein: { style: "position", props: { type: "slide_in" } },
  slideout: { style: "position", props: { type: "slide_out" } },
  slide: { style: "position", props: { type: "slide_in" } },
  scalein: { style: "scale", props: { type: "scaleIn" } },
  scaleout: { style: "scale", props: { type: "scaleOut" } },
  pop: { style: "scale", props: { type: "scaleIn" } },
  zoomin: { style: "scale", props: { type: "scaleIn" } },
  rotatein: { style: "rotation", props: { type: "rotateIn" } },
  rotateout: { style: "rotation", props: { type: "rotateOut" } },
  spin: { style: "rotation", props: { type: "rotateIn" } },
  growin: { style: "size", props: { type: "resize_in" } },
  stagger: { style: "text stagger", props: {} },
};

interface StyleRef {
  styleId: string;
  name: string;
  kind: "FIGMA" | "CUSTOM";
  description?: string;
  props?: any;
}

async function allStyles(): Promise<StyleRef[]> {
  const out: StyleRef[] = [];
  const figmaStyles: any[] = motionApi().figmaAnimationStyles() || [];
  for (let i = 0; i < figmaStyles.length; i++) {
    const s = figmaStyles[i];
    const ref: StyleRef = { styleId: s.styleId, name: friendlyName(s.name), kind: "FIGMA" };
    if (s.description) ref.description = s.description;
    if (s.props && Object.keys(s.props).length) ref.props = s.props;
    out.push(ref);
  }
  if (typeof (figma as any).getLocalCustomAnimationStylesAsync === "function") {
    const custom: any[] = await (figma as any).getLocalCustomAnimationStylesAsync();
    for (let i = 0; i < custom.length; i++) out.push({ styleId: custom[i].id, name: custom[i].name, kind: "CUSTOM" });
  }
  return out;
}

async function findStyleRef(ref: string): Promise<StyleRef & { aliasProps?: any }> {
  const list = await allStyles();
  for (let i = 0; i < list.length; i++) if (list[i].styleId === ref || list[i].name === ref) return list[i];
  const key = norm(ref);
  for (let i = 0; i < list.length; i++) if (norm(list[i].name) === key) return list[i];
  const alias = ALIASES[key];
  if (alias) {
    for (let i = 0; i < list.length; i++) if (norm(list[i].name) === norm(alias.style)) return Object.assign({}, list[i], { aliasProps: alias.props });
  }
  throw codeError(
    'Animation style "' + ref + '" not found. Available: ' +
      list
        .slice(0, 30)
        .map(function (s) {
          return s.name;
        })
        .join(", ") +
      " (or fade in/out, slide in/out, scale in/out, pop, rotate in/out)",
    "NOT_FOUND",
  );
}

/** animation: "Style name" | {style, duration?, delay?, props?} → applied style instance id. */
export async function applyAnimation(node: any, spec: any): Promise<string> {
  if (!node || typeof node.applyAnimationStyle !== "function") throw codeError("This layer cannot be animated", "BAD_ARGS");
  const s = typeof spec === "string" ? { style: spec } : spec || {};
  const style = await findStyleRef(String(s.style || s.name || ""));
  if (style.kind === "CUSTOM") {
    const cfg: any = { type: "CUSTOM" };
    if (typeof s.delay === "number") cfg.timelineOffset = s.delay;
    return node.applyAnimationStyle(style.styleId, cfg);
  }
  const cfg: any = { type: "FIGMA" };
  if (typeof s.duration === "number") cfg.duration = s.duration;
  if (typeof s.delay === "number") cfg.timelineOffset = s.delay;
  if (style.aliasProps || (s.props && typeof s.props === "object")) cfg.props = Object.assign({}, style.aliasProps || {}, s.props || {});
  return node.applyAnimationStyle(style.styleId, cfg);
}

function nodeMotion(n: any) {
  const out: any = { id: n.id, name: n.name };
  try {
    out.styles = (n.animationStyles || []).map(function (a: any) {
      return Object.assign({}, a, { name: friendlyName(a.name) });
    });
  } catch (e) {}
  try {
    out.timelines = (n.timelines || []).map(function (t: any) {
      return { id: t.id, duration: round(t.duration) };
    });
  } catch (e) {}
  try {
    out.animated = Object.keys(n.animations || {});
  } catch (e) {}
  try {
    out.manualTracks = Object.keys(n.manualKeyframeTracks || {});
  } catch (e) {}
  return out;
}

const FORMATS: { [f: string]: string } = { mp4: "MP4", gif: "GIF", webm: "WEBM" };

/** The motion command: styles | get | apply | remove | duration | export. */
export async function motion(p: any) {
  const action = String(p.action || "styles");
  if (action === "styles") {
    motionApi();
    return { styles: await allStyles(), playhead: motionApi().playheadPosition };
  }
  const node: any = p.nodeId ? await getNode(p.nodeId) : figma.currentPage.selection[0];
  if (!node) throw codeError("No nodeId given and nothing is selected", "BAD_ARGS");
  switch (action) {
    case "get":
      motionApi();
      return nodeMotion(node);
    case "apply": {
      const id = await applyAnimation(node, { style: p.style, duration: p.duration, delay: p.delay, props: p.props });
      return { appliedId: id, node: nodeMotion(node) };
    }
    case "remove": {
      const styles: any[] = node.animationStyles || [];
      let removed = 0;
      for (let i = 0; i < styles.length; i++) {
        const id = styles[i].id;
        if (p.appliedId && id !== p.appliedId) continue;
        node.removeAnimationStyle(id);
        removed++;
      }
      return { removed: removed, node: nodeMotion(node) };
    }
    case "duration": {
      if (typeof p.duration !== "number") throw codeError("duration (seconds) is required", "BAD_ARGS");
      const timelines: any[] = node.timelines || [];
      const t = p.timelineId
        ? timelines.filter(function (x) {
            return x.id === p.timelineId;
          })[0]
        : timelines[0];
      if (!t) throw codeError(node.name + " is not on a Motion timeline: apply an animation style first", "BAD_ARGS");
      node.setTimelineDuration(t.id, p.duration);
      return nodeMotion(node);
    }
    case "export": {
      const format = FORMATS[String(p.format || "mp4").toLowerCase()];
      if (!format) throw codeError("format must be mp4, gif or webm", "BAD_ARGS");
      // Video export works on the top-level frame that holds the animation.
      let frame: any = node;
      if (typeof node.getTopLevelFrame === "function") frame = node.getTopLevelFrame() || node;
      const settings: any = { format: format };
      if (p.fps) settings.fps = p.fps;
      if (p.quality && format !== "GIF") settings.quality = String(p.quality).toUpperCase();
      if (p.loop !== undefined && format === "GIF") settings.loopCount = p.loop === true ? 0 : Number(p.loop);
      if (p.width) settings.constraint = { type: "WIDTH", value: p.width };
      let bytes: Uint8Array;
      try {
        bytes = await frame.exportAsync(settings);
      } catch (e) {
        // Figma's video renderer fails with an empty or vague message ("Video export failed").
        const why = e && (e as any).message ? String((e as any).message) : "no reason given";
        throw codeError(
          "Figma could not render the " + format + " (" + why + "). Figma's video export sometimes fails until the file is reopened: try again, a GIF, or File → Export in Figma.",
          "EXPORT_FAILED",
        );
      }
      return { bytes: bytes, format: format, name: frame.name, nodeId: frame.id };
    }
    default:
      throw codeError("Unknown motion action: " + action + " (styles | get | apply | remove | duration | export)", "BAD_ARGS");
  }
}
