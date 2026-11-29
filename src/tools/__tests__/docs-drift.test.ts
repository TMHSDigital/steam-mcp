import { readFileSync, readdirSync } from "node:fs";
import { describe, it, expect } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAllTools, TOOLSET_NAMES } from "../index.js";

// Fails when README, CLAUDE.md, or the package description drift from the
// tools actually registered. Update the docs, not this test.

const root = new URL("../../../", import.meta.url);
const read = (file: string) => readFileSync(new URL(file, root), "utf8");

interface Registered {
  name: string;
  title?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}

const tools: Registered[] = [];
registerAllTools({
  registerTool(name: string, config: Omit<Registered, "name">) {
    tools.push({ name, ...config });
  },
} as unknown as McpServer);

const total = tools.length;
const write = tools.filter((t) => t.inputSchema && "confirm" in t.inputSchema).length;
const sdk = tools.filter((t) => t.title?.includes("(SDK Guide)")).length;
const readOnly = total - write - sdk;

describe("documented tool counts match registrations", () => {
  it("package.json description", () => {
    const { description } = JSON.parse(read("package.json")) as { description: string };
    expect(description).toContain(
      `${total} tools (${readOnly} read, ${write} write, ${sdk} SDK guides)`,
    );
  });

  it("README badge, summary line, and heading", () => {
    const readme = read("README.md");
    expect(readme).toContain(`MCP_tools-${total}-`);
    expect(readme).toContain(
      `<strong>${total} MCP tools</strong> - ${readOnly} read - ${write} write - ${sdk} SDK guides`,
    );
    expect(readme).toContain(`## Available Tools - ${total} Total`);
    expect(readme).toContain(`${write} tools, plus ${sdk} SDK guides`);
  });

  it("README has a table row for every registered tool", () => {
    const readme = read("README.md");
    const missing = tools.filter((t) => !readme.includes(`| \`${t.name}\` |`)).map((t) => t.name);
    expect(missing).toEqual([]);
  });

  it("each README tool section's count matches its table", () => {
    const readme = read("README.md");
    const sections = [...readme.matchAll(/<summary><strong>[^<]*? - (\d+) tools[^<]*<\/strong><\/summary>([\s\S]*?)<\/details>/g)];
    expect(sections.length).toBe(3);
    for (const [, n, body] of sections) {
      const rows = (body.match(/^\| `steam_\w+` \|/gm) ?? []).length;
      // The write section's count leaves out its SDK guide rows.
      const guides = (body.match(/\| SDK guide \|/g) ?? []).length;
      expect(rows - guides).toBe(Number(n));
    }
  });

  it("README Typed output list names exactly the tools with an outputSchema", () => {
    const section = read("README.md").split("### Typed output")[1]?.split("<details>")[0] ?? "";
    const listed = [...section.matchAll(/`(steam_\w+)`/g)].map((m) => m[1]).sort();
    expect(listed).toEqual(tools.filter((t) => t.outputSchema).map((t) => t.name).sort());
  });

  it("CLAUDE.md overview", () => {
    expect(read("CLAUDE.md")).toContain(
      `provides ${total} tools: ${readOnly} read-only, ${write} write`,
    );
  });
});

describe("MCP Registry server.json matches package.json", () => {
  const pkg = JSON.parse(read("package.json"));
  const server = JSON.parse(read("server.json"));

  it("has the same name and version as the npm package", () => {
    expect(server.name).toBe(pkg.mcpName);
    expect(server.version).toBe(pkg.version);
    expect(server.packages).toEqual([
      expect.objectContaining({ registryType: "npm", identifier: pkg.name, version: pkg.version }),
    ]);
  });

  it("stays within the registry's limits", () => {
    expect(server.name).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
    expect(server.description.length).toBeLessThanOrEqual(100);
    expect(server.title.length).toBeLessThanOrEqual(100);
  });
});

describe("Claude Desktop extension manifest (#46)", () => {
  const manifest = JSON.parse(read("mcpb/manifest.json"));
  const pkg = JSON.parse(read("package.json"));
  const server = JSON.parse(read("server.json"));

  it("matches package.json and server.json", () => {
    expect(manifest.version).toBe(pkg.version);
    expect(manifest.description).toBe(server.description);
    expect(manifest.license).toBe(pkg.license);
    expect(manifest.server.entry_point).toBe(pkg.main);
    expect(manifest.compatibility.runtimes.node).toBe(pkg.engines.node);
  });

  it("passes every user setting to an env var the server reads, keys marked sensitive", () => {
    const env = manifest.server.mcp_config.env as Record<string, string>;
    expect(Object.keys(env).sort()).toEqual(["STEAM_API_KEY", "STEAM_FINANCIAL_API_KEY", "STEAM_MCP_TOOLSETS"]);
    for (const [name, value] of Object.entries(env)) {
      const setting = value.match(/^\$\{user_config\.(\w+)\}$/)?.[1];
      expect(setting, name).toBeDefined();
      expect(manifest.user_config[setting!], name).toBeDefined();
    }
    expect(manifest.user_config.steam_api_key.sensitive).toBe(true);
    expect(manifest.user_config.steam_financial_api_key.sensitive).toBe(true);
  });

  it("lists every toolset in the toolsets setting", () => {
    const text = manifest.user_config.toolsets.description as string;
    for (const name of TOOLSET_NAMES) expect(text).toContain(name);
  });
});

describe("README endpoint table matches the code", () => {
  const srcDir = new URL("src/", root);
  const files = (readdirSync(srcDir, { recursive: true }) as string[])
    .map((f) => f.replace(/\\/g, "/"))
    .filter((f) => f.endsWith(".ts") && !f.includes("__tests__") && !f.startsWith("partner/"));
  const endpoints = new Set<string>();
  for (const f of files) {
    const text = readFileSync(new URL(f, srcDir), "utf8");
    for (const m of text.matchAll(/"\/(I\w+\/\w+\/v\d+)\/?"/g)) endpoints.add(m[1]);
    for (const m of text.matchAll(/"\/((?:api|saleaction)\/\w+)\/?"/g)) endpoints.add(`store.steampowered.com/${m[1]}`);
  }
  const section = read("README.md").split("Steam API Endpoints (")[1]?.split("</details>")[0] ?? "";

  it("lists every endpoint a tool calls", () => {
    expect(endpoints.size).toBeGreaterThan(20);
    const missing = [...endpoints].filter((e) => !section.includes(`\`${e}`));
    expect(missing).toEqual([]);
  });

  it("states the right count", () => {
    const rows = (section.match(/^\| `/gm) ?? []).length;
    expect(rows).toBe(endpoints.size);
    expect(section.startsWith(`${rows} endpoints)`)).toBe(true);
  });
});

describe("README prompts table matches the registrations", () => {
  it("has a row for every prompt", async () => {
    const { registerPrompts } = await import("../../prompts.js");
    const { toolNamesFor, TOOLSET_NAMES } = await import("../index.js");
    const names: string[] = [];
    registerPrompts(
      { registerPrompt: (name: string) => names.push(name) } as unknown as McpServer,
      toolNamesFor(TOOLSET_NAMES),
    );
    const readme = read("README.md");
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((n) => !readme.includes(`| \`${n}\` |`))).toEqual([]);
  });
});
