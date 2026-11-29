import { describe, it, expect, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseVdf, stringifyVdf, get, VdfParseError } from "../../build/vdf.js";
import { generateBuild, globToRegExp, BuildConfigError, writeBuildFiles } from "../../build/generate.js";
import { validateBuild } from "../../build/validate.js";
import { registeredTools } from "./harness.js";

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "steam-build-"));
  dirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tree(root: string, files: string[]): void {
  for (const f of files) {
    const p = join(root, f);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, "x");
  }
}

describe("VDF reader and writer (#60)", () => {
  it("reads Valve's sample layout, keeping a trailing backslash before the quote", () => {
    const obj = parseVdf(`"AppBuild"
{
	"AppID" "1000" // your AppID
	"ContentRoot" "..\\content\\"
	"Depots"
	{
		"1001" "depot_build_1001.vdf"
	}
}`);
    const app = get(obj, "appbuild") as Array<[string, unknown]>;
    expect(get(app as never, "ContentRoot")).toBe("..\\content\\");
    expect(get(get(app as never, "Depots") as never, "1001")).toBe("depot_build_1001.vdf");
  });

  it("round-trips, keeps repeated keys, and reports the line of a syntax error", () => {
    const obj = parseVdf('"D" { "FileExclusion" "*.pdb" "FileExclusion" "*.log" }');
    expect(parseVdf(stringifyVdf(obj))).toEqual(obj);
    expect(() => parseVdf('"A"\n{\n"B" "1"\n')).toThrow(VdfParseError);
    expect(() => parseVdf('"A"\n{\n"B" "unterminated\n}')).toThrow(/line 3/);
  });
});

describe("steam_generateBuildConfig rules (#60)", () => {
  const base = { appid: 480, content_root: "C:\\Builds\\Game\\Windows", depots: [{ depotid: 481 }] };

  it("writes the default layout: Windows backslashes, DepotBuildConfig, Preview on, no SetLive", () => {
    const b = generateBuild(base);
    expect(b.app_build_file).toBe("app_build_480.vdf");
    expect(b.files.map((f) => f.name)).toEqual(["app_build_480.vdf", "depot_build_481.vdf"]);
    expect(b.files[0].content).toBe(
      [
        '"AppBuild"',
        "{",
        '\t"AppID"\t"480"',
        '\t"Desc"\t""',
        '\t"ContentRoot"\t"C:\\Builds\\Game\\Windows\\"',
        '\t"BuildOutput"\t"..\\output\\"',
        '\t"Preview"\t"1"',
        '\t"SetLive"\t""',
        '\t"Depots"',
        "\t{",
        '\t\t"481"\t"depot_build_481.vdf"',
        "\t}",
        "}",
        "",
      ].join("\n"),
    );
    expect(b.files[1].content).toBe(
      [
        '"DepotBuildConfig"',
        "{",
        '\t"DepotID"\t"481"',
        '\t"FileMapping"',
        "\t{",
        '\t\t"LocalPath"\t"*"',
        '\t\t"DepotPath"\t"."',
        '\t\t"recursive"\t"1"',
        "\t}",
        '\t"FileExclusion"\t"steam_appid.txt"',
        '\t"FileExclusion"\t"*.log"',
        '\t"FileExclusion"\t"*.pdb"',
        "}",
        "",
      ].join("\n"),
    );
    // Never a doubled backslash, never ContentRoot in a depot file.
    for (const f of b.files) expect(f.content).not.toContain("\\\\");
    expect(b.files[1].content).not.toContain("ContentRoot");
  });

  it("collapses doubled separators and uses forward slashes for POSIX roots", () => {
    expect(generateBuild({ ...base, content_root: "C:\\\\Builds\\\\Game" }).files[0].content).toContain('"C:\\Builds\\Game\\"');
    const posix = generateBuild({ ...base, content_root: "../build//linux", depots: [{ depotid: 482, local_path: "bin/", platform: "linux" }] });
    expect(posix.files[0].content).toContain('"ContentRoot"\t"../build/linux/"');
    expect(posix.files[1].content).toContain('"LocalPath"\t"bin/*"');
  });

  it("adds the Unreal exclusions with the root's separator and warns on a non-platform content root", () => {
    const b = generateBuild({ ...base, preset: "unreal", content_root: "C:\\Proj\\Saved\\StagedBuilds" });
    const depot = b.files[1].content;
    for (const p of ["Saved\\*", "*\\Saved\\*", "Intermediate\\*", "*\\Intermediate\\*", "*.debug", "*.sym", "Manifest_DebugFiles_*.txt"]) {
      expect(depot).toContain(`"FileExclusion"\t"${p}"`);
    }
    expect(b.warnings.map((w) => w.code)).toContain("UNREAL_CONTENT_ROOT");
    expect(generateBuild({ ...base, preset: "unreal" }).warnings.map((w) => w.code)).not.toContain("UNREAL_CONTENT_ROOT");
  });

  it("uses env placeholders instead of inline IDs", () => {
    const b = generateBuild({ appid_env: "STEAM_APPID", content_root: "content", depots: [{ depotid_env: "STEAM_DEPOT_WIN" }] });
    expect(b.files.map((f) => f.name)).toEqual(["app_build.vdf", "depot_build_STEAM_DEPOT_WIN.vdf"]);
    expect(b.files[0].content).toContain('"AppID"\t"${STEAM_APPID}"');
    expect(b.files[0].content).toContain('"${STEAM_DEPOT_WIN}"\t"depot_build_STEAM_DEPOT_WIN.vdf"');
    expect(b.files[1].content).toContain('"DepotID"\t"${STEAM_DEPOT_WIN}"');
    expect(b.notes?.[0]).toContain("placeholders");
  });

  it("sets SetLive for a beta branch and refuses default and public", () => {
    expect(generateBuild({ ...base, branch: "development" }).files[0].content).toContain('"SetLive"\t"development"');
    for (const branch of ["default", "Default", "public"]) {
      expect(() => generateBuild({ ...base, branch })).toThrow(BuildConfigError);
    }
  });

  it("refuses ambiguous IDs, duplicate depots, quotes, and paths outside the content root", () => {
    expect(() => generateBuild({ ...base, appid_env: "X" })).toThrow(/exactly one of appid/);
    expect(() => generateBuild({ ...base, depots: [{ depotid: 1 }, { depotid: 1 }] })).toThrow(/different depot/);
    expect(() => generateBuild({ ...base, description: 'say "hi"' })).toThrow(/double quote/);
    expect(() => generateBuild({ ...base, depots: [{ depotid: 1, local_path: "..\\other" }] })).toThrow(/inside content_root/);
    expect(() => generateBuild({ ...base, content_root: "\\\\server\\share\\build" })).toThrow(/UNC/);
  });

  it("matches SteamPipe wildcards across folders, case-insensitively", () => {
    expect(globToRegExp("*.pdb").test("Binaries/Win64/Game.PDB")).toBe(true);
    expect(globToRegExp("steam_appid.txt").test("sub/steam_appid.txt")).toBe(false);
    expect(globToRegExp("*\\Saved\\*").test("Game/Saved/Logs/a.txt")).toBe(true);
  });

  it("previews the mapping from the real folder and flags symbols, a missing exe, and over-exclusion", () => {
    const root = tempDir();
    tree(root, ["Game.exe", "steam_appid.txt", "Game.pdb", "Binaries/Win64/Game-Win64.pdb.debug", "Content/Paks/a.pak", "Saved/Logs/run.log", "linux/game.x86_64", "linux/game.debug"]);
    const b = generateBuild({
      appid: 480,
      content_root: root,
      depots: [{ depotid: 481, excludes: ["linux/*"] }, { depotid: 482, local_path: "linux", platform: "linux" }],
      project_dir: tempDir(),
    });
    const win = b.mapping.find((m) => m.depot === "481")!;
    expect(win.files).toEqual(["Binaries/Win64/Game-Win64.pdb.debug", "Content/Paks/a.pak", "Game.exe"]);
    expect(win.excluded_count).toBe(5);
    const linux = b.mapping.find((m) => m.depot === "482")!;
    expect(linux.files).toEqual(["game.debug", "game.x86_64"]);
    const codes = b.warnings.map((w) => `${w.code}:${w.depot ?? ""}`);
    expect(codes).toContain("DEBUG_SYMBOLS_INCLUDED:481");
    expect(codes).toContain("DEBUG_SYMBOLS_INCLUDED:482");
    expect(codes).toContain("CONTENT_ROOT_OUTSIDE_PROJECT:");
    expect(codes).not.toContain("NO_EXECUTABLE:481");

    const noExe = generateBuild({ appid: 1, content_root: root, depots: [{ depotid: 2, local_path: "Content" }] });
    expect(noExe.warnings.map((w) => w.code)).toContain("NO_EXECUTABLE");
    const everything = generateBuild({ appid: 1, content_root: root, depots: [{ depotid: 2, excludes: ["*"] }] });
    expect(everything.errors.map((e) => e.code)).toEqual(["EXCLUDES_EVERYTHING"]);
    const missing = generateBuild({ appid: 1, content_root: join(root, "nope"), depots: [{ depotid: 2 }] });
    expect(missing.warnings.map((w) => w.code)).toContain("CONTENT_ROOT_MISSING");
    expect(missing.mapping).toEqual([]);
  });

  it("writes files only into an existing folder and never through a link", () => {
    const out = tempDir();
    const b = generateBuild(base);
    const written = writeBuildFiles(out, b.files);
    expect(written).toHaveLength(2);
    expect(readFileSync(join(out, "app_build_480.vdf"), "utf8")).toBe(b.files[0].content);
    expect(() => writeBuildFiles(join(out, "missing"), b.files)).toThrow();
    try {
      symlinkSync(join(out, "app_build_480.vdf"), join(out, "link.vdf"));
    } catch {
      return; // Creating links needs extra rights on some Windows setups.
    }
    expect(() => writeBuildFiles(out, [{ name: "link.vdf", content: "x" }])).toThrow(/not a regular file/);
  });
});

describe("steam_validateBuildConfig codes (#60)", () => {
  function files(map: Record<string, string>): string {
    const d = tempDir();
    for (const [name, content] of Object.entries(map)) writeFileSync(join(d, name), content);
    return d;
  }
  const depot = (id = "481", extra = "") =>
    `"DepotBuildConfig"\n{\n"DepotID" "${id}"\n"FileMapping"\n{\n"LocalPath" "*"\n"DepotPath" "."\n"recursive" "1"\n}\n${extra}}\n`;
  const app = (extra = "", depots = '"481" "depot_build_481.vdf"', setLive = "", preview = '"Preview" "1"') =>
    `"AppBuild"\n{\n"AppID" "480"\n"ContentRoot" "..\\content\\"\n${preview}\n"SetLive" "${setLive}"\n"Depots"\n{\n${depots}\n}\n${extra}}\n`;
  const codes = (r: ReturnType<typeof validateBuild>) => ({ errors: r.errors.map((e) => e.code), warnings: r.warnings.map((w) => w.code) });

  it("passes a generated build", () => {
    const d = tempDir();
    writeBuildFiles(d, generateBuild({ appid: 480, content_root: "..\\content", depots: [{ depotid: 481 }] }).files);
    const r = validateBuild(join(d, "app_build_480.vdf"));
    expect(codes(r)).toEqual({ errors: [], warnings: [] });
    expect(r).toMatchObject({ ok: true, appid: "480", preview: true, set_live: "", depots: [{ depotid: "481", file: "depot_build_481.vdf" }] });
  });

  it.each([
    ["PARSE_ERROR", { "a.vdf": '"AppBuild" {' }],
    ["NOT_APP_BUILD", { "a.vdf": depot() }],
    ["DEPOT_ROOT_KEY", { "a.vdf": app(), "depot_build_481.vdf": '"Depot" { "DepotID" "481" }' }],
    ["MISSING_APPID", { "a.vdf": app().replace('"AppID" "480"', ""), "depot_build_481.vdf": depot() }],
    ["BAD_APPID", { "a.vdf": app().replace('"480"', '"abc"'), "depot_build_481.vdf": depot() }],
    ["MISSING_DEPOTID", { "a.vdf": app(), "depot_build_481.vdf": depot().replace('"DepotID" "481"', "") }],
    ["DEPOT_ID_MISMATCH", { "a.vdf": app(), "depot_build_481.vdf": depot("999") }],
    ["NO_DEPOTS", { "a.vdf": app("", "") }],
    ["DEPOT_FILE_MISSING", { "a.vdf": app() }],
    ["NO_FILE_MAPPING", { "a.vdf": app(), "depot_build_481.vdf": '"DepotBuildConfig" { "DepotID" "481" }' }],
    ["DOUBLED_BACKSLASH", { "a.vdf": app().replace("..\\content\\", "..\\\\content\\\\"), "depot_build_481.vdf": depot() }],
    ["ABSOLUTE_PATH_OUTSIDE_ROOT", { "a.vdf": app(), "depot_build_481.vdf": depot().replace('"LocalPath" "*"', '"LocalPath" "C:\\Elsewhere\\*"') }],
    ["SETLIVE_DEFAULT", { "a.vdf": app("", undefined, "default"), "depot_build_481.vdf": depot() }],
  ])("reports %s", (code, map) => {
    const r = validateBuild(join(files(map), "a.vdf"));
    expect(codes(r).errors).toContain(code);
    expect(r.ok).toBe(false);
  });

  it.each([
    ["UNKNOWN_KEY", { "a.vdf": app('"Bogus" "1"\n'), "depot_build_481.vdf": depot() }],
    ["CONTENTROOT_IN_DEPOT", { "a.vdf": app(), "depot_build_481.vdf": depot("481", '"ContentRoot" "x"\n') }],
    ["PREVIEW_OFF", { "a.vdf": app("", undefined, "", '"Preview" "0"'), "depot_build_481.vdf": depot() }],
    ["NO_CONTENTROOT", { "a.vdf": app().replace('"ContentRoot" "..\\content\\"', ""), "depot_build_481.vdf": depot() }],
  ])("warns %s", (code, map) => {
    const r = validateBuild(join(files(map), "a.vdf"));
    expect(codes(r).warnings).toContain(code);
    expect(r.ok).toBe(true);
  });

  it("flags inline IDs only for a public repo, and accepts placeholders there", () => {
    const d = files({ "a.vdf": app(), "depot_build_481.vdf": depot() });
    expect(codes(validateBuild(join(d, "a.vdf"))).errors).toEqual([]);
    expect(codes(validateBuild(join(d, "a.vdf"), true)).errors).toEqual(["INLINE_ID", "INLINE_ID"]);
    const p = files({
      "a.vdf": app().replace('"480"', '"${STEAM_APPID}"').replace('"481" "depot', '"${STEAM_DEPOT}" "depot'),
      "depot_build_481.vdf": depot("${STEAM_DEPOT}"),
    });
    expect(codes(validateBuild(join(p, "a.vdf"), true)).errors).toEqual([]);
  });

  it("returns isError for a missing file through the tool", async () => {
    const tool = registeredTools().get("steam_validateBuildConfig")!;
    const result = await tool.handler({ path: join(tempDir(), "none.vdf") });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("not found");
  });
});
