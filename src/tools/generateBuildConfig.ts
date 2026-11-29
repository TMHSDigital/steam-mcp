import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { errorResponse } from "../utils/steam-api.js";
import { LOCAL_ONLY } from "../utils/annotations.js";
import { generateBuild, writeBuildFiles, ENV_NAME } from "../build/generate.js";

const envName = z.string().regex(ENV_NAME, "An env var name like STEAM_APPID");

const inputSchema = {
  appid: z.number().int().positive().optional().describe("App ID written into the file. Use appid_env instead for a public repo."),
  appid_env: envName.optional().describe("Env var holding the App ID; the VDF gets a ${NAME} placeholder instead of the number"),
  content_root: z
    .string()
    .min(1)
    .describe("Folder whose files ship (for Unreal, BuildCookRun's packaged Windows folder). Absolute, or relative to where the app build file will live."),
  depots: z
    .array(
      z.object({
        depotid: z.number().int().positive().optional(),
        depotid_env: envName.optional(),
        local_path: z.string().optional().describe("Subfolder of content_root for this depot (default: all of it)"),
        platform: z.enum(["windows", "macos", "linux"]).optional().describe("Default windows; used for the executable check"),
        excludes: z.array(z.string().min(1)).max(50).optional().describe("Extra FileExclusion wildcards, e.g. *.map"),
      }),
    )
    .min(1)
    .max(20)
    .describe("One entry per depot; each needs depotid or depotid_env"),
  branch: z
    .string()
    .regex(/^[A-Za-z0-9_.-]+$/, "Letters, digits, . _ -")
    .optional()
    .describe('Beta branch to set live after upload, e.g. "development". "default" is refused. Omit to only upload.'),
  description: z.string().max(200).optional().describe("Build description shown in Steamworks"),
  preset: z
    .enum(["default", "unreal"])
    .optional()
    .describe("default excludes steam_appid.txt, *.log, *.pdb; unreal also excludes Saved, Intermediate, *.debug, *.sym, and debug manifests"),
  preview: z.boolean().optional().describe('Write "Preview" "1" (default true): steamcmd checks the build without uploading'),
  build_output: z.string().optional().describe("Folder for steamcmd logs and cache (default ../output)"),
  project_dir: z.string().optional().describe("Your project folder; warns when content_root is outside it"),
  output_dir: z
    .string()
    .optional()
    .describe("Existing folder to write the files into. Omit to only return the text."),
};

export function register(server: McpServer): void {
  server.registerTool(
    "steam_generateBuildConfig",
    {
      title: "Generate Build Config",
      description:
        "Generate SteamPipe build files (app_build and one depot_build per depot) from a short description of your build, with a preview of which files would ship. Encodes Valve's layout rules: DepotBuildConfig root, ContentRoot only in the app file, single backslashes on Windows, default exclusions (plus an Unreal preset), Preview on by default, and SetLive only for a named beta branch (default is refused). IDs can be env placeholders so a public repo never commits them. Returns the text; writes files only when output_dir is given. Local only. No API key required.",
      inputSchema,
      annotations: LOCAL_ONLY,
    },
    async ({ output_dir, ...input }) => {
      try {
        const build = generateBuild(input);
        const written = output_dir && build.errors.length === 0 ? writeBuildFiles(output_dir, build.files) : undefined;
        const result = {
          ok: build.errors.length === 0,
          app_build_file: build.app_build_file,
          preview_upload: build.preview_upload,
          set_live: build.set_live || undefined,
          errors: build.errors,
          warnings: build.warnings,
          mapping: build.mapping,
          notes: build.notes.length ? build.notes : undefined,
          ...(written ? { written } : output_dir ? { written: [], not_written: "Fix the errors first." } : {}),
          files: build.files,
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        // BuildConfigError and LocalPathError carry the message to show.
        return errorResponse(error);
      }
    },
  );
}
