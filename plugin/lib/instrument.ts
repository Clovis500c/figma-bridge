// Automatic pause points for run_script: a loop body gets `if (__fbDue()) await __fbYield();` at its start
// when that loop runs directly in an async scope (the script itself, an async function or arrow), so long
// scripts let Figma repaint every ~250 ms without the agent calling utils.breathe(). Sync callbacks
// (forEach, map, sort) are left alone: `await` is not legal there. A body without braces is wrapped in
// some only when it is one statement ending with ";" on the loop's line (with ASI the end is a guess).
// Never adds a line break (error line numbers stay right). The caller falls back to the original code if
// the result does not compile.
// Syntax stays ES2017 (no ?. ?? object spread or optional catch binding): the sandbox parser is conservative.

export const PAUSE = "if (__fbDue()) await __fbYield();";

interface Tok {
  t: "w" | "p" | "x"; // word, punctuation, opaque (string, template, regex, number)
  v: string;
  start: number;
  end: number; // index just after the token
}

// Regexes, not lookup objects: an object would answer for "constructor" or "toString".
const REGEX_AFTER_WORD = /^(return|typeof|case|in|of|instanceof|new|delete|void|throw|else|do|yield|await)$/;

function tokenize(src: string): Tok[] | null {
  const out: Tok[] = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const start = i;
    const c = src.charAt(i);
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const next = src.charAt(i + 1);
    if (c === "/" && next === "/") {
      while (i < n && src.charAt(i) !== "\n") i++;
      continue;
    }
    if (c === "/" && next === "*") {
      const e = src.indexOf("*/", i + 2);
      if (e === -1) return null;
      i = e + 2;
      continue;
    }
    if (c === "'" || c === '"') {
      for (i++; i < n && src.charAt(i) !== c; i++) if (src.charAt(i) === "\\") i++;
      if (i >= n) return null;
      out.push({ t: "x", v: "str", start: start, end: ++i });
      continue;
    }
    if (c === "`") {
      // Opaque, ${…} included: no pause goes inside a template literal.
      let depth = 0;
      for (i++; i < n; i++) {
        const ch = src.charAt(i);
        if (ch === "\\") i++;
        else if (depth === 0 && ch === "`") break;
        else if (ch === "$" && src.charAt(i + 1) === "{") {
          depth++;
          i++;
        } else if (depth > 0 && ch === "{") depth++;
        else if (depth > 0 && ch === "}") depth--;
      }
      if (i >= n) return null;
      out.push({ t: "x", v: "tmpl", start: start, end: ++i });
      continue;
    }
    if (/[A-Za-z_$\u0080-\uffff]/.test(c)) {
      const s = i;
      while (i < n && /[\w$\u0080-\uffff]/.test(src.charAt(i))) i++;
      out.push({ t: "w", v: src.slice(s, i), start: start, end: i });
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(next || ""))) {
      while (i < n && /[\w.]/.test(src.charAt(i))) i++;
      out.push({ t: "x", v: "num", start: start, end: i });
      continue;
    }
    if (c === "/") {
      const prev = out[out.length - 1];
      const isRegex = !prev || (prev.t === "p" && !/[)\]}]/.test(prev.v)) || (prev.t === "w" && REGEX_AFTER_WORD.test(prev.v));
      if (isRegex) {
        let inClass = false;
        for (i++; i < n; i++) {
          const ch = src.charAt(i);
          if (ch === "\\") i++;
          else if (ch === "\n") return null;
          else if (ch === "[") inClass = true;
          else if (ch === "]") inClass = false;
          else if (ch === "/" && !inClass) break;
        }
        i++;
        while (i < n && /[a-z]/i.test(src.charAt(i))) i++;
        out.push({ t: "x", v: "re", start: start, end: i });
        continue;
      }
    }
    if (c === "=" && next === ">") {
      out.push({ t: "p", v: "=>", start: start, end: i + 2 });
      i += 2;
      continue;
    }
    out.push({ t: "p", v: c, start: start, end: ++i });
  }
  return out;
}

const CONTROL = /^(if|for|while|switch|catch|with|function)$/;
// Statements that cannot be wrapped as `{ pause; stmt; }` by the one-line rule.
const COMPOUND = /^(if|for|while|do|try|switch|function|class|const|let|var|async)$/;

function isLoopHead(head: Tok, before: Tok): boolean {
  return head.v === "for" || head.v === "while" || (head.v === "await" && before.v === "for");
}

/** Returns the code with a pause at the start of each loop body that runs in an async scope. */
export function instrumentLoops(src: string): string {
  const toks = tokenize(src);
  if (!toks) return src;
  const tokCount = toks.length;
  const NONE: Tok = { t: "p", v: "", start: -1, end: -1 };
  const at = function (k: number): Tok {
    return toks[k] || NONE;
  };
  // Index of the "(" matching each ")" (and the reverse is not needed).
  const openOf: { [close: number]: number } = {};
  const parens: number[] = [];
  for (let i = 0; i < toks.length; i++) {
    if (at(i).v === "(") parens.push(i);
    else if (at(i).v === ")" && parens.length) openOf[i] = parens.pop() as number;
  }
  // Per "{": does it open a function body (and is it async), a loop body, or another block?
  // scopes: one entry per open "{": "async" | "sync" (function bodies) | "" (blocks inherit).
  const scopes: string[] = [];
  const inserts: { at: number; text: string }[] = [];
  let pendingFn: { async: boolean; depth: number } | null = null; // `function …(` waiting for its body
  let parenDepth = 0;
  function asyncScope(): boolean {
    for (let k = scopes.length - 1; k >= 0; k--) if (scopes[k]) return scopes[k] === "async";
    return true; // the script itself is an async function body
  }
  for (let i = 0; i < toks.length; i++) {
    const tk = at(i);
    if (tk.t === "w" && tk.v === "function") {
      pendingFn = { async: at(i - 1).v === "async", depth: parenDepth };
      continue;
    }
    if (tk.v === "(") parenDepth++;
    else if (tk.v === ")") parenDepth--;
    if (tk.v === "}") {
      scopes.pop();
      continue;
    }
    if (tk.v === ")" && openOf[i] !== undefined && at(i + 1).v !== "{" && asyncScope()) {
      const o = openOf[i] as number;
      if (isLoopHead(at(o - 1), at(o - 2))) wrapStatement(i);
      continue;
    }
    if (tk.v !== "{") continue;
    const prev = at(i - 1);
    let kind = "";
    if (pendingFn && parenDepth === pendingFn.depth && prev.v === ")") {
      kind = pendingFn.async ? "async" : "sync";
      pendingFn = null;
    } else if (prev.v === "=>") {
      // async x => { or async (a, b) => {
      const head = at(i - 2);
      const open = openOf[i - 2];
      const before = head.v === ")" && open !== undefined ? at(open - 1) : head.t === "w" ? at(i - 3) : NONE;
      kind = before.v === "async" ? "async" : "sync";
    } else if (prev.v === ")" && openOf[i - 1] !== undefined) {
      const o = openOf[i - 1] as number;
      const head = at(o - 1);
      if (head.v === "for" || head.v === "while" || (head.v === "await" && at(o - 2).v === "for")) {
        if (asyncScope()) inserts.push({ at: tk.end, text: " " + PAUSE });
      } else if (!(head.t === "w" && CONTROL.test(head.v))) {
        // Method or getter body: `name(…) {`, `async name(…) {`; a computed `[key](…) {` counts as sync.
        kind = head.v !== "]" && at(o - 2).v === "async" ? "async" : "sync";
      }
    } else if (prev.t === "w" && prev.v === "do") {
      if (asyncScope()) inserts.push({ at: tk.end, text: " " + PAUSE });
    } else if (prev.t === "w" && prev.v === "static") {
      kind = "sync"; // class static block
    }
    scopes.push(kind);
  }
  if (!inserts.length) return src;
  inserts.sort(function (a, b) {
    return a.at - b.at;
  });
  let out = "";
  let from = 0;
  for (let k = 0; k < inserts.length; k++) {
    const ins = inserts[k] as { at: number; text: string };
    out += src.slice(from, ins.at) + ins.text;
    from = ins.at;
  }
  return out + src.slice(from);

  /** `for (…) stmt;` → `for (…) { pause stmt; }` when stmt ends with ";" on the same line. */
  function wrapStatement(close: number) {
    const first = at(close + 1);
    if (first === NONE || first.v === ";" || (first.t === "w" && COMPOUND.test(first.v))) return;
    let depth = 0;
    for (let j = close + 1; j < tokCount; j++) {
      const v = at(j).v;
      if (v === "(" || v === "[" || v === "{") depth++;
      else if (v === ")" || v === "]" || v === "}") {
        if (--depth < 0) return;
      } else if (v === ";" && depth === 0) {
        const end = at(j).end;
        if (src.slice(at(close).end, end).indexOf("\n") !== -1) return;
        inserts.push({ at: first.start, text: "{ " + PAUSE + " " });
        inserts.push({ at: end, text: " }" });
        return;
      }
    }
  }
}
