import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, test } from "node:test";
import { checkWidget, contrast, parsePath, resolveWidget, validateWidget, widgetSvg } from "../packages/client/widget.mjs";

const docExample = () => {
  const md = fs.readFileSync(new URL("../docs/widgets.md", import.meta.url), "utf8");
  return JSON.parse(md.match(/## Example\n\n```json\n([\s\S]*?)```/)![1]);
};

describe("widget gates", () => {
  test("wide:, tall: and large: override in their classes, most specific last", () => {
    const t = { text: "x", size: 13, "wide:size": 20, "tall:size": 24, "large:size": 34 };
    assert.equal(resolveWidget(t, "small")!.size, 13);
    assert.equal(resolveWidget(t, "wide")!.size, 20);
    assert.equal(resolveWidget(t, "tall")!.size, 24);
    assert.equal(resolveWidget(t, "large")!.size, 34);
    assert.equal(resolveWidget({ text: "x", size: 13, "wide:size": 20 }, "large")!.size, 20, "wide: reaches large");
  });

  test("show removes nodes, nested too; a root not shown resolves to null", () => {
    const t = { stack: "v", children: [{ text: "a" }, { text: "b", show: "wide" }, { stack: "h", show: ["large"], children: [{ text: "c", show: "small" }] }] };
    assert.deepEqual(resolveWidget(t, "small"), { stack: "v", children: [{ text: "a" }] });
    assert.deepEqual(resolveWidget(t, "large"), { stack: "v", children: [{ text: "a" }, { stack: "h", children: [] }] });
    assert.equal(resolveWidget({ text: "x", show: "wide" }, "small"), null);
  });
});

describe("widget validation", () => {
  test("unknown keys, gates, types and values are errors", () => {
    assert.deepEqual(validateWidget({ text: "x" }), []);
    assert.match(validateWidget({ text: "x", colour: "red" }).join(), /unknown property "colour"/);
    assert.match(validateWidget({ text: "x", "huge:size": 20 }).join(), /unknown gate/);
    assert.match(validateWidget({ text: "x", icon: "star" }).join(), /two types/);
    assert.match(validateWidget({ icon: "unicorn" }).join(), /unknown icon/);
    assert.match(validateWidget({ text: "x", color: "chartreuse" }).join(), /color must be/);
    assert.match(validateWidget({ stack: "v", children: [], "wide:children": [] }).join(), /can't be gated/);
    assert.match(validateWidget({ list: [] }).join(), /needs rowHeight/);
    assert.match(validateWidget({ path: "M0 0 L2 2" }).join(), /path must be/);
    assert.match(validateWidget({ text: "x", open: "http://example.com" }).join(), /https/);
    assert.deepEqual(validateWidget({ stack: "v", "wide:stack": "h", children: [] }), [], "the type itself can be gated");
  });

  test("limits: nodes and depth", () => {
    const many = { stack: "v", children: Array.from({ length: 300 }, () => ({ spacer: true })) };
    assert.match(validateWidget(many).join(), /301 nodes/);
    let deep: any = { text: "x" };
    for (let i = 0; i < 12; i++) deep = { stack: "v", children: [deep] };
    assert.match(validateWidget(deep).join(), /levels deep/);
  });

  test("paths parse into 0-1 commands", () => {
    assert.deepEqual(parsePath("M0 1 L0.5 0.2 Q0.6 0.1 1 0 Z"), [["M", 0, 1], ["L", 0.5, 0.2], ["Q", 0.6, 0.1, 1, 0], ["Z"]]);
    assert.equal(parsePath("L0 0"), null, "must start with M");
    assert.equal(parsePath("M0 0 X1 1"), null);
  });
});

describe("widget check (layout)", () => {
  test("the example in docs/widgets.md passes in every class", () => {
    const r = checkWidget(docExample());
    assert.deepEqual(r.errors, []);
    assert.equal(r.ok, true);
  });

  test("text that can't fit is an error in the classes where it can't, and minScale rescues it", () => {
    const t = { text: "Quarterly revenue", size: 20 };
    const r = checkWidget(t);
    assert.ok(r.errors.some((e) => e.startsWith("small:") && /doesn't fit/.test(e)), r.errors.join("\n"));
    assert.ok(!r.errors.some((e) => e.startsWith("wide:")), "wide has room");
    assert.equal(checkWidget({ ...t, lines: 2 }).ok, true, "two lines fit");
    assert.equal(checkWidget({ ...t, minScale: 0.6 }).ok, true);
    assert.match(checkWidget({ text: "Supercalifragilistic", size: 20, lines: 3 }).errors.join("\n"), /small: .*doesn't fit/, "a word wider than the line");
  });

  test("a column too tall for small is an error; show fixes it", () => {
    const rows = Array.from({ length: 6 }, (_, i) => ({ text: `Row ${i}`, size: 17 }));
    assert.deepEqual(
      checkWidget({ stack: "v", children: rows }).errors,
      ["small: widget: column needs 152.4 pt, has 109", "wide: widget: column needs 152.4 pt, has 109"],
      "one error for the stack, not one per child"
    );
    const gated = { stack: "v", children: rows.map((r, i) => (i < 3 ? r : { ...r, show: ["tall", "large"] })) };
    assert.deepEqual(checkWidget(gated).errors, []);
  });

  test("a list shows whole rows and says how many; a list with no room for a row is an error", () => {
    const list = { list: Array.from({ length: 10 }, (_, i) => ({ text: `Item ${i}`, size: 13 })), rowHeight: 24 };
    const r = checkWidget(list);
    assert.equal(r.ok, true);
    assert.ok(r.notes.some((n) => /^small: .*shows 4 of 10 rows/.test(n)), r.notes.join("\n"));
    const squeezed = { stack: "v", children: [{ text: "Big", size: 64 }, { list: [{ text: "x" }], rowHeight: 80 }] };
    assert.match(checkWidget(squeezed).errors.join("\n"), /small: .*(shows no row|column needs)/);
  });

  test("in a row, text gives way to fixed parts; a fixed width that's too wide is an error", () => {
    const row = { stack: "h", children: [{ icon: "star" }, { text: "Deploy status", minScale: 0.7, lines: 2 }, { icon: "check" }] };
    assert.equal(checkWidget(row).ok, true, checkWidget(row).errors.join("\n"));
    assert.match(checkWidget({ shape: "rect", width: 200 }).errors.join("\n"), /small: widget: width 200/);
  });

  test("contrast: hex on hex is measured; low contrast is an error, middling a warning", () => {
    assert.ok(contrast("#000000", "#FFFFFF") > 20);
    const faint = { stack: "v", background: "#FFFFFF", children: [{ text: "Faint", color: "#DDDDDD" }] };
    assert.match(checkWidget(faint).errors.join("\n"), /contrast 1\.\d:1 in light mode/);
    const pair = { stack: "v", background: { light: "#FFFFFF", dark: "#000000" }, children: [{ text: "Hi", color: { light: "#000000", dark: "#FFFFFF" } }] };
    assert.equal(checkWidget(pair).ok, true);
  });

  test("the rows of a gated list are checked like any others", () => {
    const list = (rows: unknown[]) => ({ list: [{ text: "a" }], rowHeight: 24, "large:list": rows });
    assert.deepEqual(validateWidget(list([{ text: "b", privacy: true }])), []);
    assert.match(validateWidget(list([{ text: "b", privcy: true }])).join(), /large:list\[0\]: unknown property "privcy"/);
    const r = checkWidget(list([{ text: "b" }, { text: "c", color: "nope" }]));
    assert.match(r.errors.join(), /large:list\[1\]: color: color must be/, "an error, not a crash");
    assert.match(validateWidget(list(Array(40).fill({ stack: "h", children: Array(9).fill({ text: "x" }) }))).join(), /the limit is 300/);
    assert.match(validateWidget({ text: "x", color: "constructor" }).join(), /color must be/);
  });

  test("timers: what the phone can read passes, anything else is an error", () => {
    const ok = (timer: string) => validateWidget({ timer }).length === 0;
    for (const t of ["2026-12-24T18:00:00Z", new Date().toISOString(), "2026-12-24T18:00:00+01:00"]) assert.ok(ok(t), t);
    for (const t of ["2026-12-24", "2026-12-24T18:00Z", "2026-12-24T18:00:00", "2026-02-30T18:00:00Z", "2026-13-01T18:00:00Z", "2026-12-24T24:00:00Z", "24 Dec 2026", ""]) {
      assert.ok(!ok(t), t);
    }
  });

  test("a timer of either style fits beside an icon in a row", () => {
    for (const style of ["timer", "relative"]) {
      const r = checkWidget({ stack: "h", children: [{ icon: "clock", size: 13 }, { timer: "2026-12-24T18:00:00Z", style, size: 12 }] });
      assert.deepEqual(r.errors, [], style);
    }
    const tight = checkWidget({ stack: "h", children: [{ icon: "clock" }, { timer: "2026-12-24T18:00:00Z", style: "relative", size: 30 }] });
    assert.match(tight.errors.join("\n"), /doesn't fit/, "but one that really is too wide is still refused");
  });

  test("a tree that hides its root in a class warns; the widget falls back to title and value there", () => {
    const r = checkWidget({ text: "Wide only", show: ["wide", "large"] });
    assert.equal(r.ok, true);
    assert.match(r.warnings.join("\n"), /small: nothing to show/);
  });
});

describe("widget svg", () => {
  test("draws every class, light and dark, with the text in it", () => {
    for (const cls of ["small", "wide", "tall", "large"] as const) {
      for (const dark of [false, true]) {
        const svg = widgetSvg(docExample(), cls, { dark });
        assert.match(svg, /^<svg /);
        assert.match(svg, /£148/);
        assert.match(svg, /<\/svg>$/);
      }
    }
    assert.match(widgetSvg(docExample(), "wide"), /<polyline/, "the chart shows from wide");
    assert.doesNotMatch(widgetSvg(docExample(), "small"), /<polyline/);
  });
});
