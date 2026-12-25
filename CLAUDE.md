<!-- standards-version: 1.10.0 -->

# CLAUDE.md - Steam MCP Server

## What is this?

An MCP (Model Context Protocol) server that exposes Steam Web API endpoints as structured tools for AI-powered IDEs. It is the companion server for the [Steam Developer Tools](https://github.com/TMHSDigital/Steam-Developer-Tools) Cursor plugin, which provides 30 skills and 9 rules for Steam/Steamworks development. The server provides 45 tools: 36 read-only, 7 write (Partner API mutations and SteamPipe deploys, gated by confirm/dry-run), and 2 SDK code-example generators.

The plugin's skills reference these MCP tools to fetch live data from Steam - player stats, store info, workshop items, leaderboards, and more.

## Architecture

```
src/
  index.ts              Entry point - parses --transport/--port/--host/--version, selects toolsets, starts stdio or HTTP
  server.ts             createServer(): McpServer with toolsets, prompts, resources, server-info
  http.ts               Stateless Streamable HTTP server (POST /mcp, GET /healthz, bearer token, Host/Origin allowlist)
  prompts.ts            MCP prompts (workflow slash commands)
  resources.ts          MCP resources (asset specs, enums, app summary template)
  version.ts            Reads the version from package.json
  tools/
    index.ts             TOOLSETS - the one list of default-bin tools, grouped; selectToolsets() reads the env
    getAppDetails.ts     Each file exports a register(server) function
    searchApps.ts        that calls server.registerTool with name, title,
    getPlayerCount.ts    description, zod input schema, annotations, and handler
    validateStoreAsset.ts
    ...
  storeAssets/
    store-specs.json     The only place slot sizes live (verified date + Valve sources); a test fails on copies in code
    slots.ts             Loads store-specs.json; unofficial Partner form field names
    png.ts               PNG/JPEG header parse plus PNG pixel decode
    heroHeuristics.ts    Library-hero ribbon / seam / wordmark checks
    validate.ts          Pure validateStoreAsset(path, slot) and validateStoreAssetBuffer
    audit.ts             Folder audit: slot inference by name or size, missing required slots
    safePath.ts          Every local file read goes through here: refuses network/device paths and links, caps size
  build/
    vdf.ts               KeyValues (VDF) reader and writer; quoted strings take no escapes (SteamPipe paths)
    generate.ts          app_build/depot_build generation, exclusion presets, file-mapping preview
    validate.ts          Lint codes for existing build files
    steamcmd.ts          Render ${NAME} IDs into temp copies, pre-upload gates, steamcmd runner and log parser
    deploy.ts            Deploy gating: STEAM_MCP_ENABLE_DEPLOY, agent markers, protected branches, branch lookup
  utils/
    steam-api.ts         Shared fetch wrapper, URL builders, API key helper, error formatting
    cache.ts             Response cache TTLs and the per-endpoint rate-limit token buckets
    confirm.ts           Shared dry_run/confirm gate for any live mutation
    annotations.ts       MCP tool annotation presets (READ_ONLY, LOCAL_ONLY, LIVE_WRITE)
    appdetails.ts        Store appdetails envelope and price classification, parsed once
    reviews.ts           IUserReviewsService/GetAppReviews client and enum mapping
    tags.ts              Top user tags (IStoreBrowseService/GetItems + IStoreService/GetTagList)
    leaderboards.ts      Leaderboard name/ID resolution
    achievementWrite.ts  Shared confirm-gated achievement set/clear
    pool.ts              mapPool: bounded concurrency, results in input order
    steamid.ts           Steam ID / vanity URL resolution
    env.ts               envFlag: boolean env parsing
    log.ts               STEAM_MCP_DEBUG logging (never logs query values)
    text.ts              HTML stripping and truncation
    string-literal.ts    Escaping for generated SDK code
    errors.ts            Custom error classes (rate limit, missing key, unavailable)
  partner/               Opt-in Partner-admin process (STEAM_PARTNER_ADMIN=1), not in the default bin or tarball
site/
  build.ts               Renders the GitHub Pages HTML from the real registrations
  write.ts               `npm run site` writes it to docs/
docs/                    GitHub Pages site (generated HTML + hand-written styles.css, site.js, fonts, assets)
```

**Key patterns:**

- Each tool is a self-contained module that exports `register(server: McpServer)` and calls `server.registerTool()` (never the deprecated `server.tool()`). Add new tools to a toolset in `src/tools/index.ts` (live mutations go in `mutations`, which is off by default; SteamPipe uploads go in `deploy`, which also needs `STEAM_MCP_ENABLE_DEPLOY=1`).
- Every tool declares `annotations` from `src/utils/annotations.ts`. Confirm-gated writes use `LIVE_WRITE` or `LIVE_WRITE_IDEMPOTENT`; `annotations.test.ts` enforces this.
- `steam-api.ts` provides `steamFetch()` which handles timeouts (15s via AbortController with `TimeoutError`), HTTP error detection (429 rate limits and transient 502/503/504 with up to 2 retries and exponential backoff, other 5xx unavailable), and JSON parsing. Public GETs are cached briefly (`cache.ts` TTLs, identical concurrent GETs share one request), and every request first takes a token from its endpoint's rate-limit bucket.
- `errorResponse()` formats errors as MCP-compatible `{ isError: true }` responses.
- Tools that need an API key call `requireApiKey()` which reads `STEAM_API_KEY` from env and throws `MissingApiKeyError` with setup instructions if missing.
- Any tool that performs a live mutation must use the shared confirm gate in `src/utils/confirm.ts`: spread `confirmSchema`, call `refuseIfUnconfirmed` before any network I/O, run the dry-run branch before `requireApiKey()`, and never send unless `dry_run: false` and `confirm: true`.
- Tools that work without any configuration: the network tools whose description says "No API key required" (getAppDetails, searchApps, getPlayerCount, getAchievementStats, getPriceOverview, getRegionalPricing, getReviews, getAppReviewSummary, getNewsForApp, getDeckCompatibility, getFeatured, compareApps, browseByTag, getWorkshopItem, and getGlobalStatsForGame when `stat_names` is given), plus the local tools (validateStoreAsset, validateStoreAssetDir, generateBuildConfig, validateBuildConfig, and the createLobby/uploadWorkshopItem SDK guides). The generated tool reference (`docs/tools.html`) shows each tool's key and is drift-tested.

## How to build and run

```bash
npm install
npm run build     # tsc - outputs to dist/
npm start         # node dist/index.js (stdio transport)
npm run dev       # tsx watch for development
npm run site      # regenerate the GitHub Pages HTML in docs/ (commit it)
```

The site (https://tmhsdigital.github.io/steam-mcp/) is deployed by `.github/workflows/pages.yml` on pushes to `main` that touch `docs/`. Tool names, counts, and key badges come from the registrations; a tool's key badge is read from its description ("No API key required", "Requires STEAM_API_KEY", "publisher key", "Financial API Group key"), so a new tool must say which key it needs. `site/build.test.ts` fails when `docs/` is stale: run `npm run site` after changing tools, prompts, resources, or site copy. The social image `docs/assets/og.png` is drawn by hand; the same test checks that the six tools it shows still exist with the same key.

## How to test

**Automated tests (vitest):**

```bash
npm test                # single run
npm run test:watch      # watch mode
npm run test:coverage   # with the coverage floor CI enforces
npm run typecheck       # tsc over src incl. tests (vitest strips types unchecked)
npm run contract        # live calls to every no-auth tool (after npm run build)
```

`src/tools/__tests__/harness.ts` captures the real registrations, so tests use the tools' own schemas and handlers. `handlers.test.ts` needs a success and error case for every tool and fails when a new tool has none. Tests also cover `steamFetch` retries and error detail, the confirm/dry-run gate and exact request bodies of write tools, and doc count drift. A nightly workflow (`contract.yml`) runs `npm run contract` and opens an issue when a live endpoint breaks.

**Manual testing** via MCP inspector or by configuring as an MCP server in Cursor:

```json
{
  "mcpServers": {
    "steam": {
      "command": "node",
      "args": ["dist/index.js"],
      "env": {
        "STEAM_API_KEY": "your_key_here"
      }
    }
  }
}
```

No-auth tools can be tested without setting `STEAM_API_KEY`.

## Environment variables

| Variable | Required | Description |
|----------|----------|-------------|
| `STEAM_API_KEY` | For some tools | Steam Web API key from https://steamcommunity.com/dev/apikey |
| `STEAM_FINANCIAL_API_KEY` | For sales and wishlist tools | Financial API Group key for IPartnerFinancialsService. Falls back to `STEAM_API_KEY`. |
| `STEAM_MCP_TRANSPORT` | No | `stdio` (default) or `http`. Same as `--transport`. HTTP also reads `--port`/`PORT` (3000) and `--host`/`HOST` (127.0.0.1). |
| `STEAM_MCP_HTTP_TOKEN` | HTTP off loopback | Bearer token (16+ chars) required on `/mcp`. The server refuses a non-loopback `--host` without it. |
| `STEAM_MCP_ALLOWED_HOSTS` | HTTP only | Comma-separated Host/Origin values to accept (default `localhost,127.0.0.1,[::1]`; `*` disables the check). DNS-rebinding guard, not access control. |
| `STEAM_MCP_HTTP_ALLOW_WRITES` | HTTP only | `1` lets the `mutations` toolset load in HTTP mode. |
| `STEAM_MCP_HTTP_ALLOW_ASSETS` | HTTP only | `1` lets the `assets` and `build` toolsets (local file access) load in HTTP mode. |
| `STEAM_MCP_TOOLSETS` | No | Comma-separated toolsets to load (`store`, `community`, `publisher`, `mutations`, `sdk`, `assets`, `build`, `deploy`) or `all`. Default: all except `mutations` and `deploy`. |
| `STEAM_MCP_READ_ONLY` | No | `1` removes the `mutations` and `deploy` toolsets even if listed. |
| `STEAM_MCP_ENABLE_DEPLOY` | For deploy | `1` lets the `deploy` toolset load when listed. Never loads over HTTP. |
| `STEAM_MCP_ALLOW_AGENT_DEPLOY` | No | `1` allows live deploys when an agent session marker (e.g. `CLAUDECODE`) is set. |
| `STEAM_BUILD_ACCOUNT` | For uploads | steamcmd account name (never a password); the login must be cached. |
| `STEAMCMD_PATH` | No | steamcmd executable (default `steamcmd` on PATH). |
| `STEAM_MCP_CACHE_TTL` | No | Unset: per-endpoint TTLs for public GETs (30s player count to 1h schema). `0` disables caching. Any other number of seconds replaces every TTL. |
| `STEAM_MCP_DEBUG` | No | `1` logs each Steam request (host, path, query keys, status, attempt, latency) to stderr and MCP logging. Never logs values. |
| `STEAM_PARTNER_ADMIN` | Partner process only | Must be `1` to start `src/partner/index.ts`. Ignored by the default bin. |
| `STEAM_PARTNER_COOKIES` | Partner process only | Path to a cookie jar. Never a cookie string. Gitignored. |
| `STEAM_PARTNER_PROFILE_DIR` | Partner process only | Reserved for profile-based sessions; not used yet. The process requires `STEAM_PARTNER_COOKIES`. |

## Relationship to the companion plugin

This repo ([Steam-MCP](https://github.com/TMHSDigital/Steam-MCP)) provides the live API layer. The companion repo ([Steam-Developer-Tools](https://github.com/TMHSDigital/Steam-Developer-Tools)) provides the Cursor IDE integration (skills, rules, and workflows). Together they give developers a complete Steam/Steamworks development toolkit inside Cursor.
