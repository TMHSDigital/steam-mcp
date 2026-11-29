import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { steamPartnerPost, requireApiKey, errorResponse, publisherErrorResponse } from "../utils/steam-api.js";
import { confirmSchema, refuseIfUnconfirmed, refusal, dryRunResponse } from "../utils/confirm.js";
import { LIVE_WRITE_IDEMPOTENT } from "../utils/annotations.js";
import { refuseLiveDeploy, refuseProtectedBranch, appBetas, missingBranch } from "../build/deploy.js";

// ISteamApps/SetAppBuildLive (POST v2, partner host, publisher key):
// https://partner.steamgames.com/doc/webapi/ISteamApps#SetAppBuildLive
// betakey "public" is the default branch; this tool refuses it (and
// "default"), so the Steam Mobile confirmation flow for public never applies.

const ENDPOINT = "/ISteamApps/SetAppBuildLive/v2/";
const TOOL = "steam_setAppBuildLive";

const inputSchema = {
  appid: z.number().int().positive().describe("Your app's ID"),
  buildid: z.number().int().positive().describe("BuildID to set live (from steam_runSteamPipeUpload or steam_getAppBuilds)"),
  branch: z
    .string()
    .regex(/^[A-Za-z0-9_.-]+$/, "Letters, digits, . _ -")
    .describe('Beta branch, e.g. "development". "default" and "public" are refused.'),
  description: z.string().max(200).optional().describe("Optional description for this build"),
  ...confirmSchema,
};

export function register(server: McpServer): void {
  server.registerTool(
    TOOL,
    {
      title: "Set App Build Live",
      description:
        "SETS A BUILD LIVE ON A BETA BRANCH. Default dry_run=true; requires confirm=true, STEAM_MCP_ENABLE_DEPLOY=1 in the server env, and no agent session marker unless STEAM_MCP_ALLOW_AGENT_DEPLOY=1. Refuses default/public: promotion to the default branch stays a human action in Steamworks. The dry run shows the build the branch has now (when a key is set) and the one that would replace it. Requires the publisher key that owns the app (STEAM_API_KEY), server IP allowlisted.",
      inputSchema,
      annotations: LIVE_WRITE_IDEMPOTENT,
    },
    async ({ appid, buildid, branch, description, dry_run, confirm }) => {
      const dryRun = dry_run !== false;
      const blocked = refuseIfUnconfirmed(dryRun, confirm);
      if (blocked) return refusal(blocked);
      const protectedBranch = refuseProtectedBranch(branch);
      if (protectedBranch) return errorResponse(new Error(protectedBranch));
      if (!dryRun) {
        const refused = refuseLiveDeploy();
        if (refused) return errorResponse(new Error(refused));
      }

      try {
        const params = { appid, buildid, betakey: branch, ...(description ? { description } : {}) };
        if (dryRun) {
          const key = process.env.STEAM_API_KEY?.trim();
          let current: Record<string, unknown> = { checked: false, note: "Set STEAM_API_KEY to see the branch's current build." };
          if (key) {
            const betas = await appBetas(key, appid);
            const missing = missingBranch(branch, betas);
            current = missing ? { checked: true, error: missing } : { checked: true, build_id: betas[branch]?.BuildID ?? null };
          }
          return dryRunResponse(TOOL, { method: "POST", endpoint: ENDPOINT, params, current_build_on_branch: current, new_build: buildid });
        }

        const key = requireApiKey();
        const missing = missingBranch(branch, await appBetas(key, appid));
        if (missing) return errorResponse(new Error(`${missing} Nothing was changed.`));
        const data = (await steamPartnerPost(ENDPOINT, { key, ...params })) as { response?: { result?: number; message?: string } } | null;
        const result = data?.response?.result;
        if (result !== undefined && result !== 1) {
          return errorResponse(
            new Error(`Steam did not set build ${buildid} live on "${branch}" (result ${result}${data?.response?.message ? `: ${data.response.message}` : ""}). Check that the BuildID belongs to app ${appid}.`),
          );
        }
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ success: true, appid, buildid, branch, message: `Build ${buildid} is live on "${branch}".` }),
            },
          ],
        };
      } catch (error) {
        return publisherErrorResponse(error);
      }
    },
  );
}
