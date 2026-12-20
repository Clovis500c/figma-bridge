import { expect, test } from "bun:test";
import { normalizePath, pointsPath } from "../src/vector-path";

test("absolute output for relative, H/V, S/T and implicit commands", () => {
  expect(normalizePath("m10 10 h20 v20 h-20z")).toBe("M 10 10 L 30 10 L 30 30 L 10 30 Z");
  expect(normalizePath("M0 0 10 10 20 0")).toBe("M 0 0 L 10 10 L 20 0");
  expect(normalizePath("M0,0 C10,0 20,10 20,20 S30,40 40,40")).toBe("M 0 0 C 10 0 20 10 20 20 C 20 30 30 40 40 40");
  expect(normalizePath("M0 0 Q10 10 20 0 T40 0")).toBe("M 0 0 Q 10 10 20 0 Q 30 -10 40 0");
  expect(normalizePath("M1.5.5-1-2")).toBe("M 1.5 0.5 L -1 -2");
});

test("arcs become cubics that end where the arc ends", () => {
  const d = normalizePath("M0 50 A50 50 0 0 1 100 50");
  const parts = d.split(" C ");
  expect(parts.length).toBe(3); // a half circle: two quarter cubics
  expect(d.endsWith("100 50")).toBe(true);
  // The top of the half circle (quarter point) is at (50, 0).
  expect(parts[1]!.split(" ").slice(4).map(Number)).toEqual([50, 0]);
});

test("bad data is refused with a reason", () => {
  expect(() => normalizePath("L 10 10")).toThrow("must start with M");
  expect(() => normalizePath("M 0 0 C 1 2")).toThrow("expected a number after C");
});

test("points, straight or smooth, open or closed", () => {
  expect(pointsPath([[0, 0], [10, 0], [10, 10]])).toBe("M 0 0 L 10 0 L 10 10");
  expect(pointsPath([[0, 0], [10, 0], [10, 10]], { closed: true })).toBe("M 0 0 L 10 0 L 10 10 Z");
  const smooth = pointsPath([[0, 0], [50, 50], [100, 0]], { smooth: true });
  expect(smooth).toBe("M 0 0 C 8.333 8.333 33.333 50 50 50 C 66.667 50 91.667 8.333 100 0");
  expect(() => pointsPath([[0, 0]])).toThrow("at least two");
});
