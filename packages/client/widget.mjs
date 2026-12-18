// Status widgets: the tree format (docs/widgets.md), checked and drawn before posting.
//
// resolveWidget(tree, cls)  the tree as one size class sees it: gates applied, hidden nodes gone
// validateWidget(tree)      errors in the tree itself: unknown keys, bad values, limits
// checkWidget(tree)         validate, then lay out every class at its smallest room
// widgetSvg(tree, cls)      a picture of one class, from the same layout
//
// The layout is a cautious model of the phone's (SwiftUI), not the phone itself: text is measured with
// average glyph widths and a margin for word breaks. When it fits here, it fits there.

export const CLASSES = ["small", "wide", "tall", "large"];

/** The smallest room each class gets, inside the 16 pt margin, and the size drawn for previews. */
export const ROOMS = {
  small: { min: [109, 109], preview: [170, 170] },
  wide: { min: [260, 109], preview: [364, 170] },
  tall: { min: [109, 260], preview: [170, 382] },
  large: { min: [260, 279], preview: [364, 382] },
};
export const MARGIN = 16;

const GATES = ["wide", "tall", "large"];
/** Which gates apply in each class, in the order they override. */
const GATES_IN = { small: [], wide: ["wide"], tall: ["tall"], large: ["wide", "tall", "large"] };

export const ICONS = [
  "check", "x", "plus", "minus", "star", "heart", "bell", "calendar", "clock", "timer", "money", "pound",
  "dollar", "euro", "cart", "bag", "gift", "user", "users", "mail", "chat", "phone", "warning", "info",
  "question", "arrow-up", "arrow-down", "arrow-right", "trend-up", "trend-down", "sun", "cloud", "rain", "snow",
  "moon", "bolt", "flame", "drop", "leaf", "home", "car", "bus", "train", "plane", "bike", "walk", "pin", "globe",
  "flag", "trophy", "chart", "server", "database", "code", "shield", "lock", "key", "camera", "music", "book",
  "doc", "link", "wifi", "battery", "ring", "cake", "party",
];

/** Roles and named colours, approximated as [light, dark] for the contrast check and previews. */
export const ROLE_COLORS = {
  primary: ["#000000", "#FFFFFF"],
  secondary: ["#6E6E73", "#98989D"],
  tertiary: ["#A1A1A6", "#6E6E73"],
  accent: ["#007AFF", "#0A84FF"],
  background: ["#FFFFFF", "#1C1C1E"],
  red: ["#FF3B30", "#FF453A"],
  orange: ["#FF9500", "#FF9F0A"],
  yellow: ["#FFCC00", "#FFD60A"],
  green: ["#34C759", "#30D158"],
  teal: ["#30B0C7", "#40C8E0"],
  blue: ["#007AFF", "#0A84FF"],
  purple: ["#AF52DE", "#BF5AF2"],
  pink: ["#FF2D55", "#FF375F"],
  gray: ["#8E8E93", "#98989D"],
};

const COMMON = ["show", "padding", "background", "radius", "width", "height", "fill", "opacity", "privacy", "open"];
const TEXTISH = ["size", "weight", "color", "align"];
const TYPES = {
  stack: ["children", "spacing", "align"],
  text: [...TEXTISH, "lines", "minScale", "mono"],
  timer: [...TEXTISH, "style"],
  icon: ["size", "color"],
  spacer: [],
  divider: ["color"],
  shape: [],
  path: ["stroke", "lineWidth"],
  progress: ["style", "color", "track", "lineWidth"],
  chart: ["data", "color", "goal"],
  dots: ["columns", "color"],
  list: ["rowHeight", "spacing"],
};
// `fill` is a colour on shape and path, and "width" | "height" | "both" on every other node.
const FILL_IS_COLOR = new Set(["shape", "path"]);

export const LIMITS = { nodes: 300, depth: 12, listRows: 40, chartPoints: 60, dots: 400 };

export class WidgetError extends Error {
  constructor(problems) {
    super(`widget: ${problems.join("; ")}`);
    this.problems = problems;
  }
}

function typeOf(node) {
  if (typeof node !== "object" || node === null || Array.isArray(node)) return null;
  const types = Object.keys(TYPES).filter((t) => t in node);
  return types.length === 1 ? types[0] : null;
}

function gateOf(key) {
  const i = key.indexOf(":");
  if (i < 0) return [null, key];
  return [key.slice(0, i), key.slice(i + 1)];
}

// MARK: resolve

/** The tree as class `cls` sees it: gated properties applied, nodes not shown there removed. */
export function resolveWidget(tree, cls) {
  if (!CLASSES.includes(cls)) throw new Error(`unknown size class ${cls}`);
  return resolveNode(tree, cls);
}

function resolveNode(node, cls) {
  if (typeof node !== "object" || node === null || Array.isArray(node)) return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) if (!k.includes(":")) out[k] = v;
  for (const gate of GATES_IN[cls]) {
    for (const [k, v] of Object.entries(node)) {
      const [g, base] = gateOf(k);
      if (g === gate) out[base] = v;
    }
  }
  if (out.show !== undefined) {
    const show = Array.isArray(out.show) ? out.show : [out.show];
    if (!show.includes(cls)) return null;
    delete out.show;
  }
  if (Array.isArray(out.children)) out.children = out.children.map((c) => resolveNode(c, cls)).filter((c) => c !== null);
  if (Array.isArray(out.list)) out.list = out.list.map((c) => resolveNode(c, cls)).filter((c) => c !== null);
  return out;
}

// MARK: validate

const isNum = (v, lo, hi) => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;
const HEX = /^#[0-9a-fA-F]{6}$/;

function colorOk(v) {
  if (typeof v === "string") return HEX.test(v) || Object.hasOwn(ROLE_COLORS, v);
  return typeof v === "object" && v !== null && HEX.test(v.light) && HEX.test(v.dark) && Object.keys(v).length === 2;
}

function checkValue(type, prop, v) {
  switch (prop) {
    case "show": {
      const list = Array.isArray(v) ? v : [v];
      return list.length > 0 && list.every((c) => CLASSES.includes(c)) ? null : `show must be one or more of ${CLASSES.join(", ")}`;
    }
    case "padding":
      if (isNum(v, 0, 40)) return null;
      if (typeof v === "object" && v !== null && Object.keys(v).every((k) => ["h", "v"].includes(k) && isNum(v[k], 0, 40))) return null;
      return "padding must be 0-40, or {h, v}";
    case "background":
    case "color":
    case "track":
    case "stroke":
      return colorOk(v) ? null : `${prop} must be #RRGGBB, {light, dark} or a role (${Object.keys(ROLE_COLORS).join(", ")})`;
    case "fill":
      if (FILL_IS_COLOR.has(type)) return colorOk(v) ? null : "fill must be a colour";
      return ["width", "height", "both"].includes(v) ? null : "fill must be width, height or both";
    case "radius":
      return isNum(v, 0, 100) ? null : "radius must be 0-100";
    case "width":
    case "height":
      return isNum(v, 1, 800) ? null : `${prop} must be 1-800`;
    case "opacity":
      return isNum(v, 0, 1) ? null : "opacity must be 0-1";
    case "privacy":
    case "mono":
      return typeof v === "boolean" ? null : `${prop} must be true or false`;
    case "open": {
      if (typeof v !== "string" || v.length > 2000) return "open must be an https link";
      try {
        return new URL(v).protocol === "https:" ? null : "open must be an https link";
      } catch {
        return "open must be an https link";
      }
    }
    case "spacing":
      return isNum(v, 0, 40) ? null : "spacing must be 0-40";
    case "align": {
      const ok = type === "stack"
        ? ["start", "center", "end", "top-start", "top-end", "bottom-start", "bottom-end"]
        : ["start", "center", "end"];
      return ok.includes(v) ? null : `align must be one of ${ok.join(", ")}`;
    }
    case "size":
      return isNum(v, type === "icon" ? 8 : 11, 64) ? null : `size must be ${type === "icon" ? 8 : 11}-64`;
    case "weight":
      return ["regular", "medium", "semibold", "bold"].includes(v) ? null : "weight must be regular, medium, semibold or bold";
    case "lines":
      return Number.isInteger(v) && v >= 1 && v <= 6 ? null : "lines must be 1-6";
    case "minScale":
      return isNum(v, 0.5, 1) ? null : "minScale must be 0.5-1";
    case "style":
      if (type === "timer") return ["timer", "relative"].includes(v) ? null : "style must be timer or relative";
      return ["bar", "ring"].includes(v) ? null : "style must be bar or ring";
    case "lineWidth":
      return isNum(v, 0.5, 20) ? null : "lineWidth must be 0.5-20";
    case "data":
      return Array.isArray(v) && v.length >= 1 && v.length <= LIMITS.chartPoints && v.every((n) => isNum(n, -1e12, 1e12))
        ? null
        : `data must be 1-${LIMITS.chartPoints} numbers`;
    case "goal":
      return isNum(v, -1e12, 1e12) ? null : "goal must be a number";
    case "columns":
      return Number.isInteger(v) && v >= 1 && v <= 60 ? null : "columns must be 1-60";
    case "rowHeight":
      return isNum(v, 24, 80) ? null : "rowHeight must be 24-80";
    case "children":
      return Array.isArray(v) ? null : "children must be an array of nodes";
  }
  return null;
}

/** A timer's time in ms (whole seconds), or null. Only what the phone can read too: date, time and zone. */
export function timerTime(v) {
  const m = typeof v === "string" && /^(\d{4})-(\d\d)-(\d\d)T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?(Z|[+-](0\d|1[0-4]):[0-5]\d)$/.exec(v);
  if (!m) return null;
  const day = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (day.getUTCMonth() !== +m[2] - 1 || day.getUTCDate() !== +m[3]) return null; // 30 February
  return Date.parse(v.replace(/\.\d+/, ""));
}

/** What a timer's width is measured with: about as long as it gets. */
const timerSample = (node) => (node.style === "relative" ? "23 hr, 59 min" : "12:34:56");

function checkTypeValue(type, v) {
  switch (type) {
    case "stack":
      return ["v", "h", "z"].includes(v) ? null : "stack must be v, h or z";
    case "text":
      return typeof v === "string" && v.length <= 500 ? null : "text must be a string (up to 500 characters)";
    case "timer":
      return timerTime(v) !== null ? null : "timer must be an ISO-8601 date and time with a zone, like 2026-12-24T18:00:00Z";
    case "icon":
      return ICONS.includes(v) ? null : `unknown icon "${v}" (docs/widgets.md lists them)`;
    case "spacer":
      return v === true || isNum(v, 0, 200) ? null : "spacer must be true or a minimum length";
    case "divider":
      return v === true ? null : "divider must be true";
    case "shape":
      return ["rect", "circle", "capsule"].includes(v) ? null : "shape must be rect, circle or capsule";
    case "path":
      return typeof v === "string" && parsePath(v) !== null ? null : "path must be M L Q C Z commands with numbers in 0-1";
    case "progress":
      return isNum(v, 0, 1) ? null : "progress must be 0-1";
    case "chart":
      return ["line", "bar", "area"].includes(v) ? null : "chart must be line, bar or area";
    case "dots":
      return Array.isArray(v) && v.length <= LIMITS.dots && v.every((d) => d === null || isNum(d, 0, 1))
        ? null
        : `dots must be up to ${LIMITS.dots} values, each 0-1 or null`;
    case "list":
      return Array.isArray(v) && v.length <= LIMITS.listRows ? null : `list must be up to ${LIMITS.listRows} rows`;
  }
  return null;
}

/** Problems in the tree itself, as "path: message" strings. Empty when it's well formed. */
export function validateWidget(tree) {
  const errors = [];
  let count = 0;
  const walk = (node, path, depth) => {
    count++;
    if (depth > LIMITS.depth) return errors.push(`${path}: more than ${LIMITS.depth} levels deep`);
    const type = typeOf(node);
    if (!type) {
      const keys = typeof node === "object" && node !== null && !Array.isArray(node) ? Object.keys(TYPES).filter((t) => t in node) : [];
      return errors.push(`${path}: ${keys.length > 1 ? `has two types (${keys.join(", ")})` : `not a node (needs one of ${Object.keys(TYPES).join(", ")})`}`);
    }
    const typeErr = checkTypeValue(type, node[type]);
    if (typeErr) errors.push(`${path}: ${typeErr}`);
    const allowed = new Set([...COMMON, ...TYPES[type]]);
    for (const [k, v] of Object.entries(node)) {
      if (k === type) continue;
      const [gate, base] = gateOf(k);
      if (gate !== null && !GATES.includes(gate)) {
        errors.push(`${path}: unknown gate "${gate}:" (use wide:, tall: or large:)`);
        continue;
      }
      if (gate !== null && base === type) {
        const err = checkTypeValue(type, v);
        if (err) errors.push(`${path}: ${k}: ${err}`);
        continue;
      }
      if (!allowed.has(base)) {
        errors.push(`${path}: unknown property "${k}" on ${type}`);
        continue;
      }
      if (gate !== null && (base === "show" || base === "children")) {
        errors.push(`${path}: "${k}" can't be gated (use show on the nodes instead)`);
        continue;
      }
      const err = checkValue(type, base, v);
      if (err) errors.push(`${path}: ${k}: ${err}`);
    }
    if (type === "stack" && !Array.isArray(node.children)) errors.push(`${path}: a stack needs children`);
    if (type === "list" && node.rowHeight === undefined) errors.push(`${path}: a list needs rowHeight`);
    if (type === "stack" && Array.isArray(node.children)) node.children.forEach((c, i) => walk(c, `${path}.children[${i}]`, depth + 1));
    if (type === "list") {
      // The rows of every size: "large:list" as well as "list".
      for (const key of ["list", ...GATES.map((g) => `${g}:list`)]) {
        if (Array.isArray(node[key])) node[key].forEach((c, i) => walk(c, `${path}.${key}[${i}]`, depth + 1));
      }
    }
  };
  walk(tree, "widget", 1);
  if (count > LIMITS.nodes) errors.push(`widget: ${count} nodes, the limit is ${LIMITS.nodes}`);
  return errors;
}

// MARK: paths

/** "M0 1 L0.5 0.2 Z" → [["M", 0, 1], ["L", 0.5, 0.2], ["Z"]], or null if it isn't one. */
export function parsePath(d) {
  if (typeof d !== "string" || d.length > 4000) return null;
  const tokens = d.match(/[MLQCZ]|-?\d*\.?\d+(?:e-?\d+)?/gi);
  if (!tokens || tokens.join("").length !== d.replace(/[\s,]/g, "").length) return null;
  const arity = { M: 2, L: 2, Q: 4, C: 6, Z: 0 };
  const out = [];
  let i = 0;
  while (i < tokens.length) {
    const cmd = tokens[i++].toUpperCase();
    if (!(cmd in arity)) return null;
    const nums = tokens.slice(i, i + arity[cmd]).map(Number);
    if (nums.length !== arity[cmd] || nums.some((n) => Number.isNaN(n) || n < -0.5 || n > 1.5)) return null;
    i += arity[cmd];
    out.push([cmd, ...nums]);
  }
  return out.length && out[0][0] === "M" && out.length <= 200 ? out : null;
}

// MARK: layout

const LINE = 1.2;
const WEIGHT_WIDTH = { regular: 1, medium: 1.02, semibold: 1.05, bold: 1.08 };

/** A text's width on one line, from average glyph widths. Errs on the wide side. */
export function textWidth(s, size, weight = "regular", mono = false) {
  let w = 0;
  for (const ch of s) {
    if (/[0-9]/.test(ch)) w += 0.62;
    else if (mono) w += 0.62;
    else if (ch === " ") w += 0.28;
    else if (/[A-Z]/.test(ch)) w += 0.68;
    else if (/[a-z]/.test(ch)) w += 0.53;
    else if (/[.,:;'!|il]/.test(ch)) w += 0.3;
    else w += 0.62;
  }
  return w * size * (WEIGHT_WIDTH[weight] ?? 1);
}

const pad = (p) => (p === undefined ? { h: 0, v: 0 } : typeof p === "number" ? { h: p, v: p } : { h: p.h ?? 0, v: p.v ?? 0 });

function rgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function luminance(hex) {
  const [r, g, b] = rgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}
/** A colour as [light, dark] hex, and whether it's a role (approximate) rather than exact. */
export function colorPair(c, fallback = "primary") {
  const v = c ?? fallback;
  if (typeof v === "object") return { pair: [v.light, v.dark], exact: true };
  if (HEX.test(v)) return { pair: [v, v], exact: true };
  return { pair: ROLE_COLORS[v], exact: false };
}

/** Is the node stretchy along `axis` ("v" or "h") when it has no size of its own there? */
function flexible(node, axis) {
  const type = typeOf(node);
  const dim = axis === "v" ? "height" : "width";
  if (node[dim] !== undefined) return false;
  if (node.fill === "both" || node.fill === (axis === "v" ? "height" : "width")) return !FILL_IS_COLOR.has(type);
  if (type === "spacer") return true;
  if (type === "divider") return axis === "h";
  if (["shape", "path", "chart", "dots", "list"].includes(type)) return true;
  if (type === "progress") return node.style === "ring" || axis === "h";
  // A stack stretches along an axis when something in it does (a spacer, a chart), as in SwiftUI.
  // A spacer stretches only along its own stack.
  if (type === "stack") {
    return (node.children ?? []).some((c) => typeOf(c) && (typeOf(c) === "spacer" ? node.stack === axis : flexible(c, axis)));
  }
  return false;
}

/** The least length a stretchy node needs along `axis`, given its room across: its fixed parts at their own size. */
function minAlongIn(node, axis, cross) {
  if (typeOf(node) !== "stack") return minAlong(node, axis);
  const p = pad(node.padding);
  const own = axis === "v" ? 2 * p.v : 2 * p.h;
  const crossIn = Math.max(0, cross - (axis === "v" ? 2 * p.h : 2 * p.v));
  const dry = { issue() {}, note() {} };
  const BIG = 10000;
  const each = (node.children ?? []).filter(typeOf).map((c) => {
    if (typeOf(c) === "spacer") return node.stack === axis ? minAlong(c, axis) : 0;
    if (flexible(c, axis)) return minAlongIn(c, axis, crossIn);
    const rec = axis === "v" ? lay(c, crossIn, BIG, dry, "") : lay(c, BIG, crossIn, dry, "");
    return axis === "v" ? rec.h : rec.w;
  });
  const gaps = (node.spacing ?? 6) * Math.max(0, each.length - 1);
  const along = node.stack === axis ? each.reduce((s, v) => s + v, 0) + gaps : Math.max(0, ...each);
  return along + own;
}

function minAlong(node, axis) {
  const type = typeOf(node);
  if (type === "spacer") return typeof node.spacer === "number" ? node.spacer : 0;
  if (type === "chart") return axis === "v" ? 24 : 40;
  if (type === "progress" && node.style === "ring") return 20;
  if (type === "list") return node.rowHeight;
  return 0;
}

/**
 * Lays `node` out in a room of `w` × `h`. Returns {node, type, w, h, kids: [{rec, x, y}], lines?, scale?}.
 * Problems go to `ctx.issues` as {level, at, message}.
 */
function lay(node, w, h, ctx, at) {
  const type = typeOf(node);
  const p = pad(node.padding);
  let W = node.width ?? w;
  let H = node.height ?? h;
  if (node.width !== undefined && node.width > w + 0.5) ctx.issue("error", at, `width ${node.width} is more than the ${r1(w)} pt there is`);
  if (node.height !== undefined && node.height > h + 0.5) ctx.issue("error", at, `height ${node.height} is more than the ${r1(h)} pt there is`);
  W = Math.min(W, w);
  H = Math.min(H, h);
  const iw = Math.max(0, W - 2 * p.h);
  const ih = Math.max(0, H - 2 * p.v);
  const inner = layInner(node, type, iw, ih, ctx, at);
  let rw = inner.w + 2 * p.h;
  let rh = inner.h + 2 * p.v;
  if (node.width !== undefined || node.fill === "width" || node.fill === "both" || (FILL_IS_COLOR.has(type) && node.width === undefined)) rw = W;
  if (node.height !== undefined || node.fill === "height" || node.fill === "both" || (FILL_IS_COLOR.has(type) && node.height === undefined)) rh = H;
  // A stack that overflowed has said so already (layLinear).
  if (!ctx.overflowed?.has(at)) {
    if (inner.h > ih + 0.5) ctx.issue("error", at, `needs ${r1(inner.h + 2 * p.v)} pt of height, has ${r1(H)}`);
    if (inner.w > iw + 0.5) ctx.issue("error", at, `needs ${r1(inner.w + 2 * p.h)} pt of width, has ${r1(W)}`);
  }
  return { ...inner, node, type, w: Math.min(rw, W), h: Math.min(rh, H), pad: p, innerW: inner.w, innerH: inner.h };
}

const r1 = (n) => Math.round(n * 10) / 10;

function layText(node, str, w, ctx, at) {
  const size = node.size ?? 15;
  const lines = node.lines ?? 1;
  const ideal = textWidth(str, size, node.weight, node.mono);
  // The longest word must fit on a line of its own, or the phone breaks it mid-word (or shrinks it).
  const longest = Math.max(...str.split(/\s+/).map((wd) => textWidth(wd, size, node.weight, node.mono)));
  if (size < 13) ctx.issue("warning", at, `text "${clip(str)}" is ${size} pt; under 13 is hard to read`);
  if (ideal <= w + 0.5) return { w: ideal, h: size * LINE, lines: [str], scale: 1 };
  // Wrapping wastes some width at word breaks: count 10% more.
  const need = Math.ceil((ideal * 1.1) / Math.max(w, 1));
  if (need <= lines && longest <= w + 0.5) return { w, h: need * size * LINE, lines: wrap(str, size, node, w, need), scale: 1 };
  const scale = Math.min((w * lines) / (ideal * (lines > 1 ? 1.1 : 1)), w / longest);
  const min = node.minScale ?? 1;
  if (scale >= min) {
    return { w, h: lines * size * scale * LINE, lines: wrap(str, size * scale, node, w, lines), scale };
  }
  ctx.issue("error", at, `text "${clip(str)}" doesn't fit: needs ${r1(ideal)} pt on ${lines === 1 ? "one line" : `${lines} lines`}, has ${r1(w * lines)}${min < 1 ? ` even at minScale ${min}` : ""}`);
  return { w, h: lines * size * min * LINE, lines: wrap(str, size * min, node, w, lines, true), scale: min };
}

function wrap(str, size, node, w, max, cut = false) {
  const words = str.split(/\s+/);
  const out = [];
  let line = "";
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (textWidth(next, size, node.weight, node.mono) <= w || !line) line = next;
    else {
      out.push(line);
      line = word;
    }
  }
  if (line) out.push(line);
  if (out.length > max) {
    const kept = out.slice(0, max);
    kept[max - 1] += cut ? "…" : "";
    return kept;
  }
  return out;
}

const clip = (s) => (s.length > 24 ? s.slice(0, 23) + "…" : s);

function layInner(node, type, w, h, ctx, at) {
  switch (type) {
    case "text":
      return layText(node, node.text, w, ctx, at);
    case "timer": {
      return layText({ ...node, lines: 1 }, timerSample(node), w, ctx, at);
    }
    case "icon": {
      const s = node.size ?? 17;
      return { w: s, h: s };
    }
    case "spacer":
      return { w: 0, h: 0 };
    case "divider":
      return { w, h: 1 };
    case "progress":
      return node.style === "ring" ? { w: Math.min(w, h), h: Math.min(w, h) } : { w, h: Math.min(6, h) };
    case "shape":
    case "path":
    case "chart":
    case "dots":
      return { w, h };
    case "list":
      return layList(node, w, h, ctx, at);
    case "stack":
      return node.stack === "z" ? layZ(node, w, h, ctx, at) : layLinear(node, node.stack, w, h, ctx, at);
  }
  return { w: 0, h: 0 };
}

function layList(node, w, h, ctx, at) {
  const rh = node.rowHeight;
  const gap = node.spacing ?? 0;
  const fit = Math.max(0, Math.floor((h + gap) / (rh + gap)));
  const rows = node.list.slice(0, fit);
  if (node.list.length && fit === 0) ctx.issue("error", at, `list shows no row: rows are ${rh} pt, the room is ${r1(h)}`);
  const kids = rows.map((row, i) => ({ rec: lay(row, w, rh, ctx, `${at}.list[${i}]`), x: 0, y: i * (rh + gap) }));
  if (node.list.length > fit && fit > 0) ctx.note(`${at}: shows ${fit} of ${node.list.length} rows`);
  return { w, h: Math.min(h, node.list.length * (rh + gap)), kids, fullH: true };
}

function layZ(node, w, h, ctx, at) {
  const kids = (node.children ?? []).map((c, i) => ({ rec: lay(c, w, h, ctx, `${at}.children[${i}]`) }));
  const cw = Math.max(0, ...kids.map((k) => k.rec.w));
  const ch = Math.max(0, ...kids.map((k) => k.rec.h));
  for (const k of kids) {
    const [vy, hx] = alignZ(node.align ?? "center");
    k.x = (cw - k.rec.w) * hx;
    k.y = (ch - k.rec.h) * vy;
  }
  return { w: cw, h: ch, kids };
}

function alignZ(a) {
  const map = { center: [0.5, 0.5], start: [0.5, 0], end: [0.5, 1], "top-start": [0, 0], "top-end": [0, 1], "bottom-start": [1, 0], "bottom-end": [1, 1] };
  return map[a] ?? [0.5, 0.5];
}

/** A v or h stack: fixed children first, in order, then the stretchy ones share what's left. */
function layLinear(node, axis, w, h, ctx, at) {
  const children = node.children ?? [];
  const gap = node.spacing ?? 6;
  const main = axis === "v" ? h : w;
  const cross = axis === "v" ? w : h;
  const totalGap = gap * Math.max(0, children.length - 1);
  const recs = new Array(children.length);
  let used = totalGap;
  const flex = [];
  // In an h stack, text gives way: fixed non-text children first, then texts share what's left.
  const order = children.map((c, i) => i).filter((i) => !flexible(children[i], axis));
  const texts = axis === "h" ? order.filter((i) => ["text", "timer"].includes(typeOf(children[i])) && children[i].width === undefined) : [];
  const rigid = order.filter((i) => !texts.includes(i));
  // Fixed parts take their natural length; if they add up to more than the stack has, that's one error, below.
  const NATURAL = 10000;
  for (const i of rigid) {
    const rec = axis === "v" ? lay(children[i], cross, NATURAL, ctx, `${at}.children[${i}]`) : lay(children[i], NATURAL, cross, ctx, `${at}.children[${i}]`);
    recs[i] = rec;
    used += axis === "v" ? rec.h : rec.w;
  }
  if (texts.length) {
    // Water-filling: the shortest texts take what they need, the rest share the remainder equally.
    const want = texts.map((i) => ({ i, ideal: textWidth(children[i].text ?? timerSample(children[i]), children[i].size ?? 15, children[i].weight, children[i].mono) }));
    want.sort((a, b) => a.ideal - b.ideal);
    const minFlex = children.reduce((s, c) => s + (flexible(c, axis) ? minAlongIn(c, axis, cross) : 0), 0);
    let left = Math.max(0, main - used - minFlex);
    want.forEach((t, n) => {
      const share = left / (want.length - n);
      const give = Math.min(t.ideal, share);
      const rec = lay(children[t.i], give, cross, ctx, `${at}.children[${t.i}]`);
      recs[t.i] = rec;
      left -= rec.w;
      used += rec.w;
    });
  }
  children.forEach((c, i) => {
    if (flexible(c, axis)) flex.push(i);
  });
  const mins = new Map(flex.map((i) => [i, minAlongIn(children[i], axis, cross)]));
  const minFlex = [...mins.values()].reduce((s, v) => s + v, 0);
  const free = main - used;
  if (free < minFlex - 0.5 && !ctx.overflowed?.has(at)) {
    (ctx.overflowed ??= new Set()).add(at);
    ctx.issue("error", at, `${axis === "v" ? "column" : "row"} needs ${r1(used + minFlex)} pt, has ${r1(main)}`);
  }
  // Each stretchy child gets its minimum, then an equal share of what's left.
  const extra = flex.length ? Math.max(0, free - minFlex) / flex.length : 0;
  for (const i of flex) {
    const len = mins.get(i) + extra;
    recs[i] = axis === "v" ? lay(children[i], cross, len, ctx, `${at}.children[${i}]`) : lay(children[i], len, cross, ctx, `${at}.children[${i}]`);
    if (typeOf(children[i]) === "spacer") {
      if (axis === "v") recs[i].h = len;
      else recs[i].w = len;
    }
  }
  // Positions along the stack; across it by `align`.
  const a = node.align ?? "center";
  const f = a === "start" ? 0 : a === "end" ? 1 : 0.5;
  let pos = 0;
  const kids = [];
  let crossMax = 0;
  for (let i = 0; i < children.length; i++) {
    const rec = recs[i];
    const along = axis === "v" ? rec.h : rec.w;
    const across = axis === "v" ? rec.w : rec.h;
    crossMax = Math.max(crossMax, across);
    kids.push({ rec, along: pos, across, i });
    pos += along + gap;
  }
  const length = Math.max(0, pos - gap);
  const crossSize = node.fill === "both" || node.fill === (axis === "v" ? "width" : "height") ? cross : crossMax;
  for (const k of kids) {
    const off = (crossSize - k.across) * f;
    if (axis === "v") {
      k.x = off;
      k.y = k.along;
    } else {
      k.x = k.along;
      k.y = off;
    }
  }
  return axis === "v" ? { w: crossSize, h: length, kids } : { w: length, h: crossSize, kids };
}

/** Lays out the resolved tree for one class in a room of w × h (inside the margin). */
export function layoutWidget(tree, cls, room = ROOMS[cls].min) {
  const issues = [];
  const notes = [];
  const ctx = {
    issue: (level, at, message) => issues.push({ level, cls, at, message }),
    note: (n) => notes.push(n),
  };
  const resolved = resolveWidget(tree, cls);
  if (!resolved) return { resolved: null, rec: null, issues, notes };
  // The root fills the widget, as the phone draws it.
  const root = { ...resolved, fill: resolved.fill ?? "both" };
  const rec = lay(root, room[0], room[1], ctx, "widget");
  contrastPass(rec, ctx);
  return { resolved, rec, issues, notes };
}

function contrastPass(rec, ctx, bg = ["#FFFFFF", "#1C1C1E"], bgExact = false, at = "widget") {
  let back = bg;
  let exact = bgExact;
  if (rec.node.background !== undefined) {
    const c = colorPair(rec.node.background);
    back = c.pair;
    exact = c.exact;
  }
  if (rec.type === "text" || rec.type === "timer" || rec.type === "icon") {
    const fg = colorPair(rec.node.color);
    const size = rec.node.size ?? (rec.type === "icon" ? 17 : 15);
    const need = rec.type === "icon" || size >= 18 ? 3 : 4.5;
    ["light", "dark"].forEach((mode, m) => {
      const r = contrast(fg.pair[m], back[m]);
      if (r < 3 && fg.exact && exact) ctx.issue("error", at, `${rec.type} contrast ${r.toFixed(1)}:1 in ${mode} mode (needs 3:1)`);
      else if (r < need && (fg.exact || exact)) ctx.issue("warning", at, `${rec.type} contrast about ${r.toFixed(1)}:1 in ${mode} mode (aim for ${need}:1)`);
    });
  }
  (rec.kids ?? []).forEach((k, n) => contrastPass(k.rec, ctx, back, exact, `${at}/${n}`));
}

// MARK: check

/**
 * Validates the tree and lays it out in every class at its smallest room. `{ok, errors, warnings, notes}`;
 * messages read "small: widget.children[1]: ...". `classes` limits the check.
 */
export function checkWidget(tree, { classes = CLASSES } = {}) {
  const structural = validateWidget(tree);
  if (structural.length) return { ok: false, errors: structural, warnings: [], notes: [] };
  const errors = [];
  const warnings = [];
  const notes = [];
  for (const cls of classes) {
    const { resolved, issues, notes: n } = layoutWidget(tree, cls);
    if (!resolved) {
      warnings.push(`${cls}: nothing to show (the root's show leaves it out); the widget shows title and value`);
      continue;
    }
    const seen = new Set();
    for (const i of issues) {
      const line = `${cls}: ${i.at}: ${i.message}`;
      if (seen.has(line)) continue;
      seen.add(line);
      (i.level === "error" ? errors : warnings).push(line);
    }
    notes.push(...n.map((x) => `${cls}: ${x}`));
  }
  return { ok: errors.length === 0, errors, warnings, notes };
}

// MARK: svg

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const FONT_WEIGHT = { regular: 400, medium: 500, semibold: 600, bold: 700 };

/** A picture of one class at its preview size (or `room`), light or dark. */
export function widgetSvg(tree, cls, { dark = false, room } = {}) {
  const [W, H] = room ?? ROOMS[cls].preview;
  const m = dark ? 1 : 0;
  const { rec } = layoutWidget(tree, cls, [W - 2 * MARGIN, H - 2 * MARGIN]);
  const out = [];
  const rootBg = rec?.node.background !== undefined ? colorPair(rec.node.background).pair[m] : ROLE_COLORS.background[m];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="-apple-system, system-ui, sans-serif">`);
  out.push(`<clipPath id="herald-${cls}-${m}"><rect width="${W}" height="${H}" rx="22"/></clipPath><g clip-path="url(#herald-${cls}-${m})">`);
  out.push(`<rect width="${W}" height="${H}" fill="${rootBg}"/>`);
  if (rec) draw(rec, MARGIN, MARGIN, m, out, true);
  out.push(`</g><rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="22" fill="none" stroke="#00000022"/></svg>`);
  return out.join("\n");
}

function draw(rec, x, y, m, out, root = false) {
  const n = rec.node;
  const col = (c, fb) => colorPair(c, fb).pair[m];
  const op = n.opacity !== undefined ? ` opacity="${n.opacity}"` : "";
  if (op) out.push(`<g${op}>`);
  if (n.background !== undefined && !root) {
    out.push(`<rect x="${r1(x)}" y="${r1(y)}" width="${r1(rec.w)}" height="${r1(rec.h)}" rx="${n.radius ?? 0}" fill="${col(n.background)}"/>`);
  }
  const ix = x + rec.pad.h;
  const iy = y + rec.pad.v;
  const iw = rec.w - 2 * rec.pad.h;
  const ih = rec.h - 2 * rec.pad.v;
  switch (rec.type) {
    case "text":
    case "timer": {
      const size = (n.size ?? 15) * (rec.scale ?? 1);
      const anchor = n.align === "center" ? "middle" : n.align === "end" ? "end" : "start";
      const ax = anchor === "middle" ? ix + iw / 2 : anchor === "end" ? ix + iw : ix;
      (rec.lines ?? []).forEach((line, i) => {
        out.push(`<text x="${r1(ax)}" y="${r1(iy + size * (i + 0.95))}" font-size="${r1(size)}" font-weight="${FONT_WEIGHT[n.weight ?? "regular"]}" fill="${col(n.color)}" text-anchor="${anchor}"${n.mono ? ' font-variant-numeric="tabular-nums"' : ""}>${esc(line)}</text>`);
      });
      break;
    }
    case "icon": {
      const s = n.size ?? 17;
      out.push(`<circle cx="${r1(ix + s / 2)}" cy="${r1(iy + s / 2)}" r="${r1(s / 2)}" fill="${col(n.color, "accent")}" opacity="0.85"/>`);
      out.push(`<text x="${r1(ix + s / 2)}" y="${r1(iy + s * 0.72)}" font-size="${r1(s * 0.6)}" text-anchor="middle" fill="#fff">${esc(n.icon[0].toUpperCase())}</text>`);
      break;
    }
    case "divider":
      out.push(`<rect x="${r1(ix)}" y="${r1(iy)}" width="${r1(iw)}" height="1" fill="${col(n.color, "tertiary")}"/>`);
      break;
    case "shape": {
      const rx = n.shape === "circle" ? Math.min(iw, ih) / 2 : n.shape === "capsule" ? ih / 2 : n.radius ?? 0;
      if (n.shape === "circle") out.push(`<circle cx="${r1(ix + iw / 2)}" cy="${r1(iy + ih / 2)}" r="${r1(rx)}" fill="${col(n.fill, "accent")}"/>`);
      else out.push(`<rect x="${r1(ix)}" y="${r1(iy)}" width="${r1(iw)}" height="${r1(ih)}" rx="${r1(rx)}" fill="${col(n.fill, "accent")}"/>`);
      break;
    }
    case "path": {
      const d = parsePath(n.path).map(([c, ...v]) => c + v.map((p, i) => r1(i % 2 ? iy + p * ih : ix + p * iw)).join(" ")).join(" ");
      out.push(n.stroke !== undefined || n.fill === undefined
        ? `<path d="${d}" fill="none" stroke="${col(n.stroke, "accent")}" stroke-width="${n.lineWidth ?? 2}" stroke-linecap="round" stroke-linejoin="round"/>`
        : `<path d="${d}" fill="${col(n.fill)}"/>`);
      break;
    }
    case "progress": {
      const c = col(n.color, "accent");
      const t = n.track !== undefined ? col(n.track) : m ? "#FFFFFF26" : "#00000017";
      if (n.style === "ring") {
        const lw = n.lineWidth ?? 6;
        const r = Math.min(iw, ih) / 2 - lw / 2;
        const cx = ix + iw / 2;
        const cy = iy + ih / 2;
        const len = 2 * Math.PI * r;
        out.push(`<circle cx="${r1(cx)}" cy="${r1(cy)}" r="${r1(r)}" fill="none" stroke="${t}" stroke-width="${lw}"/>`);
        out.push(`<circle cx="${r1(cx)}" cy="${r1(cy)}" r="${r1(r)}" fill="none" stroke="${c}" stroke-width="${lw}" stroke-linecap="round" stroke-dasharray="${r1(len * n.progress)} ${r1(len)}" transform="rotate(-90 ${r1(cx)} ${r1(cy)})"/>`);
      } else {
        out.push(`<rect x="${r1(ix)}" y="${r1(iy)}" width="${r1(iw)}" height="${r1(ih)}" rx="${r1(ih / 2)}" fill="${t}"/>`);
        out.push(`<rect x="${r1(ix)}" y="${r1(iy)}" width="${r1(iw * n.progress)}" height="${r1(ih)}" rx="${r1(ih / 2)}" fill="${c}"/>`);
      }
      break;
    }
    case "chart": {
      const data = n.data ?? [];
      const c = col(n.color, "accent");
      const vals = n.goal !== undefined ? [...data, n.goal] : data;
      const lo = Math.min(0, ...vals);
      const hi = Math.max(...vals, lo + 1);
      const yOf = (v) => iy + ih - ((v - lo) / (hi - lo)) * ih;
      if (n.chart === "bar") {
        const bw = iw / data.length;
        data.forEach((v, i) => out.push(`<rect x="${r1(ix + i * bw + bw * 0.15)}" y="${r1(yOf(v))}" width="${r1(bw * 0.7)}" height="${r1(iy + ih - yOf(v))}" rx="2" fill="${c}"/>`));
      } else {
        const step = data.length > 1 ? iw / (data.length - 1) : 0;
        const pts = data.map((v, i) => `${r1(ix + i * step)},${r1(yOf(v))}`);
        if (n.chart === "area") out.push(`<polygon points="${r1(ix)},${r1(iy + ih)} ${pts.join(" ")} ${r1(ix + (data.length - 1) * step)},${r1(iy + ih)}" fill="${c}" opacity="0.25"/>`);
        out.push(`<polyline points="${pts.join(" ")}" fill="none" stroke="${c}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`);
      }
      if (n.goal !== undefined) out.push(`<line x1="${r1(ix)}" x2="${r1(ix + iw)}" y1="${r1(yOf(n.goal))}" y2="${r1(yOf(n.goal))}" stroke="${col("secondary")}" stroke-dasharray="3 3"/>`);
      break;
    }
    case "dots": {
      const cols = n.columns ?? 7;
      const rows = Math.ceil(n.dots.length / cols);
      const cell = Math.min(iw / cols, ih / Math.max(rows, 1));
      const c = col(n.color, "accent");
      n.dots.forEach((v, i) => {
        if (v === null) return;
        const cx = ix + (i % cols) * cell + cell / 2;
        const cy = iy + Math.floor(i / cols) * cell + cell / 2;
        out.push(`<circle cx="${r1(cx)}" cy="${r1(cy)}" r="${r1(cell * 0.38)}" fill="${v === 0 ? (m ? "#FFFFFF1F" : "#0000001F") : c}"${v > 0 && v < 1 ? ` opacity="${r1(0.25 + 0.75 * v)}"` : ""}/>`);
      });
      break;
    }
  }
  for (const k of rec.kids ?? []) draw(k.rec, ix + k.x, iy + k.y, m, out);
  if (op) out.push(`</g>`);
}
