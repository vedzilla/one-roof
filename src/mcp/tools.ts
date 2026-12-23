import { z } from "zod";
import type { Config } from "../core/config.js";
import type { EnrichmentClient } from "../enrichment/client.js";
import type { PortalAdapter } from "../core/adapter.js";
import type { PropertyKind, SearchCriteria, LocationRef, SearchResult, FederatedListing } from "../core/types.js";
import { federatedSearch } from "../federation/search.js";
import { resolvePortalLocation } from "../federation/locate.js";
import { distanceM } from "../federation/dedup.js";
import {
  commuteCellKey,
  nextWeekdayMorning,
  planTflJourney,
  resolveTflDestination,
  tflConfigured,
  TflRateLimitError,
  type CommuteEstimate,
  type CommuteMode,
} from "../enrichment/sources/tfl.js";
import {
  resolveLocation,
  findComparables,
  marketStats,
  extractPostcode,
  extractPaon,
  saleFor,
} from "./intelligence.js";

/**
 * The ten-tool surface. Each entry declares a Zod raw-shape input schema and a
 * handler. Handlers are wired to real backends across build phases; where a
 * backend is not yet available they return a clear, structured "unavailable"
 * result rather than throwing, so the server is always inspectable.
 */

export interface ToolContext {
  config: Config;
  enrichment: EnrichmentClient;
  /** Portal adapters keyed by id (rightmove, onthemarket, zoopla). */
  adapters: PortalAdapter[];
  /** Collected snapshot store; when loaded, searches read from it (fast, never blocked). */
  store?: import("../store/listingStore.js").ListingStore;
  /** Provenance of the most recent search, surfaced by list_sources. */
  lastSearch?: { at: string; location: string; result: SearchResult };
}

function optionalNum(v: unknown): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** Wrap any JSON-serialisable value as a tool text result. */
function json(value: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

/** Compact listing row shared by the snapshot and live search paths. */
function listingRow(f: FederatedListing) {
  return {
    portal: f.primary.portal,
    id: f.primary.portalListingId,
    seenOn: f.portalListings.map((p) => ({ portal: p.portal, price: p.price, url: p.url })),
    price: f.primary.price,
    rentPeriod: f.primary.rentPeriod,
    bedrooms: f.primary.bedrooms,
    bathrooms: f.primary.bathrooms,
    kind: f.primary.propertyKind,
    address: f.primary.address,
    url: f.primary.url,
    pricePerSqft: f.pricePerSqft,
    // "same-postcode" means the most recent sale in the same postcode, not
    // this home's own history. Say so rather than implying otherwise.
    lastSale: saleFor(f.primary.address, f.property?.transactions),
  };
}

export interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
  [key: string]: unknown;
}

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: z.ZodRawShape;
  handler: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;
}

// --- shared schema fragments -------------------------------------------------

const transactionType = z
  .enum(["sale", "rent"])
  .describe("Whether to search properties for sale or to rent.");

const propertyKind = z.enum([
  "flat",
  "terraced",
  "semi-detached",
  "detached",
  "bungalow",
  "maisonette",
  "land",
  "other",
]);

// --- placeholder result helper ----------------------------------------------

function notYetWired(tool: string, phase: string): ToolResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(
          {
            tool,
            status: "unavailable",
            reason: `Backend for '${tool}' is delivered in ${phase}. The tool contract is stable; the handler is not yet wired.`,
          },
          null,
          2,
        ),
      },
    ],
    isError: false,
  };
}

// --- tool definitions --------------------------------------------------------

export const TOOLS: ToolDef[] = [
  {
    name: "resolve_location",
    title: "Resolve location",
    description:
      "Turn free text like 'Clapham', 'near Leeds station', or 'SW11' into structured geography (outcodes, centroid, per-portal identifiers). Call this first; feed its result into search_listings.",
    inputSchema: {
      query: z.string().min(1).describe("Free-text place, postcode, or landmark."),
    },
    handler: async (args, ctx) => {
      const ref = await resolveLocation(ctx.enrichment, String(args.query));
      if (!ref) return json({ status: "not_found", query: args.query });
      return json({
        status: "ok",
        location: ref,
        note:
          ref.kind === "town"
            ? "Place name resolved without a centroid — portal typeahead (Phase 3) will add precise ids."
            : undefined,
      });
    },
  },
  {
    name: "search_listings",
    title: "Search listings",
    description:
      "Primary tool. Federated live search across every portal (Rightmove, Zoopla, OnTheMarket), deduplicated across portals and enriched with open data (latest Land Registry sale for the address where the house number matches, otherwise for the same postcode (see lastSale.match), plus EPC floor area, £/sqft, council tax, flood, crime, schools). Returns a coverage flag so truncation is never silent.",
    inputSchema: {
      location: z.string().min(1).describe("Place, postcode, or the label from resolve_location."),
      transactionType,
      minPrice: z.number().int().nonnegative().optional(),
      maxPrice: z.number().int().nonnegative().optional(),
      minBedrooms: z.number().int().nonnegative().optional(),
      maxBedrooms: z.number().int().nonnegative().optional(),
      propertyKinds: z.array(propertyKind).optional(),
      radiusMiles: z.number().positive().optional(),
      keywords: z.array(z.string()).optional(),
      includeUnderOffer: z.boolean().optional(),
    },
    handler: async (args, ctx) => {
      const criteria: SearchCriteria = {
        transactionType: (args.transactionType as "sale" | "rent") ?? "sale",
        minPrice: args.minPrice ? Number(args.minPrice) : undefined,
        maxPrice: args.maxPrice ? Number(args.maxPrice) : undefined,
        minBedrooms: args.minBedrooms ? Number(args.minBedrooms) : undefined,
        maxBedrooms: args.maxBedrooms ? Number(args.maxBedrooms) : undefined,
        propertyKinds: args.propertyKinds as PropertyKind[] | undefined,
        radiusMiles: args.radiusMiles ? Number(args.radiusMiles) : undefined,
        includeUnderOffer: Boolean(args.includeUnderOffer),
      };

      // Read-through cache: serve instantly on a snapshot hit, else pull live below.
      if (ctx.store?.loaded) {
        const hits = ctx.store.search(String(args.location ?? ""), criteria, 60);
        if (hits.length > 0) {
          return json({
            status: "ok",
            source: "cached",
            collectedAt: ctx.store.collectedAt,
            coveredAreas: ctx.store.coveredAreas,
            count: hits.length,
            listings: hits.map(listingRow),
          });
        }
      }

      const location = await resolvePortalLocation(ctx.adapters, ctx.enrichment, String(args.location));
      if (!location) return json({ status: "location_not_found", query: args.location });

      const usable = ctx.adapters.filter((a) => location.portalRefs[a.id]);
      if (usable.length === 0) {
        return json({
          status: "no_portal_location",
          note: "Could not map this location to a portal id yet. Try a more specific place or postcode.",
          location,
        });
      }

      const result = await federatedSearch(usable, ctx.enrichment, criteria, location);
      if (ctx.store && result.results.length) ctx.store.add(result.results, String(args.location));
      ctx.lastSearch = { at: new Date().toISOString(), location: String(args.location), result };

      // Summarise for the model: compact listing rows + coverage + sources.
      return json({
        status: "ok",
        source: "live",
        coverage: result.coverage,
        count: result.results.length,
        sources: result.sources,
        listings: result.results.map((f) => ({
          portal: f.primary.portal,
          id: f.primary.portalListingId,
          seenOn: f.portalListings.map((p) => ({ portal: p.portal, price: p.price, url: p.url })),
          price: f.primary.price,
          rentPeriod: f.primary.rentPeriod,
          bedrooms: f.primary.bedrooms,
          bathrooms: f.primary.bathrooms,
          kind: f.primary.propertyKind,
          address: f.primary.address,
          url: f.primary.url,
          pricePerSqft: f.pricePerSqft,
          // "same-postcode" means the most recent sale in the same postcode,
          // not this home's own history. Say so rather than implying otherwise.
          lastSale: saleFor(f.primary.address, f.property?.transactions),
          epcFloorAreaSqm: f.property?.attributes?.epc?.floorAreaSqm,
        })),
      });
    },
  },
  {
    name: "get_listing",
    title: "Get listing detail",
    description:
      "Full detail plus full open-data enrichment for one listing, by portal and portal listing id.",
    inputSchema: {
      portal: z.string().describe("Portal id, e.g. 'rightmove'."),
      portalListingId: z.string(),
    },
    handler: async (args, ctx) => {
      const adapter = ctx.adapters.find((a) => a.id === String(args.portal));
      if (!adapter) return json({ status: "unknown_portal", portal: args.portal });
      try {
        const raw = await adapter.getListing(String(args.portalListingId));
        const listing = adapter.normalise(raw);
        const postcode = listing.postcode ?? extractPostcode(listing.address);
        const intel = postcode
          ? await ctx.enrichment.propertyIntelligence({ postcode, paon: extractPaon(listing.address) })
          : undefined;
        return json({ status: "ok", listing, enrichment: intel });
      } catch (err) {
        return json({ status: "error", error: err instanceof Error ? err.message : String(err) });
      }
    },
  },
  {
    name: "get_property_intelligence",
    title: "Get property intelligence",
    description:
      "Everything known about an address or UPRN from open data alone — no live listing required. Sold history, EPC (incl. true floor area), council tax band, flood risk, crime density, nearby schools + Ofsted, planning, broadband. Works with zero scraping.",
    inputSchema: {
      address: z.string().optional().describe("Full or partial address."),
      uprn: z.string().optional().describe("Unique Property Reference Number, if known."),
      postcode: z.string().optional(),
    },
    handler: async (args, ctx) => {
      const address = args.address ? String(args.address) : undefined;
      const postcode =
        (args.postcode ? String(args.postcode) : undefined) ??
        (address ? extractPostcode(address) : undefined);
      const paon = address ? extractPaon(address) : undefined;
      const intel = await ctx.enrichment.propertyIntelligence({
        postcode,
        address,
        uprn: args.uprn ? String(args.uprn) : undefined,
        paon,
      });
      return json(intel);
    },
  },
  {
    name: "market_stats",
    title: "Market statistics",
    description:
      "Area-level market stats: asking vs achieved prices, £/sqft distribution, rental yields, average time on market, from Land Registry + live listings.",
    inputSchema: {
      location: z.string().min(1),
      transactionType,
      propertyKinds: z.array(propertyKind).optional(),
    },
    handler: async (args, ctx) => {
      const kinds = args.propertyKinds as PropertyKind[] | undefined;
      const stats = await marketStats(ctx.enrichment, String(args.location), {
        kind: kinds?.[0],
      });
      return json(stats);
    },
  },
  {
    name: "compare_listings",
    title: "Compare listings",
    description: "Normalised side-by-side comparison of several listings on price, £/sqft, EPC, and enrichment.",
    inputSchema: {
      listings: z
        .array(z.object({ portal: z.string(), portalListingId: z.string() }))
        .min(2)
        .describe("Two or more {portal, portalListingId} pairs."),
    },
    handler: async (args) => notYetWired("compare_listings", "Phase 4"),
  },
  {
    name: "commute_search",
    title: "Commute search",
    description:
      "Filter London listings by door-to-door travel time to a destination (e.g. '<=30 min to SW1P 3AA by public transport') using the TfL Unified API. Works keyless at low volume; set TFL_APP_KEY for a higher rate limit.",
    inputSchema: {
      destination: z.string().min(1).describe("Destination postcode, station, place name, or 'lat,lng'."),
      maxMinutes: z.number().int().positive(),
      mode: z.enum(["public_transport", "driving", "cycling", "walking"]).default("public_transport"),
      transactionType,
      location: z
        .string()
        .min(1)
        .optional()
        .describe("Optional area to search (e.g. 'Brixton', 'Ealing'). When omitted, filters cached listings with coordinates."),
      maxPrice: z.number().int().nonnegative().optional(),
      minBedrooms: z.number().int().nonnegative().optional(),
      maxBedrooms: z.number().int().nonnegative().optional(),
      arrivalDate: z
        .string()
        .regex(/^\d{8}$/)
        .optional()
        .describe("Optional arrival date (YYYYMMDD) for public_transport; defaults to the next non-holiday Tuesday."),
      arrivalTime: z
        .string()
        .regex(/^\d{4}$/)
        .optional()
        .describe("Optional arrival time (HHMM) for public_transport; defaults to 0900."),
    },
    handler: async (args, ctx) => {
      const mode = (args.mode as CommuteMode | undefined) ?? "public_transport";
      if (mode === "driving") {
        return json({
          status: "unsupported_mode",
          mode,
          note: "TfL Unified API supports public_transport, cycling, and walking (not driving).",
        });
      }

      const destination = await resolveTflDestination(String(args.destination));
      if (!destination) {
        return json({ status: "destination_not_found", destination: args.destination });
      }

      const criteria: SearchCriteria = {
        transactionType: (args.transactionType as "sale" | "rent") ?? "sale",
        maxPrice: optionalNum(args.maxPrice),
        minBedrooms: optionalNum(args.minBedrooms),
        maxBedrooms: optionalNum(args.maxBedrooms),
      };
      const maxMinutes = Number(args.maxMinutes);

      // Gather candidate listings with coordinates (either scoped to `location` or from the store).
      let candidates: FederatedListing[] = [];
      let source: "live" | "cached" = "cached";
      const locationQuery = args.location ? String(args.location) : undefined;
      if (locationQuery) {
        const hits = ctx.store?.loaded ? ctx.store.searchAll(locationQuery, criteria) : [];
        if (hits.length > 0 && ctx.store?.coversArea(locationQuery)) {
          candidates = hits;
        } else {
          const loc = await resolvePortalLocation(ctx.adapters, ctx.enrichment, locationQuery);
          const usable = loc ? ctx.adapters.filter((a) => loc.portalRefs[a.id]) : [];
          if (loc && usable.length > 0) {
            const res = await federatedSearch(usable, ctx.enrichment, criteria, loc, { enrichTop: 0 });
            candidates = res.results;
            source = "live";
            if (ctx.store && res.results.length) ctx.store.add(res.results, locationQuery);
          }
        }
      } else if (ctx.store?.loaded) {
        candidates = ctx.store.searchAll("", criteria);
      }

      const withCoords = candidates.filter((f) => f.primary.coordinates);
      if (withCoords.length === 0) {
        return json({
          status: "no_candidates",
          destination,
          source,
          note: locationQuery
            ? `No listings with coordinates found for '${locationQuery}'.`
            : "No cached listings with coordinates matched. Pass `location` or run search_listings first.",
        });
      }

      // Group nearby listings into ~400m cells so we make far fewer TfL requests.
      const cellMap = new Map<string, { lat: number; lng: number }>();
      for (const f of withCoords) {
        const c = f.primary.coordinates!;
        const key = commuteCellKey(c);
        if (!cellMap.has(key)) cellMap.set(key, c);
      }

      const tfl = tflConfigured();
      const maxCells = tfl.configured ? 60 : 25;
      // Prioritise cells closest to the destination so a multi-city snapshot
      // spends its TfL lookup budget on reachable London homes, not Glasgow.
      const cellEntries = [...cellMap.entries()].sort(
        (a, b) => distanceM(a[1], destination.centroid) - distanceM(b[1], destination.centroid),
      );
      const selectedCells = cellEntries.slice(0, maxCells);
      const skippedCells = Math.max(0, cellEntries.length - selectedCells.length);

      const defaultArrival = nextWeekdayMorning();
      const date = mode === "public_transport" ? (args.arrivalDate ? String(args.arrivalDate) : defaultArrival.date) : undefined;
      const time = mode === "public_transport" ? (args.arrivalTime ? String(args.arrivalTime) : defaultArrival.time) : undefined;

      const estimates = new Map<string, CommuteEstimate>();
      let rateLimited = 0;
      let cursor = 0;
      const concurrency = 3;
      const workers = Array.from({ length: Math.min(concurrency, selectedCells.length) }, async () => {
        while (cursor < selectedCells.length) {
          const [key, point] = selectedCells[cursor++]!;
          try {
            const est = await planTflJourney(point, destination.centroid, { mode, date, time });
            if (est) estimates.set(key, est);
          } catch (err) {
            if (err instanceof TflRateLimitError) rateLimited++;
          }
        }
      });
      await Promise.all(workers);

      const matches = withCoords
        .map((f) => ({
          listing: f,
          commute: estimates.get(commuteCellKey(f.primary.coordinates!)),
        }))
        .filter((x): x is { listing: FederatedListing; commute: CommuteEstimate } => !!x.commute && x.commute.minutes <= maxMinutes)
        .sort((a, b) => a.commute.minutes - b.commute.minutes || a.listing.primary.price - b.listing.primary.price);

      return json({
        status: "ok",
        provider: "tfl",
        tflKeyConfigured: tfl.configured,
        source,
        destination,
        mode,
        arrival: mode === "public_transport" ? { date, time } : undefined,
        maxMinutes,
        checkedListings: withCoords.length,
        checkedCells: selectedCells.length,
        skippedCells,
        rateLimited,
        note: !tfl.configured && (skippedCells > 0 || rateLimited > 0) ? tfl.note : undefined,
        count: matches.length,
        listings: matches.slice(0, 60).map(({ listing, commute }) => ({
          ...listingRow(listing),
          commute,
        })),
      });
    },
  },
  {
    name: "find_comparables",
    title: "Find comparables",
    description:
      "Recent nearby Land Registry sales matched on property type, size, and bedroom count — the comparables a surveyor would use.",
    inputSchema: {
      address: z.string().optional(),
      uprn: z.string().optional(),
      postcode: z.string().optional(),
      radiusMiles: z.number().positive().default(0.5),
      monthsBack: z.number().int().positive().default(24),
    },
    handler: async (args, ctx) => {
      const address = args.address ? String(args.address) : undefined;
      const postcode =
        (args.postcode ? String(args.postcode) : undefined) ??
        (address ? extractPostcode(address) : undefined);
      if (!postcode) {
        return json({ status: "need_postcode", note: "Provide a postcode or an address containing one." });
      }
      const result = await findComparables(ctx.enrichment, postcode, {
        monthsBack: args.monthsBack ? Number(args.monthsBack) : 24,
      });
      return json({ status: "ok", ...result });
    },
  },
  {
    name: "track_search",
    title: "Track a search",
    description:
      "Persist a search and, on later calls, surface listings that are new or reduced since last check.",
    inputSchema: {
      name: z.string().min(1),
      location: z.string().min(1),
      transactionType,
      maxPrice: z.number().int().nonnegative().optional(),
      minBedrooms: z.number().int().nonnegative().optional(),
    },
    handler: async (args) => notYetWired("track_search", "Phase 7"),
  },
  {
    name: "list_sources",
    title: "List sources",
    description:
      "Provenance for the last search: which portal adapters ran, whether each was ok/degraded/blocked, cache age, and whether coverage was complete or truncated. Use this to trust or caveat results.",
    inputSchema: {},
    handler: async (_args, ctx) =>
      json({
        mode: ctx.config.mode,
        // Whether an unblocker key actually loaded. Zoopla's transport reads
        // "unblocker" in hosted mode whether or not a key is present, so
        // without this there is no way to tell a missing key from a blocked
        // fetch. The key itself is never echoed.
        unblocker: ctx.config.unblocker
          ? { configured: true, provider: ctx.config.unblocker.provider }
          : { configured: false, note: "set UNBLOCKER_PROVIDER + UNBLOCKER_API_KEY to reach Zoopla" },
        tfl: tflConfigured(),
        transports: ctx.config.transports,
        adapters: ctx.adapters.map((a) => ({ id: a.id, transport: a.transport, ...a.capabilities })),
        lastSearch: ctx.lastSearch
          ? {
              at: ctx.lastSearch.at,
              location: ctx.lastSearch.location,
              coverage: ctx.lastSearch.result.coverage,
              sources: ctx.lastSearch.result.sources,
            }
          : "no search run yet this session",
      }),
  },
];
