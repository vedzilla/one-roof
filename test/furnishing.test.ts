import { test } from "node:test";
import assert from "node:assert/strict";
import { RightmoveAdapter } from "../src/adapters/rightmove/index.ts";
import { OnTheMarketAdapter } from "../src/adapters/onthemarket/index.ts";
import { ListingStore } from "../src/store/listingStore.ts";
import type { FederatedListing, Listing } from "../src/core/types.ts";

test("RightmoveAdapter passes furnishTypes on rent searches", async () => {
  const seen: string[] = [];
  const adapter = new RightmoveAdapter({
    delay: async () => {},
    htmlGet: async (url) => {
      seen.push(url);
      return `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: { pageProps: { searchResults: { resultCount: "0", pagination: { last: 0 }, properties: [] } } },
      })}</script>`;
    },
  });

  const loc = { label: "Ealing", kind: "region" as const, portalRefs: { rightmove: "REGION^1" } };
  for await (const _ of adapter.search(
    { transactionType: "rent", furnishing: ["furnished", "part_furnished"] },
    loc,
  )) {
    /* noop */
  }
  assert.match(seen[0]!, /furnishTypes=furnished%2CpartFurnished/);
});

test("RightmoveAdapter normaliseDetail maps lettings.furnishType", async () => {
  const makeDetail = (furnishType: string) => {
    // Match Rightmove's numeric-reference cell pool (`outer.data` JSON string).
    const pool = [
      { propertyData: 1 },
      { id: 2, transactionType: 3, prices: 4, bedrooms: 6, address: 7, lettings: 9 },
      123,
      "LETTING",
      { primaryPrice: 5 },
      "£1,750 pcm",
      1,
      { displayAddress: 8 },
      "The Grove, Ealing",
      { furnishType: 10 },
      furnishType,
    ];
    return `<script>window.__PAGE_MODEL = ${JSON.stringify({ data: JSON.stringify(pool) })};</script>`;
  };

  const adapter = new RightmoveAdapter({
    htmlGet: async (url) => {
      if (url.includes("1")) return makeDetail("Furnished");
      if (url.includes("2")) return makeDetail("Part furnished");
      return makeDetail("Unfurnished");
    },
  });

  assert.equal(adapter.normalise(await adapter.getListing("1")).furnishing, "furnished");
  assert.equal(adapter.normalise(await adapter.getListing("2")).furnishing, "part_furnished");
  assert.equal(adapter.normalise(await adapter.getListing("3")).furnishing, "unfurnished");
});

test("OnTheMarketAdapter passes furnished param only for single value", async () => {
  const seen: string[] = [];
  const adapter = new OnTheMarketAdapter({
    delay: async () => {},
    htmlGet: async (url) => {
      seen.push(url);
      return `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
        props: { pageProps: { initialReduxState: { results: { totalResults: 0, list: [] } } } },
      })}</script>`;
    },
  });

  const loc = { label: "Ealing", kind: "town" as const, portalRefs: { onthemarket: "ealing" } };
  for await (const _ of adapter.search({ transactionType: "rent", furnishing: ["part_furnished"] }, loc)) {
    /* noop */
  }
  for await (const _ of adapter.search({ transactionType: "rent", furnishing: ["furnished", "part_furnished"] }, loc)) {
    /* noop */
  }

  assert.match(seen[0]!, /furnished=part-furnished/);
  assert.equal(seen[1]!.includes("furnished="), false);
});

test("ListingStore filters out unknown furnishing when furnishing filter is specified", () => {
  const store = new ListingStore();
  const mk = (id: string, furnishing?: Listing["furnishing"]): FederatedListing => {
    const p: Listing = {
      portal: "rightmove",
      portalListingId: id,
      url: "u",
      transactionType: "rent",
      status: "available",
      price: 1800,
      rentPeriod: "pcm",
      title: "",
      address: "Ealing",
      imageUrls: [],
      furnishing,
    };
    return { primary: p, portalListings: [p] };
  };
  store.add([mk("1", "furnished"), mk("2", "unfurnished"), mk("3", undefined)], "Ealing");

  const hits = store.searchAll("Ealing", { transactionType: "rent", furnishing: ["furnished"] });
  assert.deepEqual(hits.map((h) => h.primary.portalListingId), ["1"]);
});
