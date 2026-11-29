import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { errorResponse } from "../utils/steam-api.js";
import { LOCAL_ONLY } from "../utils/annotations.js";
import { validateBuild } from "../build/validate.js";

const inputSchema = {
  path: z.string().min(1).describe("Path to an app_build_*.vdf file; the depot files it lists are read too"),
  public_repo: z
    .boolean()
    .optional()
    .describe("Treat App and Depot IDs written inline as errors, because the files live in a public repo (default false)"),
};

export function register(server: McpServer): void {
  server.registerTool(
    "steam_validateBuildConfig",
    {
      title: "Validate Build Config",
      description:
        "Lint a SteamPipe app_build VDF and the depot_build files it references before you upload. Errors: PARSE_ERROR, NOT_APP_BUILD, DEPOT_ROOT_KEY, MISSING_APPID, BAD_APPID, MISSING_DEPOTID, DEPOT_ID_MISMATCH, NO_DEPOTS, DEPOT_FILE_MISSING, NO_FILE_MAPPING, DOUBLED_BACKSLASH, ABSOLUTE_PATH_OUTSIDE_ROOT, SETLIVE_DEFAULT, INLINE_ID (with public_repo). Warnings: UNKNOWN_KEY, CONTENTROOT_IN_DEPOT, PREVIEW_OFF, NO_CONTENTROOT. Local only. No API key required.",
      inputSchema,
      annotations: LOCAL_ONLY,
    },
    async ({ path, public_repo }) => {
      try {
        return { content: [{ type: "text", text: JSON.stringify(validateBuild(path, public_repo ?? false)) }] };
      } catch (error) {
        return errorResponse(error);
      }
    },
  );
}
