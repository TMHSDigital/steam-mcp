import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { errorResponse, publisherErrorResponse } from "../utils/steam-api.js";
import { confirmSchema, refuseIfUnconfirmed, refusal } from "../utils/confirm.js";
import { LIVE_WRITE } from "../utils/annotations.js";
import { validateBuild } from "../build/validate.js";
import { renderBuild, runGates, runSteamcmd, parseSteamcmdOutput, appendLedger, type RenderedBuild } from "../build/steamcmd.js";
import { refuseLiveDeploy, refuseProtectedBranch, appBetas, missingBranch } from "../build/deploy.js";

// steam_runSteamPipeUpload (#60, phase 2). Opt-in out of band
// (STEAM_MCP_ENABLE_DEPLOY=1), confirm-gated, refused from agent sessions
// unless the operator allows it, cached steamcmd login only.

const inputSchema = {
  app_build_path: z.string().min(1).describe("Path to the app_build VDF (from steam_generateBuildConfig). ${NAME} placeholders are filled from the server env."),
  project_dir: z.string().optional().describe("Root of your git checkout; needed for the git gates"),
  require_clean_git: z.boolean().optional().describe("Refuse when the working tree has uncommitted changes"),
  require_head_pushed: z.boolean().optional().describe("Refuse when HEAD has commits not on its upstream"),
  ledger_path: z.string().optional().describe("Build history file (e.g. docs/steam/BUILDS.md); a line is appended after a successful upload"),
  version: z.string().max(64).optional().describe("Version being shipped; refused if the ledger already lists it"),
  max_staging_age_minutes: z.number().int().min(1).max(10_080).optional().describe("Refuse when the content root changed longer ago than this"),
  timeout_minutes: z.number().int().min(1).max(360).optional().describe("Stop steamcmd after this long (default 120)"),
  ...confirmSchema,
};

const TOOL = "steam_runSteamPipeUpload";

function plan(r: RenderedBuild, account: string | undefined, command: string) {
  return {
    command: [command, "+login", account ?? "<STEAM_BUILD_ACCOUNT>", "+run_app_build", "<rendered app_build.vdf>", "+quit"].join(" "),
    appid: r.appid,
    depots: r.depots,
    preview: r.preview,
    set_live: r.set_live || undefined,
    content_root: r.content_root,
  };
}

export function register(server: McpServer): void {
  server.registerTool(
    TOOL,
    {
      title: "Run SteamPipe Upload",
      description:
        "RUNS steamcmd run_app_build. Default dry_run=true; requires confirm=true to run, STEAM_MCP_ENABLE_DEPLOY=1 in the server env, and no agent session marker unless STEAM_MCP_ALLOW_AGENT_DEPLOY=1. Lints the build first, fills ${NAME} IDs from the env into a temp copy, checks that the SetLive branch exists, refuses default/public, and runs the optional gates (clean git tree, HEAD pushed, version not in the ledger, fresh staging folder). Uses the cached steamcmd login of STEAM_BUILD_ACCOUNT (account name only; never a password). Fails on any ERROR! line or a missing BuildID even when steamcmd exits 0, and returns BuildID, depot manifests, duration, and a ledger line. Checking the branch needs a publisher key (STEAM_API_KEY).",
      inputSchema,
      annotations: LIVE_WRITE,
    },
    async (args) => {
      const dryRun = args.dry_run !== false;
      const blocked = refuseIfUnconfirmed(dryRun, args.confirm);
      if (blocked) return refusal(blocked);
      if (!dryRun) {
        const refused = refuseLiveDeploy();
        if (refused) return errorResponse(new Error(refused));
      }

      let rendered: RenderedBuild | undefined;
      try {
        const lint = validateBuild(args.app_build_path);
        if (!lint.ok) {
          return errorResponse(
            new Error(`The build files have errors; fix them first (steam_validateBuildConfig): ${lint.errors.map((e) => `${e.code}: ${e.message}`).join(" | ")}`),
          );
        }
        rendered = renderBuild(args.app_build_path);
        if (rendered.set_live) {
          const protectedBranch = refuseProtectedBranch(rendered.set_live);
          if (protectedBranch) return errorResponse(new Error(protectedBranch));
        }
        const gates = await runGates(args, rendered.content_root);
        const failed = gates.filter((g) => !g.passed);
        const account = process.env.STEAM_BUILD_ACCOUNT?.trim() || undefined;
        const command = process.env.STEAMCMD_PATH?.trim() || "steamcmd";

        // The branch lookup is a read; in a dry run it happens only when a key is already set.
        const key = process.env.STEAM_API_KEY?.trim();
        let branch: { name: string; exists: boolean | "not checked"; current_build?: number } | undefined;
        if (rendered.set_live) {
          if (key) {
            const betas = await appBetas(key, rendered.appid);
            const missing = missingBranch(rendered.set_live, betas);
            if (missing && !dryRun) return errorResponse(new Error(missing));
            branch = { name: rendered.set_live, exists: !missing, current_build: betas[rendered.set_live]?.BuildID };
          } else if (!dryRun) {
            return errorResponse(new Error("Set STEAM_API_KEY to a publisher key so the SetLive branch can be checked before uploading. Nothing was run."));
          } else {
            branch = { name: rendered.set_live, exists: "not checked" };
          }
        }

        if (dryRun) {
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    dry_run: true,
                    tool: TOOL,
                    would_run: plan(rendered, account, command),
                    branch,
                    gates,
                    lint_warnings: lint.warnings,
                    ready: failed.length === 0 && account !== undefined && branch?.exists !== false,
                    note: "Nothing was run. A live run also needs STEAM_MCP_ENABLE_DEPLOY=1, STEAM_BUILD_ACCOUNT with a cached steamcmd login, and dry_run: false with confirm: true.",
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        if (failed.length) {
          return errorResponse(new Error(`Pre-upload gates failed: ${failed.map((g) => `${g.gate} (${g.detail})`).join("; ")}. Nothing was run.`));
        }
        if (!account) {
          return errorResponse(new Error("Set STEAM_BUILD_ACCOUNT to the steamcmd account name (never a password) and log in once interactively so the login is cached. Nothing was run."));
        }

        const run = await runSteamcmd(command, ["+login", account, "+run_app_build", rendered.app_build_path, "+quit"], (args.timeout_minutes ?? 120) * 60_000);
        const parsed = parseSteamcmdOutput(run.output, run.exitCode, rendered.preview);
        const duration_s = Math.round(run.ms / 1000);
        if (!parsed.ok) {
          return errorResponse(
            new Error(
              `steamcmd failed (exit ${run.exitCode ?? "timeout"}). ${[...parsed.error_lines, ...parsed.hints].join(" ")}\nLast output:\n${run.output.split(/\r?\n/).slice(-30).join("\n")}`,
            ),
          );
        }

        const manifests = Object.entries(parsed.depot_manifests).map(([d, m]) => `${d}:${m}`).join(", ");
        const ledger_line = `| ${new Date().toISOString().slice(0, 10)} | ${args.version ?? "-"} | ${parsed.build_id ?? "preview"} | ${rendered.set_live || "-"} | ${manifests || "-"} | ${duration_s}s |`;
        const ledger = !rendered.preview && args.ledger_path ? appendLedger(args.ledger_path, ledger_line) : undefined;
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                success: true,
                preview: rendered.preview,
                build_id: parsed.build_id,
                appid: rendered.appid,
                branch: rendered.set_live || undefined,
                depot_manifests: parsed.depot_manifests,
                duration_s,
                ledger_line,
                ...(ledger ? { ledger_appended: ledger } : {}),
                ...(rendered.preview ? { note: "Preview run: nothing was uploaded. Set Preview to 0 for a real upload." } : {}),
              }),
            },
          ],
        };
      } catch (error) {
        return publisherErrorResponse(error);
      } finally {
        rendered?.cleanup();
      }
    },
  );
}
