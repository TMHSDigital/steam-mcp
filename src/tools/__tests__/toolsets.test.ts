import { describe, it, expect } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerToolsets, selectToolsets, TOOLSETS, TOOLSET_NAMES } from "../index.js";
import { registeredTools } from "./harness.js";

function namesFor(toolsets: Parameters<typeof registerToolsets>[1]): string[] {
  const names: string[] = [];
  registerToolsets({ registerTool: (name: string) => names.push(name) } as unknown as McpServer, toolsets);
  return names;
}

describe("toolsets", () => {
  it("cover every tool exactly once", () => {
    const all = namesFor(TOOLSET_NAMES);
    expect(new Set(all).size).toBe(all.length);
    expect(all.sort()).toEqual([...registeredTools().keys()].sort());
  });

  it("mutations and deploy hold exactly the confirm-gated tools", () => {
    const gated = [...registeredTools().values()]
      .filter((t) => "confirm" in t.inputSchema)
      .map((t) => t.name)
      .sort();
    expect(namesFor(["mutations", "deploy"]).sort()).toEqual(gated);
  });

  it("default excludes live-mutation and deploy tools", () => {
    const { enabled } = selectToolsets({});
    expect(enabled).not.toContain("mutations");
    expect(enabled).not.toContain("deploy");
    expect(enabled).toContain("build");
    expect(enabled).toHaveLength(TOOLSET_NAMES.length - 2);
  });

  it("parses a list, ignores case and whitespace, and reports unknown names", () => {
    expect(selectToolsets({ STEAM_MCP_TOOLSETS: " Store, assets ,bogus" })).toEqual({
      enabled: ["store", "assets"],
      unknown: ["bogus"],
      notices: [],
    });
  });

  it("all enables everything but deploy unless STEAM_MCP_ENABLE_DEPLOY=1; READ_ONLY removes mutations and deploy", () => {
    const all = selectToolsets({ STEAM_MCP_TOOLSETS: "all" });
    expect(all.enabled).toEqual(TOOLSET_NAMES.filter((n) => n !== "deploy"));
    expect(all.notices).toEqual([expect.stringContaining("STEAM_MCP_ENABLE_DEPLOY=1")]);
    expect(selectToolsets({ STEAM_MCP_TOOLSETS: "all", STEAM_MCP_ENABLE_DEPLOY: "1" }).enabled).toEqual(TOOLSET_NAMES);
    const readOnly = selectToolsets({ STEAM_MCP_TOOLSETS: "all", STEAM_MCP_READ_ONLY: "1", STEAM_MCP_ENABLE_DEPLOY: "1" }).enabled;
    expect(readOnly).not.toContain("mutations");
    expect(readOnly).not.toContain("deploy");
  });

  it("naming deploy is not enough on its own, and the env switch alone loads nothing (#60)", () => {
    expect(selectToolsets({ STEAM_MCP_TOOLSETS: "deploy" }).enabled).toEqual([]);
    expect(selectToolsets({ STEAM_MCP_TOOLSETS: "deploy", STEAM_MCP_ENABLE_DEPLOY: "true" }).enabled).toEqual(["deploy"]);
    expect(selectToolsets({ STEAM_MCP_ENABLE_DEPLOY: "1" }).enabled).not.toContain("deploy");
  });

  it("trims and normalizes READ_ONLY values", () => {
    expect(
      selectToolsets({ STEAM_MCP_TOOLSETS: "all", STEAM_MCP_READ_ONLY: " 1 " }).enabled,
    ).not.toContain("mutations");
    expect(
      selectToolsets({ STEAM_MCP_TOOLSETS: "all", STEAM_MCP_READ_ONLY: "TRUE" }).enabled,
    ).not.toContain("mutations");
  });

  it("every toolset is non-empty", () => {
    for (const [name, registrars] of Object.entries(TOOLSETS)) {
      expect(registrars.length, name).toBeGreaterThan(0);
    }
  });
});
