import type { PortalAdapter, AdapterCapabilities, Transport } from "../../core/adapter.js";
import { PortalBlockedError } from "../../core/adapter.js";
import type { Furnishing, Listing, LocationRef, RawListing, SearchCriteria } from "../../core/types.js";
import { politeFetch } from "../../enrichment/http.js";
import { extractNextData, slugify } from "../util.js";
import { parseSearchResults, normaliseListItem, type OtmSearchPage } from "./parser.js";

const PAGE_SIZE = 30;
const MAX_PAGES = 40; // OnTheMarket paginates deep; cap for politeness.

type HtmlGet = (url: string) => Promise<string>;

export interface OtmDeps {
  htmlGet?: HtmlGet;
  delay?: () => Promise<void>;
  transport?: Transport;
}

export class OnTheMarketAdapter implements PortalAdapter {
  readonly id = "onthemarket";
  readonly capabilities: AdapterCapabilities = {
    maxResults: PAGE_SIZE * MAX_PAGES,
    needsUnblocker: false,
    supportsRadius: true,
    supportsRent: true,
  };
  readonly transport: Transport;

  private htmlGet: HtmlGet;
  private delay: () => Promise<void>;

  constructor(deps: OtmDeps = {}) {
    this.transport = deps.transport ?? "direct";
    this.htmlGet =
      deps.htmlGet ?? ((url) => politeFetch<string>(url, { json: false, headers: { Accept: "text/html" } }));
    this.delay = deps.delay ?? (() => new Promise((r) => setTimeout(r, 2500)));
  }

  /**
   * OnTheMarket search URLs are location slugs (`/for-sale/property/leeds/`).
   * There's no lightweight public typeahead, so resolve by slugifying the
   * query; the federation layer still gets a portal ref it can search with.
   */
  async resolveLocation(query: string): Promise<LocationRef[]> {
    const slug = slugify(query);
    if (!slug) return [];
    return [{ label: query, kind: "town", portalRefs: { onthemarket: slug } }];
  }

  async *search(criteria: SearchCriteria, location: LocationRef): AsyncIterable<RawListing> {
    const slug = location.portalRefs[this.id];
    if (!slug) return;

    const first = await this.fetchPage(criteria, slug, 1);
    if (!first) return;
    for (const l of first.listings) yield toRaw(l);

    const pages = Math.min(Math.ceil(first.totalResults / PAGE_SIZE), MAX_PAGES);
    for (let page = 2; page <= pages; page++) {
      await this.delay();
      const next = await this.fetchPage(criteria, slug, page);
      if (!next || next.listings.length === 0) break;
      for (const l of next.listings) yield toRaw(l);
    }
  }

  private async fetchPage(
    criteria: SearchCriteria,
    slug: string,
    page: number,
  ): Promise<OtmSearchPage | undefined> {
    const url = buildUrl(criteria, slug, page);
    const html = await this.htmlGet(url);
    if (!html.includes("__NEXT_DATA__")) throw new PortalBlockedError(this.id, "no data blob (challenge?)");
    const nextData = extractNextData(html);
    if (!nextData) return undefined;
    return parseSearchResults(nextData, criteria.transactionType);
  }

  async getListing(portalListingId: string): Promise<RawListing> {
    const url = `https://www.onthemarket.com/details/${portalListingId}/`;
    const html = await this.htmlGet(url);
    const nextData = extractNextData(html);
    const property = nextData?.props?.initialReduxState?.property ?? nextData?.props?.pageProps?.property;
    return { portal: this.id, portalListingId, raw: { property, detail: true } };
  }

  normalise(raw: RawListing): Listing {
    const r = raw.raw as any;
    if (r?.listingShape) return normaliseListItem(r.listingShape, r.listingShape.__tt ?? "sale");
    // Detail-page normalisation reuses the list mapper on the property object.
    const src = r?.detail && r.property ? r.property : r;
    return normaliseListItem(src, src?.__tt ?? "sale");
  }
}

function buildUrl(criteria: SearchCriteria, slug: string, page: number): string {
  const channel = criteria.transactionType === "rent" ? "to-rent" : "for-sale";
  const params = new URLSearchParams();
  if (page > 1) params.set("page", String(page));
  if (criteria.minPrice != null) params.set("min-price", String(criteria.minPrice));
  if (criteria.maxPrice != null) params.set("max-price", String(criteria.maxPrice));
  if (criteria.minBedrooms != null) params.set("min-bedrooms", String(criteria.minBedrooms));
  if (criteria.maxBedrooms != null) params.set("max-bedrooms", String(criteria.maxBedrooms));
  if (criteria.radiusMiles != null) params.set("radius", `${criteria.radiusMiles}.0`);
  // OnTheMarket only accepts a single `furnished` value (comma-separated values
  // return empty), so apply the server-side filter only when one value is requested.
  if (criteria.transactionType === "rent" && criteria.furnishing?.length === 1) {
    params.set("furnished", toOtmFurnished(criteria.furnishing[0]!));
  }
  const qs = params.toString();
  return `https://www.onthemarket.com/${channel}/property/${slug}/${qs ? `?${qs}` : ""}`;
}

function toOtmFurnished(f: Furnishing): string {
  switch (f) {
    case "part_furnished":
      return "part-furnished";
    case "unfurnished":
      return "unfurnished";
    default:
      return "furnished";
  }
}

function toRaw(l: Listing): RawListing {
  return { portal: "onthemarket", portalListingId: l.portalListingId, raw: { listingShape: listShape(l) } };
}

/** Round-trip a normalised Listing back through normaliseListItem unchanged. */
function listShape(l: Listing): any {
  return {
    __tt: l.transactionType,
    id: l.portalListingId,
    "details-url": l.url.replace("https://www.onthemarket.com", ""),
    price: String(l.price),
    "property-title": l.title,
    address: l.address,
    location: l.coordinates ? { lat: l.coordinates.lat, lon: l.coordinates.lng } : undefined,
    "humanised-property-type": l.propertyKind,
    bedrooms: l.bedrooms,
    bathrooms: l.bathrooms,
    images: l.imageUrls.map((u) => ({ default: u })),
    agent: l.agent ? { name: l.agent.name, id: l.agent.portalAgentId } : undefined,
    features: l.description ? l.description.split(" · ") : undefined,
    "days-since-added-reduced": l.addedOrReduced,
  };
}
