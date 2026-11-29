import { envFlag } from "../utils/env.js";
import { steamPartnerUrl, steamFetch } from "../utils/steam-api.js";
import { PROTECTED_BRANCHES } from "./generate.js";

// Gating shared by the deploy tools (#60, phases 2-3). Live SteamPipe
// operations are the riskiest thing this server can do, so on top of the
// shared dry_run/confirm gate they need:
// - STEAM_MCP_ENABLE_DEPLOY=1 in the server env (the model cannot set it), checked
//   when toolsets are selected and again on every call;
// - no known agent marker in the env, unless STEAM_MCP_ALLOW_AGENT_DEPLOY=1;
// - a named beta branch: default/public are refused outright.

/**
 * Env vars that coding agents set for the processes they start. Best effort:
 * an MCP call always comes from an agent, and this catches the hosts that say so.
 */
export const AGENT_MARKERS = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CURSOR_AGENT", "CURSOR_TRACE_ID", "CODEX_SANDBOX", "GEMINI_CLI"];

export function deployEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envFlag("STEAM_MCP_ENABLE_DEPLOY", env);
}

/** The first agent marker present, or undefined. */
export function agentMarker(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return AGENT_MARKERS.find((name) => (env[name] ?? "").trim() !== "");
}

/**
 * Why a live deploy call must not run, or null. Checked after the confirm gate
 * and before any network call or process start.
 */
export function refuseLiveDeploy(env: NodeJS.ProcessEnv = process.env): string | null {
  if (!deployEnabled(env)) {
    return "Live deploys are off. The operator enables them by setting STEAM_MCP_ENABLE_DEPLOY=1 in the server env. Nothing was run.";
  }
  const marker = agentMarker(env);
  if (marker && !envFlag("STEAM_MCP_ALLOW_AGENT_DEPLOY", env)) {
    return `Refusing a live deploy from an agent session (${marker} is set). Run steamcmd yourself from a terminal, or have the operator set STEAM_MCP_ALLOW_AGENT_DEPLOY=1 to allow agent-run deploys. Nothing was run.`;
  }
  return null;
}

/** A refusal for the protected branches, or null for a named beta branch. */
export function refuseProtectedBranch(branch: string): string | null {
  if (PROTECTED_BRANCHES.has(branch.trim().toLowerCase())) {
    return `Refusing to set "${branch}" live: promotion to the default branch stays a human action in Steamworks. Use a named beta branch.`;
  }
  return null;
}

export interface BetaBranch {
  BuildID?: number;
  Description?: string;
  ReqPassword?: boolean;
  [k: string]: unknown;
}

/** The app's beta branches from ISteamApps/GetAppBetas (publisher key). */
export async function appBetas(key: string, appid: string | number): Promise<Record<string, BetaBranch>> {
  const data = (await steamFetch(steamPartnerUrl("/ISteamApps/GetAppBetas/v1/", { key, appid }))) as {
    response?: { betas?: Record<string, BetaBranch> };
  };
  return data.response?.betas ?? {};
}

/** A clear error when `branch` is not one of the app's branches, else null. Names compare case-sensitively, as Steam does. */
export function missingBranch(branch: string, betas: Record<string, BetaBranch>): string | null {
  if (branch in betas) return null;
  const names = Object.keys(betas).filter((n) => !PROTECTED_BRANCHES.has(n.toLowerCase()));
  return `The app has no beta branch named "${branch}"${names.length ? ` (it has: ${names.join(", ")})` : " (it has no beta branches)"}. Create it in Steamworks first; steamcmd reports a wrong name only as "Failed to commit".`;
}
