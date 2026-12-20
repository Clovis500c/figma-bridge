import { describe, expect, test } from "bun:test";

// Plugin modules are loaded at run time: they are typed against the Figma typings, not Bun's.
const { instrumentLoops, PAUSE } = (await import("../plugin/lib/instrument")) as any;
const AsyncFunction: any = Object.getPrototypeOf(async function () {}).constructor;

const count = (s: string) => s.split(PAUSE).length - 1;
const compiles = (s: string) => new AsyncFunction("figma", "__fbDue", "__fbYield", s);

describe("instrumentLoops", () => {
  test("pauses loops of the script itself", () => {
    const src = [
      "for (let i = 0; i < 10; i++) { a(i); }",
      "for (const n of nodes) { n.x = 1; }",
      "while (k--) { b(); }",
      "do { c(); } while (x);",
      "for await (const p of pages) { d(p); }",
      "outer: for (const a of b) { for (const c of a) { if (c) continue outer; } }",
    ].join("\n");
    const out = instrumentLoops(src);
    expect(count(out)).toBe(7);
    expect(out.split("\n").length).toBe(src.split("\n").length);
    expect(() => compiles(out)).not.toThrow();
  });

  test("pauses inside async functions and arrows, never inside sync callbacks", () => {
    const src = `
      nodes.forEach((n) => { for (const c of n.children) { c.x = 0; } });
      nodes.map(function (n) { while (n) { n = n.parent; } return 1; });
      const o = { walk(n) { for (const c of n) { c.y = 1; } }, get size() { for (;;) { return 1; } } };
      class W { constructor() { for (const a of []) { } } static { for (const b of []) { } } }
      await Promise.all(nodes.map(async (n) => { for (const c of n.children) { await c.loadAsync(); } }));
      await Promise.all(nodes.map(async n => { for (const c of n) { c.z = 2; } }));
      async function f(list) { for (const x of list) { g(x); } }
      const obj = { async run() { for (const x of y) { } } };
    `;
    const out = instrumentLoops(src);
    expect(count(out)).toBe(4);
    expect(out).toContain("async (n) => { for (const c of n.children) { " + PAUSE);
    expect(out).toContain("nodes.forEach((n) => { for (const c of n.children) { c.x");
    expect(() => compiles(out)).not.toThrow();
  });

  test("leaves strings, templates, comments and regexes alone", () => {
    const src = [
      'const s = "for (x) { y }";',
      "const t = `while (a) { ${ items.map(i => { for (const k of i) { } }) } }`;",
      "// for (;;) { }",
      "/* while (1) { } */",
      "const re = /for\\(x\\)\\{/;",
      "const half = total / 2; const q = a / b / c;",
      "if (re.test(s)) { for (const ch of s) { n++; } }",
    ].join("\n");
    const out = instrumentLoops(src);
    expect(count(out)).toBe(1);
    expect(() => compiles(out)).not.toThrow();
  });

  test("default-parameter objects do not open a function body", () => {
    const src = "function f(a = { b: 1 }) { for (const x of a) { } }\nasync function h({ a, b } = {}) { while (a) { a--; } }";
    const out = instrumentLoops(src);
    expect(count(out)).toBe(1);
    expect(out).toContain("while (a) { " + PAUSE);
    expect(() => compiles(out)).not.toThrow();
  });

  test("a one-line body without braces is wrapped; anything less certain is not", () => {
    const src = [
      "for (let i = 0; i < 3000; i++) frame.appendChild(figma.createRectangle());",
      "while (queue.length) visit(queue.pop(), { deep: true });",
      "for (const n of list) n.x = 1",
      "for (const n of list)",
      "  n.y = 2;",
      "for (const a of b) for (const c of a) c.z = 3;",
      "do { k++; } while (k < 3);",
      "for (const s of list) if (s) s.w = 4;",
    ].join("\n");
    const out = instrumentLoops(src);
    expect(out.split("\n")[0]).toBe("for (let i = 0; i < 3000; i++) { " + PAUSE + " frame.appendChild(figma.createRectangle()); }");
    expect(out.split("\n")[1]).toBe("while (queue.length) { " + PAUSE + " visit(queue.pop(), { deep: true }); }");
    expect(count(out)).toBe(4); // the two above, the do block and the inner loop of line 6
    expect(out.split("\n").length).toBe(src.split("\n").length);
    expect(() => compiles(out)).not.toThrow();
  });

  test("unparseable code comes back unchanged", () => {
    expect(instrumentLoops("const s = 'open")).toBe("const s = 'open");
    expect(instrumentLoops("for (;;) { /* open")).toBe("for (;;) { /* open");
  });
});

describe("a long script no longer freezes the thread", () => {
  // The same clock and macrotask yield as plugin/lib/util.ts breathe(), on Bun's event loop.
  test("a 1.2 s busy loop lets a timer run at least every ~300 ms", async () => {
    let lastBreath = Date.now();
    const due = () => Date.now() - lastBreath >= 250;
    const pause = () => new Promise<void>((r) => setTimeout(() => ((lastBreath = Date.now()), r()), 0));
    const src = "const end = Date.now() + 1200; let n = 0; while (Date.now() < end) { n++; } return n;";
    const fn = new AsyncFunction("__fbDue", "__fbYield", instrumentLoops(src));
    let last = Date.now();
    let maxGap = 0;
    let on = true;
    (function tick() {
      const now = Date.now();
      maxGap = Math.max(maxGap, now - last);
      last = now;
      if (on) setTimeout(tick, 0);
    })();
    const n = await fn(due, pause);
    on = false;
    expect(n).toBeGreaterThan(0);
    expect(maxGap).toBeLessThan(400);
  });
});
