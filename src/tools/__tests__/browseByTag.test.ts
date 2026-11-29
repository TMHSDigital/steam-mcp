import { describe, it, expect, vi, afterEach } from "vitest";
import { registeredTools } from "./harness.js";
import { suggestTags } from "../browseByTag.js";

const browse = registeredTools().get("steam_browseByTag")!.handler;

const TAGS = [
  { tagid: 1664, name: "Puzzle" },
  { tagid: 3964, name: "Pixel Graphics" },
  { tagid: 13782, name: "Roguelike Deckbuilder" },
  { tagid: 1716, name: "Roguelike" },
  { tagid: 4726, name: "Cute" },
  { tagid: 1662, name: "Survival" },
];

/** Answers GetTagList with TAGS and Query with `items`, recording the Query input. */
function steamFetchMock(items: unknown[] = [], total = items.length) {
  const queries: Array<Record<string, any>> = [];
  const fn = vi.fn(async (url: string) => {
    const u = new URL(url);
    if (u.pathname.includes("GetTagList")) return new Response(JSON.stringify({ response: { tags: TAGS } }));
    queries.push(JSON.parse(u.searchParams.get("input_json")!));
    return new Response(JSON.stringify({ response: { metadata: { total_matching_records: total }, store_items: items } }));
  });
  return { fn, queries };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("steam_browseByTag (#142)", () => {
  it("needs every tag (one tagids group each) and maps sort names to the store's values", async () => {
    const { fn, queries } = steamFetchMock();
    vi.stubGlobal("fetch", fn);

    for (const [sort, value] of [[undefined, 10], ["top_sellers", 10], ["new", 40], ["reviews", 21]] as const) {
      const result = await browse({ tags: ["roguelike deckbuilder", "CUTE"], ...(sort ? { sort } : {}), limit: 5, cc: "de" });
      expect(result.isError).toBeUndefined();
      const q = queries.at(-1)!;
      expect(q.query.sort).toBe(value);
      expect(q.query.count).toBe(5);
      expect(q.query.filters.tagids_must_match).toEqual([{ tagids: [13782] }, { tagids: [4726] }]);
      expect(q.query.filters.released_only).toBe(true);
      expect(q.context.country_code).toBe("DE");
      const body = JSON.parse(result.content[0].text);
      expect(body.tags).toEqual([
        { name: "Roguelike Deckbuilder", tagid: 13782 },
        { name: "Cute", tagid: 4726 },
      ]);
      expect(body.region).toBe("DE");
    }
    // The tag list comes from the keyless endpoint, never with a key.
    expect(fn.mock.calls.every(([url]) => !new URL(url).searchParams.has("key"))).toBe(true);
  });

  it("returns compact rows: price, reviews, release date, and top tags by weight", async () => {
    const { fn } = steamFetchMock(
      [
        {
          appid: 646570,
          success: 1,
          name: "Slay the Spire",
          best_purchase_option: { formatted_final_price: "$6.24", final_price_in_cents: "624", discount_pct: 75 },
          reviews: { summary_filtered: { review_count: 150000, percent_positive: 97, review_score_label: "Overwhelmingly Positive" } },
          release: { steam_release_date: 1548115200 },
          tags: [
            { tagid: 1716, weight: 300 },
            { tagid: 13782, weight: 900 },
            { tagid: 999999, weight: 800 },
          ],
        },
        { appid: 5, success: 1, name: "Free One", is_free: true, reviews: { summary_filtered: { review_count: 0 } } },
        { appid: 6, success: 2 },
      ],
      1234,
    );
    vi.stubGlobal("fetch", fn);

    const body = JSON.parse((await browse({ tags: ["Roguelike Deckbuilder"] })).content[0].text);
    expect(body.total_matching).toBe(1234);
    expect(body.apps).toEqual([
      {
        appid: 646570,
        name: "Slay the Spire",
        price: "$6.24",
        final_price: 624,
        discount_percent: 75,
        release_date: "2019-01-22",
        review_score: "Overwhelmingly Positive",
        review_positive_pct: 97,
        review_count: 150000,
        tags: ["Roguelike Deckbuilder", "Roguelike"],
      },
      { appid: 5, name: "Free One", price: "free", final_price: 0, review_count: 0 },
    ]);
  });

  it("fails on unknown tags with close matches instead of returning nothing", async () => {
    const { fn, queries } = steamFetchMock();
    vi.stubGlobal("fetch", fn);

    const result = await browse({ tags: ["Puzzle", "Rogue-like Deck builder", "zzzzzzzzzz"] });
    expect(result.isError).toBe(true);
    const text = result.content[0].text;
    expect(text).toContain('"Rogue-like Deck builder" (did you mean: Roguelike Deckbuilder');
    expect(text).toContain('"zzzzzzzzzz"');
    expect(text).not.toContain('"Puzzle"');
    expect(queries).toHaveLength(0);
  });

  it("suggests substring matches before edit-distance ones", () => {
    expect(suggestTags("rogue", TAGS)).toEqual(["Roguelike", "Roguelike Deckbuilder"]);
    expect(suggestTags("Survivl", TAGS)).toEqual(["Survival"]);
    expect(suggestTags("qqqqqqqq", TAGS)).toEqual([]);
  });

  it("rejects an empty or oversized tag list at the schema", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const { schemaOf, registeredTools: all } = await import("./harness.js");
    const schema = schemaOf(all().get("steam_browseByTag")!);
    expect(schema.safeParse({ tags: [] }).success).toBe(false);
    expect(schema.safeParse({ tags: ["a", "b", "c", "d", "e", "f"] }).success).toBe(false);
    expect(schema.safeParse({ tags: ["Puzzle"], limit: 51 }).success).toBe(false);
  });
});
