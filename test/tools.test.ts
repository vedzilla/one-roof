import { test } from "node:test";
import assert from "node:assert/strict";
import { TOOLS, type ToolContext } from "../src/mcp/tools.ts";
import { loadConfig } from "../src/core/config.ts";
import { ListingStore } from "../src/store/listingStore.ts";
import { PortalBlockedError, type PortalAdapter } from "../src/core/adapter.ts";
import type { FederatedListing, Listing, SearchCriteria } from "../src/core/types.ts";

const searchTool = TOOLS.find((t) => t.name === "search_listings")!;

function makeListing(over: Partial<Listing> = {}): Listing {
  return {
    portal: "rightmove",
    portalListingId: "1",
    url: "https://www.rightmove.co.uk/properties/1",
    transactionType: "rent",
    status: "available",
    price: 1800,
    rentPeriod: "pcm",
    title: "1 bed flat",
    address: "Westminster, London",
    imageUrls: [],
    bedrooms: 1,
    ...over,
  };
}

function makeFed(over: Partial<Listing> = {}): FederatedListing {
  const primary = makeListing(over);
  return { primary, portalListings: [primary] };
}

function makeAdapter(opts: {
  id?: string;
  onSearch?: (criteria: SearchCriteria) => AsyncIterable<any>;
  blocked?: boolean;
}): PortalAdapter {
  const id = opts.id ?? "rightmove";
  return {
    id,
    transport: "direct",
    capabilities: { maxResults: 100, needsUnblocker: false, supportsRadius: true, supportsRent: true },
    resolveLocation: async (q) => [{ label: q, kind: "town", portalRefs: { [id]: `REGION^1` } }],
    search: (criteria) => {
      if (opts.blocked) {
        return (async function* () {
          throw new PortalBlockedError(id, "blocked");
        })();
      }
      if (opts.onSearch) return opts.onSearch(criteria);
      return (async function* () {
        yield { portal: id, portalListingId: "live-1", raw: makeListing({ portal: id, portalListingId: "live-1" }) };
      })();
    },
    getListing: async (pid) => ({ portal: id, portalListingId: pid, raw: makeListing({ portal: id, portalListingId: pid }) }),
    normalise: (raw) => raw.raw as Listing,
  };
}

function makeCtx(store: ListingStore, adapters: PortalAdapter[]): ToolContext {
  return {
    config: loadConfig({ UK_PROPERTY_MODE: "local" }),
    enrichment: {
      soldHistory: async () => [],
      epc: async () => [],
      propertyIntelligence: async () => ({}) as any,
      geocodePostcode: async () => undefined,
      geocodePlace: async () => undefined,
      autocomplete: async () => [],
      lookupPostcode: async () => undefined,
    } as any,
    adapters,
    store,
  };
}

test("search_listings ignores stray cached match below CACHE_HIT_FLOOR and fetches live", async () => {
  const store = new ListingStore();
  store.add([makeFed({ portalListingId: "c1", address: "Woodbridge Vale, Leeds LS6" })], "Leeds");
  let liveCalled = false;
  const ctx = makeCtx(store, [
    makeAdapter({
      onSearch: async function* () {
        liveCalled = true;
        yield { portal: "rightmove", portalListingId: "live-ls6", raw: makeListing({ portalListingId: "live-ls6" }) };
      },
    }),
  ]);

  const res = await searchTool.handler({ location: "LS6", transactionType: "rent" }, ctx);
  const body = JSON.parse(res.content[0]!.text);
  assert.equal(liveCalled, true);
  assert.equal(body.source, "live");
  assert.equal(body.count, 1);
});

test("search_listings refreshes stale local snapshot live and preserves maxBedrooms=0", async () => {
  const store = new ListingStore();
  const staleAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  (store as any).snapshot = {
    collectedAt: staleAt,
    areas: ["london"],
    listings: [{ ...makeFed({ portalListingId: "stale-1", address: "London", bedrooms: 0 }), areas: ["london"] }],
  };
  (store as any).areaCollectedAt.set("london", staleAt);

  let seenCriteria: SearchCriteria | undefined;
  const ctx = makeCtx(store, [
    makeAdapter({
      onSearch: async function* (criteria) {
        seenCriteria = criteria;
        yield { portal: "rightmove", portalListingId: "live-studio", raw: makeListing({ portalListingId: "live-studio", bedrooms: 0 }) };
      },
    }),
  ]);

  const res = await searchTool.handler(
    { location: "London", transactionType: "rent", minBedrooms: 0, maxBedrooms: 0 },
    ctx,
  );
  const body = JSON.parse(res.content[0]!.text);
  assert.equal(body.source, "live");
  assert.equal(seenCriteria?.minBedrooms, 0);
  assert.equal(seenCriteria?.maxBedrooms, 0);
});

test("search_listings fresh=true bypasses a fresh cached snapshot", async () => {
  const store = new ListingStore();
  store.add([makeFed({ portalListingId: "cached-1", address: "Westminster" })], "Westminster");
  let liveCalls = 0;
  const ctx = makeCtx(store, [
    makeAdapter({
      onSearch: async function* () {
        liveCalls++;
        yield { portal: "rightmove", portalListingId: "live-1", raw: makeListing({ portalListingId: "live-1" }) };
      },
    }),
  ]);

  const cachedRes = await searchTool.handler({ location: "Westminster", transactionType: "rent" }, ctx);
  assert.equal(JSON.parse(cachedRes.content[0]!.text).source, "cached");
  assert.equal(liveCalls, 0);

  const freshRes = await searchTool.handler({ location: "Westminster", transactionType: "rent", fresh: true }, ctx);
  assert.equal(JSON.parse(freshRes.content[0]!.text).source, "live");
  assert.equal(liveCalls, 1);
});

test("search_listings falls back to stale cache when all live portals fail", async () => {
  const store = new ListingStore();
  const staleAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  (store as any).snapshot = {
    collectedAt: staleAt,
    areas: ["london"],
    listings: [{ ...makeFed({ portalListingId: "stale-1", address: "London" }), areas: ["london"] }],
  };
  (store as any).areaCollectedAt.set("london", staleAt);

  const ctx = makeCtx(store, [makeAdapter({ blocked: true })]);
  const res = await searchTool.handler({ location: "London", transactionType: "rent" }, ctx);
  const body = JSON.parse(res.content[0]!.text);
  assert.equal(body.source, "cached");
  assert.equal(body.stale, true);
  assert.equal(body.count, 1);
});
