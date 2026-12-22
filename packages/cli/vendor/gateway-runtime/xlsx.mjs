// Reading an Excel workbook (.xlsx, .xlsm) as it was last saved: sheets,
// cells with their formulas and the values Excel worked out, defined names,
// tables, data validation, number formats, and what the file holds that
// needs care (macros, links to other workbooks, pivot tables).
//
// Reads only. Nothing here runs a formula or a macro, and nothing is written.
//
// No dependencies: the zip is read with node:zlib.

import { inflateRawSync } from "node:zlib";
import { colLetters as colKey, parseCell, parseRange, shiftFormula } from "./formula.mjs";

export const MAX_FILE_BYTES = 200 * 1024 * 1024;
const MAX_ENTRY_BYTES = 400 * 1024 * 1024;
const MAX_TOTAL_BYTES = 1024 * 1024 * 1024;

// ── Zip ────────────────────────────────────────────────────────────────────

/** The entries of a zip, read when asked for. Throws on anything that is not a zip Office would write. */
export function openZip(buf) {
  const min = Math.max(0, buf.length - 65_557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("this is not an Excel workbook (.xlsx or .xlsm): it is not a zip");
  const count = buf.readUInt16LE(eocd + 10);
  let at = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  let declared = 0;
  for (let n = 0; n < count; n++) {
    if (at + 46 > buf.length || buf.readUInt32LE(at) !== 0x02014b50) throw new Error("the workbook's zip directory is damaged");
    const method = buf.readUInt16LE(at + 10);
    const csize = buf.readUInt32LE(at + 20);
    const usize = buf.readUInt32LE(at + 24);
    const nameLen = buf.readUInt16LE(at + 28);
    const extraLen = buf.readUInt16LE(at + 30);
    const commentLen = buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString("utf8", at + 46, at + 46 + nameLen);
    declared += usize;
    entries.set(name, { method, csize, usize, local });
    at += 46 + nameLen + extraLen + commentLen;
  }
  if (declared > MAX_TOTAL_BYTES) throw new Error("the workbook unpacks to more than 1 GB, which the runtime does not read");
  const cache = new Map();
  const raw = (name) => {
    const e = entries.get(name);
    if (!e) return null;
    if (e.local + 30 > buf.length || buf.readUInt32LE(e.local) !== 0x04034b50) throw new Error(`the workbook's ${name} is damaged`);
    const start = e.local + 30 + buf.readUInt16LE(e.local + 26) + buf.readUInt16LE(e.local + 28);
    const data = buf.subarray(start, start + e.csize);
    if (e.method === 0) return data;
    if (e.method === 8) return inflateRawSync(data, { maxOutputLength: MAX_ENTRY_BYTES });
    throw new Error(`the workbook's ${name} is compressed in a way Office does not use`);
  };
  return {
    names: () => [...entries.keys()],
    has: (name) => entries.has(name),
    bytes: raw,
    text(name) {
      if (!cache.has(name)) {
        const b = raw(name);
        cache.set(name, b === null ? null : b.toString("utf8"));
      }
      return cache.get(name);
    },
  };
}

// ── XML ────────────────────────────────────────────────────────────────────

export function unescapeXml(s) {
  return String(s)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Excel's own escape for characters XML cannot carry: _x000D_. */
const unescapeOoxml = (s) => s.replace(/_x([0-9A-Fa-f]{4})_/g, (_, h) => String.fromCharCode(parseInt(h, 16)));

export function attrs(text) {
  const out = {};
  for (const m of String(text ?? "").matchAll(/([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    const key = m[1].includes(":") && !m[1].startsWith("xmlns") ? m[1].split(":").pop() : m[1];
    out[key] = unescapeXml(m[2] ?? m[3]);
  }
  return out;
}

/** Every element called `tag` (any prefix): {attrs, inner}. Not for elements that nest inside themselves. */
export function elements(xml, tag) {
  const re = new RegExp(`<(?:[A-Za-z0-9_]+:)?${tag}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</(?:[A-Za-z0-9_]+:)?${tag}>)`, "g");
  return [...String(xml ?? "").matchAll(re)].map((m) => ({ attrs: attrs(m[1]), inner: m[2] ?? "" }));
}

const textOf = (inner) => unescapeOoxml(unescapeXml([...String(inner).replace(/<(?:[A-Za-z0-9_]+:)?rPh\b[\s\S]*?<\/(?:[A-Za-z0-9_]+:)?rPh>/g, "").matchAll(/<(?:[A-Za-z0-9_]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?t>/g)].map((m) => m[1]).join("")));

// ── Parts and relationships ────────────────────────────────────────────────

function resolveTarget(from, target) {
  if (target.startsWith("/")) return target.slice(1);
  const base = from.split("/").slice(0, -1);
  for (const part of target.split("/")) {
    if (part === "..") base.pop();
    else if (part !== ".") base.push(part);
  }
  return base.join("/");
}

function relsOf(zip, part) {
  const dir = part.split("/").slice(0, -1).join("/");
  const file = `${dir ? `${dir}/` : ""}_rels/${part.split("/").pop()}.rels`;
  const out = new Map();
  for (const r of elements(zip.text(file), "Relationship")) {
    if (r.attrs.TargetMode === "External") {
      out.set(r.attrs.Id, { type: r.attrs.Type ?? "", target: r.attrs.Target, external: true });
      continue;
    }
    out.set(r.attrs.Id, { type: r.attrs.Type ?? "", target: resolveTarget(part, r.attrs.Target ?? "") });
  }
  return out;
}

// ── Number formats ─────────────────────────────────────────────────────────

const BUILTIN_DATE = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
const BUILTIN_PERCENT = new Set([9, 10]);

/** What a number format shows a number as: "date", "percent" or "number". */
export function formatKind(id, code) {
  if (BUILTIN_DATE.has(id)) return "date";
  if (BUILTIN_PERCENT.has(id)) return "percent";
  if (!code) return "number";
  if (/^general$/i.test(code.trim())) return "number";
  const bare = code.replace(/"[^"]*"|\\.|\[[^\]]*\]|_.|\*./g, "");
  if (/%/.test(bare)) return "percent";
  if (/[dyhs]/i.test(bare) || (/m/i.test(bare) && !/[0#?]/.test(bare))) return "date";
  return "number";
}

function readStyles(zip, part) {
  const xml = part ? zip.text(part) : null;
  if (!xml) return [];
  const custom = new Map(elements(xml, "numFmt").map((n) => [Number(n.attrs.numFmtId), n.attrs.formatCode ?? ""]));
  const cellXfs = /<(?:[A-Za-z0-9_]+:)?cellXfs\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?cellXfs>/.exec(xml);
  if (!cellXfs) return [];
  return elements(cellXfs[1], "xf").map((x) => {
    const id = Number(x.attrs.numFmtId ?? 0);
    return formatKind(id, custom.get(id));
  });
}

/** An Excel date number as an ISO date (or date-time). 1900 date system; the 1904 system when the workbook says so. */
export function serialToIso(serial, date1904 = false) {
  if (typeof serial !== "number" || !Number.isFinite(serial)) return null;
  const days = date1904 ? serial + 1462 : serial;
  // Excel counts 29 February 1900, which did not happen.
  const ms = Math.round((days - 25569 - (days < 61 && !date1904 ? -1 : 0)) * 86_400_000);
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  const iso = d.toISOString();
  return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso.replace(/\.000Z$/, "Z");
}

/** An ISO date (or date-time) as an Excel date number. */
export function isoToSerial(text, date1904 = false) {
  const t = Date.parse(/T/.test(text) ? text : `${text}T00:00:00Z`);
  if (Number.isNaN(t)) return null;
  const days = t / 86_400_000 + 25569;
  const serial = days < 61 && !date1904 ? days - 1 : days;
  return date1904 ? serial - 1462 : serial;
}

// ── The workbook ───────────────────────────────────────────────────────────

/**
 * Reads a workbook into plain data. Cells are keyed by their address (A1)
 * per sheet: {value, type, formula?, format?, array?}. `type` is number,
 * string, boolean, error or empty (a cell with a style or formula but no
 * saved value). Shared formulas are written out for every cell they cover.
 */
export function readWorkbook(buf) {
  if (buf.length > MAX_FILE_BYTES) throw new Error("the workbook is larger than 200 MB, which the runtime does not read");
  const zip = openZip(buf);
  const ct = zip.text("[Content_Types].xml") ?? "";
  const rootRels = relsOf(zip, "");
  const wbPart = [...rootRels.values()].find((r) => r.type.endsWith("/officeDocument"))?.target ?? "xl/workbook.xml";
  const wbXml = zip.text(wbPart);
  if (!wbXml) throw new Error("this is not an Excel workbook: it has no workbook part");
  if (/\.ms-excel\.sheet\.binary|xl\/workbook\.bin/.test(ct) || wbPart.endsWith(".bin")) throw new Error("this is a binary workbook (.xlsb); save it as .xlsx first");
  const wbRels = relsOf(zip, wbPart);
  const relOfType = (suffix) => [...wbRels.values()].filter((r) => r.type.endsWith(suffix));
  const sharedPart = relOfType("/sharedStrings")[0]?.target;
  const shared = sharedPart ? elements(zip.text(sharedPart), "si").map((si) => textOf(si.inner)) : [];
  const formats = readStyles(zip, relOfType("/styles")[0]?.target);
  const props = attrs(/<(?:[A-Za-z0-9_]+:)?workbookPr\b([^>]*)\/?>/.exec(wbXml)?.[1] ?? "");
  const date1904 = props.date1904 === "1" || props.date1904 === "true";

  const sheets = [];
  for (const s of elements(wbXml, "sheet")) {
    const rel = wbRels.get(s.attrs.id);
    if (!rel) continue;
    const kind = rel.type.endsWith("/worksheet") ? "worksheet" : rel.type.endsWith("/chartsheet") ? "chartsheet" : "other";
    sheets.push({ name: s.attrs.name, state: s.attrs.state ?? "visible", kind, part: rel.target });
  }

  const names = [];
  const dn = /<(?:[A-Za-z0-9_]+:)?definedNames\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?definedNames>/.exec(wbXml);
  for (const d of elements(dn?.[1] ?? "", "definedName")) {
    const local = d.attrs.localSheetId !== undefined ? sheets[Number(d.attrs.localSheetId)]?.name ?? null : null;
    names.push({ name: d.attrs.name, sheet: local, refersTo: unescapeXml(d.inner), hidden: d.attrs.hidden === "1" || d.attrs.hidden === "true" });
  }

  const tables = [];
  const pivots = [];
  for (const sheet of sheets) {
    sheet.cells = new Map();
    sheet.validations = [];
    sheet.bounds = null;
    if (sheet.kind !== "worksheet") continue;
    const xml = zip.text(sheet.part);
    if (!xml) continue;
    readCells(sheet, xml, shared, formats);
    for (const v of elements(/<(?:[A-Za-z0-9_]+:)?dataValidations\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?dataValidations>/.exec(xml)?.[1] ?? "", "dataValidation")) {
      const f1 = /<(?:[A-Za-z0-9_]+:)?formula1>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?formula1>/.exec(v.inner)?.[1];
      const f2 = /<(?:[A-Za-z0-9_]+:)?formula2>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?formula2>/.exec(v.inner)?.[1];
      const sqref = v.attrs.sqref ?? (/<(?:[A-Za-z0-9_]+:)?sqref>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?sqref>/.exec(v.inner)?.[1] ?? "");
      sheet.validations.push({
        type: v.attrs.type ?? "any",
        operator: v.attrs.operator ?? "between",
        allowBlank: v.attrs.allowBlank === "1",
        ranges: sqref.split(/\s+/).map(parseRange).filter(Boolean),
        formula1: f1 === undefined ? null : unescapeXml(f1),
        formula2: f2 === undefined ? null : unescapeXml(f2),
      });
    }
    const rels = relsOf(zip, sheet.part);
    for (const rel of rels.values()) {
      if (rel.type.endsWith("/table")) {
        const t = attrs(/<(?:[A-Za-z0-9_]+:)?table\b([^>]*)>/.exec(zip.text(rel.target) ?? "")?.[1] ?? "");
        const txml = zip.text(rel.target) ?? "";
        const columns = elements(txml, "tableColumn").map((c) => {
          const calc = /<(?:[A-Za-z0-9_]+:)?calculatedColumnFormula\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?calculatedColumnFormula>/.exec(c.inner)?.[1];
          return { name: unescapeOoxml(c.attrs.name ?? ""), calculated: calc === undefined ? null : unescapeXml(calc) };
        });
        const ref = parseRange(t.ref ?? "");
        if (ref) tables.push({ name: t.displayName ?? t.name, sheet: sheet.name, ref, headerRows: t.headerRowCount === undefined ? 1 : Number(t.headerRowCount), totalsRows: Number(t.totalsRowCount ?? 0), columns });
      }
      if (rel.type.endsWith("/pivotTable")) {
        const p = attrs(/<(?:[A-Za-z0-9_]+:)?pivotTableDefinition\b([^>]*)>/.exec(zip.text(rel.target) ?? "")?.[1] ?? "");
        const loc = attrs(/<(?:[A-Za-z0-9_]+:)?location\b([^>]*)\/?>/.exec(zip.text(rel.target) ?? "")?.[1] ?? "");
        pivots.push({ name: p.name ?? "PivotTable", sheet: sheet.name, ref: loc.ref ?? null });
      }
    }
  }

  const externalLinks = relOfType("/externalLink").length;
  const macros = zip.names().some((n) => /vbaProject\.bin$/i.test(n)) || /macroEnabled/i.test(ct);
  const dataConnections = relOfType("/connections").length > 0;
  const calcPr = attrs(/<(?:[A-Za-z0-9_]+:)?calcPr\b([^>]*)\/?>/.exec(wbXml)?.[1] ?? "");
  return {
    sheets,
    names,
    tables,
    pivots,
    date1904,
    flags: { macros, externalLinks, dataConnections, manualCalc: calcPr.calcMode === "manual", fullCalcOnLoad: calcPr.fullCalcOnLoad === "1" },
  };
}

function readCells(sheet, xml, shared, formats) {
  const sharedFormulas = new Map();
  const pending = [];
  let minR = Infinity, minC = Infinity, maxR = 0, maxC = 0;
  const data = /<(?:[A-Za-z0-9_]+:)?sheetData\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?sheetData>/.exec(xml)?.[1] ?? "";
  for (const row of data.matchAll(/<(?:[A-Za-z0-9_]+:)?row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?row>)/g)) {
    const rowNo = Number(attrs(row[1]).r) || maxR + 1;
    let col = 0;
    for (const c of (row[2] ?? "").matchAll(/<(?:[A-Za-z0-9_]+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?c>)/g)) {
      const a = attrs(c[1]);
      const at = a.r ? parseCell(a.r) : { r: rowNo, c: col + 1 };
      if (!at) continue;
      col = at.c;
      const inner = c[2] ?? "";
      const fm = /<(?:[A-Za-z0-9_]+:)?f\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?f>)/.exec(inner);
      const vm = /<(?:[A-Za-z0-9_]+:)?v>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?v>/.exec(inner);
      const kind = formats[Number(a.s ?? 0)] ?? "number";
      const cell = { value: null, type: "empty" };
      const raw = vm ? unescapeXml(vm[1]) : null;
      switch (a.t) {
        case "s":
          if (raw !== null) Object.assign(cell, { value: shared[Number(raw)] ?? "", type: "string" });
          break;
        case "inlineStr":
          Object.assign(cell, { value: textOf(/<(?:[A-Za-z0-9_]+:)?is>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?is>/.exec(inner)?.[1] ?? ""), type: "string" });
          break;
        case "str":
          if (raw !== null) Object.assign(cell, { value: unescapeOoxml(raw), type: "string" });
          break;
        case "b":
          if (raw !== null) Object.assign(cell, { value: raw === "1" || raw === "true", type: "boolean" });
          break;
        case "e":
          if (raw !== null) Object.assign(cell, { value: raw, type: "error" });
          break;
        case "d":
          if (raw !== null) Object.assign(cell, { value: raw, type: "string", format: "date" });
          break;
        default:
          if (raw !== null && raw !== "") Object.assign(cell, { value: Number(raw), type: "number" });
      }
      if (kind !== "number" && cell.type === "number") cell.format = kind;
      else if (kind !== "number" && cell.type === "empty") cell.format = kind;
      if (fm) {
        const fa = attrs(fm[1]);
        const text = unescapeXml(fm[2] ?? "");
        if (fa.t === "shared" && fa.si !== undefined) {
          if (text) sharedFormulas.set(fa.si, { formula: text, r: at.r, c: at.c });
          else pending.push({ cell, si: fa.si, r: at.r, c: at.c });
          if (text) cell.formula = text;
        } else if (text) {
          cell.formula = text;
          if (fa.t === "array" && fa.ref) cell.array = fa.ref;
        }
      }
      if (cell.type === "empty" && !cell.formula && !cell.format) continue;
      sheet.cells.set(`${colKey(at.c)}${at.r}`, cell);
      if (cell.type !== "empty" || cell.formula) {
        minR = Math.min(minR, at.r);
        minC = Math.min(minC, at.c);
        maxR = Math.max(maxR, at.r);
        maxC = Math.max(maxC, at.c);
      }
    }
  }
  for (const p of pending) {
    const base = sharedFormulas.get(p.si);
    if (base) p.cell.formula = shiftFormula(base.formula, p.r - base.r, p.c - base.c);
  }
  sheet.bounds = maxR ? { r1: minR, c1: minC, r2: maxR, c2: maxC } : null;
}


/** A cell's value as an agent sees it: dates as ISO text, errors as their text. */
export function plainValue(cell, date1904 = false) {
  if (!cell || cell.type === "empty") return null;
  if (cell.type === "number" && cell.format === "date") return serialToIso(cell.value, date1904) ?? cell.value;
  return cell.value;
}
