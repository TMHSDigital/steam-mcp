import { lstatSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative, isAbsolute, resolve } from "node:path";
import { stringifyVdf, type VdfObject } from "./vdf.js";
import { localPath, requireKind, kindOf, LocalPathError } from "../storeAssets/safePath.js";

// SteamPipe app_build / depot_build generation (#60, phase 1). Rules from the
// Open-Game-1 requirements and the Game-Systems steamcmd policy:
// - depot files use the root key DepotBuildConfig;
// - ContentRoot is set only in the app build file;
// - Windows paths use single backslashes;
// - Preview "1" unless asked otherwise, and SetLive only for a named beta branch;
// - IDs can come from env vars as ${NAME} placeholders, so a public repo never
//   commits them; steam_runSteamPipeUpload renders them at run time.

export const DEFAULT_EXCLUDES = ["steam_appid.txt", "*.log", "*.pdb"];
/** Added by preset "unreal": editor-only folders and debug symbols of a packaged build. */
export const UNREAL_EXCLUDES = [
  "Saved/*",
  "*/Saved/*",
  "Intermediate/*",
  "*/Intermediate/*",
  "*.debug",
  "*.sym",
  "Manifest_DebugFiles_*.txt",
];
/** The BuildCookRun output folder names Unreal packages into. */
const UNREAL_ROOTS = /^(windows|windowsnoeditor|win64|linux|linuxnoeditor|mac|macnoeditor)$/i;

const PREVIEW_FILES = 50;
const MAX_WALK = 200_000;
export const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
/** Branch names SteamPipe must never set live from here: promotion stays a human action. */
export const PROTECTED_BRANCHES = new Set(["default", "public"]);

export interface DepotInput {
  depotid?: number;
  depotid_env?: string;
  local_path?: string;
  platform?: "windows" | "macos" | "linux";
  excludes?: string[];
}

export interface BuildInput {
  appid?: number;
  appid_env?: string;
  content_root: string;
  depots: DepotInput[];
  branch?: string;
  description?: string;
  preset?: "default" | "unreal";
  preview?: boolean;
  build_output?: string;
  project_dir?: string;
}

export interface Finding {
  code: string;
  message: string;
  depot?: string;
}

export interface GeneratedBuild {
  files: Array<{ name: string; content: string }>;
  app_build_file: string;
  preview_upload: boolean;
  set_live: string;
  errors: Finding[];
  warnings: Finding[];
  mapping: Array<{ depot: string; file_count: number; files: string[]; excluded_count: number }>;
  notes: string[];
}

export class BuildConfigError extends Error {}

/** "\" when the path looks like a Windows path, else "/". */
export function separatorFor(path: string): "\\" | "/" {
  return /\\/.test(path) || /^[A-Za-z]:/.test(path) ? "\\" : "/";
}

/** Use one separator throughout and never double it (doubled backslashes break uploads). */
export function normalizeSeparators(path: string, sep: "\\" | "/"): string {
  return path.replace(/[\\/]+/g, sep);
}

const withTrailing = (p: string, sep: string) => (p.endsWith(sep) ? p : p + sep);

function idOf(literal: number | undefined, env: string | undefined, what: string): string {
  if ((literal === undefined) === (env === undefined)) {
    throw new BuildConfigError(`Give exactly one of ${what} or ${what}_env.`);
  }
  if (env !== undefined) {
    if (!ENV_NAME.test(env)) throw new BuildConfigError(`${what}_env must be an env var name like STEAM_APPID.`);
    return `\${${env}}`;
  }
  return String(literal);
}

/** SteamPipe wildcards: * matches anything (across folders), ? one character. */
export function globToRegExp(pattern: string): RegExp {
  const body = normalizeSeparators(pattern, "/")
    .split("")
    .map((c) => (c === "*" ? ".*" : c === "?" ? "." : c.replace(/[.+^${}()|[\]\\]/g, "\\$&")))
    .join("");
  return new RegExp(`^${body}$`, "i");
}

/** Every regular file under `root`, as "/"-separated relative paths. Links are skipped, not followed. */
export function walkFiles(root: string, limit = MAX_WALK): { files: string[]; truncated: boolean } {
  const files: string[] = [];
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) stack.push(child);
      else if (e.isFile()) {
        files.push(child);
        if (files.length >= limit) return { files: files.sort(), truncated: true };
      }
    }
  }
  return { files: files.sort(), truncated: false };
}

function hasQuote(values: Array<string | undefined>): boolean {
  return values.some((v) => v !== undefined && v.includes('"'));
}

/** Build the VDF text and the file-mapping preview. Throws BuildConfigError on input that cannot become a valid build. */
export function generateBuild(input: BuildInput): GeneratedBuild {
  const errors: Finding[] = [];
  const warnings: Finding[] = [];
  const notes: string[] = [];

  if (input.depots.length === 0) throw new BuildConfigError("Give at least one depot.");
  const allStrings = [
    input.content_root,
    input.description,
    input.branch,
    input.build_output,
    ...input.depots.flatMap((d) => [d.local_path, ...(d.excludes ?? [])]),
  ];
  if (hasQuote(allStrings)) throw new BuildConfigError('Values cannot contain a double quote (").');

  const branch = input.branch?.trim() ?? "";
  if (branch && PROTECTED_BRANCHES.has(branch.toLowerCase())) {
    throw new BuildConfigError(
      `Refusing to set the "${branch}" branch live. Promotion to the default branch stays a human action in Steamworks; use a named beta branch such as "development".`,
    );
  }

  // Reject network and device paths up front, even though only the VDF text uses it.
  localPath(input.content_root);
  const sep = separatorFor(input.content_root);
  const appid = idOf(input.appid, input.appid_env, "appid");
  const preview = input.preview !== false;
  const preset = input.preset ?? "default";

  const depotIds = input.depots.map((d, i) => idOf(d.depotid, d.depotid_env, `depots[${i}].depotid`));
  if (new Set(depotIds).size !== depotIds.length) throw new BuildConfigError("Each depot needs a different depot ID.");
  if (input.appid_env || input.depots.some((d) => d.depotid_env)) {
    notes.push(
      "IDs are ${NAME} placeholders. steam_runSteamPipeUpload fills them from the server env at run time; to run steamcmd by hand, replace them first. Commit the files with the placeholders, never with the IDs.",
    );
  }

  const fileStem = (id: string, env?: string) => (env ? env : id);
  const appFile = input.appid_env ? "app_build.vdf" : `app_build_${appid}.vdf`;
  const depotFiles = input.depots.map((d, i) => `depot_build_${fileStem(depotIds[i], d.depotid_env)}.vdf`);

  const contentRoot = withTrailing(normalizeSeparators(input.content_root, sep), sep);
  const buildOutput = withTrailing(normalizeSeparators(input.build_output ?? `..${sep}output`, sep), sep);
  const app: VdfObject = [
    ["AppID", appid],
    ["Desc", input.description ?? ""],
    ["ContentRoot", contentRoot],
    ["BuildOutput", buildOutput],
    ["Preview", preview ? "1" : "0"],
    ["SetLive", branch],
    ["Depots", depotIds.map((id, i): [string, string] => [id, depotFiles[i]])],
  ];
  if (!preview) {
    warnings.push({ code: "PREVIEW_OFF", message: "Preview is off: running this build uploads content to Steam." });
  }

  const files: GeneratedBuild["files"] = [
    { name: appFile, content: `${stringifyVdf([["AppBuild", app]])}` },
  ];

  // Preview the mapping from the real folder when it exists.
  const rootKind = kindOf(input.content_root);
  const rootAbs = resolve(localPath(input.content_root));
  let walked: { files: string[]; truncated: boolean } | undefined;
  if (rootKind === "directory") {
    walked = walkFiles(rootAbs);
    if (walked.truncated) notes.push(`Stopped listing after ${MAX_WALK} files; counts are lower bounds.`);
  } else {
    warnings.push({
      code: "CONTENT_ROOT_MISSING",
      message: `${input.content_root} is not a folder here, so the file mapping could not be previewed. Paths in the VDF are relative to the app build file's folder.`,
    });
  }
  if (input.project_dir) {
    const project = resolve(localPath(input.project_dir));
    const rel = relative(project, rootAbs);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      warnings.push({ code: "CONTENT_ROOT_OUTSIDE_PROJECT", message: `The content root is outside ${input.project_dir}.` });
    }
  }
  if (preset === "unreal") {
    const last = rootAbs.split(/[\\/]/).filter(Boolean).pop() ?? "";
    if (!UNREAL_ROOTS.test(last)) {
      warnings.push({
        code: "UNREAL_CONTENT_ROOT",
        message: `With the unreal preset, the content root should be BuildCookRun's packaged platform folder (for example .../Windows), not "${last}".`,
      });
    }
  }

  const mapping: GeneratedBuild["mapping"] = [];
  input.depots.forEach((d, i) => {
    const label = depotIds[i];
    const sub = d.local_path ? normalizeSeparators(d.local_path, sep).replace(new RegExp(`^\\.?\\${sep}|\\${sep}$`, "g"), "") : "";
    if (sub.startsWith("..") || isAbsolute(sub) || /^[A-Za-z]:/.test(sub)) {
      throw new BuildConfigError(`depots[${i}].local_path must be a folder inside content_root.`);
    }
    const excludes = [...DEFAULT_EXCLUDES, ...(preset === "unreal" ? UNREAL_EXCLUDES : []), ...(d.excludes ?? [])];
    const uniqueExcludes = [...new Set(excludes.map((e) => normalizeSeparators(e, sep)))];
    const depot: VdfObject = [
      ["DepotID", label],
      [
        "FileMapping",
        [
          ["LocalPath", sub ? `${sub}${sep}*` : "*"],
          ["DepotPath", "."],
          ["recursive", "1"],
        ],
      ],
      ...uniqueExcludes.map((e): [string, string] => ["FileExclusion", e]),
    ];
    files.push({ name: depotFiles[i], content: stringifyVdf([["DepotBuildConfig", depot]]) });

    if (!walked) return;
    const prefix = sub ? `${normalizeSeparators(sub, "/")}/` : "";
    const patterns = uniqueExcludes.map(globToRegExp);
    const inDepot = walked.files.filter((f) => f.toLowerCase().startsWith(prefix.toLowerCase()));
    const shipped = inDepot.filter((f) => !patterns.some((p) => p.test(f)));
    mapping.push({
      depot: label,
      file_count: shipped.length,
      files: shipped.slice(0, PREVIEW_FILES).map((f) => f.slice(prefix.length)),
      excluded_count: inDepot.length - shipped.length,
    });
    if (inDepot.length > 0 && shipped.length === 0) {
      errors.push({ code: "EXCLUDES_EVERYTHING", depot: label, message: "The exclusions remove every file in this depot." });
    } else if (inDepot.length === 0) {
      warnings.push({ code: "EMPTY_DEPOT", depot: label, message: `No files under ${prefix || "the content root"}.` });
    }
    const symbols = shipped.filter((f) => /\.(pdb|debug|sym|dSYM)$/i.test(f) || /\.dSYM\//i.test(f));
    if (symbols.length) {
      warnings.push({
        code: "DEBUG_SYMBOLS_INCLUDED",
        depot: label,
        message: `${symbols.length} debug symbol file(s) would ship, e.g. ${symbols[0]}. Add an exclusion.`,
      });
    }
    const top = shipped.map((f) => f.slice(prefix.length)).filter((f) => !f.includes("/"));
    if ((d.platform ?? "windows") === "windows" && shipped.length > 0 && !top.some((f) => /\.exe$/i.test(f))) {
      warnings.push({ code: "NO_EXECUTABLE", depot: label, message: "No .exe at the top of this Windows depot." });
    }
  });

  return { files, app_build_file: appFile, preview_upload: preview, set_live: branch, errors, warnings, mapping, notes };
}

/**
 * Write the generated files into an existing folder. Each target is checked
 * first: a network path, a missing folder, or an existing link is refused.
 */
export function writeBuildFiles(outputDir: string, files: GeneratedBuild["files"]): string[] {
  const { path: dir } = requireKind(outputDir, "directory");
  const written: string[] = [];
  for (const f of files) {
    const target = join(dir, f.name);
    try {
      if (lstatSync(target).isSymbolicLink() || !lstatSync(target).isFile()) {
        throw new LocalPathError(`${target} exists and is not a regular file; not overwriting it.`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    writeFileSync(target, f.content, "utf8");
    written.push(target);
  }
  return written;
}
