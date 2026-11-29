import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { registeredTools } from "./harness.js";

vi.mock("../../utils/cache.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/cache.js")>()),
  acquireToken: async () => 0,
}));

const report = registeredTools().get("steam_getWishlistReport")!.handler;

const day = (adds: number, extra: Record<string, unknown> = {}) => ({
  response: {
    appid: 480,
    app_min_date: "2026-10-02",
    wishlist_summary: { wishlist_adds: adds, wishlist_deletes: 1, wishlist_purchases: 2, wishlist_gifts: 0, wishlist_adds_windows: adds, wishlist_adds_mac: 0, wishlist_adds_linux: 0 },
    country_summary: [
      { country_code: "US", country_name: "United States", summary_actions: { wishlist_adds: adds - 1, wishlist_deletes: 1 } },
      { country_code: "DE", country_name: "Germany", summary_actions: { wishlist_adds: 1, wishlist_purchases: 2 } },
    ],
    language_summary: [{ language: 0, language_name: "english", summary_actions: { wishlist_adds: adds } }],
    ...extra,
  },
});

/** 2026-10-01 is before app_min_date: Steam answers with only app_min_date. */
function fetchByDate() {
  return vi.fn(async (url: string) => {
    const d = new URL(url).searchParams.get("date");
    const body = d === "2026-10-01" ? { response: { app_min_date: "2026-10-02" } } : day(d === "2026-10-02" ? 10 : 20);
    return new Response(JSON.stringify(body));
  });
}

beforeEach(() => vi.stubEnv("STEAM_FINANCIAL_API_KEY", "FINKEY_NOT_REAL"));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("steam_getWishlistReport (#138)", () => {
  it("calls GetAppWishlistReporting once per GMT date with the financial key", async () => {
    const fetchMock = fetchByDate();
    vi.stubGlobal("fetch", fetchMock);
    const body = JSON.parse((await report({ appid: 480, start_date: "2026-10-01", end_date: "2026-10-03" })).content[0].text);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const u = new URL(fetchMock.mock.calls[0][0] as string);
    expect(u.host).toBe("partner.steam-api.com");
    expect(u.pathname).toBe("/IPartnerFinancialsService/GetAppWishlistReporting/v001/");
    expect(u.searchParams.get("key")).toBe("FINKEY_NOT_REAL");
    expect(u.searchParams.get("appid")).toBe("480");
    expect(u.searchParams.get("highwatermark_id")).toBeNull();

    expect(body.timezone).toContain("GMT");
    expect(body.app_min_date).toBe("2026-10-02");
    expect(body.dates_without_data).toEqual(["2026-10-01"]);
    expect(body.totals).toEqual({ adds: 30, deletes: 2, purchases: 4, gifts: 0, net_change: 24, adds_windows: 30, adds_mac: 0, adds_linux: 0 });
    // Days in date order, including the empty one.
    expect(body.groups.map((g: { day: string }) => g.day)).toEqual(["2026-10-01", "2026-10-02", "2026-10-03"]);
    expect(body.groups[0]).toMatchObject({ adds: 0, net_change: 0 });
    expect(body.groups[2]).toMatchObject({ adds: 20, deletes: 1, purchases: 2, net_change: 17 });
  });

  it("groups by country (ranked by adds) and by language", async () => {
    vi.stubGlobal("fetch", fetchByDate());
    const byCountry = JSON.parse(
      (await report({ appid: 480, start_date: "2026-10-02", end_date: "2026-10-03", group_by: "country", top: 1 })).content[0].text,
    );
    expect(byCountry.group_count).toBe(2);
    expect(byCountry.groups).toEqual([{ country: "US", name: "United States", adds: 28, deletes: 2, purchases: 0, gifts: 0, net_change: 26 }]);

    const byLanguage = JSON.parse(
      (await report({ appid: 480, start_date: "2026-10-02", end_date: "2026-10-03", group_by: "language" })).content[0].text,
    );
    expect(byLanguage.groups).toEqual([expect.objectContaining({ language: "english", adds: 30 })]);
  });

  it("exports CSV with the summary as structuredContent", async () => {
    vi.stubGlobal("fetch", fetchByDate());
    const result = await report({ appid: 480, start_date: "2026-10-02", format: "csv" });
    const [header, row] = result.content[0].text.split("\n");
    expect(header).toBe("day,adds,deletes,purchases,gifts,net_change");
    expect(row).toBe("2026-10-02,10,1,2,0,7");
    expect(result.structuredContent).toMatchObject({ group_by: "day" });
  });

  it("refuses ranges over 92 days and reversed ranges without calling Steam", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect((await report({ appid: 480, start_date: "2026-01-01", end_date: "2026-04-03" })).content[0].text).toContain("At most 92 days");
    expect((await report({ appid: 480, start_date: "2026-03-01", end_date: "2026-01-01" })).isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("explains a 400 in terms of appid and GMT dates", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 400 })));
    const result = await report({ appid: 480, start_date: "2026-10-02" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("GMT");
    expect(result.content[0].text).not.toContain("highwatermark");
  });
});
