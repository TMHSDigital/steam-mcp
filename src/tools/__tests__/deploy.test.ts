import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, utimesSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const runSteamcmdMock = vi.hoisted(() => vi.fn());
vi.mock("../../build/steamcmd.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../build/steamcmd.js")>();
  return { ...real, runSteamcmd: runSteamcmdMock };
});

import { registeredTools } from "./harness.js";
import { parseSteamcmdOutput, renderBuild, runGates, appendLedger } from "../../build/steamcmd.js";
import { AGENT_MARKERS, refuseLiveDeploy } from "../../build/deploy.js";
import { generateBuild, writeBuildFiles } from "../../build/generate.js";

const tools = registeredTools();
const upload = tools.get("steam_runSteamPipeUpload")!.handler;
const setLive = tools.get("steam_setAppBuildLive")!.handler;

const FAKE = fileURLToPath(new URL("./fixtures/fake-steamcmd.mjs", import.meta.url));

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "steam-deploy-"));
  dirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A build folder with a content root and generated VDFs; returns the app build path. */
function buildDir(opts: { branch?: string; preview?: boolean; env?: boolean } = {}): string {
  const d = tempDir();
  mkdirSync(join(d, "content"));
  writeFileSync(join(d, "content", "Game.exe"), "x");
  const build = generateBuild({
    ...(opts.env ? { appid_env: "TEST_APPID" } : { appid: 480 }),
    content_root: "content",
    depots: [opts.env ? { depotid_env: "TEST_DEPOT" } : { depotid: 481 }],
    branch: opts.branch,
    preview: opts.preview,
  });
  writeBuildFiles(d, build.files);
  return join(d, build.app_build_file);
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

/** Betas for GetAppBetas; records POSTs. */
function partnerFetch(betas: Record<string, unknown> = { public: { BuildID: 1 }, development: { BuildID: 41 } }, postBody: unknown = { response: { result: 1 } }) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") return json(postBody);
    if (new URL(url).pathname.includes("GetAppBetas")) return json({ response: { result: 1, betas } });
    return json({}, 404);
  });
}

beforeEach(() => {
  // Tests may run inside an agent session; clear its markers so each test sets its own.
  for (const m of AGENT_MARKERS) vi.stubEnv(m, "");
  vi.stubEnv("STEAM_MCP_ENABLE_DEPLOY", "");
  vi.stubEnv("STEAM_MCP_ALLOW_AGENT_DEPLOY", "");
  vi.stubEnv("STEAM_BUILD_ACCOUNT", "");
  vi.stubEnv("STEAM_API_KEY", "");
  vi.stubEnv("STEAMCMD_PATH", "");
  runSteamcmdMock.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function enableLive() {
  vi.stubEnv("STEAM_MCP_ENABLE_DEPLOY", "1");
  vi.stubEnv("STEAM_BUILD_ACCOUNT", "builder");
  vi.stubEnv("STEAM_API_KEY", "PUBKEY_NOT_REAL");
}

describe("steamcmd output parsing (#60)", () => {
  it("accepts a run with a BuildID and no ERROR!, and reads depot manifests", () => {
    const r = parseSteamcmdOutput(
      "Successfully finished depot 481 build (manifest 7744112233445566778)\nManifest ID: 1234567 for depot 482\nSuccessfully finished AppID 480 build (BuildID 12345678).",
      0,
      false,
    );
    expect(r).toMatchObject({ ok: true, build_id: "12345678", depot_manifests: { "481": "7744112233445566778", "482": "1234567" } });
  });

  it("does not trust exit code 0: ERROR! lines or a missing BuildID fail the run", () => {
    expect(parseSteamcmdOutput("ERROR! Failed to commit build", 0, false)).toMatchObject({ ok: false, error_lines: ["ERROR! Failed to commit build"] });
    const none = parseSteamcmdOutput("App build finished.", 0, false);
    expect(none.ok).toBe(false);
    expect(none.hints.join(" ")).toContain("no BuildID");
    expect(parseSteamcmdOutput("finished (BuildID 0)", 0, false).ok).toBe(false);
  });

  it("allows a preview run without a BuildID, and explains wrong branches, logins, and timeouts", () => {
    expect(parseSteamcmdOutput("Preview build only", 0, true).ok).toBe(true);
    expect(parseSteamcmdOutput("ERROR! Failed to commit", 5, false).hints.join(" ")).toContain("branch name is wrong");
    expect(parseSteamcmdOutput("Cached credentials not found.\npassword:", 5, false).hints.join(" ")).toContain("never passes a password");
    expect(parseSteamcmdOutput("", null, false).hints.join(" ")).toContain("time limit");
  });
});

describe("fake steamcmd transcripts through the real runner (#60)", () => {
  it.each([
    ["success", true],
    ["error-exit-0", false],
    ["no-buildid", false],
    ["wrong-branch", false],
    ["login", false],
  ] as const)("%s -> ok=%s", async (mode, ok) => {
    const { runSteamcmd } = await vi.importActual<typeof import("../../build/steamcmd.js")>("../../build/steamcmd.js");
    vi.stubEnv("FAKE_STEAMCMD_MODE", mode);
    const run = await runSteamcmd(process.execPath, [FAKE, "+login", "builder", "+run_app_build", "x.vdf", "+quit"], 30_000);
    expect(run.output).toContain("+run_app_build x.vdf");
    expect(parseSteamcmdOutput(run.output, run.exitCode, false).ok).toBe(ok);
  });

  it("reports a command that cannot start as an ERROR!", async () => {
    const { runSteamcmd } = await vi.importActual<typeof import("../../build/steamcmd.js")>("../../build/steamcmd.js");
    const run = await runSteamcmd(join(tempDir(), "no-such-steamcmd"), [], 5_000);
    expect(parseSteamcmdOutput(run.output, run.exitCode, false).error_lines[0]).toContain("could not start");
  });
});

describe("rendering and gates (#60)", () => {
  it("fills ${NAME} IDs into a temp copy with absolute paths, leaving the originals alone", () => {
    const app = buildDir({ env: true, branch: "development" });
    expect(() => renderBuild(app, {})).toThrow(/TEST_APPID, TEST_DEPOT/);
    expect(() => renderBuild(app, { TEST_APPID: "abc", TEST_DEPOT: "481" })).toThrow(/numeric/);
    const r = renderBuild(app, { TEST_APPID: "480", TEST_DEPOT: "481" });
    try {
      expect(r).toMatchObject({ appid: "480", set_live: "development", preview: true, depots: ["481"] });
      const text = readFileSync(r.app_build_path, "utf8");
      expect(text).toContain('"AppID"\t"480"');
      expect(text).toContain(join(app, "..", "content"));
      expect(readFileSync(join(r.dir, "depot_build_481.vdf"), "utf8")).toContain('"DepotID"\t"481"');
      expect(readFileSync(app, "utf8")).toContain("${TEST_APPID}");
    } finally {
      r.cleanup();
    }
    expect(existsSync(r.dir)).toBe(false);
  });

  it("runs only the gates asked for, each with a result", async () => {
    const d = tempDir();
    const ledger = join(d, "BUILDS.md");
    writeFileSync(ledger, "| 2026-11-01 | 1.2.0 | 999 | development |\n");
    const content = join(d, "content");
    mkdirSync(content);
    const old = new Date(Date.now() - 3 * 3600_000);
    utimesSync(content, old, old);

    expect(await runGates({}, content)).toEqual([]);
    const results = await runGates(
      { project_dir: d, require_clean_git: true, require_head_pushed: true, ledger_path: ledger, version: "1.2.0", max_staging_age_minutes: 60 },
      content,
    );
    expect(Object.fromEntries(results.map((g) => [g.gate, g.passed]))).toEqual({
      clean_git: false,
      head_pushed: false,
      version_unshipped: false,
      fresh_staging: false,
    });
    expect((await runGates({ ledger_path: ledger, version: "1.2" }, content))[0].passed).toBe(true);
    expect((await runGates({ ledger_path: join(d, "none.md"), version: "1.0" }, content))[0].passed).toBe(true);
    expect((await runGates({ version: "1.0" }, content))[0].detail).toContain("ledger_path is required");
    expect((await runGates({ require_clean_git: true }, content))[0].detail).toContain("project_dir is required");
  });

  it("passes clean_git in a clean repo root and fails it with a change (#60)", async () => {
    const d = tempDir();
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", d, "-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args], { stdio: "ignore" });
    git("init", "-q");
    writeFileSync(join(d, "a.txt"), "1");
    git("add", "a.txt");
    git("commit", "-q", "-m", "init");
    const clean = await runGates({ project_dir: d, require_clean_git: true, require_head_pushed: true }, undefined);
    expect(clean.map((g) => [g.gate, g.passed])).toEqual([["clean_git", true], ["head_pushed", false]]);
    writeFileSync(join(d, "a.txt"), "2");
    expect((await runGates({ project_dir: d, require_clean_git: true }, undefined))[0]).toMatchObject({ passed: false, detail: "1 uncommitted change(s)" });
    // A repository's config cannot make the gate run a command.
    const marker = join(d, "ran.txt");
    git("config", "core.fsmonitor", `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')"`);
    await runGates({ project_dir: d, require_clean_git: true }, undefined);
    expect(existsSync(marker)).toBe(false);
  }, 20_000);

  it("appends to the ledger, creating it if needed", () => {
    const d = tempDir();
    const p = join(d, "BUILDS.md");
    appendLedger(p, "| a |");
    appendLedger(p, "| b |");
    expect(readFileSync(p, "utf8")).toBe("| a |\n| b |\n");
  });

  it("refuses live deploys without the env switch, and from agent sessions unless allowed", () => {
    expect(refuseLiveDeploy({})).toContain("STEAM_MCP_ENABLE_DEPLOY=1");
    expect(refuseLiveDeploy({ STEAM_MCP_ENABLE_DEPLOY: "1", CLAUDECODE: "1" })).toContain("CLAUDECODE");
    expect(refuseLiveDeploy({ STEAM_MCP_ENABLE_DEPLOY: "1", CLAUDECODE: "1", STEAM_MCP_ALLOW_AGENT_DEPLOY: "1" })).toBeNull();
    expect(refuseLiveDeploy({ STEAM_MCP_ENABLE_DEPLOY: "1" })).toBeNull();
  });
});

describe("steam_runSteamPipeUpload (#60)", () => {
  const ok = { exitCode: 0, ms: 4200, output: "Successfully finished depot 481 build (manifest 7744112233445566778)\nSuccessfully finished AppID 480 build (BuildID 12345678)." };

  it("dry run lints, renders, checks gates, and runs nothing", async () => {
    const app = buildDir({ branch: "development" });
    vi.stubGlobal("fetch", vi.fn());
    const result = await upload({ app_build_path: app });
    const body = JSON.parse(result.content[0].text);
    expect(body).toMatchObject({
      dry_run: true,
      would_run: { appid: "480", depots: ["481"], preview: true, set_live: "development" },
      branch: { name: "development", exists: "not checked" },
      ready: false,
    });
    expect(body.would_run.command).toBe("steamcmd +login <STEAM_BUILD_ACCOUNT> +run_app_build <rendered app_build.vdf> +quit");
    expect(runSteamcmdMock).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("dry run checks the branch when a key is set", async () => {
    vi.stubEnv("STEAM_API_KEY", "PUBKEY_NOT_REAL");
    vi.stubEnv("STEAM_BUILD_ACCOUNT", "builder");
    vi.stubGlobal("fetch", partnerFetch());
    const good = JSON.parse((await upload({ app_build_path: buildDir({ branch: "development" }) })).content[0].text);
    expect(good).toMatchObject({ branch: { name: "development", exists: true, current_build: 41 }, ready: true });
    const bad = JSON.parse((await upload({ app_build_path: buildDir({ branch: "dev" }) })).content[0].text);
    expect(bad).toMatchObject({ branch: { exists: false }, ready: false });
  });

  it("needs confirm, the env switch, and no agent marker before running anything", async () => {
    const app = buildDir();
    expect((await upload({ app_build_path: app, dry_run: false })).content[0].text).toContain("[CONFIRM_REQUIRED]");
    expect((await upload({ app_build_path: app, dry_run: false, confirm: true })).content[0].text).toContain("STEAM_MCP_ENABLE_DEPLOY=1");
    enableLive();
    vi.stubEnv("CLAUDECODE", "1");
    expect((await upload({ app_build_path: app, dry_run: false, confirm: true })).content[0].text).toContain("agent session");
    expect(runSteamcmdMock).not.toHaveBeenCalled();
  });

  it("refuses lint errors (SetLive default) and a missing account", async () => {
    const app = buildDir();
    writeFileSync(app, readFileSync(app, "utf8").replace('"SetLive"\t""', '"SetLive"\t"default"'));
    expect((await upload({ app_build_path: app })).content[0].text).toContain("SETLIVE_DEFAULT");
    vi.stubEnv("STEAM_MCP_ENABLE_DEPLOY", "1");
    const noAccount = await upload({ app_build_path: buildDir(), dry_run: false, confirm: true });
    expect(noAccount.content[0].text).toContain("STEAM_BUILD_ACCOUNT");
    expect(runSteamcmdMock).not.toHaveBeenCalled();
  });

  it("refuses a branch the app does not have, and failed gates, before running", async () => {
    enableLive();
    vi.stubGlobal("fetch", partnerFetch());
    const wrong = await upload({ app_build_path: buildDir({ branch: "dev" }), dry_run: false, confirm: true });
    expect(wrong.content[0].text).toContain('no beta branch named "dev" (it has: development)');
    const d = tempDir();
    writeFileSync(join(d, "BUILDS.md"), "| 1.0.0 |\n");
    const gated = await upload({ app_build_path: buildDir(), dry_run: false, confirm: true, ledger_path: join(d, "BUILDS.md"), version: "1.0.0" });
    expect(gated.content[0].text).toContain("version_unshipped");
    expect(runSteamcmdMock).not.toHaveBeenCalled();
  });

  it("uploads with the rendered file and cached login, returns the BuildID, and appends the ledger", async () => {
    enableLive();
    vi.stubEnv("STEAM_MCP_ALLOW_AGENT_DEPLOY", "1");
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("TEST_APPID", "480");
    vi.stubEnv("TEST_DEPOT", "481");
    vi.stubEnv("STEAMCMD_PATH", "/opt/steamcmd/steamcmd.sh");
    vi.stubGlobal("fetch", partnerFetch());
    let rendered = "";
    runSteamcmdMock.mockImplementation(async (_cmd: string, args: string[]) => {
      rendered = readFileSync(args[3], "utf8");
      return ok;
    });
    const d = tempDir();
    const ledger = join(d, "BUILDS.md");
    const result = await upload({
      app_build_path: buildDir({ env: true, branch: "development", preview: false }),
      dry_run: false,
      confirm: true,
      ledger_path: ledger,
      version: "1.3.0",
    });
    const body = JSON.parse(result.content[0].text);
    expect(body).toMatchObject({ success: true, preview: false, build_id: "12345678", appid: "480", branch: "development", depot_manifests: { "481": "7744112233445566778" }, duration_s: 4 });
    const [cmd, args] = runSteamcmdMock.mock.calls[0];
    expect(cmd).toBe("/opt/steamcmd/steamcmd.sh");
    expect(args).toEqual(["+login", "builder", "+run_app_build", expect.stringContaining("app_build.vdf"), "+quit"]);
    expect(args.join(" ")).not.toMatch(/password/i);
    expect(rendered).toContain('"AppID"\t"480"');
    expect(existsSync(args[3])).toBe(false); // temp copy removed
    expect(readFileSync(ledger, "utf8")).toMatch(/^\| \d{4}-\d{2}-\d{2} \| 1\.3\.0 \| 12345678 \| development \| 481:7744112233445566778 \| 4s \|\n$/);
  });

  it("fails on ERROR! with exit 0 and shows the hint and tail", async () => {
    enableLive();
    runSteamcmdMock.mockResolvedValue({ exitCode: 0, ms: 10, output: "ERROR! Failed to commit build for AppID 480 : Failed to commit" });
    const result = await upload({ app_build_path: buildDir({ preview: false }), dry_run: false, confirm: true });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("branch name is wrong");
  });
});

describe("steam_setAppBuildLive (#60)", () => {
  it("refuses default and public, even in a dry run", async () => {
    for (const branch of ["default", "public", "Public"]) {
      const r = await setLive({ appid: 480, buildid: 5, branch });
      expect(r.isError, branch).toBe(true);
      expect(r.content[0].text).toContain("human action");
    }
  });

  it("dry run shows the current build on the branch when a key is set, and sends nothing", async () => {
    vi.stubEnv("STEAM_API_KEY", "PUBKEY_NOT_REAL");
    const fetchMock = partnerFetch();
    vi.stubGlobal("fetch", fetchMock);
    const text = (await setLive({ appid: 480, buildid: 50, branch: "development" })).content[0].text;
    expect(JSON.parse(text).would_send).toMatchObject({
      method: "POST",
      endpoint: "/ISteamApps/SetAppBuildLive/v2/",
      params: { appid: 480, buildid: 50, betakey: "development" },
      current_build_on_branch: { checked: true, build_id: 41 },
      new_build: 50,
    });
    expect(fetchMock.mock.calls.every(([, init]) => init?.method !== "POST")).toBe(true);
  });

  it("live: gated by the env switch and agent rule, checks the branch, then POSTs v2", async () => {
    expect((await setLive({ appid: 480, buildid: 50, branch: "development", dry_run: false, confirm: true })).content[0].text).toContain("STEAM_MCP_ENABLE_DEPLOY");
    enableLive();
    const fetchMock = partnerFetch();
    vi.stubGlobal("fetch", fetchMock);
    expect((await setLive({ appid: 480, buildid: 50, branch: "beta2", dry_run: false, confirm: true })).content[0].text).toContain('no beta branch named "beta2"');

    const r = await setLive({ appid: 480, buildid: 50, branch: "development", description: "RC1", dry_run: false, confirm: true });
    expect(JSON.parse(r.content[0].text)).toMatchObject({ success: true, buildid: 50, branch: "development" });
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(new URL(post[0] as string).pathname).toBe("/ISteamApps/SetAppBuildLive/v2/");
    const body = new URLSearchParams(String(post[1]!.body));
    expect(Object.fromEntries(body)).toEqual({ key: "PUBKEY_NOT_REAL", appid: "480", buildid: "50", betakey: "development", description: "RC1" });
  });

  it("reports a non-1 result", async () => {
    enableLive();
    vi.stubGlobal("fetch", partnerFetch(undefined, { response: { result: 8, message: "Invalid build" } }));
    const r = await setLive({ appid: 480, buildid: 50, branch: "development", dry_run: false, confirm: true });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("result 8: Invalid build");
  });
});
