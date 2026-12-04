/**
 * Tiny, CSP-safe RFC 9535 JSONPath engine. Paths and filters compile to
 * closures; query text never becomes JavaScript.
 */

import { adopt, capped, mint, relocate as relocateFault, store } from "waarmerk";
import {
  compile as compileRE,
  isDiagnostic as isREDiagnostic,
  relocate as relocateRE,
} from "treffer";

/**
 * @import { PadvinderDiagnostic, PadvinderErrorCode, QueryOptions, QueryRunner } from './index.js'
 * @import { TrefferErrorCode } from 'treffer'
 * @import { Relocation, Store } from 'waarmerk'
 */

/**
 * @internal
 * @typedef {{ value: any, depth: number }} Loc
 */

/**
 * Per-run budgets and counters, positional so the hot path indexes rather than
 * looks up: `[maxNodes, maxDepth, maxResults, nodesSeen, origin]`, the budgets
 * in `LIMITS` order. An unbounded budget is an undefined slot. `any`, because a
 * tuple type buys a cast at every access on the hottest path.
 *
 * @internal
 * @typedef {any} Ctx
 */

/**
 * One compiled selector: `r` runs it against a node, `t` is its topology tuple
 * as published through `runner.paths`.
 *
 * @internal
 * @typedef {{ r: (n: Loc, root: any, ctx: Ctx) => Loc[], t: any[] }} Sel
 */

/**
 * One compiled segment: `f` is the whole nodelist step, descendant expansion
 * included; `s` marks it singular per RFC 9535.
 *
 * @internal
 * @typedef {{ s: boolean, f: (ns: Loc[], root: any, ctx: Ctx) => Loc[] }} Seg
 */

/**
 * A compiled filter expression, producing a value or `NOTHING`. A string
 * literal also carries `lit`: its value and its span in the filter, for
 * built-ins that act on it at compile time.
 *
 * @internal
 * @typedef {((n: any, r: any, ctx: Ctx) => any) & { lit?: [string, number, number] }} Arg
 */

/**
 * A relative or absolute query: `f` runs it to a nodelist, `s` is its RFC 9535
 * singularity.
 *
 * @internal
 * @typedef {{ s: boolean, f: (n: any, r: any, ctx: Ctx) => Loc[] }} Query
 */

/**
 * A parsed filter primary: `t` is 0 for a value, 1 for a query (`f` is a
 * {@link Query}), 2 for a logical function, 3 for a registry function, which
 * can stand as a value or as a test.
 *
 * @internal
 * @typedef {{ t: number, f: any }} Prim
 */

/** @param {any} k */
const BLOCK = (k) => k === "__proto__" || k === "constructor" || k === "prototype";
/**
 * @param {any} v
 * @returns {boolean}
 */
const isObj = (v) => !!v && typeof v === "object";
// Literal codes, so tsc checks each one against PadvinderErrorCode.
/** @type {Record<string, PadvinderErrorCode>} */
const BUDGETS = {
  maxNodes: "PADVINDER_MAX_NODES",
  maxDepth: "PADVINDER_MAX_DEPTH",
  maxResults: "PADVINDER_MAX_RESULTS",
};
const LIMITS = Object.keys(BUDGETS);

/** @type {Store<PadvinderErrorCode | TrefferErrorCode>} */
const diags = store("padvinder");

/** Test whether an error was created by this padvinder module instance. */
export let isDiagnostic = diags.isDiagnostic;

/**
 * Copy a diagnostic into an embedder's coordinates.
 *
 * @type {(diag: unknown, opts?: Relocation) => PadvinderDiagnostic}
 */
export let relocate = (diag, opts) => {
  return /** @type {any} */ (relocateFault(diags, diag, opts));
};

/**
 * Throw a compile-time diagnostic spanning `[start, end)` of the text being
 * parsed. `base` moves the span into the string `query()` was handed, so a
 * nested parser need not know its depth.
 *
 * @type {(m: string, start: number, end: number, code?: PadvinderErrorCode) => never}
 */
const err = (m, start, end, code = "PADVINDER_SYNTAX") =>
  mint(diags, SyntaxError, m, { code, start: base + start, end: base + end });

// The cursor of the one compile in progress. `query()` sets `base`, `fns` and
// `meta` before it parses; `rfcFilter` saves and restores the rest around a
// nested filter.
let source = "";
let k = 0;
let base = 0;
/** @type {Record<string, Function>} */
let fns = {};
/** @type {{ p: any[], f: string[] }} */
let meta;

/** @type {() => never} */
const fail = () => err("Bad filter: " + source, k, k);
/** @type {(m: string, from: number, to: number) => never} */
const bad = (m, from, to) => err(m, from, to, "PADVINDER_BAD_STRING");

const RE_OPTS = { anchors: true };
/**
 * Run `f`, turning a treffer refusal (syntax, or a resource limit) into null.
 *
 * @template T
 * @param {() => T} f
 * @returns {T | null}
 */
let refused = (f) => {
  try {
    return f();
  } catch (e) {
    if (!isREDiagnostic(e)) throw e;
    return null;
  }
};
/**
 * @param {any} nfa
 * @param {string} s
 * @param {boolean} full
 */
let reRun = (nfa, s, full) => !!refused(() => (full ? nfa.match(s) : nfa.search(s)));
// One entry: a data-supplied pattern compiles once per document rather than per
// node, without retaining an attacker-controlled set of patterns or a huge one.
// treffer refuses a pattern this long anyway.
/** @type {string | undefined} */
let reLast;
/** @type {any} */
let reNfa;
/**
 * @param {any} s
 * @param {any} p
 * @param {boolean} full
 * @returns {boolean}
 */
let reTest = (s, p, full) => {
  if (typeof s !== "string" || typeof p !== "string" || p.length > 8192) return false;
  if (p !== reLast) {
    reNfa = refused(() => compileRE(p, RE_OPTS));
    reLast = p;
  }
  return !!reNfa && reRun(reNfa, s, full);
};

/**
 * @param {Ctx} ctx
 * @param {number} key
 * @param {number} actual
 */
let limit = (ctx, key, actual) => {
  const max = ctx[key];
  if (max !== undefined && actual > max)
    capped(diags, LIMITS[key], BUDGETS[LIMITS[key]], max, actual, ctx[4]);
};

// Both budgets are charged before `obj[key]` is read, so an exhausted budget
// throws without running the next sibling's getter.
/**
 * @param {Loc[]} out
 * @param {any} obj
 * @param {any} key
 * @param {number} depth
 * @param {Ctx} ctx
 */
let put = (out, obj, key, depth, ctx) => {
  if (!Object.hasOwn(obj, key)) return;
  limit(ctx, 1, depth);
  limit(ctx, 0, ++ctx[3]);
  out.push({ value: obj[key], depth });
};

/** @param {any} obj @returns {string[]} */
let ownKeys = (obj) => Object.keys(obj).filter((key) => !BLOCK(key));
/**
 * @param {Loc[]} out
 * @param {any} value
 * @param {number} depth
 * @param {Ctx} ctx
 */
let nameKids = (out, value, depth, ctx) => {
  for (const key of Object.keys(value)) if (!BLOCK(key)) put(out, value, key, depth, ctx);
};
/**
 * @param {Loc} node
 * @param {Ctx} ctx
 * @returns {Loc[]}
 */
let kids = (
  node,
  ctx,
  value = node.value,
  depth = node.depth + 1,
  out = /** @type {Loc[]} */ ([]),
) => {
  if (Array.isArray(value)) for (let j = 0; j < value.length; j++) put(out, value, j, depth, ctx);
  else if (isObj(value)) nameKids(out, value, depth, ctx);
  return out;
};

/**
 * @param {Loc} node
 * @param {Set<any>} seen
 * @param {any[]} stack
 */
let enterObject = (node, seen, stack, value = node.value) => {
  if (isObj(value)) {
    if (seen.has(value)) return false;
    seen.add(value);
    stack.push(value);
  }
  return true;
};
/**
 * @param {Loc} node
 * @param {Ctx} ctx
 * @returns {Loc[]}
 */
let all = (
  node,
  ctx,
  out = /** @type {Loc[]} */ ([]),
  stack = /** @type {any[]} */ ([node]),
  seen = new Set(),
) => {
  while (stack.length) {
    node = stack.pop();
    if (seen.delete(node) || !enterObject(node, seen, stack)) continue;
    out.push(node);
    kids(node, ctx).reduceRight((into, kid) => (into.push(kid), into), stack);
  }
  return out;
};

/**
 * @param {Loc} node
 * @param {any} key
 * @param {Ctx} ctx
 * @returns {Loc[]}
 */
let child = (node, key, ctx, n = node.value, out = /** @type {Loc[]} */ ([])) => {
  if (+!isObj(n) | +BLOCK(key)) return out;
  if (
    Array.isArray(n) &&
    !(+Number.isInteger((key = +key + +(key < 0) * n.length)) & +(key >= 0) & +(key < n.length))
  )
    return out;
  return (put(out, n, key, node.depth + 1, ctx), out);
};

/**
 * @param {string} raw
 * @param {number} j
 * @param {string} [s]
 */
let hex4 = (raw, j, s = raw.slice(j, j + 4)) => (/^[\da-f]{4}$/i.test(s) ? parseInt(s, 16) : -1);
/**
 * RFC 9535 strings hold Unicode scalar values: a high surrogate needs a low one
 * after it, and a lone low one is invalid.
 *
 * @param {number} a The code unit being read.
 * @param {number} low The code unit after it, or -1.
 * @param {number} from
 * @param {number} to
 * @param {string} noun What the offending half is, for the message.
 * @returns {boolean} Whether `a` opened a pair.
 */
let pairs = (a, low, from, to, noun) => {
  if ((a & 0xfc00) === 0xd800) {
    // oxlint-disable-next-line no-unused-expressions
    (low & 0xfc00) === 0xdc00 || bad("Unpaired high " + noun, from, to);
    return true;
  }
  // oxlint-disable-next-line no-unused-expressions
  (a & 0xfc00) !== 0xdc00 || bad("Lone low " + noun, from, to);
  return false;
};
/**
 * @param {string} raw
 * @param {number} j
 * @param {number} at Offset of `raw` within the text being parsed.
 * @returns {[string, number]}
 */
let unescapeU = (raw, j, at, from = at + j - 1, a = hex4(raw, j + 1)) => {
  // oxlint-disable-next-line no-unused-expressions
  a >= 0 || bad("Bad \\u escape", from, Math.min(from + 6, at + raw.length - 1));
  const low = raw.slice(j + 5, j + 7) === "\\u" ? hex4(raw, j + 7) : -1;
  return pairs(a, low, from, from + 6, "surrogate escape")
    ? [String.fromCharCode(a, low), 10]
    : [String.fromCharCode(a), 4];
};
/**
 * @param {string} raw
 * @param {number} j
 * @param {string} q
 * @param {number} at Offset of `raw` within the text being parsed.
 * @returns {[string, number]}
 */
let unescape = (
  raw,
  j,
  q,
  at,
  ch = ("/\\" + q).includes(raw[j]) ? raw[j] : "\b\f\n\r\t"["bfnrt".indexOf(raw[j])],
) => {
  if (ch) return [ch, 0];
  if (raw[j] === "u") return unescapeU(raw, j, at);
  bad("Unknown escape \\" + raw[j], at + j - 1, at + j + 1);
};
/** @type {(c: string, q: string, from: number, to: number) => never} */
let badRaw = (c, q, from, to) =>
  bad(c === q ? "Unescaped " + q + " in string literal" : "Unescaped control character", from, to);
/**
 * @param {string} raw
 * @param {number} j
 * @param {string} q
 * @param {number} at Offset of `raw` within the text being parsed.
 * @returns {[string, number]}
 */
let stepUnq = (raw, j, q, at) => {
  if (raw[j] === "\\") {
    const got = unescape(raw, j + 1, q, at);
    return [got[0], j + 2 + got[1]];
  }
  const c = raw[j];
  // oxlint-disable-next-line no-unused-expressions
  +(c >= " ") & +(c !== q) || badRaw(c, q, at + j, at + j + 1);
  return pairs(c.charCodeAt(0), raw.charCodeAt(j + 1), at + j, at + j + 1, "surrogate")
    ? [c + raw[j + 1], j + 2]
    : [c, j + 1];
};

/**
 * An RFC 9535 quoted string's value. An escaped quote must match the delimiter.
 *
 * @param {string} raw
 * @param {number} at Offset of `raw` within the text being parsed.
 * @returns {string}
 */
let unq = (raw, at, q = raw[0], end = raw.length - 1, out = "", j = 1) => {
  while (j < end) {
    const step = stepUnq(raw, j, q, at);
    out += step[0];
    j = step[1];
  }
  return out;
};

/**
 * One scanned bracket character: the quote it is inside (0 for none), the
 * nesting depth, how many further characters it consumed, and whether it ended
 * a selector.
 *
 * @internal
 * @typedef {[string | 0, number, number, boolean?]} Step
 */
/**
 * @param {string} c
 * @param {number} d
 * @returns {Step}
 */
let stepBare = (c, d, nest = +"[(".includes(c) - +"])".includes(c)) =>
  "\"'".includes(c) ? [c, d, 0] : [0, d + nest, 0, !!(+(d == 1) & (+(c == ",") | +(nest < 0)))];
/**
 * @param {string} c
 * @param {string | 0} q
 * @param {number} d
 * @returns {Step}
 */
let scanBracketChar = (c, q, d) => {
  if (q) {
    if (c === "\\") return [q, d, 1];
    return [c === q ? 0 : q, d, 0];
  }
  return stepBare(c, d);
};
/**
 * Scan the bracket opening at `text[from]` into its selectors, each with its
 * offset into `text`. `end` is where the scan stopped; the caller checks it is
 * a `]`, since running off the text or meeting a `)` stops it too.
 *
 * @param {string} text
 * @param {number} from
 * @returns {[end: number, specs: [spec: string, at: number][]]}
 */
let brackets = (text, from, step = /** @type {Step} */ ([0, 0, 0]), j = from) => {
  const specs = /** @type {[spec: string, at: number][]} */ ([]);
  let start = from + 1;
  for (; j < text.length; j++) {
    step = scanBracketChar(text[j], step[0], step[1]);
    j += step[2];
    if (step[3]) {
      const raw = text.slice(start, j);
      const lead = raw.trimStart();
      specs.push([lead.trimEnd(), start + raw.length - lead.length]);
      start = j + 1;
    }
    if (step[1]) continue;
    break;
  }
  return [j, specs];
};

/**
 * RFC 9535: a quoted name selects from objects only, an index from arrays only.
 *
 * @param {string} spec
 * @param {number} at Offset of `spec` within the query.
 * @returns {Sel}
 */
let nameOrIndex = (
  spec,
  at,
  quoted = /^(['"])([\s\S]*)\1$/.test(spec),
  key = quoted ? unq(spec, at) : spec,
) => {
  if (+!quoted & +!/^-?\d+$/.test(spec))
    err("Bad selector [" + spec + "]", at, at + spec.length, "PADVINDER_BAD_SELECTOR");
  /** @type {Sel['r']} */
  const r = (n, root, ctx) => (Array.isArray(n.value) === !quoted ? child(n, key, ctx) : []);
  // `+ 0` turns the `-0` of `+"-0"` into 0.
  return { r, t: quoted ? ["name", key] : ["index", +spec + 0] };
};
/**
 * One RFC 9535 slice bound: negative counts from the end, and the result clamps
 * into `[0, len]` walking up or `[-1, len - 1]` walking down. An absent bound
 * is the end of that window the walk starts or finishes at.
 *
 * @param {string} raw
 * @param {number} len
 * @param {number} far 1 for the bound the walk runs towards, 0 for its start.
 * @param {number} up 1 walking up, 0 walking down.
 */
let sliceBound = (
  raw,
  len,
  far,
  up,
  lo = up - 1,
  hi = len - 1 + up,
  n = raw ? (+raw < 0 ? +raw + len : +raw) : far ^ up ? lo : hi,
) => Math.min(Math.max(n, lo), hi);
/**
 * @param {RegExpExecArray} m
 * @returns {Sel}
 */
let sliceSel = (m, step = m[3] ? +m[3] : 1) => ({
  t: ["slice", m[1] ? +m[1] : null, m[2] ? +m[2] : null, step],
  r: (node, root, ctx, out = /** @type {Loc[]} */ ([])) => {
    if (+!Array.isArray(node.value) | +!step) return out;
    const len = node.value.length,
      up = +(step > 0),
      to = sliceBound(m[2], len, 1, up);
    for (let j = sliceBound(m[1], len, 0, up); (to - j) * step > 0; j += step)
      put(out, node.value, j, node.depth + 1, ctx);
    return out;
  },
});

/**
 * @param {string} spec
 * @param {number} at Offset of `spec` within the query.
 * @returns {Sel}
 */
let selector = (
  spec,
  at,
  sliceMatch = /^(-?\d*)\s*:\s*(-?\d*)(?:\s*:\s*(-?\d+)?)?$/.exec(spec),
) => {
  if (spec === "*") return { r: (n, root, ctx) => kids(n, ctx), t: ["wildcard"] };
  if (spec[0] === "?") {
    const test = rfcFilter(spec.slice(1), at + 1);
    /** @type {Sel['r']} */
    const r = (n, root, ctx) => kids(n, ctx).filter((c) => test(c.value, root, ctx));
    return { r, t: ["filter"] };
  }
  if (sliceMatch) return sliceSel(sliceMatch);
  return nameOrIndex(spec, at);
};

/**
 * @param {string} s
 * @param {number} i
 * @returns {number}
 */
let skip = (s, i, m = /** @type {RegExpExecArray} */ (/^\s*/.exec(s.slice(i)))) => i + m[0].length;
/**
 * Whether the segment at `j` is a descendant one, and where its selector
 * starts; null when nothing at `j` starts a segment.
 *
 * @param {string} path
 * @param {number} j
 * @returns {[boolean, number] | null}
 */
let segPrefix = (path, j, desc = path.startsWith("..", j)) =>
  path[j] === "." ? [desc, j + 1 + +desc] : path[j] === "[" ? [false, j] : null;
// `flatMap` written out. It re-reads the callback's result through the full
// array protocol per node; the two loops measure 1.9x faster on a filter
// segment and 1.3x on a name segment.
/**
 * @template T
 * @param {T[]} ns
 * @param {(n: T) => Loc[]} step
 * @returns {Loc[]}
 */
let expand = (ns, step) => {
  const out = /** @type {Loc[]} */ ([]);
  for (let i = 0; i < ns.length; i++) {
    const got = step(ns[i]);
    for (let j = 0; j < got.length; j++) out.push(got[j]);
  }
  return out;
};
/**
 * @param {Seg[]} segs
 * @param {any[]} dep
 * @param {boolean} desc
 * @param {any[]} topo
 * @param {(n: Loc, root: any, ctx: Ctx) => Loc[]} each
 */
let makeSeg = (segs, dep, desc, topo, each) => {
  dep.push(desc ? ["descendant", topo] : topo);
  segs.push({
    s: !desc && (topo[0] === "name" || topo[0] === "index"),
    f: (ns, root, ctx) =>
      expand(desc ? expand(ns, (n) => all(n, ctx)) : ns, (n) => each(n, root, ctx)),
  });
};
/**
 * @param {string} path
 * @param {number} j
 * @param {boolean} desc
 * @param {any[]} dep
 * @param {Seg[]} segs
 * @returns {number} Where the segment ended.
 */
let bracketSeg = (path, j, desc, dep, segs) => {
  const [end, specs] = brackets(path, j);
  // oxlint-disable-next-line no-unused-expressions
  path[end] === "]" || err("Missing ] in path", j, j + 1, "PADVINDER_UNCLOSED_BRACKET");
  const sels = specs.map((spec) => selector(spec[0], spec[1]));
  const m = specs.length === 1 ? sels[0].t : ["union", ...sels.map((s) => s.t)];
  /** @type {Sel['r']} */
  const each =
    sels.length === 1 ? sels[0].r : (n, root, ctx) => expand(sels, (sel) => sel.r(n, root, ctx));
  return (makeSeg(segs, dep, desc, m, each), end + 1);
};
/**
 * @param {string} path
 * @param {number} j
 * @param {boolean} desc
 * @param {any[]} dep
 * @param {Seg[]} segs
 * @returns {number} Where the segment ended.
 */
let identSeg = (
  path,
  j,
  desc,
  dep,
  segs,
  m = /^(\*|[A-Za-z_\u{80}-\u{10FFFF}][\w\u{80}-\u{10FFFF}]*)/u.exec(path.slice(j)) ||
    err("Bad path near index " + j, j, Math.min(j + 1, path.length)),
  key = m[1],
  star = key === "*",
  each = /** @type {Sel['r']} */ ((n, root, ctx) => (star ? kids(n, ctx) : child(n, key, ctx))),
) =>
  (makeSeg(segs, dep, desc, star ? ["wildcard"] : ["name", key], each), j + key.length);

/**
 * Parse segments from `j` up to the first character that cannot start one, so
 * a query inside a filter can end before an operator, `)`, `]` or `,`.
 *
 * @param {string} path
 * @param {number} j
 * @param {any[]} dep
 * @returns {[segs: Seg[], j: number]} The segments, and where parsing stopped.
 */
let segments = (path, j, dep) => {
  const segs = /** @type {Seg[]} */ ([]);
  while (j < path.length) {
    const back = j;
    j = skip(path, j);
    const prefix = segPrefix(path, j);
    if (!prefix) return [segs, back];
    j = (path[prefix[1]] === "[" ? bracketSeg : identSeg)(path, prefix[1], prefix[0], dep, segs);
  }
  return [segs, j];
};

/**
 * @param {Seg[]} segs
 * @param {any} start
 * @param {any} root
 * @param {Ctx} ctx
 * @returns {Loc[]}
 */
let run = (segs, start, root, ctx) => {
  limit(ctx, 0, ++ctx[3]);
  const nodes = segs.reduce((acc, s) => s.f(acc, root, ctx), [{ value: start, depth: 0 }]);
  limit(ctx, 2, nodes.length);
  return nodes;
};

// RFC 9535 "Nothing", distinct from undefined, which JS data can hold.
const NOTHING = Symbol();

// Iterative, so a deep document stays off the native call stack; EQ_STEPS
// bounds a cyclic or pathological pair.
const EQ_STEPS = 1e6;
/**
 * @param {any[]} stack
 * @param {any} right
 * @param {any} left
 */
let deepStep = (stack, right, left) => {
  if (left === right) return true;
  if (!(+isObj(left) & +isObj(right) & +(Array.isArray(left) === Array.isArray(right))))
    return false;
  const keysLeft = ownKeys(left),
    keysRight = ownKeys(right);
  return (
    +(keysLeft.length === keysRight.length) & +(left.length === right.length) &&
    keysLeft.every((key) => Object.hasOwn(right, key) && (stack.push(left[key], right[key]), !0))
  );
};
/**
 * @param {any} left
 * @param {any} right
 * @param {Ctx} ctx
 * @returns {boolean}
 */
let deepEq = (left, right, ctx, stack = [left, right]) => {
  let steps = 0;
  while (stack.length) {
    if (++steps > EQ_STEPS)
      capped(diags, "maxComparisons", "PADVINDER_MAX_COMPARISONS", EQ_STEPS, steps, ctx[4]);
    if (!deepStep(stack, stack.pop(), stack.pop())) return false;
  }
  return true;
};

/**
 * @param {any} left
 * @param {any} right
 */
let ordered = (left, right) =>
  typeof left === typeof right &&
  (typeof left === "number" || typeof left === "string") &&
  left < right;
/**
 * @param {any} left
 * @param {any} right
 * @param {Ctx} ctx
 */
let eq = (left, right, ctx) =>
  left === NOTHING || right === NOTHING ? left === right : deepEq(left, right, ctx);
// basic() takes the first key that matches, so each two-character operator
// must precede its one-character prefix.
/** @type {Record<string, (left: any, right: any, ctx: Ctx) => boolean>} */
const CMP = {
  "==": eq,
  "!=": (left, right, ctx) => !eq(left, right, ctx),
  "<=": (left, right, ctx) => eq(left, right, ctx) || ordered(left, right),
  ">=": (left, right, ctx) => eq(left, right, ctx) || ordered(right, left),
  "<": ordered,
  ">": (left, right) => ordered(right, left),
};

/**
 * A built-in function extension: argument types `a` and return type `r`,
 * numbered as `Prim.t` is (1 is NodesType here), and `f`, which builds it from
 * the compiled arguments.
 *
 * @typedef {{ a: number[], r: number, f: (args: Arg[]) => Arg }} Fn
 */
/**
 * @param {boolean} full
 * @returns {Fn}
 */
const reFn = (full) => ({
  a: [0, 0],
  r: 2,
  f: ([a, b], lit = b.lit) => {
    if (!lit) return (n, r, ctx) => reTest(a(n, r, ctx), b(n, r, ctx), full);
    // A pattern written in the query is an authoring fault and fails the
    // compile; one from data stays an RFC 9535 no-match at row time.
    let nfa;
    try {
      nfa = compileRE(lit[0], RE_OPTS);
    } catch (e) {
      if (!isREDiagnostic(e)) throw e;
      const start = base + lit[1],
        end = base + lit[2];
      // `span`, not `offset`: the pattern crossed a JSON decode, so no shift
      // lands on the offender.
      throw adopt(diags, relocateRE(e, { span: [start, end] }), { start, end });
    }
    return (n, r, ctx, s = a(n, r, ctx)) => typeof s === "string" && reRun(nfa, s, full);
  },
});
/**
 * A built-in over one argument of RFC type `type`, returning `of` its value.
 *
 * @param {number} type
 * @param {number} ret
 * @param {(v: any) => any} of
 * @returns {Fn}
 */
let unaryFn = (type, ret, of) => ({
  a: [type],
  r: ret,
  f:
    ([a]) =>
    (n, r, ctx) =>
      of(a(n, r, ctx)),
});
/** @param {any} v */
let lengthOf = (v) =>
  typeof v === "string"
    ? // RFC 9535 counts Unicode scalar values, not grapheme clusters.
      // oxlint-disable-next-line typescript/no-misused-spread
      [...v].length
    : Array.isArray(v)
      ? v.length
      : isObj(v)
        ? ownKeys(v).length
        : NOTHING;
// Null-prototype: a filter names the function, so a normal object would resolve
// `constructor` to Object's.
/** @type {Record<string, Fn>} */
const RFCFN = Object.assign(Object.create(null), {
  length: unaryFn(0, 0, lengthOf),
  count: unaryFn(1, 0, (ns) => ns.length),
  value: unaryFn(1, 0, (ns) => (ns.length === 1 ? ns[0] : NOTHING)),
  match: reFn(!0),
  search: reFn(!1),
});

const ws = () => (k = skip(source, k));
/** @param {string} c */
const eat = (c) => source.startsWith(c, k) && (k += c.length);
/** @param {string} c */
const expect = (c) => eat(c) || fail();

/** @returns {Query} */
const queryExpr = (abs = source[k++] === "$", dep = [abs ? "$" : "@"]) => {
  meta.p.push(dep);
  const [segs, j] = segments(source, k, dep);
  k = j;
  return {
    s: segs.every((s) => s.s),
    f: (n, r, ctx) => run(segs, abs ? r : n, r, ctx),
  };
};

/** @returns {Arg | undefined} */
let litNumber = (m = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(source.slice(k))) =>
  !m || /[\w.]/.test(source[k + m[0].length] || "") ? undefined : ((k += m[0].length), () => +m[0]);
/**
 * @param {string} q
 * @param {number} j
 */
let closeQuote = (q, j) => {
  for (; j < source.length && source[j] !== q; j++) if (source[j] === "\\") j++;
  return j;
};
/** @returns {Arg | undefined} */
let litString = (q = source[k], from = k) => {
  if (q !== '"' && q !== "'") return;
  // `brackets()` only hands over balanced quotes, so the closer is always here.
  k = closeQuote(q, k + 1) + 1;
  const v = unq(source.slice(from, k), from);
  return Object.assign(() => v, { lit: /** @type {[string, number, number]} */ ([v, from, k]) });
};
/** @returns {Arg | undefined} */
const literal = (m = /^(true|false|null)\b/.exec(source.slice(k))) =>
  litNumber() || litString() || (m ? ((k += m[0].length), () => JSON.parse(m[0])) : undefined);

/**
 * RFC 9535: a query in ValueType position must be singular, and stands for its
 * one node's value, or NOTHING.
 *
 * @param {Query} q
 * @returns {Arg}
 */
let singularVal = (q) =>
  // oxlint-disable-next-line no-unused-expressions
  (q.s || fail(), (n, r, ctx, ns = q.f(n, r, ctx)) => (ns.length ? ns[0].value : NOTHING));
/**
 * @param {number} type
 * @returns {Arg}
 */
const arg = (type) => {
  ws();
  if (type !== 1) return asValue(primary());
  // oxlint-disable-next-line no-unused-expressions
  "@$".includes(source[k]) || fail();
  const q = queryExpr();
  return (n, r, ctx) => q.f(n, r, ctx).map((x) => x.value);
};
let restArgs = () => {
  const args = /** @type {Arg[]} */ ([]);
  do args.push(arg(0));
  while ((ws(), eat(",")));
  ws();
  expect(")");
  return args;
};
/**
 * @param {string} name
 * @param {number} from Offset of `name` within the filter.
 * @returns {Prim}
 */
let userArgs = (name, from, f = fns[name]) => {
  // oxlint-disable-next-line no-unused-expressions
  Object.hasOwn(fns, name) ||
    err(name + " is not a function", from, from + name.length, "PADVINDER_UNKNOWN_FUNCTION");
  // oxlint-disable-next-line no-unused-expressions
  meta.f.includes(name) || meta.f.push(name);
  ws();
  const args = eat(")") ? [] : restArgs();
  /** @type {Arg} */
  const call = (n, r, ctx) => f(...args.map((a) => a(n, r, ctx)));
  return { t: 3, f: call };
};
/** @returns {Prim} */
const funcExpr = (
  m = /^[a-z][a-z0-9_]*/.exec(source.slice(k)) || fail(),
  from = k,
  spec = ((k += m[0].length), ws(), expect("("), RFCFN[m[0]]),
) => {
  if (!spec) return userArgs(m[0], from);
  const f = spec.f(spec.a.map((t, x) => (x && (ws(), expect(",")), arg(t))));
  ws();
  expect(")");
  return { t: spec.r, f };
};

/** @returns {Prim} */
const primary = () => {
  ws();
  if ("@$".includes(source[k])) return { t: 1, f: queryExpr() };
  const lit = literal();
  return lit ? { t: 0, f: lit } : funcExpr();
};
// Every RFC 9535 ValueType position goes through here: comparison operands and
// function arguments alike.
/**
 * @param {Prim} p
 * @returns {Arg}
 */
const asValue = (p) => (p.t === 1 ? singularVal(p.f) : p.t === 2 ? fail() : p.f);

let maybeNeg = (neg = !1) => {
  // oxlint-disable-next-line no-unused-expressions
  while (eat("!")) ((neg = !neg), ws());
  return neg;
};
/**
 * @param {Prim} p
 * @returns {Arg}
 */
let asTest = (p, f = p.f) =>
  p.t === 1 ? (n, r, ctx) => f.f(n, r, ctx).length > 0 : p.t ? f : fail();
/**
 * @param {boolean} neg
 * @param {Arg} t
 * @returns {Arg}
 */
let negate = (neg, t) => (neg ? (n, r, ctx) => !t(n, r, ctx) : t);

/** @returns {Arg} */
const basic = () => {
  ws();
  const neg = maybeNeg();
  if (eat("(")) {
    const e = or();
    ws();
    expect(")");
    return negate(neg, e);
  }
  const p = primary();
  ws();
  const op = Object.keys(CMP).find((o) => source.startsWith(o, k));
  if (op) {
    // oxlint-disable-next-line no-unused-expressions
    neg && fail();
    const a = ((k += op.length), asValue(p)),
      b = asValue(primary());
    return (n, r, ctx) => CMP[op](a(n, r, ctx), b(n, r, ctx), ctx);
  }
  return negate(neg, asTest(p));
};
/**
 * @param {() => Arg} next
 * @param {string} op
 * @param {(a: Arg, b: Arg) => Arg} join
 * @returns {Arg}
 */
let chain = (next, op, join, l = next()) => {
  for (ws(); eat(op); ws()) l = join(l, next());
  return l;
};
/** @returns {Arg} */
const and = () => chain(basic, "&&", (a, b) => (n, r, ctx) => a(n, r, ctx) && b(n, r, ctx));
/** @returns {Arg} */
const or = () => chain(and, "||", (a, b) => (n, r, ctx) => a(n, r, ctx) || b(n, r, ctx));

/**
 * @param {string} src
 * @param {number} at Offset of `src` within the query.
 * @returns {Arg}
 */
let rfcFilter = (src, at, prev = /** @type {[string, number, number]} */ ([source, k, base])) => {
  source = src;
  k = 0;
  base += at;
  try {
    const e = or();
    ws();
    // oxlint-disable-next-line no-unused-expressions
    k === source.length || fail();
    return e;
  } finally {
    [source, k, base] = prev;
  }
};

/**
 * @template T
 * @param {T} x
 * @returns {T}
 */
// oxlint-disable-next-line no-unused-expressions
let freeze = (x) => (Array.isArray(x) && x.forEach(freeze), Object.freeze(x));

/**
 * @param {any} options
 * @returns {Record<string, any>}
 */
let asOptions = (options) => {
  if (options == null) return {};
  if (typeof options !== "object" || Array.isArray(options))
    mint(diags, TypeError, "options must be an object");
  return options;
};
/** @param {Record<string, any>} options */
let checkOpts = (options) => {
  for (const key of Object.keys(options)) {
    if (!LIMITS.includes(key)) mint(diags, TypeError, 'Unknown option "' + key + '"');
    checkBudget(key, options[key]);
  }
};
/**
 * @param {string} key
 * @param {any} value
 */
let checkBudget = (key, value) => {
  if (typeof value !== "number") mint(diags, TypeError, key + " must be a number");
  if (!(+(value === Infinity) | (+Number.isSafeInteger(value) & +(value >= 0))))
    mint(diags, RangeError, key + " must be a non-negative safe integer or Infinity");
};

/**
 * Compile a JSONPath query once, run it many times.
 *
 * @param {string} path
 * @param {Record<string, Function>} [funcs]
 * @param {QueryOptions | null} [options]
 * @returns {QueryRunner}
 */
export function query(path, funcs, options) {
  funcs = funcs || {};
  const opts = asOptions(options);
  checkOpts(opts);
  const raw = String(path);
  path = raw.trimStart();
  base = raw.length - path.length;
  path = path.trimEnd();
  // oxlint-disable-next-line no-unused-expressions
  path[0] === "$" ||
    err("Path must start with $", 0, Math.min(1, path.length), "PADVINDER_MISSING_ROOT");
  fns = funcs;
  meta = { p: /** @type {any[]} */ ([["$"]]), f: /** @type {string[]} */ ([]) };
  const [segs, stop] = segments(path, 1, meta.p[0]);
  const at = skip(path, stop);
  // oxlint-disable-next-line no-unused-expressions
  at === path.length || err('Unexpected "' + path[at] + '" in path', at, at + 1);
  // maxDepth defaults to 500 so deep untrusted data throws a typed diagnostic
  // instead of overflowing the native stack.
  const limits = [opts.maxNodes, opts.maxDepth ?? 500, opts.maxResults];
  const own = {};
  const runner = (/** @type {any} */ data, ctx = [...limits, 0, own]) =>
    run(segs, data, data, ctx).map((x) => x.value);
  runner.paths = freeze([
    ...new Map(meta.p.map((x) => /** @type {[string, any]} */ ([JSON.stringify(x), x]))).values(),
  ]);
  runner.functions = freeze(meta.f);
  runner.singular = segs.every((s) => s.s);
  runner.isDiagnostic = /** @type {QueryRunner["isDiagnostic"]} */ ((e) => diags.origin(e) === own);
  return runner;
}

/**
 * Compile and run a JSONPath query in one go.
 *
 * @param {string} path
 * @param {any} [data]
 * @param {Record<string, Function>} [funcs]
 * @param {QueryOptions | null} [options]
 * @returns {any[]}
 */
export function find(path, data, funcs, options) {
  return query(path, funcs, options)(data);
}
