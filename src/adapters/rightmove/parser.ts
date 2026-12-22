import type { Listing, ListingStatus, PropertyKind } from "../../core/types.js";
import { parsePriceGBP } from "../util.js";

/**
 * Pure parsers for Rightmove pages. No network here — every function takes a
 * string/object and returns typed data, so they can be unit-tested against
 * saved fixtures offline (tests must never hit the live portal).
 *
 * Two page shapes:
 *   - Search results: a clean `<script id="__NEXT_DATA__">` JSON blob.
 *   - Listing detail: `window.__PAGE_MODEL` in a custom numeric-reference
 *     encoding (every field value is an index into a shared cell pool; leaf
 *     cells hold the literal). `decodeRefModel` reconstructs the object graph.
 */

// ---------------------------------------------------------------------------
// Low-level extraction
// ---------------------------------------------------------------------------

/** Slice the first balanced `{...}` object starting at/after `from`, string-aware. */
export function sliceObject(s: string, from = 0): string | undefined {
  const start = s.indexOf("{", from);
  if (start < 0) return undefined;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (esc) {
      esc = false;
      continue;
    }
    if (c === "\\") {
      esc = true;
      continue;
    }
    if (c === '"') {
      inStr = !inStr;
      continue;
    }
    if (inStr) continue;
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return undefined;
}

/** Extract and parse the search page's __NEXT_DATA__ blob. */
export function extractNextData(html: string): any | undefined {
  const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!m) return undefined;
  try {
    return JSON.parse(m[1]!);
  } catch {
    return undefined;
  }
}

/** Extract the listing page's __PAGE_MODEL wrapper ({ data: "<ref-encoded>" }). */
export function extractPageModel(html: string): { data: string } | undefined {
  const i = html.indexOf("__PAGE_MODEL");
  if (i < 0) return undefined;
  const objStr = sliceObject(html, i);
  if (!objStr) return undefined;
  try {
    return JSON.parse(objStr);
  } catch {
    return undefined;
  }
}

/**
 * Decode Rightmove's numeric-reference model. `outer.data` is a JSON array of
 * cells; every value inside an object/array is an integer index into that array
 * (leaf cells are the literal strings/numbers/booleans/null). Reconstruct the
 * object graph, memoising to handle shared references and cycles.
 */
export function decodeRefModel(outer: { data: string }): any {
  const arr: unknown[] = JSON.parse(outer.data);
  const memo = new Array<unknown>(arr.length);
  const started = new Array<boolean>(arr.length).fill(false);

  function resolve(idx: number): unknown {
    if (started[idx]) return memo[idx];
    const cell = arr[idx];
    if (cell === null || typeof cell !== "object") {
      started[idx] = true;
      memo[idx] = cell;
      return cell;
    }
    if (Array.isArray(cell)) {
      const out: unknown[] = [];
      started[idx] = true;
      memo[idx] = out;
      for (const v of cell) out.push(typeof v === "number" ? resolve(v) : v);
      return out;
    }
    const obj: Record<string, unknown> = {};
    started[idx] = true;
    memo[idx] = obj;
    for (const [k, v] of Object.entries(cell)) {
      obj[k] = typeof v === "number" ? resolve(v) : v;
    }
    return obj;
  }

  const root = resolve(0) as Record<string, unknown>;
  return root.propertyData ?? root;
}

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------

const SUBTYPE_MAP: Array<[RegExp, PropertyKind]> = [
  [/detached bungalow|bungalow/i, "bungalow"],
  [/maisonette/i, "maisonette"],
  [/apartment|flat/i, "flat"],
  [/semi-detached/i, "semi-detached"],
  [/detached/i, "detached"],
  [/terrace/i, "terraced"],
  [/land|plot/i, "land"],
];

export function mapPropertyKind(subType?: string): PropertyKind | undefined {
  if (!subType) return undefined;
  for (const [re, kind] of SUBTYPE_MAP) if (re.test(subType)) return kind;
  return "other";
}

function mapStatus(displayStatus?: string): ListingStatus {
  const s = (displayStatus ?? "").toLowerCase();
  if (s.includes("sold stc") || s.includes("sold subject")) return "sold_stc";
  if (s.includes("let agreed")) return "let_agreed";
  if (s.includes("under offer")) return "under_offer";
  return "available";
}

/** Map one search-results property object to a normalised Listing. */
export function normaliseSearchProperty(p: any): Listing {
  const id = String(p.id);
  const rawAmount = p.price?.amount ?? 0;
  const freq = String(p.price?.frequency ?? "").toLowerCase();
  const isRent = p.transactionType === "rent" || freq === "monthly" || freq === "weekly";
  const amount = isRent && freq === "weekly" ? weeklyToMonthly(rawAmount, p.price?.displayPrices) : rawAmount;
  const imageUrls: string[] = Array.isArray(p.images)
    ? p.images.map((im: any) => im.srcUrl ?? im.url).filter(Boolean)
    : [];

  return {
    portal: "rightmove",
    portalListingId: id,
    url: `https://www.rightmove.co.uk/properties/${id}`,
    transactionType: isRent ? "rent" : "sale",
    status: mapStatus(p.displayStatus),
    price: amount,
    rentPeriod: isRent ? "pcm" : undefined,
    title: p.propertySubType ? `${p.bedrooms ?? ""} bed ${p.propertySubType}`.trim() : p.summary ?? "",
    address: p.displayAddress ?? "",
    coordinates: p.location ? { lat: p.location.latitude, lng: p.location.longitude } : undefined,
    propertyKind: mapPropertyKind(p.propertySubType),
    bedrooms: typeof p.bedrooms === "number" ? p.bedrooms : undefined,
    bathrooms: typeof p.bathrooms === "number" ? p.bathrooms : undefined,
    floorAreaSqm: parseDisplaySize(p.displaySize),
    description: p.summary,
    imageUrls,
    agent: p.customer
      ? { name: p.customer.brandTradingName ?? p.customer.branchDisplayName ?? "", branch: p.customer.branchName }
      : undefined,
    firstSeen: p.firstVisibleDate,
    addedOrReduced: p.listingUpdate?.listingUpdateReason,
  };
}

function weeklyToMonthly(weeklyAmount: number, displayPrices?: any[]): number {
  if (Array.isArray(displayPrices)) {
    const pcm = displayPrices.find((d) => typeof d?.displayPrice === "string" && /\bpcm\b/i.test(d.displayPrice));
    if (pcm) {
      const parsed = parsePriceGBP(pcm.displayPrice);
      if (parsed > 0) return parsed;
    }
  }
  return weeklyAmount > 0 ? Math.round((weeklyAmount * 52) / 12) : 0;
}

/** Rightmove states sizes like "1,024 sq. ft." — return m² when parseable. */
export function parseDisplaySize(displaySize?: string): number | undefined {
  if (!displaySize) return undefined;
  const sqft = displaySize.match(/([\d,]+)\s*sq\.?\s*ft/i);
  if (sqft) return Math.round(Number(sqft[1]!.replace(/,/g, "")) * 0.092903);
  const sqm = displaySize.match(/([\d,]+)\s*sq\.?\s*m/i);
  if (sqm) return Number(sqm[1]!.replace(/,/g, ""));
  return undefined;
}

export interface SearchPage {
  resultCount: number;
  /** Max reachable results given the portal's page cap. */
  reachable: number;
  /** True when resultCount exceeds what pagination can reach → must tile. */
  truncated: boolean;
  listings: Listing[];
}

const PAGE_SIZE = 24;

/** Parse a search results NEXT_DATA blob into listings + truncation signal. */
export function parseSearchResults(nextData: any): SearchPage | undefined {
  const sr = nextData?.props?.pageProps?.searchResults;
  if (!sr) return undefined;
  const resultCount = Number(String(sr.resultCount ?? "0").replace(/,/g, ""));
  const lastOffset = Number(sr.pagination?.last ?? 0);
  const reachable = lastOffset + PAGE_SIZE;
  const listings = (sr.properties ?? []).map(normaliseSearchProperty);
  return {
    resultCount,
    reachable,
    truncated: resultCount > reachable,
    listings,
  };
}
