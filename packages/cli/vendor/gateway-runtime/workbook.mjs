// An Excel workbook as a source of tools: learn what the workbook does, have
// a person confirm it, and serve it as typed tools. The same three steps as a
// database (sql.mjs).
//
// 1. Learn (`learnWorkbookModel`). From the workbook itself (xlsx.mjs): which
//    cells are formulas and what they read, so which cells are inputs (values
//    a formula reads one at a time, such as Volume or Region) and which are
//    outputs (formulas nothing else reads, or that have a name, such as Total
//    price). Outputs that share inputs or workings are one model ("Pricing:
//    region, volume, term → monthly price, total price"). Tables, and plain
//    lists with a header row, become entities an agent can search. Names come
//    from the workbook: a defined name, else the label beside the cell, else
//    the column's header. Data validation becomes the allowed values. Macros,
//    links to other workbooks and references a formula builds as it runs
//    (INDIRECT, OFFSET) are noted for the person confirming.
// 2. Confirm (`confirmWorkbookModel`). A named person says the model is
//    right, bound to the model's fingerprint, exactly as for a database.
// 3. Serve (`draftWorkbookTools`, `compileWorkbookCall`). Each model becomes a
//    `run_` tool, each entity `find_` and `get_`, and each table `add_` and
//    `update_` tools. Every tool carries what it reads and writes, and the
//    fingerprint of the formulas it relies on, under `x-deliverd-workbook` in
//    its input schema, so the approval covers them. When someone changes
//    those formulas the tool refuses to run until it is learned and approved
//    again. The numbers always come from the workbook's own engine
//    (engine.mjs): Excel, Excel for the web through Microsoft Graph, or
//    LibreOffice, checked against Excel's saved results when learned.
//
// Pure: no files, no network.

import { canonicalJson, sha256 } from "./gateway.mjs";
import { addr, colLetters, parseCell, parseRange, rangeText, references, structColumns } from "./formula.mjs";
import { HIDDEN, PERSONAL, entityName, plural, snake } from "./sql.mjs";
import { isoToSerial, serialToIso } from "./xlsx.mjs";

export const WB_KEY = "x-deliverd-workbook";
export const ENGINES = ["excel", "libreoffice", "graph"];
export const MAX_INPUTS = 60;
export const MAX_OUTPUTS = 40;
export const DEFAULT_LIMIT = 25;
export const MAX_LIMIT = 100;
const MAX_RANGE_CELLS = 200_000;

// ── The workbook as a graph ────────────────────────────────────────────────

const id = (sheet, r, c) => `${sheet}!${addr(r, c)}`;
const lower = (s) => String(s ?? "").toLowerCase();

/**
 * Everything learning and checking need: cells by sheet, tables, and what
 * each formula outside a table reads.
 */
export function analyse(book) {
  const sheets = new Map(book.sheets.filter((s) => s.kind === "worksheet").map((s) => [lower(s.name), s]));
  const sheetOf = (name) => sheets.get(lower(name)) ?? null;
  const cellAt = (sheet, r, c) => sheet.cells.get(addr(r, c)) ?? null;
  const tables = book.tables.map((t) => {
    const sheet = sheetOf(t.sheet);
    const headerRow = t.headerRows ? t.ref.r1 : null;
    const headers = t.columns.map((col, k) => col.name || String(cellAt(sheet, t.ref.r1, t.ref.c1 + k)?.value ?? `Column${k + 1}`));
    const body = { r1: t.ref.r1 + (t.headerRows ? 1 : 0), c1: t.ref.c1, r2: t.ref.r2 - t.totalsRows, c2: t.ref.c2 };
    return { ...t, headerRow, headers, body };
  });
  const tableByName = new Map(tables.map((t) => [lower(t.name), t]));
  const inTable = (sheetName, r, c) => tables.find((t) => lower(t.sheet) === lower(sheetName) && r >= t.ref.r1 && r <= t.ref.r2 && c >= t.ref.c1 && c <= t.ref.c2) ?? null;

  const nameFor = (name, fromSheet) => book.names.find((n) => lower(n.name) === lower(name) && lower(n.sheet) === lower(fromSheet)) ?? book.names.find((n) => lower(n.name) === lower(name) && n.sheet === null) ?? null;
  /** A defined name that is one area on one sheet, as {sheet, rect}. */
  const nameTarget = (n) => {
    const m = /^\s*=?\s*(?:'((?:[^']|'')+)'|([^!'"]+))!(\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d+)?)\s*$/.exec(n?.refersTo ?? "");
    if (!m) return null;
    const rect = parseRange(m[3]);
    const sheet = (m[1] ?? m[2]).replace(/''/g, "'");
    return rect && sheetOf(sheet) ? { sheet: sheetOf(sheet).name, rect } : null;
  };
  const singleNames = new Map();
  for (const n of book.names) {
    const t = nameTarget(n);
    if (t && t.rect.r1 === t.rect.r2 && t.rect.c1 === t.rect.c2 && !n.hidden && !/^_xl|^_FilterDatabase$|^Print_/i.test(n.name)) singleNames.set(id(t.sheet, t.rect.r1, t.rect.c1), n.name);
  }

  // What each formula reads: single cells (`singles`) and cells inside ranges (`ranged`).
  const formulas = new Map();
  const notes = new Set();
  const expand = (sheet, rect, into) => {
    const s = sheetOf(sheet);
    if (!s || !s.bounds) return;
    const r1 = Math.max(rect.r1, s.bounds.r1), r2 = Math.min(rect.r2, s.bounds.r2), c1 = Math.max(rect.c1, s.bounds.c1), c2 = Math.min(rect.c2, s.bounds.c2);
    if (r1 > r2 || c1 > c2) return;
    if ((r2 - r1 + 1) * (c2 - c1 + 1) > MAX_RANGE_CELLS) {
      for (const key of s.cells.keys()) {
        const p = parseCell(key);
        if (p && p.r >= r1 && p.r <= r2 && p.c >= c1 && p.c <= c2) into.add(id(s.name, p.r, p.c));
      }
      return;
    }
    for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) if (s.cells.has(addr(r, c))) into.add(id(s.name, r, c));
  };
  for (const s of sheets.values()) {
    for (const [key, cell] of s.cells) {
      if (!cell.formula) continue;
      const at = parseCell(key);
      const refs = references(cell.formula);
      const singles = new Set();
      const ranged = new Set();
      const add = (sheetName, rect) => {
        const target = sheetOf(sheetName) ? sheetOf(sheetName).name : null;
        if (!target) return;
        if (rect.r1 === rect.r2 && rect.c1 === rect.c2) singles.add(id(target, rect.r1, rect.c1));
        else expand(target, rect, ranged);
      };
      for (const r of refs.refs) add(r.sheet ?? s.name, r);
      for (const n of refs.names) {
        const def = nameFor(n.name, n.sheet ?? s.name);
        const t = nameTarget(def);
        if (t) add(t.sheet, t.rect);
        else if (def) {
          // A name for a formula or a constant: what that formula reads.
          const inner = references(def.refersTo);
          for (const r of inner.refs) add(r.sheet ?? s.name, r);
          if (inner.dynamic) notes.add(`The name ${def.name} works out its cells as it runs, so what reads it may not be complete.`);
        }
      }
      const own = inTable(s.name, at.r, at.c);
      for (const st of refs.structs) {
        const t = st.table ? tableByName.get(lower(st.table)) : own;
        if (!t) continue;
        const { columns, thisRow, headersOnly } = structColumns(st.spec, t.headers);
        if (headersOnly) continue;
        for (const k of columns) {
          const c = t.ref.c1 + k;
          if (thisRow && own === t) singles.add(id(t.sheet, at.r, c));
          else add(t.sheet, { r1: t.body.r1, c1: c, r2: t.body.r2, c2: c });
        }
      }
      formulas.set(id(s.name, at.r, at.c), { sheet: s.name, r: at.r, c: at.c, formula: cell.formula, singles, ranged, refs, table: own?.name ?? null });
      if (refs.external) notes.add(`${s.name}!${key} reads another workbook. Its value is the one last saved: the runtime never opens other files.`);
      if (refs.dynamic) notes.add(`${s.name}!${key} builds its references as it runs (${refs.functions.filter((f) => f === "INDIRECT" || f === "OFFSET").join(", ")}), so its inputs may not all be listed.`);
    }
  }
  return { book, sheets, sheetOf, cellAt, tables, tableByName, inTable, singleNames, formulas, notes };
}

/** Every cell an output depends on, through formulas outside tables. */
function closure(a, start) {
  const seen = new Set();
  const stack = [start];
  while (stack.length) {
    const cur = stack.pop();
    if (seen.has(cur)) continue;
    seen.add(cur);
    const f = a.formulas.get(cur);
    if (!f || (f.table && cur !== start)) continue;
    for (const s of f.singles) stack.push(s);
    for (const s of f.ranged) stack.push(s);
  }
  return seen;
}

function splitId(cid) {
  const at = cid.lastIndexOf("!");
  const p = parseCell(cid.slice(at + 1));
  return { sheet: cid.slice(0, at), cell: cid.slice(at + 1), r: p.r, c: p.c };
}

// ── Labels and types ───────────────────────────────────────────────────────

const human = (name) => String(name).replace(/[_.]+/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").trim();
const isLabel = (cell) => cell && cell.type === "string" && !cell.formula && String(cell.value).trim() && String(cell.value).length <= 80;

/** What the workbook calls a cell: its defined name, the label to its left, or the heading above it. */
export function labelFor(a, sheetName, r, c) {
  const named = a.singleNames.get(id(sheetName, r, c));
  if (named) return { label: human(named), from: "name" };
  const s = a.sheetOf(sheetName);
  for (let x = c - 1; x >= Math.max(1, c - 3); x--) {
    const cell = a.cellAt(s, r, x);
    if (!cell || cell.type === "empty") continue;
    if (isLabel(cell)) return { label: String(cell.value).trim().replace(/[:：]\s*$/, ""), from: "left" };
    break;
  }
  for (let y = r - 1; y >= Math.max(1, r - 3); y--) {
    const cell = a.cellAt(s, y, c);
    if (!cell || cell.type === "empty") continue;
    if (isLabel(cell)) return { label: String(cell.value).trim().replace(/[:：]\s*$/, ""), from: "above" };
    break;
  }
  return { label: `${sheetName} ${addr(r, c)}`, from: "address" };
}

/** The kind of value a cell holds, as the tools carry it. */
export function kindOf(cell) {
  if (!cell || cell.type === "empty") return cell?.format === "date" ? "date" : "any";
  if (cell.type === "number") return cell.format === "date" ? "date" : cell.format === "percent" ? "percent" : "number";
  if (cell.type === "boolean") return "boolean";
  if (cell.type === "error") return "any";
  return "string";
}

export function schemaFor(kind) {
  switch (kind) {
    case "date":
      return { type: "string", format: "date" };
    case "percent":
      return { type: "number" };
    case "number":
      return { type: "number" };
    case "boolean":
      return { type: "boolean" };
    case "string":
      return { type: "string" };
    default:
      return { type: ["number", "string", "boolean"] };
  }
}

/** Data validation on a cell, as allowed values or limits. */
function validationFor(a, sheetName, r, c) {
  const s = a.sheetOf(sheetName);
  const v = s.validations.find((x) => x.ranges.some((g) => r >= g.r1 && r <= g.r2 && c >= g.c1 && c <= g.c2));
  if (!v) return null;
  const num = (f) => (f !== null && f !== undefined && /^-?\d+(\.\d+)?$/.test(f.trim()) ? Number(f) : null);
  if (v.type === "list" && v.formula1) {
    const f = v.formula1.trim();
    if (f.startsWith('"')) return { enum: f.slice(1, -1).split(",").map((x) => x.trim()).filter(Boolean).slice(0, 200) };
    const refs = references(f);
    let target = refs.refs[0] ? { sheet: refs.refs[0].sheet ?? sheetName, rect: refs.refs[0] } : null;
    if (!target && refs.names[0]) {
      const n = a.book.names.find((x) => lower(x.name) === lower(refs.names[0].name));
      const inner = n ? references(n.refersTo).refs[0] : null;
      if (inner) target = { sheet: inner.sheet ?? sheetName, rect: inner };
    }
    const ts = target && a.sheetOf(target.sheet);
    if (!ts) return null;
    const values = [];
    for (let y = target.rect.r1; y <= Math.min(target.rect.r2, (ts.bounds?.r2 ?? 0)); y++)
      for (let x = target.rect.c1; x <= target.rect.c2; x++) {
        const cell = a.cellAt(ts, y, x);
        if (cell && cell.type !== "empty" && cell.value !== "") values.push(cell.value);
      }
    return values.length ? { enum: [...new Set(values)].slice(0, 200) } : null;
  }
  if (v.type === "whole" || v.type === "decimal") {
    const lo = num(v.formula1);
    const hi = num(v.formula2);
    const out = { type: v.type === "whole" ? "integer" : "number" };
    if (v.operator === "between") Object.assign(out, lo !== null ? { minimum: lo } : {}, hi !== null ? { maximum: hi } : {});
    else if (v.operator === "greaterThanOrEqual" && lo !== null) out.minimum = lo;
    else if (v.operator === "lessThanOrEqual" && lo !== null) out.maximum = lo;
    return out;
  }
  return null;
}

/** A value from the workbook as an agent reads it. */
export function shown(value, kind, date1904 = false) {
  if (value && typeof value === "object" && "error" in value) return value.error;
  if (value === null || value === undefined || value === "") return null;
  if (kind === "date" && typeof value === "number") return serialToIso(value, date1904) ?? value;
  if (kind === "boolean" && typeof value === "number") return value !== 0;
  // Excel keeps 15 significant digits; 7290.000000000001 is 7290.
  if (typeof value === "number" && Number.isFinite(value)) return Number(value.toPrecision(15));
  return value;
}

/** A value from an agent as the workbook takes it. */
export function stored(value, kind, date1904 = false) {
  if (value === null || value === undefined) return null;
  if (kind === "date" && typeof value === "string") {
    const n = isoToSerial(value, date1904);
    if (n === null) throw Object.assign(new Error(`${value} is not a date (use 2026-01-31)`), { code: "invalid" });
    return n;
  }
  return value;
}

// ── Learning ───────────────────────────────────────────────────────────────

function uniqueNames(items, field = "name") {
  const seen = new Map();
  for (const item of items) {
    const base = item[field] || "value";
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    if (n > 1) item[field] = `${base}_${n}`.slice(0, 48);
  }
}

const argName = (label) => {
  const s = snake(label).slice(0, 48) || "value";
  return /^[a-z]/.test(s) ? s : `v_${s}`.slice(0, 48);
};

/**
 * Drafts a model of what the workbook does. `source` says where it came
 * from ({file} or {drive, item, name}), for the person reading it.
 */
export function learnWorkbookModel(book, { now = new Date(), source = null } = {}) {
  const a = analyse(book);
  const notes = [...a.notes];
  if (book.flags.macros) notes.push("The workbook has macros. They are never run: not when it is learned, read or calculated.");
  if (book.flags.externalLinks) notes.push(`The workbook links to ${book.flags.externalLinks} other workbook(s). Those values stay as last saved.`);
  if (book.flags.dataConnections) notes.push("The workbook has data connections. They are never refreshed by the runtime.");
  if (book.pivots.length) notes.push(`Pivot tables (${book.pivots.map((p) => `${p.name} on ${p.sheet}`).join(", ")}) are not served: they show what was last refreshed.`);

  // Which formulas are read by others, outside tables.
  const readBy = new Map();
  for (const [fid, f] of a.formulas) {
    if (f.table) continue;
    for (const s of [...f.singles, ...f.ranged]) {
      if (s === fid) continue;
      readBy.set(s, (readBy.get(s) ?? 0) + 1);
    }
  }
  const singleReads = new Set();
  for (const f of a.formulas.values()) if (!f.table) for (const s of f.singles) singleReads.add(s);

  // Outputs: formulas outside tables nothing else reads, and named formulas.
  const outputs = [];
  for (const [fid, f] of a.formulas) {
    if (f.table) continue;
    const named = a.singleNames.has(fid);
    if (!named && readBy.get(fid)) continue;
    outputs.push(fid);
  }

  // Models: outputs that share inputs or workings.
  const parent = outputs.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const owner = new Map();
  const closures = outputs.map((o) => closure(a, o));
  closures.forEach((cl, i) => {
    for (const cid of cl) {
      // Shared lookup data (a rates table) does not make two models one.
      if (!a.formulas.has(cid) && !singleReads.has(cid)) continue;
      if (owner.has(cid)) parent[find(i)] = find(owner.get(cid));
      else owner.set(cid, i);
    }
  });
  const groups = new Map();
  outputs.forEach((o, i) => {
    const g = find(i);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(i);
  });

  const modelCells = new Set();
  const models = [];
  const perSheet = new Map();
  for (const members of groups.values()) {
    const outs = members.map((i) => outputs[i]);
    const inputs = new Set();
    for (const i of members) for (const cid of closures[i]) if (!a.formulas.has(cid) && singleReads.has(cid)) {
      const { sheet, r, c } = splitId(cid);
      if (!a.inTable(sheet, r, c)) inputs.add(cid);
    }
    // Labelled workings (Monthly price on the way to Total price) are outputs too: an agent often wants them.
    const workings = [];
    for (const i of members)
      for (const cid of closures[i]) {
        const f = a.formulas.get(cid);
        if (!f || f.table) continue;
        modelCells.add(cid);
        if (outs.includes(cid) || workings.includes(cid)) continue;
        const { from } = labelFor(a, f.sheet, f.r, f.c);
        if (from === "name" || from === "left") workings.push(cid);
      }
    for (const cid of inputs) modelCells.add(cid);
    const first = splitId(outs[0]);
    perSheet.set(first.sheet, (perSheet.get(first.sheet) ?? 0) + 1);
    models.push({ outs: [...outs, ...workings], sinks: new Set(outs), inputs: [...inputs] });
  }

  const date1904 = book.date1904;
  const describeCell = (cid) => {
    const { sheet, cell, r, c } = splitId(cid);
    const s = a.sheetOf(sheet);
    const value = a.cellAt(s, r, c);
    const { label, from } = labelFor(a, sheet, r, c);
    return { sheet, cell, label, labelFrom: from, kind: kindOf(value), value: shown(value?.value ?? null, kindOf(value), date1904), r, c };
  };
  const order = (x, y) => (x.sheet === y.sheet ? x.r - y.r || x.c - y.c : book.sheets.findIndex((s) => s.name === x.sheet) - book.sheets.findIndex((s) => s.name === y.sheet));

  const drafted = [];
  for (const m of models) {
    let ins = m.inputs.map(describeCell).sort(order);
    let outs = m.outs.map(describeCell).sort(order);
    const modelNotes = [];
    // Outputs worth naming first: named, then labelled.
    const rank = (x) => (x.labelFrom === "name" ? 0 : m.sinks.has(`${x.sheet}!${x.cell}`) ? (x.labelFrom === "address" ? 2 : 1) : 3);
    if (outs.length > MAX_OUTPUTS) {
      modelNotes.push(`${outs.length} outputs; the first ${MAX_OUTPUTS} with names or labels are kept.`);
      outs = [...outs].sort((x, y) => rank(x) - rank(y) || order(x, y)).slice(0, MAX_OUTPUTS).sort(order);
    }
    if (ins.length > MAX_INPUTS) {
      modelNotes.push(`${ins.length} inputs; the first ${MAX_INPUTS} are kept. The rest keep the workbook's values.`);
      ins = [...ins].sort((x, y) => rank(x) - rank(y) || order(x, y)).slice(0, MAX_INPUTS).sort(order);
    }
    const first = outs[0];
    const named = outs.find((o) => o.labelFrom === "name");
    const title = `${perSheet.get(first.sheet) === 1 ? first.sheet : (named ?? first).label}${ins.length ? "" : " figures"}`;
    const inputs = ins.map((i) => {
      const v = validationFor(a, i.sheet, i.r, i.c);
      const base = schemaFor(i.kind);
      const schema = v?.enum ? { ...(i.kind === "number" ? { type: "number" } : i.kind === "any" ? {} : base), enum: v.enum } : v ? { ...base, ...v } : base;
      return { name: argName(i.label), label: i.label, sheet: i.sheet, cell: i.cell, kind: i.kind, schema, now: i.value };
    });
    const outputsOut = outs.map((o) => ({ name: argName(o.label), label: o.label, sheet: o.sheet, cell: o.cell, kind: o.kind, saved: o.value }));
    uniqueNames(inputs);
    uniqueNames(outputsOut);
    drafted.push({ name: argName(title), title, description: "", inputs, outputs: outputsOut, notes: modelNotes });
  }
  uniqueNames(drafted);

  // Entities: tables, then plain lists with a header row.
  const entities = [];
  for (const t of a.tables) {
    if (!t.headerRow) continue;
    entities.push(entityFrom(a, { kind: "table", table: t.name, sheet: t.sheet, headerRow: t.headerRow, c1: t.ref.c1, c2: t.ref.c2 }, t.headers, t.body, t, book.date1904));
  }
  for (const s of a.sheets.values()) {
    for (const region of listRegions(a, s, modelCells)) entities.push(entityFrom(a, { kind: "range", sheet: s.name, headerRow: region.headerRow, c1: region.c1, c2: region.c2 }, region.headers, region.body, null, book.date1904));
  }
  const perEntitySheet = new Map();
  for (const e of entities) perEntitySheet.set(e.source.sheet, (perEntitySheet.get(e.source.sheet) ?? 0) + 1);
  for (const e of entities) {
    if (e.source.kind === "range" && perEntitySheet.get(e.source.sheet) === 1) e.name = entityName(e.source.sheet);
  }
  uniqueNames(entities);

  return {
    kind: "workbook",
    learnedAt: now.toISOString(),
    learnedFrom: source,
    models: drafted,
    entities,
    notes,
  };
}

/** Plain lists: a row of headings with rows of values under them, not part of a model or a table. */
function listRegions(a, s, modelCells) {
  if (!s.bounds) return [];
  const used = (r, c) => modelCells.has(id(s.name, r, c)) || !!a.inTable(s.name, r, c);
  const regions = [];
  const taken = new Set();
  for (let r = s.bounds.r1; r <= s.bounds.r2; r++) {
    let c = s.bounds.c1;
    while (c <= s.bounds.c2) {
      const start = c;
      while (c <= s.bounds.c2 && !taken.has(`${r}:${c}`) && !used(r, c) && isLabel(a.cellAt(s, r, c))) c++;
      const c1 = start, c2 = c - 1;
      if (c2 - c1 + 1 >= 2) {
        const headers = [];
        for (let x = c1; x <= c2; x++) headers.push(String(a.cellAt(s, r, x).value).trim());
        if (new Set(headers.map(lower)).size === headers.length) {
          let end = r;
          for (let y = r + 1; y <= s.bounds.r2; y++) {
            let filled = 0;
            let blocked = false;
            for (let x = c1; x <= c2; x++) {
              const cell = a.cellAt(s, y, x);
              if (used(y, x)) blocked = true;
              if (cell && cell.type !== "empty") filled++;
            }
            if (blocked || filled === 0) break;
            end = y;
          }
          if (end - r >= 2) {
            regions.push({ headerRow: r, c1, c2, headers, body: { r1: r + 1, c1, r2: end, c2 } });
            for (let y = r; y <= end; y++) for (let x = c1; x <= c2; x++) taken.add(`${y}:${x}`);
          }
        }
      }
      if (c === start) c++;
    }
  }
  return regions;
}

function entityFrom(a, source, headers, body, table, date1904) {
  const s = a.sheetOf(source.sheet);
  const fields = [];
  const hidden = [];
  for (const [k, header] of headers.entries()) {
    const col = source.c1 + k;
    const cells = [];
    for (let r = body.r1; r <= body.r2; r++) cells.push(a.cellAt(s, r, col));
    const kinds = new Set(cells.filter((x) => x && x.type !== "empty").map(kindOf));
    const kind = kinds.size === 1 ? [...kinds][0] : kinds.size === 0 ? "string" : kinds.has("string") ? "string" : "any";
    const calculated = !!table?.columns[k]?.calculated || (cells.length > 0 && cells.every((x) => x?.formula));
    const name = argName(header);
    if (HIDDEN.test(name)) {
      hidden.push({ header, why: "looks like a secret" });
      continue;
    }
    const values = cells.filter((x) => x && x.type !== "empty").map((x) => x.value);
    const distinct = new Set(values.map((v) => String(v)));
    fields.push({ header, name, col: k, kind, calculated, personal: PERSONAL.test(name) || PERSONAL_NAME.test(name), unique: values.length === cells.length && distinct.size === values.length && values.length > 0, distinct: distinct.size });
  }
  uniqueNames(fields);
  const keyField = fields.find((f) => f.unique && !f.calculated && /(^|_)(id|ref|reference|number|no|code|key)$/.test(f.name)) ?? (fields[0]?.unique && !fields[0].calculated ? fields[0] : null);
  const filters = fields.filter((f) => !f.calculated && (f.kind === "string" || f.kind === "boolean") && (f === keyField || f.distinct <= 50)).map((f) => f.name);
  const rows = body.r2 - body.r1 + 1;
  const base = table ? entityName(table.name) : entityName(headers[0] ?? source.sheet);
  return {
    name: base,
    description: "",
    source,
    fields: fields.map(({ unique, distinct, ...f }) => f),
    hidden,
    key: keyField ? keyField.name : null,
    filters,
    approximateRows: rows,
  };
}

// ── Fingerprints and confirmation ──────────────────────────────────────────

/** The parts a confirmation covers: what the model says, not the values in the workbook today. */
export function workbookModelFingerprint(model) {
  const { learnedAt, learnedFrom, notes, confirmation, checks, ...rest } = model ?? {};
  const models = (rest.models ?? []).map(({ notes: n, inputs, outputs, ...m }) => ({ ...m, inputs: (inputs ?? []).map(({ now: _n, ...i }) => i), outputs: (outputs ?? []).map(({ saved: _s, ...o }) => o) }));
  const entities = (rest.entities ?? []).map(({ approximateRows, ...e }) => e);
  return sha256(canonicalJson({ ...rest, models, entities }));
}

const ARG = /^[a-z][a-z0-9_]{0,47}$/;
/** People's names in a sheet's headings: Holder name, Customer, Employee. */
const PERSONAL_NAME = /(^|_)(holder|customer|client|employee|person|patient|member|contact|policyholder|insured|claimant|applicant)(_name)?$|^name$/;

/** Checks a model a person may have edited. Every problem at once. */
export function workbookModelProblems(model) {
  const problems = [];
  if (!model || model.kind !== "workbook") return ["There is no workbook model. Run learn --workbook first."];
  const names = new Set();
  for (const [i, m] of (model.models ?? []).entries()) {
    const at = `models[${i}]${m?.name ? ` (${m.name})` : ""}`;
    if (!ARG.test(m?.name ?? "")) problems.push(`${at}: name is lower case letters, digits and _, starting with a letter.`);
    if (names.has(m?.name)) problems.push(`${at}: two models are called ${m.name}.`);
    names.add(m?.name);
    if (!Array.isArray(m?.outputs) || !m.outputs.length) problems.push(`${at}: has no outputs.`);
    const seen = new Set();
    for (const x of [...(m?.inputs ?? []), ...(m?.outputs ?? [])]) {
      if (!ARG.test(x?.name ?? "")) problems.push(`${at}: ${x?.name} is not a name (lower case letters, digits and _).`);
      if (!x?.sheet || !parseCell(x?.cell ?? "")) problems.push(`${at}: ${x?.name} needs a sheet and a cell.`);
    }
    for (const x of m?.inputs ?? []) {
      if (seen.has(x.name)) problems.push(`${at}: two inputs are called ${x.name}.`);
      seen.add(x.name);
    }
  }
  const entityNames = new Set();
  for (const [i, e] of (model.entities ?? []).entries()) {
    const at = `entities[${i}]${e?.name ? ` (${e.name})` : ""}`;
    if (!/^[A-Za-z][A-Za-z0-9]{0,47}$/.test(e?.name ?? "")) problems.push(`${at}: name is letters and digits, starting with a letter.`);
    if (entityNames.has(e?.name)) problems.push(`${at}: two entities are called ${e.name}.`);
    entityNames.add(e?.name);
    if (!e?.source?.sheet || !["table", "range"].includes(e?.source?.kind)) problems.push(`${at}: source needs a sheet and a kind (table or range).`);
    if (e?.source?.kind === "table" && !e?.source?.table) problems.push(`${at}: a table source names the table.`);
    const fields = new Set((e?.fields ?? []).map((f) => f.name));
    if (!fields.size) problems.push(`${at}: has no fields.`);
    if (e?.key && !fields.has(e.key)) problems.push(`${at}: key ${e.key} is not one of its fields.`);
    for (const f of e?.filters ?? []) if (!fields.has(f)) problems.push(`${at}: filter ${f} is not one of its fields.`);
  }
  return problems;
}

export function confirmWorkbookModel(model, { by, now = new Date() }) {
  if (typeof by !== "string" || !by.trim()) throw new Error('Say who is confirming it: --by "Name <email>".');
  const problems = workbookModelProblems(model);
  if (problems.length) throw new Error(`The model has problems:\n- ${problems.join("\n- ")}`);
  return { ...model, confirmation: { by: by.trim(), at: now.toISOString(), fingerprint: workbookModelFingerprint(model) } };
}

export function whyWorkbookUnconfirmed(model) {
  if (!model) return "there is no model yet: run learn --workbook";
  if (!model.confirmation?.by) return "nobody has confirmed the model yet: run confirm-model";
  if (model.confirmation.fingerprint !== workbookModelFingerprint(model)) return "the model changed after it was confirmed: run confirm-model again";
  return null;
}

/**
 * Learning again keeps what a person wrote: names, descriptions, models and
 * entities they removed, filters they took away. Matched by where they are in
 * the workbook, not by name, so renaming survives.
 */
export function mergeWorkbookModel(previous, fresh) {
  if (!previous) return { model: fresh, report: { added: [...fresh.models.map((m) => m.name), ...fresh.entities.map((e) => e.name)], removed: [] } };
  const report = { added: [], removed: [] };
  const mkey = (m) => m.outputs.map((o) => `${lower(o.sheet)}!${o.cell}`).sort().join(",");
  const ekey = (e) => `${e.source.kind}:${lower(e.source.sheet)}:${lower(e.source.table ?? e.source.headerRow)}`;
  const removedModels = new Set(previous.removedModels ?? []);
  const removedEntities = new Set(previous.removedEntities ?? []);
  const oldModels = new Map((previous.models ?? []).map((m) => [mkey(m), m]));
  const oldEntities = new Map((previous.entities ?? []).map((e) => [ekey(e), e]));
  const models = [];
  for (const m of fresh.models) {
    const k = mkey(m);
    if (removedModels.has(k)) continue;
    const before = oldModels.get(k);
    if (!before) {
      report.added.push(m.name);
      models.push(m);
      continue;
    }
    const byCell = (list) => new Map((list ?? []).map((x) => [`${lower(x.sheet)}!${x.cell}`, x]));
    const oldIn = byCell(before.inputs);
    const oldOut = byCell(before.outputs);
    models.push({
      ...m,
      name: before.name,
      title: before.title ?? m.title,
      description: before.description ?? "",
      inputs: m.inputs.map((i) => ({ ...i, name: oldIn.get(`${lower(i.sheet)}!${i.cell}`)?.name ?? i.name, label: oldIn.get(`${lower(i.sheet)}!${i.cell}`)?.label ?? i.label })),
      outputs: m.outputs.map((o) => ({ ...o, name: oldOut.get(`${lower(o.sheet)}!${o.cell}`)?.name ?? o.name, label: oldOut.get(`${lower(o.sheet)}!${o.cell}`)?.label ?? o.label })),
    });
  }
  for (const k of oldModels.keys()) if (!fresh.models.some((m) => mkey(m) === k)) report.removed.push(oldModels.get(k).name);
  const entities = [];
  for (const e of fresh.entities) {
    const k = ekey(e);
    if (removedEntities.has(k)) continue;
    const before = oldEntities.get(k);
    if (!before) {
      report.added.push(e.name);
      entities.push(e);
      continue;
    }
    const hiddenByPerson = new Set((before.hidden ?? []).filter((h) => h.why === "hidden by a person").map((h) => lower(h.header)));
    const knew = new Set((before.fields ?? []).map((f) => lower(f.header)));
    const had = new Set(before.filters ?? []);
    const oldField = new Map((before.fields ?? []).map((f) => [lower(f.header), f]));
    const fields = e.fields.filter((f) => !hiddenByPerson.has(lower(f.header))).map((f) => ({ ...f, name: oldField.get(lower(f.header))?.name ?? f.name }));
    entities.push({
      ...e,
      name: before.name,
      description: before.description ?? "",
      fields,
      hidden: [...e.hidden, ...[...hiddenByPerson].map((header) => ({ header, why: "hidden by a person" }))],
      key: before.key && fields.some((f) => f.name === before.key) ? before.key : e.key,
      filters: fields.filter((f) => (knew.has(lower(f.header)) ? had.has(f.name) : e.filters.includes(f.name))).map((f) => f.name),
    });
  }
  for (const k of oldEntities.keys()) if (!fresh.entities.some((e) => ekey(e) === k)) report.removed.push(oldEntities.get(k).name);
  const model = { ...fresh, models, entities, ...(previous.removedModels ? { removedModels: previous.removedModels } : {}), ...(previous.removedEntities ? { removedEntities: previous.removedEntities } : {}) };
  if (previous.checks) model.checks = previous.checks;
  if (previous.confirmation && previous.confirmation.fingerprint === workbookModelFingerprint(model)) model.confirmation = previous.confirmation;
  return { model, report };
}

// ── What a tool relies on ──────────────────────────────────────────────────

/**
 * The fingerprint of the workbook's logic a tool relies on: for a model, the
 * formulas its outputs are worked out with and where its inputs are; for an
 * entity, its headings (and its table's calculated columns). Values do not
 * count, so new rows and changed inputs never switch a tool off; a changed
 * formula does.
 */
export function structureOf(a, spec) {
  if (spec.kind === "run") {
    const parts = [];
    const seen = new Set();
    for (const o of spec.reads) {
      for (const cid of closure(a, `${a.sheetOf(o.sheet)?.name ?? o.sheet}!${o.cell}`)) {
        if (seen.has(cid)) continue;
        seen.add(cid);
        const f = a.formulas.get(cid);
        if (f) parts.push([cid, f.formula]);
      }
      if (!a.formulas.has(`${a.sheetOf(o.sheet)?.name ?? o.sheet}!${o.cell}`)) parts.push([`${o.sheet}!${o.cell}`, "no formula"]);
    }
    parts.push(["inputs", spec.sets.map((s) => `${s.sheet}!${s.cell}`).join(",")]);
    return sha256(canonicalJson(parts.sort((x, y) => (x[0] < y[0] ? -1 : 1)))).slice(0, 32);
  }
  const region = regionOf(a, spec.source);
  if (!region) return "missing";
  const headers = region.headers;
  const calc = [];
  if (region.table) {
    const s = a.sheetOf(region.table.sheet);
    for (let k = 0; k < headers.length; k++) {
      const cell = a.cellAt(s, region.body.r1, region.table.ref.c1 + k);
      if (region.table.columns[k]?.calculated || cell?.formula) calc.push([headers[k], region.table.columns[k]?.calculated ?? cell?.formula ?? ""]);
    }
  }
  return sha256(canonicalJson({ kind: spec.source.kind, headers, calc })).slice(0, 32);
}

/** Where an entity is now: a table as it is sized today, or a list read down to its first empty row. */
export function regionOf(a, source) {
  if (source.kind === "table") {
    const t = a.tableByName.get(lower(source.table));
    if (!t || !t.headerRow) return null;
    return { table: t, sheet: t.sheet, headers: t.headers, body: t.body, c1: t.ref.c1 };
  }
  const s = a.sheetOf(source.sheet);
  if (!s) return null;
  const headers = [];
  for (let c = source.c1; c <= source.c2; c++) headers.push(String(a.cellAt(s, source.headerRow, c)?.value ?? "").trim());
  let end = source.headerRow;
  for (let r = source.headerRow + 1; r <= (s.bounds?.r2 ?? 0); r++) {
    let filled = false;
    for (let c = source.c1; c <= source.c2; c++) if (a.cellAt(s, r, c) && a.cellAt(s, r, c).type !== "empty") filled = true;
    if (!filled) break;
    end = r;
  }
  return { table: null, sheet: s.name, headers, body: { r1: source.headerRow + 1, c1: source.c1, r2: end, c2: source.c2 }, c1: source.c1 };
}

// ── Tools ──────────────────────────────────────────────────────────────────

const valueList = (xs) => xs.map((x) => x.label).join(", ");

/**
 * The tools a confirmed model serves. `workbook` is the tools file's
 * `workbook` section; `a` the analysed workbook, for the fingerprints of what
 * each tool relies on.
 */
export function draftWorkbookTools(model, workbook, a) {
  const tools = [];
  const notes = [];
  const where = workbook.name ?? workbook.path ?? "the workbook";
  const engine = workbook.engine;
  const checks = model.checks ?? {};
  for (const m of model.models ?? []) {
    const check = checks[m.name];
    if (check && check.engine === engine && check.mismatched?.length && !m.trustEngine) {
      notes.push(`${m.name} is left out: ${engine} worked out ${check.mismatched.map((x) => x.cell).join(", ")} differently from the values Excel saved. Use Excel or Excel for the web, or set trustEngine: true on the model once you have checked.`);
      continue;
    }
    const properties = {};
    for (const i of m.inputs) {
      properties[i.name] = { ...i.schema, description: `${i.label} (${i.sheet}!${i.cell}).${i.kind === "percent" ? " A fraction: 0.05 is 5%." : ""}${i.now !== null && i.now !== undefined ? ` Left out, it is ${JSON.stringify(i.now)}, as in the workbook.` : ""}` };
    }
    const spec = {
      kind: "run",
      engine,
      model: m.name,
      sets: m.inputs.map((i) => ({ arg: i.name, sheet: i.sheet, cell: i.cell, kind: i.kind })),
      reads: m.outputs.map((o) => ({ name: o.name, sheet: o.sheet, cell: o.cell, kind: o.kind })),
    };
    spec.structure = structureOf(a, spec);
    tools.push({
      name: `run_${m.name}`.slice(0, 64),
      description: `${m.description ? `${m.description} ` : ""}Works out ${valueList(m.outputs)} with the ${m.title} model in ${where}, using the workbook's own formulas.${m.inputs.length ? ` Give any of ${valueList(m.inputs)}; what you leave out keeps the workbook's value.` : ""} Nothing is saved to the workbook.`,
      method: "POST",
      path: `/workbook/${m.name}/run`,
      access: "read",
      inputSchema: { type: "object", properties, [WB_KEY]: spec },
      in: {},
      proposedRisk: "low",
      source: { operation: `workbook:run:${m.name}` },
    });
  }
  for (const e of model.entities ?? []) {
    const ename = snake(e.name);
    const many = snake(plural(e.name));
    const fieldList = e.fields.map((f) => `${f.name}${f.personal ? " (personal data)" : ""}${f.calculated ? " (calculated)" : ""}`).join(", ");
    const source = e.source;
    const base = { kind: "find", engine, entity: e.name, as: many, source, fields: e.fields.map((f) => ({ name: f.name, header: f.header, kind: f.kind, calculated: !!f.calculated })) };
    const structure = structureOf(a, base);
    const label = `${e.source.kind === "table" ? `the ${e.source.table} table` : `the list on ${e.source.sheet}`} in ${where}`;
    const filterProps = {};
    for (const name of e.filters) {
      const f = e.fields.find((x) => x.name === name);
      filterProps[name] = { ...schemaFor(f.kind === "any" ? "string" : f.kind), description: `Only rows whose ${f.header} is this.` };
    }
    tools.push({
      name: `find_${many}`.slice(0, 64),
      description: `${e.description ? `${e.description} ` : ""}Finds ${plural(e.name)} in ${label}. Each has ${fieldList}. Read only.`,
      method: "GET",
      path: `/workbook/${ename}/find`,
      access: "read",
      inputSchema: { type: "object", properties: { ...filterProps, limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT, description: `At most this many (default ${DEFAULT_LIMIT}).` } }, [WB_KEY]: { ...base, filters: e.filters, structure } },
      in: {},
      proposedRisk: e.fields.some((f) => f.personal) ? "medium" : "low",
      source: { operation: `workbook:find:${ename}` },
    });
    if (!e.key) continue;
    const keyField = e.fields.find((f) => f.name === e.key);
    const keySchema = { ...schemaFor(keyField.kind === "any" ? "string" : keyField.kind), description: `The ${keyField.header}.` };
    tools.push({
      name: `get_${ename}`.slice(0, 64),
      description: `Gets one ${e.name} from ${label} by its ${keyField.header}. Read only.`,
      method: "GET",
      path: `/workbook/${ename}/get`,
      access: "read",
      inputSchema: { type: "object", required: [e.key], properties: { [e.key]: keySchema }, [WB_KEY]: { ...base, kind: "get", key: e.key, structure } },
      in: {},
      proposedRisk: e.fields.some((f) => f.personal) ? "medium" : "low",
      source: { operation: `workbook:get:${ename}` },
    });
    if (source.kind !== "table" || engine === "libreoffice") continue;
    const writable = e.fields.filter((f) => !f.calculated);
    const props = Object.fromEntries(writable.map((f) => [f.name, { ...schemaFor(f.kind === "any" ? "string" : f.kind), description: f.header }]));
    tools.push({
      name: `add_${ename}`.slice(0, 64),
      description: `Adds a ${e.name} as a new row of ${label} and saves the workbook. Calculated columns fill themselves in. Changes the workbook.`,
      method: "POST",
      path: `/workbook/${ename}/add`,
      access: "write",
      inputSchema: { type: "object", required: [e.key], properties: props, [WB_KEY]: { ...base, kind: "add", key: e.key, structure } },
      in: {},
      proposedRisk: "high",
      source: { operation: `workbook:add:${ename}` },
    });
    tools.push({
      name: `update_${ename}`.slice(0, 64),
      description: `Changes one ${e.name} in ${label}, found by its ${keyField.header}, and saves the workbook. Give only the fields to change. Changes the workbook.`,
      method: "POST",
      path: `/workbook/${ename}/update`,
      access: "write",
      inputSchema: { type: "object", required: [e.key], properties: props, [WB_KEY]: { ...base, kind: "update", key: e.key, structure } },
      in: {},
      proposedRisk: "high",
      source: { operation: `workbook:update:${ename}` },
    });
  }
  if (engine === "libreoffice" && (model.entities ?? []).some((e) => e.source.kind === "table" && e.key)) notes.push("No add_ or update_ tools: changes are saved with Excel or Excel for the web only, so the workbook keeps everything LibreOffice does not know.");
  return { tools, notes };
}

// ── Calls ──────────────────────────────────────────────────────────────────

/** The work one call does, from the approved spec and checked arguments. */
export function compileWorkbookCall(tool, args, { date1904 = false } = {}) {
  const spec = tool.inputSchema?.[WB_KEY];
  if (!spec || !ENGINES.includes(spec.engine)) throw Object.assign(new Error(`${tool.name} has no workbook spec`), { code: "invalid" });
  const a = args ?? {};
  if (spec.kind === "run") {
    const sets = spec.sets.filter((s) => a[s.arg] !== undefined).map((s) => ({ sheet: s.sheet, cell: s.cell, value: stored(a[s.arg], s.kind, date1904) }));
    return { kind: "run", spec, sets, reads: spec.reads.map((r) => ({ key: r.name, sheet: r.sheet, ref: r.cell })) };
  }
  if (spec.kind === "find") {
    const limit = Math.min(Number.isInteger(a.limit) ? a.limit : DEFAULT_LIMIT, MAX_LIMIT);
    const where = Object.fromEntries(spec.filters.filter((f) => a[f] !== undefined).map((f) => [f, a[f]]));
    return { kind: "read", spec, where, limit };
  }
  if (spec.kind === "get") return { kind: "read", spec, where: { [spec.key]: a[spec.key] }, limit: 2 };
  if (spec.kind === "add" || spec.kind === "update") {
    const values = {};
    for (const f of spec.fields) {
      if (f.calculated || a[f.name] === undefined) continue;
      if (spec.kind === "update" && f.name === spec.key) continue;
      values[f.header] = stored(a[f.name], f.kind, date1904);
    }
    if (spec.kind === "update" && !Object.keys(values).length) throw Object.assign(new Error("say at least one field to change"), { code: "invalid" });
    const keyField = spec.fields.find((f) => f.name === spec.key);
    if (spec.kind === "add") values[keyField.header] = stored(a[spec.key], keyField.kind, date1904);
    return { kind: "write", spec, op: spec.kind === "add" ? "add_row" : "update_row", values, key: { header: keyField.header, value: a[spec.key] } };
  }
  throw Object.assign(new Error(`${tool.name} has a workbook spec of a kind the runtime does not know`), { code: "invalid" });
}

/** The rows of an entity as they were last saved, as records. Null for a row whose formulas have no saved value. */
export function readRows(a, spec) {
  const region = regionOf(a, spec.source);
  if (!region) return { rows: [], missing: true };
  const s = a.sheetOf(region.sheet);
  const pos = new Map(region.headers.map((h, k) => [lower(h), k]));
  const rows = [];
  let unsaved = false;
  for (let r = region.body.r1; r <= region.body.r2; r++) {
    const rec = {};
    let any = false;
    for (const f of spec.fields) {
      const k = pos.get(lower(f.header));
      const cell = k === undefined ? null : a.cellAt(s, r, region.c1 + k);
      if (cell?.formula && cell.type === "empty") unsaved = true;
      const v = shown(cell?.type === "error" ? { error: cell.value } : cell?.value ?? null, f.kind, a.book.date1904);
      if (v !== null) any = true;
      rec[f.name] = v;
    }
    if (any) rows.push(rec);
  }
  return { rows, unsaved, region };
}

const same = (x, y) => (typeof x === "string" && typeof y === "string" ? x.trim().toLowerCase() === y.trim().toLowerCase() : x === y || String(x) === String(y));

/** A read's answer from the rows: filtered, limited, in the entity's shape. */
export function answerRead(compiled, rows) {
  const { spec, where, limit } = compiled;
  const hits = rows.filter((row) => Object.entries(where).every(([k, v]) => same(row[k], v)));
  if (spec.kind === "get") {
    if (!hits.length) return { found: false };
    if (hits.length > 1) return { found: true, note: `${hits.length} rows have this ${spec.key}; this is the first.`, [snake(spec.entity)]: hits[0] };
    return { found: true, [snake(spec.entity)]: hits[0] };
  }
  return { [spec.as]: hits.slice(0, limit), count: Math.min(hits.length, limit), more: hits.length > limit };
}

/** A run's answer: the outputs by name, as values an agent reads. */
export function answerRun(compiled, values, { engine, date1904 = false }) {
  const outputs = {};
  for (const r of compiled.spec.reads) {
    let v = values[r.name];
    while (Array.isArray(v)) v = v[0];
    outputs[r.name] = shown(v ?? null, r.kind, date1904);
  }
  const inputs = Object.fromEntries(compiled.sets.map((s) => [compiled.spec.sets.find((x) => x.sheet === s.sheet && x.cell === s.cell).arg, shown(s.value, compiled.spec.sets.find((x) => x.sheet === s.sheet && x.cell === s.cell).kind, date1904)]));
  return { model: compiled.spec.model, outputs, inputsGiven: inputs, calculatedBy: ENGINE_NAMES[engine] ?? engine };
}

export const ENGINE_NAMES = { excel: "Microsoft Excel", graph: "Excel for the web (Microsoft Graph)", libreoffice: "LibreOffice Calc" };

// ── For people ─────────────────────────────────────────────────────────────

/** What the person confirming reads: the model in words. */
export function describeWorkbookModel(model) {
  const lines = [];
  const state = whyWorkbookUnconfirmed(model);
  lines.push(state ? `Model: not confirmed (${state}).` : `Model: confirmed by ${model.confirmation.by} on ${model.confirmation.at.slice(0, 10)}.`);
  for (const m of model.models ?? []) {
    lines.push("");
    lines.push(`${m.title}  (run_${m.name})`);
    if (m.description) lines.push(`  ${m.description}`);
    lines.push(`  inputs: ${m.inputs.length ? m.inputs.map((i) => `${i.name} = ${i.label} (${i.sheet}!${i.cell}${i.schema?.enum ? `, one of ${i.schema.enum.slice(0, 6).join("|")}${i.schema.enum.length > 6 ? "…" : ""}` : ""}${i.now !== null && i.now !== undefined ? `, now ${JSON.stringify(i.now)}` : ""})`).join("; ") : "none: it reports what the workbook holds"}`);
    lines.push(`  outputs: ${m.outputs.map((o) => `${o.name} = ${o.label} (${o.sheet}!${o.cell}${o.saved !== null && o.saved !== undefined ? `, saved as ${JSON.stringify(o.saved)}` : ""})`).join("; ")}`);
    const check = model.checks?.[m.name];
    if (check) lines.push(`  check: ${check.mismatched?.length ? `${check.engine} disagreed with Excel's saved values on ${check.mismatched.map((x) => x.cell).join(", ")}` : `${check.engine} matched Excel's saved values on ${check.matched === 1 ? "its output" : `all ${check.matched} outputs`}`} (${check.at.slice(0, 10)})`);
    for (const n of m.notes ?? []) lines.push(`  note: ${n}`);
  }
  for (const e of model.entities ?? []) {
    lines.push("");
    lines.push(`${e.name}  (${e.source.kind === "table" ? `table ${e.source.table}` : `list`} on ${e.source.sheet}${e.approximateRows !== undefined ? `, ${e.approximateRows} rows` : ""})`);
    if (e.description) lines.push(`  ${e.description}`);
    lines.push(`  key: ${e.key ?? "none"}`);
    lines.push(`  fields: ${e.fields.map((f) => `${f.name}${f.personal ? " [personal]" : ""}${f.calculated ? " [calculated]" : ""}`).join(", ")}`);
    if (e.hidden.length) lines.push(`  never shown: ${e.hidden.map((h) => `${h.header} (${h.why})`).join(", ")}`);
    if (e.filters.length) lines.push(`  agents filter by: ${e.filters.join(", ")}`);
  }
  for (const n of model.notes ?? []) lines.push(`Note: ${n}`);
  return lines.join("\n");
}

/** The model as a Deliverd Context proposal, so the organisation records who said it is right. */
export function workbookContextProposal(model, application, where) {
  const body = [`What the ${where} workbook does, as learned by the Deliverd gateway runtime and confirmed by ${model.confirmation?.by ?? "nobody yet"}. Agents run its models with the workbook's own formulas.`, "", describeWorkbookModel(model)].join("\n");
  return {
    kind: "fact",
    title: `${application}: workbook model for agents`.slice(0, 200),
    body: body.length > 8000 ? `${body.slice(0, 7900)}\n[cut: the full model is in the runtime's tools file]` : body,
    tags: ["gateway-runtime", "workbook-model", "excel", application.slice(0, 40)],
    externalId: `gwrt-workbook:${application}:${workbookModelFingerprint(model).slice(0, 16)}`,
  };
}

/** The tools file's `workbook` section. Every problem at once. */
export function workbookProblems(wb) {
  const problems = [];
  if (!wb || typeof wb !== "object") return ["`workbook` says where the workbook is."];
  if (!ENGINES.includes(wb.engine)) problems.push(`\`workbook.engine\` is one of ${ENGINES.join(", ")}.`);
  if (wb.source === "file") {
    if (typeof wb.path !== "string" || !/\.(xlsx|xlsm)$/i.test(wb.path)) problems.push("`workbook.path` is the workbook's file, ending .xlsx or .xlsm.");
    if (wb.engine === "graph") problems.push("A workbook on disk is calculated with excel or libreoffice; graph is for SharePoint and OneDrive.");
  } else if (wb.source === "graph") {
    if (!/^[A-Za-z0-9!_-]{4,200}$/.test(wb.drive ?? "") || !/^[A-Za-z0-9!_-]{4,200}$/.test(wb.item ?? "")) problems.push("`workbook.drive` and `workbook.item` are the SharePoint or OneDrive drive and item ids.");
    if (wb.engine !== "graph") problems.push("A SharePoint or OneDrive workbook is calculated with graph (Excel for the web).");
  } else problems.push("`workbook.source` is file or graph.");
  return problems;
}

export { colLetters, rangeText };

/** Rows of an entity from a grid an engine worked out (for a workbook saved without its calculated values). */
export function rowsFromGrid(spec, region, grid, date1904 = false) {
  const pos = new Map(region.headers.map((h, k) => [lower(h), k]));
  const rows = [];
  for (const line of grid) {
    const rec = {};
    let any = false;
    for (const f of spec.fields) {
      const k = pos.get(lower(f.header));
      const v = shown(k === undefined ? null : line[k] ?? null, f.kind, date1904);
      if (v !== null) any = true;
      rec[f.name] = v;
    }
    if (any) rows.push(rec);
  }
  return rows;
}

/** A row an engine returns by header, in the entity's shape. */
export function rowByFields(spec, byHeader, date1904 = false) {
  const lowered = new Map(Object.entries(byHeader ?? {}).map(([h, v]) => [lower(h), v]));
  return Object.fromEntries(spec.fields.map((f) => [f.name, shown(lowered.get(lower(f.header)) ?? null, f.kind, date1904)]));
}
