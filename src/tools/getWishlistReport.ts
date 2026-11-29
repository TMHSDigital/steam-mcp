import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { steamPartnerUrl, steamFetch, financialErrorResponse, errorResponse } from "../utils/steam-api.js";
import { SteamApiError } from "../utils/errors.js";
import { READ_ONLY } from "../utils/annotations.js";
import { mapPool } from "../utils/pool.js";
import { financialKey, isRealDate, dates, toCsv } from "./getSalesSummary.js";

// IPartnerFinancialsService/GetAppWishlistReporting (GET v001, partner host, Financial
// API Group key): one app and one GMT date per call, no paging, with overall,
// per-country, and per-language summaries.
// https://partner.steamgames.com/doc/webapi/IPartnerFinancialsService#GetAppWishlistReporting

/** One quarter, the same cap as steam_getSalesSummary. One request per date. */
const MAX_DAYS = 92;
/** Dates fetched at once; fits the partner host's bucket (burst 10, 5/s). */
const MAX_CONCURRENT_DATES = 4;

const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .refine(isRealDate, "not a valid date")
  .describe("Date in YYYY-MM-DD, GMT (wishlist days are GMT, unlike sales days)");

const GROUPS = ["day", "country", "language"] as const;
type GroupBy = (typeof GROUPS)[number];

const inputSchema = {
  appid: z.number().int().positive().describe("Your app's appid"),
  start_date: date,
  end_date: date.optional().describe("Last date, inclusive (default: start_date). At most 92 days."),
  group_by: z.enum(GROUPS).optional().describe("day (default), country, or language"),
  top: z.number().int().min(1).max(500).optional().describe("With country or language: the top N groups by adds (default: 25)"),
  format: z.enum(["json", "csv"]).optional().describe("json (default) or csv for spreadsheets"),
};

const figures = {
  adds: z.number().int(),
  deletes: z.number().int(),
  purchases: z.number().int(),
  gifts: z.number().int(),
  net_change: z.number().int().describe("adds - deletes - purchases - gifts: the change in outstanding wishlists"),
};

const outputSchema = {
  appid: z.number().int(),
  start_date: z.string(),
  end_date: z.string(),
  timezone: z.string(),
  group_by: z.enum(GROUPS),
  app_min_date: z.string().optional().describe("Earliest date Steam has wishlist data for this app"),
  dates_without_data: z.array(z.string()).optional().describe("Dates Steam returned no data for (before app_min_date, or not yet published)"),
  totals: z.object({
    ...figures,
    adds_windows: z.number().int(),
    adds_mac: z.number().int(),
    adds_linux: z.number().int(),
  }),
  group_count: z.number().int().describe("Groups before the top N cut"),
  groups: z.array(z.record(z.string(), z.union([z.string(), z.number()]))),
};

interface Summary {
  wishlist_adds?: number;
  wishlist_deletes?: number;
  wishlist_purchases?: number;
  wishlist_gifts?: number;
  wishlist_adds_windows?: number;
  wishlist_adds_mac?: number;
  wishlist_adds_linux?: number;
}

interface DayReport {
  date?: string;
  app_min_date?: string;
  wishlist_summary?: Summary;
  country_summary?: Array<{ country_code?: string; country_name?: string; summary_actions?: Summary }>;
  language_summary?: Array<{ language?: number; language_name?: string; summary_actions?: Summary }>;
}

interface Counts {
  adds: number;
  deletes: number;
  purchases: number;
  gifts: number;
}

const zero = (): Counts => ({ adds: 0, deletes: 0, purchases: 0, gifts: 0 });

function add(into: Counts, s: Summary | undefined): void {
  into.adds += s?.wishlist_adds ?? 0;
  into.deletes += s?.wishlist_deletes ?? 0;
  into.purchases += s?.wishlist_purchases ?? 0;
  into.gifts += s?.wishlist_gifts ?? 0;
}

const withNet = (c: Counts) => ({ ...c, net_change: c.adds - c.deletes - c.purchases - c.gifts });

async function reportForDate(key: string, appid: number, day: string): Promise<DayReport> {
  const data = (await steamFetch(
    steamPartnerUrl("/IPartnerFinancialsService/GetAppWishlistReporting/v001/", { key, appid, date: day }),
  )) as { response?: DayReport };
  return data.response ?? {};
}

export function register(server: McpServer): void {
  server.registerTool(
    "steam_getWishlistReport",
    {
      title: "Get Wishlist Report",
      description:
        "Report wishlist adds, deletes, purchases, gifts, and net change for one of your apps over up to 92 days (GMT dates), by day, country, or language, as JSON or CSV. Reads IPartnerFinancialsService/GetAppWishlistReporting with a Financial API Group key (STEAM_FINANCIAL_API_KEY, or STEAM_API_KEY), server IP allowlisted.",
      inputSchema,
      outputSchema,
      annotations: READ_ONLY,
    },
    async ({ appid, start_date, end_date, group_by, top, format }) => {
      try {
        const end = end_date ?? start_date;
        const days = [...dates(start_date, end)];
        if (days.length === 0) return errorResponse(new Error("end_date is before start_date."));
        if (days.length > MAX_DAYS) {
          return errorResponse(new Error(`At most ${MAX_DAYS} days per call (asked for ${days.length}).`));
        }
        const key = financialKey();
        const groupBy: GroupBy = group_by ?? "day";
        const reports = await mapPool(days, MAX_CONCURRENT_DATES, (day) => reportForDate(key, appid, day));

        const totals = { ...zero(), adds_windows: 0, adds_mac: 0, adds_linux: 0 };
        const groups = new Map<string, { label?: string; counts: Counts }>();
        const group = (k: string, label?: string) => {
          const g = groups.get(k) ?? { label, counts: zero() };
          groups.set(k, g);
          return g;
        };
        const missing: string[] = [];
        let appMinDate: string | undefined;

        days.forEach((day, i) => {
          const r = reports[i];
          appMinDate ??= r.app_min_date;
          if (!r.wishlist_summary) {
            // Outside the app's range Steam returns only app_min_date.
            missing.push(day);
            if (groupBy === "day") group(day);
            return;
          }
          add(totals, r.wishlist_summary);
          totals.adds_windows += r.wishlist_summary.wishlist_adds_windows ?? 0;
          totals.adds_mac += r.wishlist_summary.wishlist_adds_mac ?? 0;
          totals.adds_linux += r.wishlist_summary.wishlist_adds_linux ?? 0;
          if (groupBy === "day") add(group(day).counts, r.wishlist_summary);
          if (groupBy === "country") {
            for (const c of r.country_summary ?? []) add(group(c.country_code ?? "unknown", c.country_name).counts, c.summary_actions);
          }
          if (groupBy === "language") {
            for (const l of r.language_summary ?? []) {
              add(group(l.language_name ?? String(l.language ?? "unknown")).counts, l.summary_actions);
            }
          }
        });

        let rows = [...groups.entries()].map(([k, g]) => ({
          [groupBy]: k,
          ...(g.label ? { name: g.label } : {}),
          ...withNet(g.counts),
        }));
        // Days stay in date order; countries and languages are ranked by adds.
        if (groupBy !== "day") rows = rows.sort((a, b) => b.adds - a.adds).slice(0, top ?? 25);

        const summary = {
          appid,
          start_date,
          end_date: end,
          timezone: "GMT (wishlist day)",
          group_by: groupBy,
          ...(appMinDate ? { app_min_date: appMinDate } : {}),
          ...(missing.length ? { dates_without_data: missing } : {}),
          totals: { ...withNet(totals), adds_windows: totals.adds_windows, adds_mac: totals.adds_mac, adds_linux: totals.adds_linux },
          group_count: groups.size,
          groups: rows,
        };

        if (format === "csv") {
          return { content: [{ type: "text" as const, text: toCsv(rows) }], structuredContent: summary };
        }
        return { content: [{ type: "text", text: JSON.stringify(summary) }], structuredContent: summary };
      } catch (error) {
        if (error instanceof SteamApiError && error.statusCode === 400) {
          return errorResponse(
            new Error(
              "HTTP 400 - Steam rejected the request. Check that the appid belongs to your partner account and the dates are YYYY-MM-DD (GMT).",
            ),
          );
        }
        return financialErrorResponse(error);
      }
    },
  );
}
