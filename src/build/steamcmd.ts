import { spawn, execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, statSync, readFileSync, appendFileSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, isAbsolute } from "node:path";
import { parseVdf, stringifyVdf, get, type VdfObject, type VdfValue } from "./vdf.js";
import { readLocalFile, localPath, LocalPathError } from "../storeAssets/safePath.js";

// steamcmd run_app_build support for steam_runSteamPipeUpload (#60, phase 2).
// steamcmd's exit code is not trusted: a run counts only when the output has
// no ERROR! line and, for a real upload, a BuildID can be parsed.

const MAX_VDF_BYTES = 1024 * 1024;
const MAX_OUTPUT = 2 * 1024 * 1024;

export interface SteamcmdResult {
  ok: boolean;
  build_id?: string;
  depot_manifests: Record<string, string>;
  error_lines: string[];
  hints: string[];
}

/** Read a steamcmd run_app_build log. */
export function parseSteamcmdOutput(output: string, exitCode: number | null, preview: boolean): SteamcmdResult {
  const lines = output.split(/\r?\n/);
  const errorLines = lines.filter((l) => /ERROR!/.test(l)).map((l) => l.trim());
  const ids = [...output.matchAll(/BuildID\s+(\d+)/gi)].map((m) => m[1]);
  const buildId = ids.at(-1);
  const depot_manifests: Record<string, string> = {};
  for (const l of lines) {
    const a = l.match(/depot\s+(\d+)\D[^\n]*?manifest(?:\s*id)?\s*[:#]?\s*(\d{6,})/i);
    const b = l.match(/manifest(?:\s*id)?\s*[:#]?\s*(\d{6,})[^\n]*?depot\s+(\d+)/i);
    if (a) depot_manifests[a[1]] = a[2];
    else if (b) depot_manifests[b[2]] = b[1];
  }
  const hints: string[] = [];
  if (/Failed to commit/i.test(output)) {
    hints.push('"Failed to commit" usually means the SetLive branch name is wrong (for example "dev" instead of "development").');
  }
  if (/password|Steam Guard|two-factor|Login Failure|Cached credentials not found/i.test(output)) {
    hints.push("steamcmd wanted to log in. Log in once interactively (steamcmd +login <account>) so the login is cached; this tool never passes a password.");
  }
  if (exitCode === null) hints.push("steamcmd was stopped at the time limit.");
  const real = buildId !== undefined && buildId !== "0";
  const ok = exitCode === 0 && errorLines.length === 0 && (preview || real);
  if (exitCode === 0 && errorLines.length === 0 && !preview && !real) {
    hints.push("steamcmd exited 0 but printed no BuildID, so the upload is treated as failed.");
  }
  return { ok, build_id: real ? buildId : undefined, depot_manifests, error_lines: errorLines.slice(0, 20), hints };
}

export interface RenderedBuild {
  dir: string;
  app_build_path: string;
  appid: string;
  set_live: string;
  preview: boolean;
  depots: string[];
  content_root?: string;
  cleanup: () => void;
}

const PLACEHOLDER = /\$\{([A-Z_][A-Z0-9_]*)\}/g;

function placeholders(obj: VdfObject, into: Set<string>): void {
  for (const [k, v] of obj) {
    for (const m of k.matchAll(PLACEHOLDER)) into.add(m[1]);
    if (typeof v === "string") for (const m of v.matchAll(PLACEHOLDER)) into.add(m[1]);
    else placeholders(v, into);
  }
}

function substitute(obj: VdfObject, env: NodeJS.ProcessEnv): VdfObject {
  const sub = (s: string) => s.replace(PLACEHOLDER, (_, name: string) => env[name]!.trim());
  return obj.map(([k, v]): [string, VdfValue] => [sub(k), typeof v === "string" ? sub(v) : substitute(v, env)]);
}

/** A path from a VDF made absolute against the folder of the file it came from. */
function absolute(base: string, p: string): string {
  const native = process.platform === "win32" ? p : p.replace(/\\/g, "/");
  const out = isAbsolute(native) || /^[A-Za-z]:[\\/]/.test(native) ? native : resolve(base, native);
  // Keep the trailing separator Valve's samples use for folders.
  return /[\\/]$/.test(p) && !/[\\/]$/.test(out) ? out + (process.platform === "win32" ? "\\" : "/") : out;
}

function setValue(obj: VdfObject, key: string, value: string): void {
  const i = obj.findIndex(([k]) => k.toLowerCase() === key.toLowerCase());
  if (i >= 0) obj[i] = [obj[i][0], value];
}

/**
 * Copy the app build and its depot files into a temp folder with ${NAME}
 * placeholders filled from `env` and paths made absolute, so the originals
 * (which a public repo commits) never hold IDs. Throws on a missing env var.
 */
export function renderBuild(appBuildPath: string, env: NodeJS.ProcessEnv = process.env): RenderedBuild {
  const appPath = localPath(appBuildPath);
  const baseDir = dirname(appPath);
  const root = parseVdf(readLocalFile(appPath, MAX_VDF_BYTES).toString("utf8"));
  const depotSources: Array<{ id: string; file?: string; obj: VdfObject }> = [];
  const app = get(root, "AppBuild");
  if (!app || typeof app === "string") throw new LocalPathError(`${appBuildPath}: the root key must be "AppBuild".`);
  const depotsValue = get(app, "Depots");
  for (const [id, v] of (typeof depotsValue === "object" ? depotsValue : []) as Array<[string, VdfValue]>) {
    if (typeof v === "string") {
      const file = join(baseDir, v.replace(/\\/g, "/"));
      depotSources.push({ id, file, obj: parseVdf(readLocalFile(file, MAX_VDF_BYTES).toString("utf8")) });
    } else {
      depotSources.push({ id, obj: v });
    }
  }

  const needed = new Set<string>();
  placeholders(root, needed);
  for (const d of depotSources) placeholders(d.obj, needed);
  const missing = [...needed].filter((n) => !(env[n] ?? "").trim());
  if (missing.length) throw new LocalPathError(`Set these env vars in the server env first: ${missing.join(", ")}.`);
  const bad = [...needed].filter((n) => !/^\d+$/.test(env[n]!.trim()));
  if (bad.length) throw new LocalPathError(`These env vars must hold numeric IDs: ${bad.join(", ")}.`);

  const dir = mkdtempSync(join(tmpdir(), "steam-mcp-build-"));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    const renderedApp = substitute(root, env);
    const appObj = get(renderedApp, "AppBuild") as VdfObject;
    for (const key of ["ContentRoot", "BuildOutput"]) {
      const v = get(appObj, key);
      if (typeof v === "string" && v) setValue(appObj, key, absolute(baseDir, v));
    }
    const depotsObj = get(appObj, "Depots") as VdfObject | undefined;
    const ids: string[] = [];
    depotSources.forEach((d, i) => {
      const id = depotsObj?.[i]?.[0] ?? d.id;
      ids.push(id);
      if (!d.file || !depotsObj) return;
      const rendered = substitute(d.obj, env);
      const cfg = get(rendered, "DepotBuildConfig");
      if (cfg && typeof cfg !== "string") {
        const cr = get(cfg, "ContentRoot");
        if (typeof cr === "string" && cr) setValue(cfg, "ContentRoot", absolute(dirname(d.file), cr));
      }
      const target = join(dir, `depot_build_${id}.vdf`);
      writeFileSync(target, stringifyVdf(rendered));
      depotsObj[i] = [id, target];
    });
    const target = join(dir, "app_build.vdf");
    writeFileSync(target, stringifyVdf(renderedApp));
    const setLive = get(appObj, "SetLive");
    const contentRoot = get(appObj, "ContentRoot");
    return {
      dir,
      app_build_path: target,
      appid: String(get(appObj, "AppID") ?? ""),
      set_live: typeof setLive === "string" ? setLive : "",
      preview: get(appObj, "Preview") === "1",
      depots: ids,
      content_root: typeof contentRoot === "string" && contentRoot ? contentRoot : baseDir,
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/**
 * git in `dir`, which must be the repository root: GIT_CEILING_DIRECTORIES stops
 * git from walking up into a parent repository (a home folder under git, say)
 * and judging that one instead.
 */
function git(dir: string, args: string[]): Promise<{ ok: boolean; out: string }> {
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: dirname(dir) };
  // project_dir comes from the model and the gates run in dry runs too: a
  // repository's own config must not be able to run a command (core.fsmonitor).
  const safe = ["-c", "core.fsmonitor=false"];
  return new Promise((done) => {
    execFile("git", [...safe, "-C", dir, ...args], { timeout: 15_000, windowsHide: true, env }, (error, stdout) =>
      done({ ok: !error, out: String(stdout).trim() }),
    );
  });
}

export interface GateOptions {
  project_dir?: string;
  require_clean_git?: boolean;
  require_head_pushed?: boolean;
  ledger_path?: string;
  version?: string;
  max_staging_age_minutes?: number;
}

export interface GateResult {
  gate: string;
  passed: boolean;
  detail: string;
}

/** The optional pre-upload gates. Each one the caller turned on gets a result. */
export async function runGates(opts: GateOptions, contentRoot: string | undefined, now = Date.now()): Promise<GateResult[]> {
  const results: GateResult[] = [];
  if ((opts.require_clean_git || opts.require_head_pushed) && !opts.project_dir) {
    results.push({ gate: "git", passed: false, detail: "project_dir is required for the git gates." });
  }
  const project = opts.project_dir ? localPath(opts.project_dir) : undefined;
  if (project && opts.require_clean_git) {
    const r = await git(project, ["status", "--porcelain"]);
    results.push({
      gate: "clean_git",
      passed: r.ok && r.out === "",
      detail: !r.ok ? "not a git repository, or git failed" : r.out === "" ? "working tree clean" : `${r.out.split("\n").length} uncommitted change(s)`,
    });
  }
  if (project && opts.require_head_pushed) {
    const r = await git(project, ["rev-list", "--count", "@{u}..HEAD"]);
    results.push({
      gate: "head_pushed",
      passed: r.ok && r.out === "0",
      detail: !r.ok ? "no upstream branch, or git failed" : r.out === "0" ? "HEAD is on the upstream" : `${r.out} commit(s) not pushed`,
    });
  }
  if (opts.version !== undefined) {
    if (!opts.ledger_path) {
      results.push({ gate: "version_unshipped", passed: false, detail: "ledger_path is required with version." });
    } else {
      let text = "";
      try {
        text = readLocalFile(opts.ledger_path, MAX_OUTPUT).toString("utf8");
      } catch (error) {
        if (!(error instanceof LocalPathError && /not found/.test(error.message))) throw error;
      }
      const escaped = opts.version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const shipped = new RegExp(`(^|[^\\w.])${escaped}($|[^\\w.])`, "m").test(text);
      results.push({
        gate: "version_unshipped",
        passed: !shipped,
        detail: shipped ? `${opts.version} is already in the build ledger` : `${opts.version} is not in the ledger yet`,
      });
    }
  }
  if (opts.max_staging_age_minutes !== undefined) {
    let detail = "content root not found";
    let passed = false;
    if (contentRoot) {
      try {
        const age = (now - statSync(contentRoot.replace(/[\\/]$/, "")).mtimeMs) / 60_000;
        passed = age <= opts.max_staging_age_minutes;
        detail = `content root last changed ${Math.round(age)} minute(s) ago`;
      } catch {
        // detail stays "not found"
      }
    }
    results.push({ gate: "fresh_staging", passed, detail });
  }
  return results;
}

/** Append one line to the build ledger, creating the file if needed. Never through a link. */
export function appendLedger(path: string, line: string): string {
  const p = localPath(path);
  try {
    const st = lstatSync(p);
    if (!st.isFile()) throw new LocalPathError(`${path} is not a regular file.`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const existing = (() => {
    try {
      return readFileSync(p, "utf8");
    } catch {
      return "";
    }
  })();
  appendFileSync(p, `${existing && !existing.endsWith("\n") ? "\n" : ""}${line}\n`);
  return p;
}

/** Run steamcmd with an argument list (no shell). stdin is closed so a password prompt fails fast. */
export function runSteamcmd(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<{ exitCode: number | null; output: string; ms: number }> {
  const started = Date.now();
  return new Promise((done) => {
    let output = "";
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: timeoutMs });
    const take = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (output.length > MAX_OUTPUT) output = output.slice(-MAX_OUTPUT);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", (error) => done({ exitCode: -1, output: `${output}\nERROR! could not start ${command}: ${error.message}`, ms: Date.now() - started }));
    child.on("close", (code, signal) => done({ exitCode: signal ? null : code, output, ms: Date.now() - started }));
  });
}
