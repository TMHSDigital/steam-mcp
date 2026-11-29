import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { steamPartnerUrl, steamFetch, financialErrorResponse, errorResponse } from "../utils/steam-api.js";
import { READ_ONLY } from "../utils/annotations.js";
import { mapPool } from "../utils/pool.js";

// IPartnerFinancialsService needs a Financial API Group key, which is separate
// from a normal publisher key: https://partner.steamgames.com/doc/webapi/IPartnerFinancialsService

export function financialKey(): string {
  const key = process.env.STEAM_FINANCIAL_API_KEY?.trim() || process.env.STEAM_API_KEY?.trim();
  if (!key) {
    throw new Error(
      "Set STEAM_FINANCIAL_API_KEY to a Financial API Group key (Steamworks > Users & Permissions > Manage Groups > create a Financial API Group). STEAM_API_KEY is used as a fallback. A free community key cannot read sales.",
    );
  }
  return key;
}

/** One quarter. The whole range is fetched and merged here, so totals and top N cover all of it (#145). */
const MAX_DAYS = 92;
const MAX_PAGES_PER_DATE = 50;
/** Dates fetched at once. Each date's max_id pages stay serial; this fits the partner host's bucket (burst 10, 5/s). */
const MAX_CONCURRENT_DATES = 4;

export function isRealDate(d: string): boolean {
  const parsed = new Date(`${d}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === d;
}

const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  // The regex allows 2024-02-30, which Date silently rolls over to 03-01.
  .refine(isRealDate, "not a valid date")
  .describe("Date in YYYY-MM-DD, Pacific Time (Steam's financial day)");

const inputSchema = {
  start_date: date,
  end_date: date.optional().describe("Last date, inclusive (default: start_date). The range, both ends included, is at most 92 days (one quarter)."),
  appid: z.number().int().positive().optional().describe("Only count sales of this app (matches appid or primary_appid)"),
  group_by: z
    .enum(["country", "day", "month", "app", "package", "platform"])
    .optional()
    .describe("How to group the totals (default: country). month buckets by Pacific Time calendar month (YYYY-MM)."),
  top: z.number().int().min(1).max(500).optional().describe("Return the top N groups by net revenue (default: 25)"),
  format: z.enum(["json", "csv"]).optional().describe("json (default) or csv for spreadsheets"),
  compare_previous: z
    .boolean()
    .optional()
    .describe(
      "Also total the same-length period ending the day before start_date, and add previous_*, delta_*, and delta_pct to each group and to totals (default: false). Doubles the number of requests. With group_by day or month, each day is compared with the day the same distance into the previous period.",
    ),
};

const figures = z.record(z.string(), z.number().nullable());

/**
 * The JSON summary. format csv returns the same object as structuredContent
 * (the SDK requires it once a tool declares an outputSchema), with the CSV as
 * the text block.
 */
const outputSchema = {
  start_date: z.string(),
  end_date: z.string(),
  previous_start_date: z.string().optional(),
  previous_end_date: z.string().optional(),
  timezone: z.string(),
  appid: z.number().int().optional(),
  group_by: z.enum(["country", "day", "month", "app", "package", "platform"]),
  rows_counted: z.number().int(),
  truncated_dates: z.array(z.string()).optional().describe("Dates cut off at the page limit; totals leave out the rest"),
  warning: z.string().optional(),
  group_count: z.number().int().describe("Groups before the top N cut"),
  totals: figures.describe("Totals over every group, plus previous_*, delta_*, and delta_pct with compare_previous"),
  groups: z
    .array(z.record(z.string(), z.union([z.string(), z.number(), z.null()])))
    .describe("Top N groups by net revenue: the group key, an optional name, the figures, and comparison fields"),
};

interface SalesRow {
  date?: string;
  appid?: number;
  primary_appid?: number;
  packageid?: number;
  platform?: string;
  country_code?: string;
  gross_units_sold?: number;
  gross_units_returned?: number;
  net_units_sold?: number;
  gross_units_activated?: number;
  gross_sales_usd?: string;
  net_sales_usd?: string;
}

interface SalesPage {
  results?: SalesRow[];
  max_id?: string | number;
  app_info?: Array<{ appid: number; app_name: string }>;
  package_info?: Array<{ packageid: number; package_name: string }>;
  country_info?: Array<{ country_code: string; country_name: string }>;
}

export function* dates(start: string, end: string): Generator<string> {
  const d = new Date(`${start}T00:00:00Z`);
  const last = new Date(`${end}T00:00:00Z`);
  while (d <= last) {
    yield d.toISOString().slice(0, 10);
    d.setUTCDate(d.getUTCDate() + 1);
  }
}

type DaySales = Required<Omit<SalesPage, "max_id">> & { truncated: boolean };

/**
 * Every DetailedSales row for one date, following max_id paging until it stops advancing.
 * `truncated` is true when the page cap was reached while max_id was still advancing,
 * so the rows for that date are incomplete.
 */
async function salesForDate(key: string, day: string): Promise<DaySales> {
  const merged: DaySales = { results: [], app_info: [], package_info: [], country_info: [], truncated: true };
  let highwatermark = "0";
  for (let page = 0; page < MAX_PAGES_PER_DATE; page++) {
    const data = (await steamFetch(
      steamPartnerUrl("/IPartnerFinancialsService/GetDetailedSales/v001/", {
        key,
        date: day,
        highwatermark_id: highwatermark,
      }),
    )) as { response?: SalesPage };
    const r = data.response ?? {};
    merged.results.push(...(r.results ?? []));
    merged.app_info.push(...(r.app_info ?? []));
    merged.package_info.push(...(r.package_info ?? []));
    merged.country_info.push(...(r.country_info ?? []));
    const next = String(r.max_id ?? highwatermark);
    if (next === highwatermark) {
      merged.truncated = false;
      break;
    }
    highwatermark = next;
  }
  return merged;
}

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export { toCsv };

const usd = (s: string | undefined) => (s ? Number(s) : 0);
const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Every key that appears in any row, so a column only some rows have (such as
 * `name`) is kept even when the first row lacks it. A key first seen in a later
 * row goes right after the key before it in that row, so columns keep the
 * order they have when every row has them.
 */
function csvColumns(rows: Array<Record<string, unknown>>): string[] {
  const cols: string[] = [];
  for (const row of rows) {
    let at = 0;
    for (const k of Object.keys(row)) {
      const i = cols.indexOf(k);
      if (i === -1) cols.splice(at++, 0, k);
      else at = i + 1;
    }
  }
  return cols;
}

function toCsv(rows: Array<Record<string, unknown>>): string {
  if (rows.length === 0) return "";
  const cols = csvColumns(rows);
  const esc = (v: unknown) => {
    const s = v === undefined || v === null ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(","), ...rows.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n");
}

type GroupBy = "country" | "day" | "month" | "app" | "package" | "platform";

/** Every sales figure, in output order. The one list the rest derive from (#116). */
const METRICS = [
  "gross_units_sold",
  "gross_units_returned",
  "net_units_sold",
  "gross_units_activated",
  "gross_sales_usd",
  "net_sales_usd",
] as const;
type Metric = (typeof METRICS)[number];
type Metrics = Record<Metric, number>;

/** USD figures: parsed from strings and rounded to cents in the output. */
const USD_METRICS: ReadonlySet<Metric> = new Set(["gross_sales_usd", "net_sales_usd"]);
/** Figures shown in totals. */
const TOTAL_METRICS = ["net_units_sold", "gross_sales_usd", "net_sales_usd"] as const satisfies readonly Metric[];
/** Figures that get previous_* and delta_* with compare_previous, in JSON and CSV. */
const COMPARED_METRICS = ["net_units_sold", "net_sales_usd"] as const satisfies readonly Metric[];

interface Group {
  key: string;
  m: Metrics;
}

function zeroMetrics(): Metrics {
  return Object.fromEntries(METRICS.map((k) => [k, 0])) as Metrics;
}

function emptyGroup(groupKey: string): Group {
  return { key: groupKey, m: zeroMetrics() };
}

function rowValue(row: SalesRow, metric: Metric): number {
  return USD_METRICS.has(metric) ? usd(row[metric] as string | undefined) : ((row[metric] as number | undefined) ?? 0);
}

/** A figure as output: USD rounded to cents. */
function display(metric: Metric, value: number): number {
  return USD_METRICS.has(metric) ? round2(value) : value;
}

interface WindowTotals {
  groups: Map<string, Group>;
  rowsSeen: number;
  truncatedDates: string[];
}

/**
 * Group every sales row for `days`, whose fetched sales are in `sales`.
 * `dayLabel` names the group for group_by day, so a previous period can be
 * keyed by the matching current day. Days are added in order, so the output
 * does not depend on the order the fetches finished in.
 */
function totalWindow(
  days: string[],
  sales: Map<string, DaySales>,
  appid: number | undefined,
  groupBy: GroupBy,
  names: Map<string, string>,
  dayLabel: (day: string) => string = (d) => d,
): WindowTotals {
  const groups = new Map<string, Group>();
  let rowsSeen = 0;
  const truncatedDates: string[] = [];

  for (const day of days) {
    const page = sales.get(day)!;
    if (page.truncated) truncatedDates.push(day);
    for (const a of page.app_info) names.set(`app:${a.appid}`, a.app_name);
    for (const p of page.package_info) names.set(`package:${p.packageid}`, p.package_name);
    for (const c of page.country_info) names.set(`country:${c.country_code}`, c.country_name);

    for (const row of page.results) {
      if (appid && row.appid !== appid && row.primary_appid !== appid) continue;
      rowsSeen++;
      const groupKey = {
        country: row.country_code ?? "unknown",
        day: dayLabel(day),
        // Dates are already Pacific Time financial days, so the month is the date's YYYY-MM.
        month: dayLabel(day).slice(0, 7),
        app: String(row.appid ?? row.primary_appid ?? "unknown"),
        package: String(row.packageid ?? "unknown"),
        platform: row.platform ?? "unknown",
      }[groupBy];
      const g = groups.get(groupKey) ?? emptyGroup(groupKey);
      for (const metric of METRICS) g.m[metric] += rowValue(row, metric);
      groups.set(groupKey, g);
    }
  }
  return { groups, rowsSeen, truncatedDates };
}

/** previous_* and delta_* per compared figure, then delta_pct (null when the previous period had no revenue). */
function comparison(cur: Metrics, prev: Metrics): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  for (const metric of COMPARED_METRICS) {
    out[`previous_${metric}`] = display(metric, prev[metric]);
    out[`delta_${metric}`] = display(metric, cur[metric] - prev[metric]);
  }
  out.delta_pct =
    prev.net_sales_usd === 0
      ? null
      : Math.round(((cur.net_sales_usd - prev.net_sales_usd) / Math.abs(prev.net_sales_usd)) * 1000) / 10;
  return out;
}

function sumGroups(groups: Iterable<Group>): Metrics {
  const sum = zeroMetrics();
  for (const g of groups) {
    for (const metric of METRICS) sum[metric] += g.m[metric];
  }
  return sum;
}

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

/**
 * A callback that reports one more date fetched, as an MCP progress
 * notification, when the client sent a progressToken. A 92-day comparison is
 * 184 dates of paged calls, so long calls should not look hung (#145).
 * A failed notification never fails the report.
 */
export function progressReporter(extra: Extra | undefined, total: number): () => Promise<void> {
  const token = extra?._meta?.progressToken;
  let done = 0;
  return async () => {
    done++;
    if (token === undefined || !extra) return;
    try {
      await extra.sendNotification({
        method: "notifications/progress",
        params: { progressToken: token, progress: done, total, message: `Fetched ${done} of ${total} dates` },
      });
    } catch {
      // Progress is best effort.
    }
  };
}

export function register(server: McpServer): void {
  server.registerTool(
    "steam_getSalesSummary",
    {
      title: "Get Sales Summary",
      description:
        "Summarize your Steam sales for a date range (up to 92 days, one quarter): units sold, returned, and activated, and gross and net revenue in USD, grouped by country, day, month, app, package, or platform, optionally compared with the previous period of the same length. Reads IPartnerFinancialsService with a Financial API Group key (STEAM_FINANCIAL_API_KEY, or STEAM_API_KEY), server IP allowlisted.",
      inputSchema,
      outputSchema,
      annotations: READ_ONLY,
    },
    async ({ start_date, end_date, appid, group_by, top, format, compare_previous }, extra?: Extra) => {
      try {
        const end = end_date ?? start_date;
        const days = [...dates(start_date, end)];
        if (days.length === 0) {
          return errorResponse(new Error("end_date is before start_date."));
        }
        if (days.length > MAX_DAYS) {
          return errorResponse(new Error(`At most ${MAX_DAYS} days per call (asked for ${days.length}).`));
        }
        const key = financialKey();
        const groupBy = group_by ?? "country";
        const names = new Map<string, string>();

        const previousDays = days.map((d) => addDays(d, -days.length));
        // Both windows' dates share one pool (#111).
        const toFetch = compare_previous ? [...days, ...previousDays] : days;
        const progress = progressReporter(extra, toFetch.length);
        const fetched = await mapPool(toFetch, MAX_CONCURRENT_DATES, async (day) => {
          const result = await salesForDate(key, day);
          await progress();
          return result;
        });
        const sales = new Map(toFetch.map((day, i) => [day, fetched[i]]));

        const current = totalWindow(days, sales, appid, groupBy, names);
        const previous = compare_previous
          ? totalWindow(previousDays, sales, appid, groupBy, names, (d) => addDays(d, days.length))
          : undefined;
        if (previous) {
          // Groups that sold only in the previous period still show, with zeros for this one.
          for (const k of previous.groups.keys()) {
            if (!current.groups.has(k)) current.groups.set(k, emptyGroup(k));
          }
        }
        const truncatedDates = [...(previous?.truncatedDates ?? []), ...current.truncatedDates];

        const sorted = [...current.groups.entries()]
          .map(([groupKey, g]) => {
            const name = names.get(`${groupBy}:${g.key}`);
            const prev = previous ? (previous.groups.get(groupKey) ?? emptyGroup(groupKey)) : undefined;
            const row: Record<string, number | string | null> = { [groupBy]: g.key };
            for (const metric of METRICS) row[metric] = display(metric, g.m[metric]);
            return {
              row: { ...row, ...(name ? { name } : {}), ...(prev ? comparison(g.m, prev.m) : {}) },
              net: display("net_sales_usd", g.m.net_sales_usd),
            };
          })
          .sort((a, b) => b.net - a.net)
          .map((s) => s.row);
        const shown = sorted.slice(0, top ?? 25);
        const cur = sumGroups(current.groups.values());
        const totals = {
          ...Object.fromEntries(TOTAL_METRICS.map((metric) => [metric, display(metric, cur[metric])])),
          ...(previous ? comparison(cur, sumGroups(previous.groups.values())) : {}),
        };

        const warning =
          truncatedDates.length > 0
            ? `Incomplete: stopped after ${MAX_PAGES_PER_DATE} pages on ${truncatedDates.join(", ")}, so the totals leave out the rest of those dates' sales.`
            : undefined;

        const summary = {
          start_date,
          end_date: end,
          ...(previous
            ? { previous_start_date: previousDays[0], previous_end_date: previousDays[previousDays.length - 1] }
            : {}),
          timezone: "America/Los_Angeles (Steam financial day)",
          ...(appid ? { appid } : {}),
          group_by: groupBy,
          rows_counted: current.rowsSeen,
          ...(warning ? { truncated_dates: truncatedDates, warning } : {}),
          group_count: sorted.length,
          totals,
          groups: shown,
        };

        if (format === "csv") {
          const content = [{ type: "text" as const, text: toCsv(shown) }];
          if (warning) content.push({ type: "text" as const, text: warning });
          return { content, structuredContent: summary };
        }
        return { content: [{ type: "text", text: JSON.stringify(summary) }], structuredContent: summary };
      } catch (error) {
        return financialErrorResponse(error);
      }
    },
  );
}
