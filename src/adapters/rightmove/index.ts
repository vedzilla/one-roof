import type { PortalAdapter, AdapterCapabilities, Transport } from "../../core/adapter.js";
import { PortalBlockedError } from "../../core/adapter.js";
import type { Furnishing, Listing, LocationRef, RawListing, SearchCriteria } from "../../core/types.js";
import { politeFetch } from "../../enrichment/http.js";
import {
  extractNextData,
  extractPageModel,
  decodeRefModel,
  parseSearchResults,
  normaliseSearchProperty,
  type SearchPage,
} from "./parser.js";

const TYPEAHEAD = "https://los.rightmove.co.uk/typeahead";
const PAGE_SIZE = 24;
/** Rightmove paginates at most ~42 pages; treat >1000 as the hard cap. */
const REACHABLE_CAP = 1008;

type HtmlGet = (url: string) => Promise<string>;
type JsonGet = (url: string) => Promise<any>;

export interface RightmoveDeps {
  htmlGet?: HtmlGet;
  jsonGet?: JsonGet;
  /** Jittered pause between requests (ms). */
  delay?: () => Promise<void>;
  transport?: Transport;
}

const jitter = (min = 2000, max = 5000) => () =>
  new Promise<void>((r) => setTimeout(r, min + Math.floor((max - min) * hashJitter())));

// Deterministic-ish jitter without Math.random (kept simple; varies by clock).
function hashJitter(): number {
  const t = Number(process.hrtime.bigint() % 1000n) / 1000;
  return t;
}

export class RightmoveAdapter implements PortalAdapter {
  readonly id = "rightmove";
  readonly capabilities: AdapterCapabilities = {
    maxResults: REACHABLE_CAP,
    needsUnblocker: false,
    supportsRadius: true,
    supportsRent: true,
  };
  readonly transport: Transport;

  private htmlGet: HtmlGet;
  private jsonGet: JsonGet;
  private delay: () => Promise<void>;

  constructor(deps: RightmoveDeps = {}) {
    this.transport = deps.transport ?? "direct";
    this.htmlGet =
      deps.htmlGet ?? ((url) => politeFetch<string>(url, { json: false, headers: { Accept: "text/html" } }));
    this.jsonGet = deps.jsonGet ?? ((url) => politeFetch<any>(url, { json: true }));
    this.delay = deps.delay ?? jitter();
  }

  async resolveLocation(query: string): Promise<LocationRef[]> {
    const url = `${TYPEAHEAD}?query=${encodeURIComponent(query.trim())}`;
    const body = await this.jsonGet(url);
    const matches: any[] = body?.matches ?? [];
    return matches.slice(0, 6).map((m) => ({
      label: m.displayName,
      kind: mapMatchKind(m.type),
      portalRefs: { rightmove: `${m.type}^${m.id}` },
    }));
  }

  /**
   * Stream listings, subdividing by price band when the portal reports more
   * results than it will paginate (the 1,050-ish cap). Recursion keeps each
   * sub-query under the cap so nothing is silently dropped.
   */
  async *search(criteria: SearchCriteria, location: LocationRef): AsyncIterable<RawListing> {
    const locId = location.portalRefs[this.id];
    if (!locId) return;
    yield* this.searchBand(criteria, locId, criteria.minPrice, criteria.maxPrice, 0);
  }

  private async *searchBand(
    criteria: SearchCriteria,
    locId: string,
    minPrice: number | undefined,
    maxPrice: number | undefined,
    depth: number,
  ): AsyncIterable<RawListing> {
    const first = await this.fetchPage(criteria, locId, minPrice, maxPrice, 0);
    if (!first) return;

    // If truncated and we can still split the price band, subdivide.
    if (first.truncated && depth < 6 && canSplit(minPrice, maxPrice)) {
      const mid = splitPoint(minPrice, maxPrice, first);
      yield* this.searchBand(criteria, locId, minPrice, mid, depth + 1);
      yield* this.searchBand(criteria, locId, mid + 1, maxPrice, depth + 1);
      return;
    }

    // Otherwise page through what's reachable.
    for (const l of first.listings) yield toRaw(l);
    const pages = Math.min(Math.ceil(first.resultCount / PAGE_SIZE), REACHABLE_CAP / PAGE_SIZE);
    for (let page = 1; page < pages; page++) {
      await this.delay();
      const next = await this.fetchPage(criteria, locId, minPrice, maxPrice, page * PAGE_SIZE);
      if (!next) break;
      for (const l of next.listings) yield toRaw(l);
    }
  }

  private async fetchPage(
    criteria: SearchCriteria,
    locId: string,
    minPrice: number | undefined,
    maxPrice: number | undefined,
    index: number,
  ): Promise<SearchPage | undefined> {
    const url = buildSearchUrl(criteria, locId, minPrice, maxPrice, index);
    const html = await this.htmlGet(url);
    if (looksBlocked(html)) throw new PortalBlockedError(this.id, "challenge/interstitial page");
    const nextData = extractNextData(html);
    if (!nextData) return undefined;
    return parseSearchResults(nextData);
  }

  async getListing(portalListingId: string): Promise<RawListing> {
    const url = `https://www.rightmove.co.uk/properties/${portalListingId}`;
    const html = await this.htmlGet(url);
    if (looksBlocked(html)) throw new PortalBlockedError(this.id, "challenge/interstitial page");
    const outer = extractPageModel(html);
    const propertyData = outer ? decodeRefModel(outer) : undefined;
    return { portal: this.id, portalListingId, raw: { propertyData, fromDetail: true } };
  }

  normalise(raw: RawListing): Listing {
    const r = raw.raw as any;
    if (r?.fromDetail && r.propertyData) return normaliseDetail(r.propertyData);
    return normaliseSearchProperty(r);
  }
}

// ---------------------------------------------------------------------------
// URL + helpers
// ---------------------------------------------------------------------------

function buildSearchUrl(
  criteria: SearchCriteria,
  locId: string,
  minPrice: number | undefined,
  maxPrice: number | undefined,
  index: number,
): string {
  const channel = criteria.transactionType === "rent" ? "property-to-rent" : "property-for-sale";
  const params = new URLSearchParams();
  params.set("locationIdentifier", locId);
  params.set("index", String(index));
  if (minPrice != null) params.set("minPrice", String(minPrice));
  if (maxPrice != null) params.set("maxPrice", String(maxPrice));
  if (criteria.minBedrooms != null) params.set("minBedrooms", String(criteria.minBedrooms));
  if (criteria.maxBedrooms != null) params.set("maxBedrooms", String(criteria.maxBedrooms));
  if (criteria.radiusMiles != null) params.set("radius", String(criteria.radiusMiles));
  if (criteria.transactionType === "rent" && criteria.furnishing?.length) {
    params.set("furnishTypes", criteria.furnishing.map(toRightmoveFurnishType).join(","));
  }
  if (!criteria.includeUnderOffer) params.set("includeSSTC", "false");
  return `https://www.rightmove.co.uk/${channel}/find.html?${params.toString()}`;
}

function toRightmoveFurnishType(f: Furnishing): string {
  switch (f) {
    case "part_furnished":
      return "partFurnished";
    case "unfurnished":
      return "unfurnished";
    default:
      return "furnished";
  }
}

function parseFurnishing(raw?: string): Furnishing | undefined {
  if (!raw) return undefined;
  const s = raw.toLowerCase();
  if (s.includes("unfurnished")) return "unfurnished";
  if (s.includes("part")) return "part_furnished";
  if (s.includes("furnished")) return "furnished";
  return undefined;
}

function canSplit(minPrice: number | undefined, maxPrice: number | undefined): boolean {
  const lo = minPrice ?? 0;
  const hi = maxPrice ?? 20_000_000;
  return hi - lo > 25_000; // stop subdividing below a £25k band
}

function splitPoint(
  minPrice: number | undefined,
  maxPrice: number | undefined,
  _page: SearchPage,
): number {
  const lo = minPrice ?? 0;
  const hi = maxPrice ?? 20_000_000;
  // Geometric midpoint skews toward the dense lower end of the market.
  return Math.round(Math.sqrt(Math.max(lo, 1) * hi));
}

function mapMatchKind(type: string): LocationRef["kind"] {
  switch (type) {
    case "REGION":
      return "region";
    case "OUTCODE":
      return "outcode";
    case "POSTCODE":
      return "postcode";
    case "STATION":
      return "station";
    default:
      return "town";
  }
}

function looksBlocked(html: string): boolean {
  // Real pages always carry the data blob; a challenge page won't.
  return !html.includes("__NEXT_DATA__") && !html.includes("__PAGE_MODEL");
}

function toRaw(l: Listing): RawListing {
  // Search listings are already normalised; wrap them so normalise() is idempotent.
  return { portal: "rightmove", portalListingId: l.portalListingId, raw: searchShape(l) };
}

/** Round-trip a normalised search Listing back through normalise() unchanged. */
function searchShape(l: Listing): any {
  return {
    id: l.portalListingId,
    price: { amount: l.price, frequency: l.rentPeriod ? "monthly" : "not specified" },
    transactionType: l.transactionType,
    bedrooms: l.bedrooms,
    bathrooms: l.bathrooms,
    propertySubType: l.propertyKind,
    displayAddress: l.address,
    summary: l.description,
    location: l.coordinates ? { latitude: l.coordinates.lat, longitude: l.coordinates.lng } : undefined,
    images: l.imageUrls.map((u) => ({ srcUrl: u })),
    customer: l.agent ? { brandTradingName: l.agent.name, branchName: l.agent.branch } : undefined,
    firstVisibleDate: l.firstSeen,
  };
}

/** Map a decoded detail-page propertyData object to a Listing. */
function normaliseDetail(pd: any): Listing {
  const id = String(pd.id);
  const isRent = pd.transactionType === "LETTING" || pd.channel === "RES_LET";
  const price = pd.prices?.primaryPrice
    ? Number(String(pd.prices.primaryPrice).replace(/[^\d]/g, ""))
    : 0;
  const sizingSqm = (pd.sizings ?? []).find((s: any) => s.unit === "sqMetres")?.maximumSize;
  return {
    portal: "rightmove",
    portalListingId: id,
    url: `https://www.rightmove.co.uk/properties/${id}`,
    transactionType: isRent ? "rent" : "sale",
    status: pd.status?.published === false ? "withdrawn" : "available",
    price,
    rentPeriod: isRent ? "pcm" : undefined,
    furnishing: isRent ? parseFurnishing(pd.lettings?.furnishType) : undefined,
    title: pd.text?.pageTitle ?? `${pd.bedrooms ?? ""} bed ${pd.propertySubType ?? ""}`.trim(),
    address: pd.address?.displayAddress ?? "",
    postcode:
      pd.address?.outcode && pd.address?.incode ? `${pd.address.outcode} ${pd.address.incode}` : undefined,
    coordinates: pd.location ? { lat: pd.location.latitude, lng: pd.location.longitude } : undefined,
    bedrooms: typeof pd.bedrooms === "number" ? pd.bedrooms : undefined,
    bathrooms: typeof pd.bathrooms === "number" ? pd.bathrooms : undefined,
    floorAreaSqm: typeof sizingSqm === "number" ? sizingSqm : undefined,
    description: pd.text?.description,
    imageUrls: (pd.images ?? []).map((im: any) => im.url).filter(Boolean),
    agent: pd.customer
      ? { name: pd.customer.branchDisplayName ?? pd.customer.companyName ?? "", branch: pd.customer.branchName }
      : undefined,
  };
}
