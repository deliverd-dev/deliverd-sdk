// Where a workbook's numbers come from. Never from a guess: every value an
// agent gets is worked out by a spreadsheet engine running the workbook's own
// formulas.
//
// - excel: Microsoft Excel on this Windows machine, driven over COM by a
//   PowerShell helper. Macros are switched off before any file opens
//   (AutomationSecurity), events off, links to other workbooks not updated.
//   A run works on a copy, so the workbook itself never changes.
// - libreoffice: LibreOffice Calc, headless, driven by a Python helper over
//   UNO. Macros never run. Runs on a copy. Reads and runs only: changes are
//   saved with Excel or Excel for the web, so the workbook keeps everything.
// - graph: Excel for the web, through Microsoft Graph, for a workbook in
//   SharePoint or OneDrive. A run uses a session that is never saved
//   (persistChanges: false). Calls run with the signed-in person's own
//   permissions (on-behalf-of), or the runtime's own app when you say so.
//
// Each helper is one long-lived process taking one request at a time.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { colLetters, colNumber } from "./formula.mjs";
import { analyse, shown } from "./workbook.mjs";
import { readWorkbook } from "./xlsx.mjs";

export const REQUEST_TIMEOUT_MS = 120_000;
const START_TIMEOUT_MS = 90_000;

// ── Helpers that speak JSON lines ──────────────────────────────────────────

/**
 * A long-lived helper process that reads one JSON request per line and
 * answers with one JSON line. Requests queue; a helper that stops answering
 * is killed and started again for the next request.
 */
export function lineWorker({ command, args, env, name, log = () => {}, spawnImpl = spawn }) {
  let proc = null;
  let ready = null;
  let buffer = "";
  const waiting = new Map();
  let chain = Promise.resolve();
  let stderr = "";

  const start = () => {
    proc = spawnImpl(command, args, { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    stderr = "";
    let resolveReady;
    let rejectReady;
    ready = new Promise((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });
    const timer = setTimeout(() => rejectReady(new Error(`${name} did not start in time${stderr ? `: ${stderr.trim().slice(-300)}` : ""}`)), START_TIMEOUT_MS);
    timer.unref?.();
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line.replace(/^\uFEFF/, ""));
        } catch {
          continue;
        }
        if (msg.ready) {
          clearTimeout(timer);
          resolveReady();
          continue;
        }
        const w = waiting.get(msg.id);
        if (w) {
          waiting.delete(msg.id);
          w(msg);
        }
      }
    });
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (d) => {
      stderr = (stderr + d).slice(-4000);
    });
    const dead = (why) => {
      clearTimeout(timer);
      rejectReady(new Error(`${name} could not start: ${why}${stderr ? ` (${stderr.trim().slice(-300)})` : ""}`));
      for (const [key, w] of waiting) {
        waiting.delete(key);
        w({ ok: false, error: `${name} stopped (${why})` });
      }
      proc = null;
    };
    proc.on("error", (e) => dead(e.code === "ENOENT" ? `${command} is not installed or not on the PATH` : e.message));
    proc.on("exit", (code) => dead(`exit ${code}`));
  };

  const once = async (request) => {
    if (!proc) start();
    await ready;
    const reqId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiting.delete(reqId);
        log(`${name} took too long; starting it again`);
        try {
          proc?.kill();
        } catch {}
        proc = null;
        resolve({ ok: false, error: `${name} took longer than ${REQUEST_TIMEOUT_MS / 1000} seconds` });
      }, REQUEST_TIMEOUT_MS);
      timer.unref?.();
      waiting.set(reqId, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      proc.stdin.write(`${JSON.stringify({ ...request, id: reqId })}\n`);
    });
  };

  return {
    request(req) {
      const next = chain.then(() => once(req));
      chain = next.catch(() => {});
      return next.then((msg) => {
        if (!msg.ok) throw Object.assign(new Error(msg.error || `${name} failed`), { code: /^no row has|more than one row has/.test(msg.error ?? "") ? "no_change" : msg.code });
        return msg;
      });
    },
    close() {
      try {
        proc?.stdin.end();
        proc?.kill();
      } catch {}
      proc = null;
    },
  };
}

/** Writes a helper script to a private temporary folder, once per process. */
async function helperFile(name, text) {
  const dir = await mkdtemp(join(tmpdir(), "deliverd-wb-"));
  const path = join(dir, name);
  await writeFile(path, text, { mode: 0o600 });
  return path;
}

/** A helper's answer for a range is rows of values; a lone value or a single row is put back into that shape. */
export function asRows(v) {
  if (!Array.isArray(v)) return [[v]];
  if (!v.length) return [];
  return Array.isArray(v[0]) ? v : [v];
}

// ── LibreOffice ────────────────────────────────────────────────────────────

export const LIBREOFFICE_HELPER = String.raw`# The Deliverd gateway runtime's LibreOffice helper. Reads JSON lines on
# stdin, answers JSON lines on stdout. Opens copies only; never runs macros.
import json, os, subprocess, sys, tempfile, time, shutil
import uno
from com.sun.star.beans import PropertyValue
from com.sun.star.table.CellContentType import EMPTY, VALUE, TEXT

def prop(name, value):
    p = PropertyValue()
    p.Name = name
    p.Value = value
    return p

soffice = os.environ.get("SOFFICE") or "soffice"
profile = tempfile.mkdtemp(prefix="deliverd-lo-")
pipe = "deliverd_%d" % os.getpid()
office = subprocess.Popen([soffice, "--headless", "--invisible", "--nologo", "--norestore", "--nodefault", "--nolockcheck",
    "-env:UserInstallation=" + uno.systemPathToFileUrl(profile), "--accept=pipe,name=%s;urp;" % pipe],
    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
local = uno.getComponentContext()
resolver = local.ServiceManager.createInstanceWithContext("com.sun.star.bridge.UnoUrlResolver", local)
ctx = None
for _ in range(240):
    try:
        ctx = resolver.resolve("uno:pipe,name=%s;urp;StarOffice.ComponentContext" % pipe)
        break
    except Exception:
        if office.poll() is not None:
            break
        time.sleep(0.25)
if ctx is None:
    sys.stderr.write("LibreOffice did not start\n")
    sys.exit(2)
desktop = ctx.ServiceManager.createInstanceWithContext("com.sun.star.frame.Desktop", ctx)

def out(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

def value_of(cell):
    t = cell.getType()
    if t == EMPTY:
        return None
    if t == VALUE:
        return cell.getValue()
    if t == TEXT:
        return cell.getString()
    if cell.getError() != 0:
        return {"error": cell.getString() or "#VALUE!"}
    try:
        kind = cell.FormulaResultType2
    except Exception:
        kind = 1 if cell.getString() == "" or cell.getValue() != 0 else 2
    if kind == 2:
        return cell.getString()
    if kind == 4:
        return {"error": cell.getString() or "#VALUE!"}
    return cell.getValue()

def run(req):
    doc = desktop.loadComponentFromURL(uno.systemPathToFileUrl(req["path"]), "_blank", 0,
        (prop("Hidden", True), prop("MacroExecutionMode", 0), prop("UpdateDocMode", 0)))
    if doc is None:
        raise Exception("LibreOffice could not open the workbook")
    try:
        sheets = doc.Sheets
        for s in req.get("sets", []):
            if not sheets.hasByName(s["sheet"]):
                raise Exception("the workbook has no sheet called " + s["sheet"])
            cell = sheets.getByName(s["sheet"]).getCellRangeByName(s["cell"])
            v = s.get("value")
            if v is None:
                cell.setString("")
            elif isinstance(v, bool):
                cell.setValue(1 if v else 0)
            elif isinstance(v, (int, float)):
                cell.setValue(v)
            else:
                cell.setString(str(v))
        doc.calculateAll()
        values = {}
        for r in req.get("reads", []):
            if not sheets.hasByName(r["sheet"]):
                raise Exception("the workbook has no sheet called " + r["sheet"])
            rng = sheets.getByName(r["sheet"]).getCellRangeByName(r["ref"])
            rows = []
            for y in range(rng.Rows.Count):
                rows.append([value_of(rng.getCellByPosition(x, y)) for x in range(rng.Columns.Count)])
            values[r["key"]] = rows
        return {"values": values}
    finally:
        doc.close(True)

out({"ready": True})
try:
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req = json.loads(line)
        try:
            if req.get("op") != "run":
                raise Exception("LibreOffice reads and runs workbooks only")
            res = run(req)
            res.update({"id": req["id"], "ok": True})
            out(res)
        except Exception as e:
            out({"id": req.get("id"), "ok": False, "error": str(e)})
finally:
    try:
        desktop.terminate()
    except Exception:
        pass
    try:
        office.terminate()
    except Exception:
        pass
    shutil.rmtree(profile, ignore_errors=True)
`;

function libreOfficePython(env) {
  if (env.LIBREOFFICE_PYTHON) return env.LIBREOFFICE_PYTHON;
  if (process.platform === "win32") return "C:\\Program Files\\LibreOffice\\program\\python.exe";
  if (process.platform === "darwin") return "/Applications/LibreOffice.app/Contents/Resources/python";
  return "python3";
}

// ── Excel ──────────────────────────────────────────────────────────────────

export const EXCEL_HELPER = String.raw`# The Deliverd gateway runtime's Excel helper. Reads JSON lines on stdin,
# answers JSON lines on stdout. Macros and events are off before any file
# opens; links to other workbooks are never updated.
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
function Send($o) { [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress -Depth 10)); [Console]::Out.Flush() }
try {
  $xl = New-Object -ComObject Excel.Application
} catch {
  [Console]::Error.WriteLine('Microsoft Excel is not installed on this machine')
  exit 2
}
$xl.Visible = $false
$xl.DisplayAlerts = $false
$xl.ScreenUpdating = $false
$xl.EnableEvents = $false
$xl.AutomationSecurity = 3
$xl.AskToUpdateLinks = $false
function CellOut($c) {
  $v = $c.Value2
  if ($null -eq $v) { return $null }
  if ($v -is [int] -and ([string]$c.Text).StartsWith('#')) { return @{ error = [string]$c.Text } }
  return $v
}
function Plain($v) {
  if ($v -is [decimal] -or $v -is [long]) { return [double]$v }
  return $v
}
function RangeOut($rng) {
  $rows = New-Object System.Collections.ArrayList
  for ($y = 1; $y -le $rng.Rows.Count; $y++) {
    $row = New-Object System.Collections.ArrayList
    for ($x = 1; $x -le $rng.Columns.Count; $x++) { [void]$row.Add((CellOut $rng.Cells.Item($y, $x))) }
    [void]$rows.Add(,$row.ToArray())
  }
  return ,$rows.ToArray()
}
Send @{ ready = $true }
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if (-not $line.Trim()) { continue }
  $req = $line | ConvertFrom-Json
  $wb = $null
  try {
    $readOnly = ($req.op -eq 'run')
    $wb = $xl.Workbooks.Open($req.path, 0, $readOnly)
    if (-not $readOnly -and $wb.ReadOnly) { throw 'the workbook is open somewhere else, so it cannot be changed now' }
    if ($req.op -eq 'run') {
      foreach ($s in $req.sets) {
        $r = $wb.Worksheets.Item([string]$s.sheet).Range([string]$s.cell)
        if ($null -eq $s.value) { [void]$r.ClearContents() } else { $r.Value2 = (Plain $s.value) }
      }
      $xl.CalculateFull()
      $values = @{}
      foreach ($rd in $req.reads) { $values[[string]$rd.key] = (RangeOut $wb.Worksheets.Item([string]$rd.sheet).Range([string]$rd.ref)) }
      $wb.Close($false); $wb = $null
      Send @{ id = $req.id; ok = $true; values = $values }
    } elseif ($req.op -eq 'add_row' -or $req.op -eq 'update_row') {
      $lo = $wb.Worksheets.Item([string]$req.sheet).ListObjects.Item([string]$req.table)
      $keyIndex = $lo.ListColumns.Item([string]$req.key.header).Index
      $found = 0
      if ($lo.DataBodyRange) {
        for ($y = 1; $y -le $lo.DataBodyRange.Rows.Count; $y++) {
          if (([string]$lo.DataBodyRange.Cells.Item($y, $keyIndex).Value2).Trim().ToLower() -eq ([string]$req.key.value).Trim().ToLower()) {
            if ($found) { throw ('more than one row has that ' + $req.key.header + ', so nothing changed') }
            $found = $y
          }
        }
      }
      if ($req.op -eq 'add_row') {
        if ($found) { throw ('a row already has that ' + $req.key.header + ', so nothing changed') }
        $rowRange = $lo.ListRows.Add().Range
      } else {
        if (-not $found) { throw ('no row has that ' + $req.key.header + ', so nothing changed') }
        $rowRange = $lo.DataBodyRange.Rows.Item($found)
      }
      foreach ($f in $req.values.PSObject.Properties) {
        $i = $lo.ListColumns.Item([string]$f.Name).Index
        $rowRange.Cells.Item(1, $i).Value2 = (Plain $f.Value)
      }
      $xl.CalculateFull()
      $row = @{}
      for ($x = 1; $x -le $lo.ListColumns.Count; $x++) { $row[[string]$lo.ListColumns.Item($x).Name] = (CellOut $rowRange.Cells.Item(1, $x)) }
      $wb.Save()
      $wb.Close($false); $wb = $null
      Send @{ id = $req.id; ok = $true; row = $row }
    } else { throw ('unknown request ' + $req.op) }
  } catch {
    if ($wb) { try { $wb.Close($false) } catch {} }
    Send @{ id = $req.id; ok = $false; error = $_.Exception.Message }
  }
}
try { $xl.Quit() } catch {}
[void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($xl)
`;

// ── Microsoft Graph ────────────────────────────────────────────────────────

export const GRAPH = "https://graph.microsoft.com/v1.0";

/**
 * A Graph access token for a call. On-behalf-of the signed-in person when the
 * runtime has an Entra app (GRAPH_CLIENT_ID, GRAPH_CLIENT_SECRET) and the
 * agent's token names a person; the app's own token only with
 * GRAPH_AUTH=app; GRAPH_ACCESS_TOKEN as given (for learning from the CLI).
 */
export function graphTokens(env, fetchImpl = fetch, now = () => Date.now()) {
  const cache = new Map();
  const tenant = env.GRAPH_TENANT_ID || env.ENTRA_TENANT_ID;
  const exchange = async (body, key) => {
    const hit = cache.get(key);
    if (hit && hit.until > now()) return hit.token;
    const res = await fetchImpl(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString(), signal: AbortSignal.timeout(15_000) });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.access_token) throw new Error(`Microsoft would not give a Graph token (${json.error_description?.split("\r")[0] ?? json.error ?? `HTTP ${res.status}`})`);
    cache.set(key, { token: json.access_token, until: now() + Math.max(60, Number(json.expires_in ?? 3600) - 120) * 1000 });
    return json.access_token;
  };
  return async ({ caller = null, bearer = null } = {}) => {
    if (env.GRAPH_ACCESS_TOKEN) return env.GRAPH_ACCESS_TOKEN;
    if (!tenant || !env.GRAPH_CLIENT_ID || !env.GRAPH_CLIENT_SECRET) throw new Error("the runtime has no Entra app for Microsoft Graph (GRAPH_CLIENT_ID and GRAPH_CLIENT_SECRET)");
    const scope = env.GRAPH_SCOPE || "https://graph.microsoft.com/.default";
    if (env.GRAPH_AUTH === "app") return exchange({ grant_type: "client_credentials", client_id: env.GRAPH_CLIENT_ID, client_secret: env.GRAPH_CLIENT_SECRET, scope }, "app");
    const assertion = String(bearer ?? "").replace(/^Bearer\s+/i, "");
    if (!caller?.user || !assertion || assertion.split(".").length !== 3) throw new Error("this workbook is read with the signed-in person's own permissions, and the call names no person (set GRAPH_AUTH=app to use the runtime's own app instead)");
    return exchange({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", client_id: env.GRAPH_CLIENT_ID, client_secret: env.GRAPH_CLIENT_SECRET, assertion, scope, requested_token_use: "on_behalf_of" }, `obo:${caller.user}:${assertion.slice(-24)}`);
  };
}

const quoteName = (s) => encodeURIComponent(String(s).replace(/'/g, "''"));

/** Calls to one workbook in SharePoint or OneDrive. */
export function graphWorkbook({ drive, item }, { fetchImpl = fetch } = {}) {
  const base = `${GRAPH}/drives/${encodeURIComponent(drive)}/items/${encodeURIComponent(item)}`;
  const call = async (token, method, path, body, session) => {
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}), ...(session ? { "workbook-session-id": session } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(60_000),
    });
    if (res.status === 204) return null;
    if (path.endsWith("/content")) {
      if (!res.ok) throw new Error(`SharePoint answered ${res.status} for the workbook's content`);
      return Buffer.from(await res.arrayBuffer());
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(`Excel for the web answered ${res.status}: ${json.error?.message ?? ""}`.trim()), { status: res.status });
    return json;
  };
  const sessionRun = async (token, persist, work) => {
    const s = await call(token, "POST", "/workbook/createSession", { persistChanges: persist });
    try {
      return await work(s.id);
    } finally {
      await call(token, "POST", "/workbook/closeSession", undefined, s.id).catch(() => {});
    }
  };
  const readRange = async (token, sheet, ref, session) => {
    const r = await call(token, "GET", `/workbook/worksheets('${quoteName(sheet)}')/range(address='${encodeURIComponent(ref)}')?$select=values,valueTypes,text`, undefined, session);
    return (r.values ?? []).map((row, y) => row.map((v, x) => (r.valueTypes?.[y]?.[x] === "Error" ? { error: String(r.text?.[y]?.[x] ?? v) } : r.valueTypes?.[y]?.[x] === "Empty" ? null : v)));
  };
  return {
    meta: (token) => call(token, "GET", "?$select=id,name,cTag,eTag,size,webUrl"),
    content: (token) => call(token, "GET", "/content"),
    async run(token, { sets, reads }) {
      return sessionRun(token, false, async (session) => {
        for (const s of sets) await call(token, "PATCH", `/workbook/worksheets('${quoteName(s.sheet)}')/range(address='${encodeURIComponent(s.cell)}')`, { values: [[s.value === null ? "" : s.value]] }, session);
        await call(token, "POST", "/workbook/application/calculate", { calculationType: "Full" }, session);
        const values = {};
        for (const r of reads) values[r.key] = await readRange(token, r.sheet, r.ref, session);
        return { values };
      });
    },
    async write(token, { op, sheet, table, key, values }) {
      return sessionRun(token, true, async (session) => {
        const t = `/workbook/tables('${quoteName(table)}')`;
        const head = await call(token, "GET", `${t}/headerRowRange?$select=values,address`, undefined, session);
        const headers = (head.values?.[0] ?? []).map((h) => String(h));
        const keyAt = headers.findIndex((h) => h.trim().toLowerCase() === key.header.trim().toLowerCase());
        if (keyAt < 0) throw new Error(`the ${table} table has no ${key.header} column`);
        const body = await call(token, "GET", `${t}/dataBodyRange?$select=values,address`, undefined, session).catch(() => ({ values: [] }));
        const rows = body.values ?? [];
        const matches = rows.map((r, i) => [String(r[keyAt] ?? "").trim().toLowerCase(), i]).filter(([v]) => v === String(key.value).trim().toLowerCase());
        if (op === "add_row" && matches.length) throw Object.assign(new Error(`a row already has that ${key.header}, so nothing changed`), { code: "no_change" });
        if (op === "update_row" && !matches.length) throw Object.assign(new Error(`no row has that ${key.header}, so nothing changed`), { code: "no_change" });
        if (op === "update_row" && matches.length > 1) throw Object.assign(new Error(`more than one row has that ${key.header}, so nothing changed`), { code: "no_change" });
        let index;
        if (op === "add_row") {
          const added = await call(token, "POST", `${t}/rows`, { values: [headers.map(() => null)], index: null }, session);
          index = added.index;
        } else index = matches[0][1];
        // One cell at a time, so calculated columns keep their formulas.
        const rowRange = await call(token, "GET", `${t}/rows/itemAt(index=${index})/range?$select=address`, undefined, session);
        const [sheetPart, cells] = String(rowRange.address).split("!");
        const first = /^\$?([A-Z]+)\$?(\d+)/.exec(cells.split(":")[0]);
        for (const [header, value] of Object.entries(values)) {
          const at = headers.findIndex((h) => h.trim().toLowerCase() === header.trim().toLowerCase());
          if (at < 0) throw new Error(`the ${table} table has no ${header} column`);
          const ref = `${colLetters(colNumber(first[1]) + at)}${first[2]}`;
          await call(token, "PATCH", `/workbook/worksheets('${quoteName(sheet ?? sheetPart.replace(/^'|'$/g, ""))}')/range(address='${ref}')`, { values: [[value === null ? "" : value]] }, session);
        }
        await call(token, "POST", "/workbook/application/calculate", { calculationType: "Full" }, session);
        const after = await call(token, "GET", `${t}/rows/itemAt(index=${index})/range?$select=values,valueTypes,text`, undefined, session);
        const row = {};
        headers.forEach((h, k) => {
          const vt = after.valueTypes?.[0]?.[k];
          row[h] = vt === "Error" ? { error: String(after.text?.[0]?.[k]) } : vt === "Empty" ? null : after.values?.[0]?.[k];
        });
        return { row };
      });
    },
  };
}

/** A SharePoint or OneDrive link as the drive and item ids Graph uses. */
export async function resolveShareLink(url, token, fetchImpl = fetch) {
  const encoded = `u!${Buffer.from(url).toString("base64").replace(/=+$/, "").replace(/\//g, "_").replace(/\+/g, "-")}`;
  const res = await fetchImpl(`${GRAPH}/shares/${encoded}/driveItem?$select=id,name,parentReference,webUrl`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`SharePoint could not find that link (${json.error?.message ?? `HTTP ${res.status}`})`);
  return { drive: json.parentReference?.driveId, item: json.id, name: json.name, webUrl: json.webUrl };
}

// ── The workbook a runtime serves ──────────────────────────────────────────

/**
 * The workbook in the tools file, with the engine that calculates it. `book`
 * gives the workbook as last saved, read again only when it changed (its
 * modified time and size on disk, its content tag in SharePoint).
 */
export function openWorkbook(workbook, env = {}, { log = () => {}, fetchImpl = fetch, workers = {} } = {}) {
  let cached = null;
  const engine = workbook.engine;
  let helper = null;
  const tokens = engine === "graph" ? graphTokens(env, fetchImpl) : null;
  const graph = engine === "graph" ? graphWorkbook(workbook, { fetchImpl }) : null;
  const getHelper = () => {
    if (helper) return helper;
    if (engine === "libreoffice") {
      helper = workers.libreoffice ?? lazyScriptWorker("LibreOffice", "deliverd-libreoffice.py", LIBREOFFICE_HELPER, (path) => ({ command: libreOfficePython(env), args: ["-I", path], env: { SOFFICE: env.SOFFICE ?? "" } }), log);
    } else if (engine === "excel") {
      if (process.platform !== "win32" && !workers.excel) throw new Error("Excel is driven on Windows only; on this machine use libreoffice, or graph for SharePoint and OneDrive");
      helper = workers.excel ?? lazyScriptWorker("Excel", "deliverd-excel.ps1", EXCEL_HELPER, (path) => ({ command: env.POWERSHELL ?? "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path], env: {} }), log);
    }
    return helper;
  };

  const withCopy = async (work) => {
    const dir = await mkdtemp(join(tmpdir(), "deliverd-run-"));
    const copy = join(dir, basename(workbook.path));
    try {
      await copyFile(workbook.path, copy);
      return await work(copy);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  };

  return {
    engine,
    where: workbook.name ?? (workbook.path ? basename(workbook.path) : "the workbook"),
    /** The workbook as last saved, analysed. */
    async book(auth = {}) {
      if (workbook.source === "file") {
        const st = await stat(workbook.path);
        const tag = `${st.mtimeMs}:${st.size}`;
        if (cached?.tag !== tag) cached = { tag, a: analyse(readWorkbook(await readFile(workbook.path))) };
        return cached.a;
      }
      const token = await tokens(auth);
      const meta = await graph.meta(token);
      const tag = meta.cTag ?? meta.eTag;
      if (cached?.tag !== tag) cached = { tag, a: analyse(readWorkbook(await graph.content(token))) };
      return cached.a;
    },
    /** Sets inputs on a copy (or an unsaved session), calculates, reads. */
    async run({ sets, reads }, auth = {}) {
      if (engine === "graph") return graph.run(await tokens(auth), { sets, reads });
      return withCopy(async (path) => (await getHelper().request({ op: "run", path, sets, reads })));
    },
    /** Adds or changes one row of a table, and saves. Excel and Excel for the web only. */
    async write(req, auth = {}) {
      if (engine === "graph") return graph.write(await tokens(auth), req);
      if (engine !== "excel") throw new Error("changes are saved with Excel or Excel for the web only");
      return getHelper().request({ ...req, path: workbook.path });
    },
    close() {
      helper?.close();
    },
  };
}

/** A line worker whose script is written out the first time it is needed. */
function lazyScriptWorker(name, fileName, text, commandFor, log) {
  let inner = null;
  let starting = null;
  const get = async () => {
    if (inner) return inner;
    starting ??= helperFile(fileName, text).then((path) => {
      const c = commandFor(path);
      inner = lineWorker({ ...c, name, log });
      return inner;
    });
    return starting;
  };
  return {
    request: async (req) => (await get()).request(req),
    close: () => inner?.close(),
  };
}

/**
 * Works each model out with the engine, inputs as they are, and compares the
 * outputs with the values Excel saved. Run when learning: an engine that
 * disagrees with Excel on a model is not trusted with it.
 */
export async function checkModels(model, wb, auth = {}) {
  const checks = {};
  for (const m of model.models ?? []) {
    const reads = m.outputs.map((o) => ({ key: o.name, sheet: o.sheet, ref: o.cell }));
    const at = new Date().toISOString();
    try {
      const { values } = await wb.run({ sets: [], reads }, auth);
      const mismatched = [];
      let matched = 0;
      for (const o of m.outputs) {
        if (o.saved === null || o.saved === undefined) continue;
        let v = values[o.name];
        while (Array.isArray(v)) v = v[0];
        const got = shown(v ?? null, o.kind);
        const close = typeof got === "number" && typeof o.saved === "number" ? Math.abs(got - o.saved) <= 1e-9 * Math.max(1, Math.abs(o.saved)) : String(got) === String(o.saved) || (o.kind === "boolean" && !!got === !!o.saved);
        if (close) matched++;
        else mismatched.push({ cell: `${o.sheet}!${o.cell}`, saved: o.saved, got });
      }
      checks[m.name] = { engine: wb.engine, at, matched, mismatched };
    } catch (error) {
      checks[m.name] = { engine: wb.engine, at, matched: 0, mismatched: [{ cell: "all", saved: null, got: null }], error: error.message };
    }
  }
  return checks;
}
