import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseVdf, get, getAll, VdfParseError, type VdfObject, type VdfValue } from "./vdf.js";
import { readLocalFile, LocalPathError } from "../storeAssets/safePath.js";
import { PROTECTED_BRANCHES, type Finding } from "./generate.js";

// Lint for existing SteamPipe build files (#60, phase 1). Codes are stable so
// callers can filter on them; see the tool description for the list.

/** Build files are small text; anything bigger is not a build file. */
const MAX_VDF_BYTES = 1024 * 1024;

const APP_KEYS = new Set(["appid", "desc", "contentroot", "buildoutput", "preview", "local", "setlive", "depots", "verbose", "nobaseline"]);
const DEPOT_KEYS = new Set(["depotid", "contentroot", "filemapping", "fileexclusion", "installscript", "fileproperties", "depotpath", "localpath", "recursive"]);
const MAPPING_KEYS = new Set(["localpath", "depotpath", "recursive"]);

export interface BuildValidation {
  path: string;
  ok: boolean;
  appid?: string;
  set_live?: string;
  preview?: boolean;
  depots: Array<{ depotid: string; file?: string }>;
  errors: Finding[];
  warnings: Finding[];
}

const isWindowsAbsolute = (p: string) => /^[A-Za-z]:[\\/]/.test(p);
const isPlaceholder = (v: string) => /^\$\{[A-Z_][A-Z0-9_]*\}$/.test(v);

function readVdf(path: string): VdfObject {
  return parseVdf(readLocalFile(path, MAX_VDF_BYTES).toString("utf8"));
}

/** Every string value with its key path, for the per-value checks. */
function* strings(obj: VdfObject, at = ""): Generator<[string, string]> {
  for (const [k, v] of obj) {
    const p = at ? `${at}.${k}` : k;
    if (typeof v === "string") yield [p, v];
    else yield* strings(v, p);
  }
}

function checkStrings(obj: VdfObject, file: string, errors: Finding[]): void {
  for (const [key, value] of strings(obj)) {
    if (value.includes("\\\\")) {
      errors.push({
        code: "DOUBLED_BACKSLASH",
        message: `${file}: ${key} has a doubled backslash ("${value}"). SteamPipe paths take single backslashes; doubled ones have broken uploads.`,
      });
    }
  }
}

function checkKeys(obj: VdfObject, known: Set<string>, file: string, where: string, warnings: Finding[]): void {
  for (const [k] of obj) {
    if (!known.has(k.toLowerCase())) {
      warnings.push({ code: "UNKNOWN_KEY", message: `${file}: unknown key "${k}" in ${where}.` });
    }
  }
}

/** True when `p` (absolute) lies inside `root`. */
function inside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return !rel.startsWith("..") && !isAbsolute(rel);
}

function checkDepot(
  depot: VdfObject,
  file: string,
  contentRoot: string | undefined,
  publicRepo: boolean,
  errors: Finding[],
  warnings: Finding[],
): string | undefined {
  checkStrings(depot, file, errors);
  checkKeys(depot, DEPOT_KEYS, file, "DepotBuildConfig", warnings);
  const depotid = get(depot, "DepotID");
  if (typeof depotid !== "string" || !depotid) {
    errors.push({ code: "MISSING_DEPOTID", message: `${file}: DepotBuildConfig has no DepotID.` });
  } else if (publicRepo && /^\d+$/.test(depotid)) {
    errors.push({ code: "INLINE_ID", message: `${file}: DepotID ${depotid} is written inline; a public repo should use a \${NAME} placeholder.` });
  }
  if (get(depot, "ContentRoot") !== undefined) {
    warnings.push({ code: "CONTENTROOT_IN_DEPOT", message: `${file}: set ContentRoot only in the app build file.` });
  }
  const mappings = getAll(depot, "FileMapping").filter((m): m is VdfObject => typeof m !== "string");
  if (mappings.length === 0 && get(depot, "LocalPath") === undefined) {
    errors.push({ code: "NO_FILE_MAPPING", message: `${file}: no FileMapping, so the depot would be empty.` });
  }
  for (const m of mappings) {
    checkKeys(m, MAPPING_KEYS, file, "FileMapping", warnings);
    const local = get(m, "LocalPath");
    if (typeof local !== "string") continue;
    if (isAbsolute(local) || isWindowsAbsolute(local)) {
      const absolute = resolve(local.replace(/\*.*$/, ""));
      if (!contentRoot || !inside(contentRoot, absolute)) {
        errors.push({
          code: "ABSOLUTE_PATH_OUTSIDE_ROOT",
          message: `${file}: LocalPath "${local}" is absolute and outside the content root. Use a path relative to ContentRoot.`,
        });
      }
    }
  }
  return typeof depotid === "string" ? depotid : undefined;
}

/** Lint an app_build VDF and the depot files it references. */
export function validateBuild(path: string, publicRepo = false): BuildValidation {
  const errors: Finding[] = [];
  const warnings: Finding[] = [];
  const result: BuildValidation = { path, ok: false, depots: [], errors, warnings };

  let root: VdfObject;
  try {
    root = readVdf(path);
  } catch (error) {
    if (error instanceof VdfParseError) {
      errors.push({ code: "PARSE_ERROR", message: `${path}: ${error.message}` });
      return result;
    }
    throw error;
  }
  const app = get(root, "AppBuild");
  if (!app || typeof app === "string") {
    errors.push({ code: "NOT_APP_BUILD", message: `${path}: the root key must be "AppBuild" (is this a depot file?).` });
    return result;
  }

  checkStrings(app, path, errors);
  checkKeys(app, APP_KEYS, path, "AppBuild", warnings);

  const appid = get(app, "AppID");
  if (typeof appid !== "string" || !appid) {
    errors.push({ code: "MISSING_APPID", message: `${path}: AppBuild has no AppID.` });
  } else {
    result.appid = appid;
    if (publicRepo && /^\d+$/.test(appid)) {
      errors.push({ code: "INLINE_ID", message: `${path}: AppID ${appid} is written inline; a public repo should use a \${NAME} placeholder.` });
    } else if (!/^\d+$/.test(appid) && !isPlaceholder(appid)) {
      errors.push({ code: "BAD_APPID", message: `${path}: AppID "${appid}" is neither a number nor a \${NAME} placeholder.` });
    }
  }

  const setLive = get(app, "SetLive");
  result.set_live = typeof setLive === "string" ? setLive : "";
  if (result.set_live && PROTECTED_BRANCHES.has(result.set_live.toLowerCase())) {
    errors.push({
      code: "SETLIVE_DEFAULT",
      message: `${path}: SetLive "${result.set_live}" would ship to every player. Set live on a named beta branch and promote in Steamworks.`,
    });
  }
  const preview = get(app, "Preview");
  result.preview = preview === "1";
  if (preview !== "1") {
    warnings.push({ code: "PREVIEW_OFF", message: `${path}: Preview is ${preview === undefined ? "missing" : `"${preview}"`}, so a run uploads for real.` });
  }

  const baseDir = dirname(resolve(path));
  const contentRootValue = get(app, "ContentRoot");
  const contentRoot =
    typeof contentRootValue === "string" && contentRootValue
      ? resolve(baseDir, contentRootValue.replace(/\\/g, "/"))
      : undefined;
  if (!contentRoot) warnings.push({ code: "NO_CONTENTROOT", message: `${path}: no ContentRoot; SteamPipe uses the build file's folder.` });

  const depots = get(app, "Depots");
  if (!depots || typeof depots === "string" || depots.length === 0) {
    errors.push({ code: "NO_DEPOTS", message: `${path}: AppBuild has no Depots.` });
  } else {
    for (const [id, value] of depots as Array<[string, VdfValue]>) {
      if (typeof value !== "string") {
        // Depot config written inline in the app file.
        const found = checkDepot(value, path, contentRoot, publicRepo, errors, warnings);
        result.depots.push({ depotid: found ?? id });
        continue;
      }
      const depotPath = join(baseDir, value.replace(/\\/g, "/"));
      let depotRoot: VdfObject;
      try {
        depotRoot = readVdf(depotPath);
      } catch (error) {
        if (error instanceof VdfParseError) {
          errors.push({ code: "PARSE_ERROR", message: `${value}: ${error.message}` });
        } else if (error instanceof LocalPathError) {
          errors.push({ code: "DEPOT_FILE_MISSING", message: `Depot ${id}: ${value} cannot be read (${error.message}).` });
        } else {
          throw error;
        }
        result.depots.push({ depotid: id, file: value });
        continue;
      }
      const depot = get(depotRoot, "DepotBuildConfig");
      if (!depot || typeof depot === "string") {
        errors.push({ code: "DEPOT_ROOT_KEY", message: `${value}: the root key must be "DepotBuildConfig".` });
        result.depots.push({ depotid: id, file: value });
        continue;
      }
      const found = checkDepot(depot, value, contentRoot, publicRepo, errors, warnings);
      if (found && found !== id) {
        errors.push({ code: "DEPOT_ID_MISMATCH", message: `Depots lists ${id} for ${value}, but that file says DepotID ${found}.` });
      }
      result.depots.push({ depotid: id, file: value });
    }
  }

  result.ok = errors.length === 0;
  return result;
}
