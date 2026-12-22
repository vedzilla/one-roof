import type { Listing, TransactionType } from "../../core/types.js";
import { parsePriceGBP, mapKind } from "../util.js";

/**
 * Pure parsers for OnTheMarket. Like Rightmove, results live in a
 * `__NEXT_DATA__` blob — under `props.initialReduxState.results.list`. Fields
 * are kebab-cased and the price is a display string.
 */

export interface OtmSearchPage {
  totalResults: number;
  listings: Listing[];
}

export function parseSearchResults(nextData: any, transactionType: TransactionType): OtmSearchPage | undefined {
  // Live Next.js responses nest initialReduxState under pageProps; keep the
  // legacy top-level path as a fallback for older snapshots/fixtures.
  const results =
    nextData?.props?.pageProps?.initialReduxState?.results ?? nextData?.props?.initialReduxState?.results;
  if (!results || !Array.isArray(results.list)) return undefined;
  const total = Number(
    String(results.totalResults ?? results.paginationControls?.total ?? "0").replace(/[^\d]/g, ""),
  );
  return {
    totalResults: total,
    listings: results.list.map((item: any) => normaliseListItem(item, transactionType)),
  };
}

export function normaliseListItem(item: any, transactionType: TransactionType): Listing {
  const id = String(item.id);
  const isRent = transactionType === "rent";
  const images: string[] = Array.isArray(item.images)
    ? item.images.map((im: any) => im.default ?? im.webp).filter(Boolean)
    : item["cover-image"]?.default
      ? [item["cover-image"].default]
      : [];

  return {
    portal: "onthemarket",
    portalListingId: id,
    url: `https://www.onthemarket.com${item["details-url"] ?? `/details/${id}/`}`,
    transactionType,
    status: "available",
    price: parsePriceGBP(item.price ?? item["short-price"]),
    rentPeriod: isRent ? "pcm" : undefined,
    title: item["property-title"] ?? "",
    address: item.address ?? "",
    coordinates: item.location ? { lat: item.location.lat, lng: item.location.lon } : undefined,
    propertyKind: mapKind(item["humanised-property-type"]),
    bedrooms: typeof item.bedrooms === "number" ? item.bedrooms : undefined,
    bathrooms: typeof item.bathrooms === "number" ? item.bathrooms : undefined,
    description: Array.isArray(item.features) ? item.features.join(" · ") : undefined,
    imageUrls: images,
    agent: item.agent ? { name: item.agent.name ?? "", portalAgentId: String(item.agent.id ?? "") } : undefined,
    addedOrReduced: item["days-since-added-reduced"],
  };
}
