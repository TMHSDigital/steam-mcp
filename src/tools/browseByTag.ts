import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { steamApiUrl, steamFetch, errorResponse } from "../utils/steam-api.js";
import { READ_ONLY } from "../utils/annotations.js";
import { tagList, namesByWeight, type Tag } from "../utils/tags.js";

// IStoreQueryService/Query backs the store's own browse pages. It is public and
// keyless but undocumented, so scripts/contract-check.mjs watches it (#142).
// The sort values were matched against the store's search on 2026-11-29:
// 10 = the "Top Sellers" filter, 40 = "Release date" newest first, and
// 21 = review score (percent positive, then review count).
const SORTS = { top_sellers: 10, new: 40, reviews: 21 } as const;
type Sort = keyof typeof SORTS;

const inputSchema = {
  tags: z
    .array(z.string().trim().min(1))
    .min(1)
    .max(5)
    .describe('User tag names, e.g. ["Roguelike Deckbuilder", "Cozy"]. Apps must have every tag. Case-insensitive.'),
  sort: z
    .enum(["top_sellers", "new", "reviews"])
    .optional()
    .describe("top_sellers (default), new (latest release first), or reviews (highest percent positive)"),
  limit: z.number().int().min(1).max(50).optional().describe("Apps to return (default: 20)"),
  cc: z.string().length(2).optional().describe("Two-letter country code for prices (default: US)"),
};

const appRow = z.object({
  appid: z.number().int(),
  name: z.string().optional(),
  price: z.string().optional().describe('Formatted price, "free", or left out when not for sale'),
  final_price: z.number().int().optional().describe("Price in the currency's smallest unit (cents)"),
  discount_percent: z.number().optional(),
  release_date: z.string().optional().describe("YYYY-MM-DD"),
  review_score: z.string().optional().describe('Steam review summary, e.g. "Very Positive"'),
  review_positive_pct: z.number().optional(),
  review_count: z.number().int().optional(),
  tags: z.array(z.string()).optional().describe("Top user tags"),
});

const outputSchema = {
  tags: z.array(z.object({ name: z.string(), tagid: z.number().int() })).describe("The tags searched, as Steam names them"),
  sort: z.enum(["top_sellers", "new", "reviews"]),
  region: z.string(),
  total_matching: z.number().int().optional().describe("Released games with every tag"),
  apps: z.array(appRow),
};

interface QueryItem {
  appid?: number;
  success?: number;
  name?: string;
  is_free?: boolean;
  best_purchase_option?: {
    formatted_final_price?: string;
    final_price_in_cents?: string;
    discount_pct?: number;
  };
  reviews?: { summary_filtered?: { review_count?: number; percent_positive?: number; review_score_label?: string } };
  release?: { steam_release_date?: number; original_release_date?: number };
  tags?: Array<{ tagid: number; weight?: number }>;
}

/** Edit distance, for suggesting the tag the caller probably meant. */
function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length];
}

/** Up to 5 known tags close to `wanted`: substring matches first, then by edit distance. */
export function suggestTags(wanted: string, all: Tag[]): string[] {
  const w = wanted.toLowerCase();
  return all
    .map((t) => {
      const n = t.name.toLowerCase();
      const score = n.includes(w) || w.includes(n) ? 0 : distance(w, n);
      return { name: t.name, score };
    })
    .filter((s) => s.score <= Math.max(3, Math.floor(w.length / 3)))
    .sort((a, b) => a.score - b.score || a.name.localeCompare(b.name))
    .slice(0, 5)
    .map((s) => s.name);
}

const isoDate = (unix?: number) => (unix ? new Date(unix * 1000).toISOString().slice(0, 10) : undefined);

function row(item: QueryItem, names: Map<number, string>): z.infer<typeof appRow> {
  const buy = item.best_purchase_option;
  const reviews = item.reviews?.summary_filtered;
  const cents = buy?.final_price_in_cents !== undefined ? Number(buy.final_price_in_cents) : undefined;
  const tags = item.tags ? namesByWeight(item.tags, names) : [];
  return {
    appid: item.appid!,
    name: item.name,
    price: item.is_free ? "free" : buy?.formatted_final_price,
    final_price: item.is_free ? 0 : Number.isFinite(cents) ? cents : undefined,
    discount_percent: buy?.discount_pct || undefined,
    release_date: isoDate(item.release?.steam_release_date ?? item.release?.original_release_date),
    review_score: reviews?.review_count ? reviews.review_score_label : undefined,
    review_positive_pct: reviews?.review_count ? reviews.percent_positive : undefined,
    review_count: reviews?.review_count,
    tags: tags.length ? tags : undefined,
  };
}

export function register(server: McpServer): void {
  server.registerTool(
    "steam_browseByTag",
    {
      title: "Browse By Tag",
      description:
        'List released games that have every given user tag (e.g. "Roguelike Deckbuilder" + "Cozy"), sorted by top sellers, newest, or review score, with price, reviews, release date, and top tags. Use it to find comparables for steam_compareApps. Unknown tag names fail with close matches. No API key required.',
      inputSchema,
      outputSchema,
      annotations: READ_ONLY,
    },
    async ({ tags, sort, limit, cc }) => {
      try {
        const all = await tagList();
        const byName = new Map(all.map((t) => [t.name.toLowerCase(), t]));
        const matched: Tag[] = [];
        const unknown: string[] = [];
        for (const wanted of tags) {
          const tag = byName.get(wanted.toLowerCase());
          if (tag) matched.push(tag);
          else {
            const close = suggestTags(wanted, all);
            unknown.push(`"${wanted}"${close.length ? ` (did you mean: ${close.join(", ")}?)` : ""}`);
          }
        }
        if (unknown.length) {
          return errorResponse(new Error(`Unknown Steam tag ${unknown.join("; ")}. Use the tag names shown on store pages.`));
        }

        const sortBy: Sort = sort ?? "top_sellers";
        const region = (cc ?? "US").toUpperCase();
        const data = (await steamFetch(
          steamApiUrl("/IStoreQueryService/Query/v1/", {
            input_json: JSON.stringify({
              query: {
                start: 0,
                count: limit ?? 20,
                sort: SORTS[sortBy],
                filters: {
                  released_only: true,
                  type_filters: { include_games: true },
                  // One group per tag: an app must match every group.
                  tagids_must_match: matched.map((t) => ({ tagids: [t.tagid] })),
                },
              },
              context: { language: "english", country_code: region },
              data_request: {
                include_reviews: true,
                include_release: true,
                include_all_purchase_options: true,
                include_tag_count: 20,
              },
            }),
          }),
        )) as { response?: { metadata?: { total_matching_records?: number }; store_items?: QueryItem[] } };

        const names = new Map(all.map((t) => [t.tagid, t.name]));
        const apps = (data.response?.store_items ?? [])
          .filter((item) => item.success === 1 && item.appid !== undefined)
          .map((item) => row(item, names));

        const result = {
          tags: matched.map((t) => ({ name: t.name, tagid: t.tagid })),
          sort: sortBy,
          region,
          total_matching: data.response?.metadata?.total_matching_records,
          apps,
        };
        return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
      } catch (error) {
        return errorResponse(error);
      }
    },
  );
}
