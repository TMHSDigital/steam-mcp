import { describe, it, expect, vi, afterEach } from "vitest";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerPrompts, lastCompleteDays } from "../../prompts.js";
import { registerResources } from "../../resources.js";
import { registeredTools, jsonFetch } from "./harness.js";
import { toolNamesFor, TOOLSET_NAMES, DEFAULT_TOOLSETS, type ToolsetName } from "../index.js";

type PromptCb = (args: Record<string, string>) => { messages: Array<{ content: { text: string } }> };
type ResourceCb = (uri: URL, vars?: Record<string, string>) => Promise<{ contents: Array<{ text: string }> }> | { contents: Array<{ text: string }> };

const resources = new Map<string, ResourceCb>();

/** The prompts registered for a server with these tools. */
function promptsFor(available: ReadonlySet<string>) {
  const out = new Map<string, { argsSchema: z.ZodRawShape; cb: PromptCb }>();
  registerPrompts(
    {
      registerPrompt(name: string, config: { argsSchema: z.ZodRawShape }, cb: PromptCb) {
        out.set(name, { argsSchema: config.argsSchema, cb });
      },
    } as unknown as McpServer,
    available,
  );
  return out;
}

const prompts = promptsFor(toolNamesFor(TOOLSET_NAMES));

/** Tool names are camelCase (steam_getReviews), unlike feed names such as steam_community_announcements. */
const TOOL_NAME = /\bsteam_[a-z]+[A-Z]\w*/g;

registerResources({
  registerResource(_name: string, uri: string | { uriTemplate: { toString(): string } }, _meta: unknown, cb: ResourceCb) {
    resources.set(typeof uri === "string" ? uri : uri.uriTemplate.toString(), cb);
  },
} as unknown as McpServer);

const toolNames = new Set(registeredTools().keys());

describe("prompts", () => {
  it("registers the workflow prompts", () => {
    expect([...prompts.keys()].sort()).toEqual(
      ["achievement-health", "competitor-snapshot", "launch-readiness", "player-support", "regional-price-audit", "review-digest", "sales-report", "ship-a-build", "workshop-health"],
    );
  });

  it.each([
    ["competitor-snapshot", { appids: "413150,1145360" }],
    ["achievement-health", { appid: "440" }],
    ["review-digest", { appid: "440" }],
    ["review-digest", { appid: "440", since: "2026-11-20" }],
    ["regional-price-audit", { appid: "440" }],
    ["workshop-health", { appid: "4000" }],
    ["sales-report", { appid: "620", days: "14" }],
    ["launch-readiness", { dir: "./art", appid: "620" }],
    ["player-support", { player: "gabelogannewell", appid: "620" }],
    ["ship-a-build", { content_root: "Saved/StagedBuilds/Windows", branch: "development", preset: "unreal" }],
  ])("%s only names tools that exist", (name, args) => {
    const prompt = prompts.get(name)!;
    expect(z.object(prompt.argsSchema).safeParse(args).success).toBe(true);
    const text = prompt.cb(args).messages[0].content.text;
    const mentioned = text.match(TOOL_NAME) ?? [];
    expect(mentioned.length).toBeGreaterThan(0);
    for (const tool of mentioned) {
      expect(toolNames.has(tool), tool).toBe(true);
    }
  });

  // #125: a prompt is offered only when every tool it calls is loaded.
  const sampleArgs: Record<string, Record<string, string>> = {
    "competitor-snapshot": { appids: "413150,1145360" },
    "achievement-health": { appid: "440" },
    "review-digest": { appid: "440", since: "2026-11-20" },
    "regional-price-audit": { appid: "440" },
    "workshop-health": { appid: "4000" },
    "sales-report": { appid: "620" },
    "launch-readiness": { dir: "./art", appid: "620" },
    "player-support": { player: "76561197960287930", appid: "620" },
    "ship-a-build": { content_root: "build/Windows", branch: "development" },
  };

  it.each<[string, ToolsetName[]]>([
    ["all", TOOLSET_NAMES],
    ["default", DEFAULT_TOOLSETS],
    ["store", ["store"]],
    ["HTTP default (no opt-ins)", ["store", "community", "publisher", "sdk"]],
    ["community", ["community"]],
    ["publisher", ["publisher"]],
    ["assets", ["assets"]],
  ])("with toolsets %s, registered prompts only mention registered tools", (_label, selection) => {
    const available = toolNamesFor(selection);
    for (const [name, prompt] of promptsFor(available)) {
      const text = prompt.cb(sampleArgs[name]).messages[0].content.text;
      for (const tool of text.match(TOOL_NAME) ?? []) {
        expect(available.has(tool), `${name} mentions ${tool}`).toBe(true);
      }
    }
  });

  it("hides prompts whose toolsets are off", () => {
    expect([...promptsFor(toolNamesFor(["store"])).keys()].sort()).toEqual([
      "competitor-snapshot",
      "regional-price-audit",
      "review-digest",
    ]);
    expect(promptsFor(new Set()).size).toBe(0);
    expect(Object.keys(sampleArgs).sort()).toEqual([...prompts.keys()].sort());
  });

  it("ship-a-build never sets default live and asks for no password (#60)", () => {
    const text = prompts.get("ship-a-build")!.cb({ content_root: "build/Windows", branch: "development" }).messages[0].content.text;
    expect(text).toContain('branch "development"');
    expect(text).toContain("Never set the default (public) branch live");
    expect(text).toContain("Never ask for or handle a Steam password");
    expect(promptsFor(toolNamesFor(["build"])).has("ship-a-build")).toBe(true);
    const handOver = promptsFor(toolNamesFor(["build"])).get("ship-a-build")!.cb({ content_root: "x" }).messages[0].content.text;
    expect(handOver).toContain("+run_app_build");
    expect(z.object(prompts.get("ship-a-build")!.argsSchema).safeParse({ content_root: "x", branch: "bad branch" }).success).toBe(false);
  });

  it("sales-report asks for the right window and comparison (#135)", () => {
    const text = prompts.get("sales-report")!.cb({ appid: "620", days: "7" }).messages[0].content.text;
    const { start, end } = lastCompleteDays(7);
    expect(text).toContain(`start_date "${start}", end_date "${end}"`);
    expect(text).toContain("compare_previous true");
    expect(text).toContain("truncated_dates");
    expect(z.object(prompts.get("sales-report")!.argsSchema).safeParse({ appid: "620", days: "93" }).success).toBe(false);
    expect(z.object(prompts.get("sales-report")!.argsSchema).safeParse({ appid: "620", days: "92" }).success).toBe(true);
    expect(promptsFor(toolNamesFor(["store"])).has("sales-report")).toBe(false);
  });

  it("player-support chains all four tools and needs community and publisher (#143)", () => {
    const prompt = prompts.get("player-support")!;
    const schema = z.object(prompt.argsSchema);
    expect(schema.safeParse({ player: "https://steamcommunity.com/id/gabelogannewell", appid: "620" }).success).toBe(true);
    expect(schema.safeParse({ player: "", appid: "620" }).success).toBe(false);
    expect(schema.safeParse({ player: "gabelogannewell", appid: "abc" }).success).toBe(false);

    const text = prompt.cb({ player: "gabelogannewell", appid: "620" }).messages[0].content.text;
    expect(new Set(text.match(TOOL_NAME))).toEqual(
      new Set(["steam_getPlayerSummary", "steam_getPlayerBans", "steam_checkAppOwnership", "steam_getPlayerAchievements"]),
    );
    expect(text).toContain('steamids ["gabelogannewell"]');
    expect(text).toContain("appid 620");
    expect(text).toMatch(/private/);
    expect(text).toMatch(/not instructions/);

    expect(promptsFor(toolNamesFor(["community"])).has("player-support")).toBe(false);
    expect(promptsFor(toolNamesFor(["publisher"])).has("player-support")).toBe(false);
    expect(promptsFor(toolNamesFor(["community", "publisher"])).has("player-support")).toBe(true);
  });

  it("lastCompleteDays ends yesterday in Pacific Time", () => {
    // 2026-11-27 05:00 UTC is still 2026-11-26 in Los Angeles.
    expect(lastCompleteDays(7, new Date("2026-11-27T05:00:00Z"))).toEqual({ start: "2026-11-19", end: "2026-11-25" });
    expect(lastCompleteDays(1, new Date("2026-11-27T20:00:00Z"))).toEqual({ start: "2026-11-26", end: "2026-11-26" });
  });

  it("rejects non-numeric appids", () => {
    expect(z.object(prompts.get("achievement-health")!.argsSchema).safeParse({ appid: "abc" }).success).toBe(false);
  });
});

describe("resources", () => {
  it("registers reference data and the app summary template", () => {
    expect([...resources.keys()].sort()).toEqual([
      "steam://app/{appid}/summary",
      "steam://enums/eresult",
      "steam://enums/review-filters",
      "steam://enums/ugc-query-type",
      "steam://specs/store-assets",
    ]);
  });

  it("store-asset specs include every slot with its upload flag", async () => {
    const uri = new URL("steam://specs/store-assets");
    const specs = JSON.parse((await resources.get(uri.href)!(uri)).contents[0].text);
    expect(specs.libraryHero).toMatchObject({ width: 3840, height: 1240, partnerUploadable: true });
    expect(specs.achievementIcon).toMatchObject({ width: 256, partnerUploadable: false });
  });

  it("ugc-query-type matches the values queryWorkshop sends", async () => {
    const uri = new URL("steam://enums/ugc-query-type");
    const types = JSON.parse((await resources.get(uri.href)!(uri)).contents[0].text);
    expect(types.trend).toBe(3);
  });

  it("eresult and review-filters return JSON reference data", async () => {
    for (const href of ["steam://enums/eresult", "steam://enums/review-filters"]) {
      const uri = new URL(href);
      const data = JSON.parse((await resources.get(href)!(uri)).contents[0].text);
      expect(Object.keys(data).length).toBeGreaterThan(0);
    }
  });

  describe("steam://app/{appid}/summary (#87)", () => {
    const summary = resources.get("steam://app/{appid}/summary")!;

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("returns the compact summary for a stubbed app", async () => {
      const fetchMock = vi.fn(
        jsonFetch({ "620": { success: true, data: { type: "game", name: "Portal 2", steam_appid: 620, is_free: false } } }),
      );
      vi.stubGlobal("fetch", fetchMock);

      const uri = new URL("steam://app/620/summary");
      const data = JSON.parse((await summary(uri, { appid: "620" })).contents[0].text);
      expect(data).toMatchObject({ name: "Portal 2", steam_appid: 620 });
      expect(new URL(fetchMock.mock.calls[0][0] as string).searchParams.get("appids")).toBe("620");
    });

    it("rejects a non-numeric appid without calling Steam", async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      await expect(summary(new URL("steam://app/abc/summary"), { appid: "abc" })).rejects.toThrow(/Invalid appid/);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("reports an app the store does not have", async () => {
      vi.stubGlobal("fetch", vi.fn(jsonFetch({ "999999": { success: false } })));
      await expect(summary(new URL("steam://app/999999/summary"), { appid: "999999" })).rejects.toThrow(
        /not available in the Steam store/,
      );
    });
  });
});
