import { test } from "node:test";
import assert from "node:assert/strict";
import {
  commuteCellKey,
  nextWeekdayMorning,
  parseJourneyResult,
  planTflJourney,
  resolveTflDestination,
  tflConfigured,
} from "../src/enrichment/sources/tfl.ts";
import { TOOLS, type ToolContext } from "../src/mcp/tools.ts";
import { loadConfig } from "../src/core/config.ts";
import { ListingStore } from "../src/store/listingStore.ts";
import type { FederatedListing, Listing } from "../src/core/types.ts";

const commuteTool = TOOLS.find((t) => t.name === "commute_search")!;

test("tflConfigured reports optional TFL_APP_KEY status without echoing key", () => {
  const withoutKey = tflConfigured({});
  assert.equal(withoutKey.configured, false);
  assert.match(withoutKey.note ?? "", /TFL_APP_KEY/);

  const withKey = tflConfigured({ TFL_APP_KEY: "secret-key" });
  assert.equal(withKey.configured, true);
  assert.equal(JSON.stringify(withKey).includes("secret-key"), false);
});

test("nextWeekdayMorning picks a future Tuesday 09:00 and skips late-Dec holidays", () => {
  const dec22 = nextWeekdayMorning(new Date("2026-12-22T20:00:00Z"));
  assert.equal(dec22.date, "20270105");
  assert.equal(dec22.time, "0900");

  const mon = nextWeekdayMorning(new Date("2027-02-01T12:00:00Z"));
  assert.equal(mon.date, "20270202");
  assert.equal(mon.time, "0900");
});

test("parseJourneyResult selects shortest journey and counts transit changes", () => {
  const est = parseJourneyResult(
    {
      journeys: [
        {
          duration: 54,
          legs: [
            { mode: { id: "walking" } },
            { mode: { id: "tube", name: "Underground" }, routeOptions: [{ name: "District" }] },
          ],
        },
        {
          duration: 46,
          legs: [
            { mode: { id: "walking" } },
            { mode: { id: "elizabeth-line", name: "Elizabeth line" }, routeOptions: [{ name: "Elizabeth line" }] },
            { mode: { id: "tube", name: "Underground" }, routeOptions: [{ name: "Jubilee" }] },
            { mode: { id: "walking" } },
          ],
        },
      ],
    },
    "public_transport",
    { date: "20270105", time: "0900" },
  );
  assert.ok(est);
  assert.equal(est!.minutes, 46);
  assert.equal(est!.changes, 1);
  assert.deepEqual(est!.routes, ["Elizabeth line", "Jubilee"]);
  assert.equal(est!.summary, "46 min · 1 change · Elizabeth line -> Jubilee");

  const walk = parseJourneyResult({ journeys: [{ duration: 19, legs: [{ mode: { id: "walking" } }] }] }, "walking");
  assert.equal(walk?.summary, "19 min · walk");
  assert.equal(walk?.changes, 0);
});

test("planTflJourney appends app_key only when provided and omits mode for public_transport", async () => {
  const seen: string[] = [];
  const fetchJson = async <T>(url: string): Promise<T> => {
    seen.push(url);
    return { journeys: [{ duration: 22, legs: [{ mode: { id: "tube" }, routeOptions: [{ name: "Victoria" }] }] }] } as T;
  };

  const prev = process.env.TFL_APP_KEY;
  delete process.env.TFL_APP_KEY;
  try {
    const a = await planTflJourney(
      { lat: 51.486, lng: -0.123 },
      { lat: 51.497, lng: -0.130 },
      { mode: "public_transport", date: "20270105", time: "0900", fetchJson },
    );
    assert.equal(a?.minutes, 22);
    assert.equal(seen[0]!.includes("app_key="), false);
    assert.equal(seen[0]!.includes("mode="), false);
    assert.equal(seen[0]!.includes("date=20270105"), true);

    const b = await planTflJourney(
      { lat: 51.486, lng: -0.123 },
      { lat: 51.497, lng: -0.130 },
      { mode: "cycling", appKey: "k123", fetchJson },
    );
    assert.equal(b?.summary, "22 min · cycle");
    assert.equal(seen[1]!.includes("app_key=k123"), true);
    assert.equal(seen[1]!.includes("mode=cycle"), true);
  } finally {
    if (prev !== undefined) process.env.TFL_APP_KEY = prev;
  }
});

test("resolveTflDestination handles coordinates, postcodes, and StopPoint search", async () => {
  const coord = await resolveTflDestination("51.4975, -0.1297");
  assert.deepEqual(coord?.centroid, { lat: 51.4975, lng: -0.1297 });

  const pc = await resolveTflDestination("SW1P 3AA", {
    resolvePostcodeFn: async (p) => ({
      postcode: p,
      outcode: "SW1P",
      centroid: { lat: 51.4968, lng: -0.1286 },
    }),
  });
  assert.equal(pc?.label, "SW1P 3AA");

  const stn = await resolveTflDestination("Westminster", {
    fetchJson: async <T>() => ({ matches: [{ name: "Westminster", lat: 51.5016, lon: -0.1259 }] }) as T,
  });
  assert.equal(stn?.label, "Westminster");
  assert.deepEqual(stn?.centroid, { lat: 51.5016, lng: -0.1259 });
});

test("commuteCellKey groups nearby points into the same cell", () => {
  const a = commuteCellKey({ lat: 51.4968, lng: -0.1286 });
  const b = commuteCellKey({ lat: 51.4972, lng: -0.1291 });
  const far = commuteCellKey({ lat: 51.5136, lng: -0.3042 });
  assert.equal(a, b);
  assert.notEqual(a, far);
});

test("commute_search rejects driving mode cleanly", async () => {
  const store = new ListingStore();
  const ctx: ToolContext = {
    config: loadConfig({ UK_PROPERTY_MODE: "local" }),
    enrichment: {} as any,
    adapters: [],
    store,
  };
  const res = await commuteTool.handler(
    { destination: "SW1P 3AA", maxMinutes: 30, mode: "driving", transactionType: "rent" },
    ctx,
  );
  const body = JSON.parse(res.content[0]!.text);
  assert.equal(body.status, "unsupported_mode");
});

test("commute_search returns no_candidates when store is empty and no location given", async () => {
  const store = new ListingStore();
  const ctx: ToolContext = {
    config: loadConfig({ UK_PROPERTY_MODE: "local" }),
    enrichment: {} as any,
    adapters: [],
    store,
  };
  const res = await commuteTool.handler(
    { destination: "51.4968,-0.1286", maxMinutes: 30, mode: "public_transport", transactionType: "rent" },
    ctx,
  );
  const body = JSON.parse(res.content[0]!.text);
  assert.equal(body.status, "no_candidates");
});

test("commute_search filters cached listings cleanly against coordinates (offline)", async () => {
  const store = new ListingStore();
  const make = (id: string, price: number, lat: number, lng: number): FederatedListing => {
    const p: Listing = {
      portal: "rightmove",
      portalListingId: id,
      url: `https://example.com/${id}`,
      transactionType: "rent",
      status: "available",
      price,
      rentPeriod: "pcm",
      title: "",
      address: `Flat ${id}`,
      coordinates: { lat, lng },
      bedrooms: 1,
      imageUrls: [],
    };
    return { primary: p, portalListings: [p] };
  };
  store.add([make("1", 1800, 51.486, -0.123)], "Vauxhall");

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        journeys: [{ duration: 18, legs: [{ mode: { id: "bus" }, routeOptions: [{ name: "87" }] }] }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch;

  try {
    const ctx: ToolContext = {
      config: loadConfig({ UK_PROPERTY_MODE: "local" }),
      enrichment: {} as any,
      adapters: [],
      store,
    };
    const res = await commuteTool.handler(
      { destination: "51.4968,-0.1286", maxMinutes: 25, mode: "public_transport", transactionType: "rent", maxPrice: 2000 },
      ctx,
    );
    const body = JSON.parse(res.content[0]!.text);
    assert.equal(body.status, "ok");
    assert.equal(body.count, 1);
    assert.equal(body.listings[0].commute.minutes, 18);
    assert.equal(body.listings[0].commute.summary, "18 min · direct · 87");
  } finally {
    globalThis.fetch = origFetch;
  }
});
