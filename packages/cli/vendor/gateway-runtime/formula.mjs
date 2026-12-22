// Reading Excel formulas: which cells, ranges, names and tables a formula
// refers to, and moving a shared formula to the cell it is used in.
//
// Not an evaluator. The runtime never works out what a formula comes to: the
// workbook's own engine does (engine.mjs). This only says what feeds what, so
// the model of a workbook (workbook.mjs) knows its inputs and its outputs.
//
// Pure: no files, no network.

export const MAX_COLS = 16384;
export const MAX_ROWS = 1048576;

/** "A" is 1, "AA" is 27. */
export function colNumber(letters) {
  let n = 0;
  for (const ch of String(letters).toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

/** 1 is "A", 27 is "AA". */
export function colLetters(n) {
  let s = "";
  for (let x = n; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s;
  return s;
}

export const addr = (r, c) => `${colLetters(c)}${r}`;

const CELL = /^(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})$/;

/** "$B$2" is {r: 2, c: 2}, or null when it is not a cell on the grid. */
export function parseCell(text) {
  const m = CELL.exec(String(text).trim());
  if (!m) return null;
  const c = colNumber(m[2]);
  const r = Number(m[4]);
  if (c < 1 || c > MAX_COLS || r < 1 || r > MAX_ROWS) return null;
  return { r, c, absC: m[1] === "$", absR: m[3] === "$" };
}

/** "A1:C3", "A:A", "2:2" or "B4" as a rectangle {r1, c1, r2, c2}, or null. */
export function parseRange(text) {
  const t = String(text).replace(/\$/g, "").trim();
  const [a, b = a] = t.split(":");
  const one = parseCell(a);
  const two = parseCell(b);
  if (one && two) return { r1: Math.min(one.r, two.r), c1: Math.min(one.c, two.c), r2: Math.max(one.r, two.r), c2: Math.max(one.c, two.c) };
  if (/^[A-Za-z]{1,3}$/.test(a) && /^[A-Za-z]{1,3}$/.test(b)) {
    const c1 = colNumber(a);
    const c2 = colNumber(b);
    if (c1 > MAX_COLS || c2 > MAX_COLS) return null;
    return { r1: 1, c1: Math.min(c1, c2), r2: MAX_ROWS, c2: Math.max(c1, c2) };
  }
  if (/^\d{1,7}$/.test(a) && /^\d{1,7}$/.test(b)) return { r1: Math.min(+a, +b), c1: 1, r2: Math.max(+a, +b), c2: MAX_COLS };
  return null;
}

export const rangeText = (g) => (g.r1 === g.r2 && g.c1 === g.c2 ? addr(g.r1, g.c1) : `${addr(g.r1, g.c1)}:${addr(g.r2, g.c2)}`);

/** A sheet name as a formula writes it: quoted when it needs to be. */
export const sheetRef = (name) => (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(name) && !parseCell(name) ? name : `'${String(name).replace(/'/g, "''")}'`);

// ── Tokens ─────────────────────────────────────────────────────────────────

const IDENT_START = /[A-Za-z_\\À-￿]/;
const IDENT_PART = /[A-Za-z0-9_.\\?À-￿]/;

/**
 * Splits a formula into pieces that put back together give the same text.
 * Each piece is {type, text}: string, sheet (a sheet prefix, with `name`),
 * ref (a cell, a range, whole columns or whole rows), func, name, struct (a
 * structured reference, with `table` and `spec`), error, or other.
 */
export function tokenize(formula) {
  const s = String(formula ?? "");
  const out = [];
  let i = 0;
  const push = (type, text, extra = {}) => out.push({ type, text, ...extra });
  while (i < s.length) {
    const ch = s[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < s.length) {
        if (s[j] === '"' && s[j + 1] === '"') j += 2;
        else if (s[j] === '"') break;
        else j++;
      }
      push("string", s.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    if (ch === "'") {
      // A quoted sheet name, then `!`.
      let j = i + 1;
      while (j < s.length) {
        if (s[j] === "'" && s[j + 1] === "'") j += 2;
        else if (s[j] === "'") break;
        else j++;
      }
      const quoted = s.slice(i + 1, j).replace(/''/g, "'");
      if (s[j + 1] === "!") {
        const external = /^\[[^\]]*\]/.test(quoted);
        push("sheet", s.slice(i, j + 2), { name: quoted.replace(/^\[[^\]]*\]/, ""), external });
        i = j + 2;
      } else {
        push("other", s.slice(i, j + 1));
        i = j + 1;
      }
      continue;
    }
    if (ch === "#") {
      const m = /^#(?:NULL!|DIV\/0!|VALUE!|REF!|NAME\?|NUM!|N\/A|GETTING_DATA|SPILL!|CALC!|FIELD!|BLOCKED!|CONNECT!|BUSY!|UNKNOWN!)/i.exec(s.slice(i));
      if (m) {
        push("error", m[0]);
        i += m[0].length;
        continue;
      }
    }
    if (ch === "[") {
      // An external workbook ([1]Sheet1!A1) or a structured reference with no table ([@Amount]).
      const end = closeBracket(s, i);
      const inner = s.slice(i, end + 1);
      if (/^\[\d+\]/.test(inner) && /^[A-Za-z_'À-￿]/.test(s[end + 1] ?? "")) {
        // External: the sheet prefix follows.
        const rest = /^([^!]+)!/.exec(s.slice(end + 1));
        if (rest) {
          push("sheet", inner + rest[0], { name: rest[1], external: true });
          i = end + 1 + rest[0].length;
          continue;
        }
      }
      push("struct", inner, { table: null, spec: inner });
      i = end + 1;
      continue;
    }
    if (/[0-9$A-Za-z_\\À-￿]/.test(ch)) {
      // A reference, a name, a function, a number or TRUE/FALSE.
      const m = /^(\$?[A-Za-z]{1,3}\$?\d{1,7}(?::\$?[A-Za-z]{1,3}\$?\d{1,7})?|\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}|\$?\d{1,7}:\$?\d{1,7})(?![A-Za-z0-9_.(!\\[])/.exec(s.slice(i));
      const prev = out.length ? out[out.length - 1] : null;
      const afterOperand = prev && (prev.type === "ref" || prev.type === "name" || prev.type === "struct");
      if (m && !(prev && prev.type === "other" && /[0-9.]$/.test(prev.text)) && !afterOperand && (parseRange(m[1]) !== null)) {
        // Numbers like 1:2 only count as rows when nothing numeric is right before.
        push("ref", m[1]);
        i += m[1].length;
        continue;
      }
      if (/[0-9.]/.test(ch)) {
        const num = /^[0-9]*\.?[0-9]+(?:[eE][+-]?[0-9]+)?%?/.exec(s.slice(i));
        if (num) {
          push("other", num[0]);
          i += num[0].length;
          continue;
        }
      }
      if (IDENT_START.test(ch)) {
        let j = i + 1;
        while (j < s.length && IDENT_PART.test(s[j])) j++;
        const word = s.slice(i, j);
        if (s[j] === "!") {
          push("sheet", s.slice(i, j + 1), { name: word, external: false });
          i = j + 1;
          continue;
        }
        if (s[j] === "(") {
          push("func", word);
          i = j;
          continue;
        }
        if (s[j] === "[") {
          const end = closeBracket(s, j);
          push("struct", s.slice(i, end + 1), { table: word, spec: s.slice(j, end + 1) });
          i = end + 1;
          continue;
        }
        if (/^(TRUE|FALSE)$/i.test(word)) push("other", word);
        else push("name", word);
        i = j;
        continue;
      }
    }
    push("other", ch);
    i++;
  }
  return out;
}

function closeBracket(s, start) {
  let depth = 0;
  for (let j = start; j < s.length; j++) {
    if (s[j] === "'" && j + 1 < s.length) {
      // An escape inside a structured reference: '[ or '].
      j++;
      continue;
    }
    if (s[j] === "[") depth++;
    else if (s[j] === "]") {
      depth--;
      if (depth === 0) return j;
    }
  }
  return s.length - 1;
}

/** Functions that work out their references while they run, so no reading of the text can say what they use. */
export const DYNAMIC = new Set(["INDIRECT", "OFFSET", "INDEX", "CHOOSE", "XLOOKUP"].filter((f) => f === "INDIRECT" || f === "OFFSET"));
/** Functions whose answer changes on its own. */
export const VOLATILE = new Set(["NOW", "TODAY", "RAND", "RANDBETWEEN", "RANDARRAY", "INDIRECT", "OFFSET", "CELL", "INFO"]);

/**
 * What a formula refers to. `refs` are rectangles, with the sheet they are on
 * (null for the formula's own sheet); `names` are defined names; `structs`
 * are structured references to tables; `external` is set when it reads
 * another workbook; `dynamic` when it builds a reference while it runs.
 */
export function references(formula) {
  const tokens = tokenize(formula);
  const refs = [];
  const names = [];
  const structs = [];
  const functions = new Set();
  let external = false;
  let pendingSheet = null;
  for (const t of tokens) {
    if (t.type === "sheet") {
      pendingSheet = t;
      if (t.external) external = true;
      continue;
    }
    if (t.type === "ref") {
      const g = parseRange(t.text);
      if (g && !(pendingSheet && pendingSheet.external)) refs.push({ sheet: pendingSheet ? pendingSheet.name : null, ...g });
    } else if (t.type === "name") {
      if (!(pendingSheet && pendingSheet.external)) names.push({ sheet: pendingSheet ? pendingSheet.name : null, name: t.text });
    } else if (t.type === "struct") structs.push({ table: t.table, spec: t.spec });
    else if (t.type === "func") functions.add(t.text.toUpperCase().replace(/^_XLFN\.|^_XLWS\./, ""));
    pendingSheet = null;
  }
  const dynamic = [...functions].some((f) => f === "INDIRECT" || f === "OFFSET");
  const volatile = [...functions].some((f) => VOLATILE.has(f));
  return { refs, names, structs, functions: [...functions], external, dynamic, volatile };
}

/**
 * A shared formula, written once for its first cell, as it reads in another
 * cell: references without $ move by the same number of rows and columns.
 */
export function shiftFormula(formula, dr, dc) {
  if (!dr && !dc) return formula;
  return tokenize(formula)
    .map((t) => (t.type === "ref" ? shiftRef(t.text, dr, dc) : t.text))
    .join("");
}

function shiftRef(text, dr, dc) {
  return text
    .split(":")
    .map((part) => {
      const cell = /^(\$?)([A-Za-z]{1,3})(\$?)(\d{1,7})$/.exec(part);
      if (cell) {
        const c = cell[1] ? colNumber(cell[2]) : colNumber(cell[2]) + dc;
        const r = cell[3] ? Number(cell[4]) : Number(cell[4]) + dr;
        if (c < 1 || r < 1 || c > MAX_COLS || r > MAX_ROWS) return "#REF!";
        return `${cell[1]}${colLetters(c)}${cell[3]}${r}`;
      }
      const col = /^(\$?)([A-Za-z]{1,3})$/.exec(part);
      if (col) return col[1] ? part : `${colLetters(colNumber(col[2]) + dc)}`;
      const row = /^(\$?)(\d{1,7})$/.exec(part);
      if (row) return row[1] ? part : `${Number(row[2]) + dr}`;
      return part;
    })
    .join(":");
}

/**
 * The columns a structured reference names, for a table with these headers.
 * `[@Amount]`, `Sales[Amount]`, `Sales[[#This Row],[Amount]]`,
 * `Sales[[Q1]:[Q4]]`, `Sales[#All]` and `Sales` alone. `thisRow` says it
 * reads only the formula's own row.
 */
export function structColumns(spec, headers) {
  const inner = String(spec ?? "").replace(/^\[/, "").replace(/\]$/, "");
  const parts = [...inner.matchAll(/\[([^\]]*(?:'\][^\]]*)*)\]/g)].map((m) => m[1].replace(/'(.)/g, "$1"));
  const items = parts.length ? parts : inner ? [inner.replace(/'(.)/g, "$1")] : [];
  let thisRow = false;
  let headersOnly = false;
  const cols = [];
  const lower = headers.map((h) => String(h).toLowerCase());
  const colon = /\]\s*:\s*\[/.test(inner);
  for (const raw of items) {
    let item = raw.trim();
    if (item.startsWith("@")) {
      thisRow = true;
      item = item.slice(1).trim();
      if (!item) continue;
    }
    if (/^#this row$/i.test(item)) {
      thisRow = true;
      continue;
    }
    if (/^#headers$/i.test(item)) {
      headersOnly = true;
      continue;
    }
    if (/^#(all|data|totals)$/i.test(item)) continue;
    const at = lower.indexOf(item.toLowerCase());
    if (at >= 0) cols.push(at);
  }
  let indexes = cols;
  if (colon && cols.length === 2) indexes = Array.from({ length: Math.abs(cols[1] - cols[0]) + 1 }, (_, k) => Math.min(cols[0], cols[1]) + k);
  if (!indexes.length && !headersOnly) indexes = headers.map((_, k) => k);
  return { columns: indexes, thisRow, headersOnly };
}
