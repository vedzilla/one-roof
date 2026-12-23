/**
 * Core domain model for the UK Property MCP.
 *
 * The model deliberately separates four concepts that portals conflate:
 *   - Property     : the physical dwelling, identified by its UPRN.
 *   - Listing      : a market event (a portal advertising a property at a price).
 *                    One Property can have many Listings, across many portals.
 *   - Transaction  : a completed Land Registry sale (Price Paid Data).
 *   - Attributes   : durable facts about a Property (EPC, council tax, environmental).
 *
 * Keeping these separate is what lets us join a live "£600k asking" listing to
 * "last sold £420k in 2019" and "84 m² floor area from the EPC".
 */

// ---------------------------------------------------------------------------
// Geography
// ---------------------------------------------------------------------------

/** WGS84 latitude/longitude. */
export interface LatLng {
  lat: number;
  lng: number;
}

/**
 * A resolved geographic reference. Each portal resolves free text ("Clapham")
 * into its own identifier scheme; `portalRefs` carries the per-portal opaque id
 * (e.g. Rightmove's "REGION^61294") so the search step can pass it straight back.
 */
export interface LocationRef {
  /** Human label, e.g. "Clapham, London" or "SW11". */
  label: string;
  /** Coarse geography type used for tiling decisions. */
  kind: "region" | "outcode" | "postcode" | "station" | "town" | "polygon";
  /** Canonical postcode outcode(s) this reference covers, if known (e.g. ["SW11"]). */
  outcodes?: string[];
  /** Centroid, when known. */
  centroid?: LatLng;
  /** Opaque per-portal identifiers, keyed by portal id. */
  portalRefs: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

export type TransactionType = "sale" | "rent";

export type Furnishing = "furnished" | "part_furnished" | "unfurnished";

export type PropertyKind =
  | "flat"
  | "terraced"
  | "semi-detached"
  | "detached"
  | "bungalow"
  | "maisonette"
  | "land"
  | "other";

/** Normalised search request, portal-agnostic. */
export interface SearchCriteria {
  transactionType: TransactionType;
  minPrice?: number;
  maxPrice?: number;
  minBedrooms?: number;
  maxBedrooms?: number;
  propertyKinds?: PropertyKind[];
  /** Radius in miles around the location centroid, when the portal supports it. */
  radiusMiles?: number;
  /** Rent period, only meaningful when transactionType === "rent". */
  rentPeriod?: "pcm" | "pw";
  /** Furnishing filter (rentals only). */
  furnishing?: Furnishing[];
  /** Free-text keywords ("garden", "period"), passed through where supported. */
  keywords?: string[];
  /** Include listings already marked sold/let STC. */
  includeUnderOffer?: boolean;
}

// ---------------------------------------------------------------------------
// Listings
// ---------------------------------------------------------------------------

/**
 * Raw, portal-shaped listing straight from an adapter's parser, before
 * normalisation. Intentionally loose — each adapter narrows it in `normalise`.
 */
export interface RawListing {
  portal: string;
  portalListingId: string;
  raw: unknown;
}

export type ListingStatus = "available" | "under_offer" | "sold_stc" | "let_agreed" | "withdrawn";

export interface Agent {
  name: string;
  phone?: string;
  branch?: string;
  portalAgentId?: string;
}

/** A normalised market event: one portal advertising one property. */
export interface Listing {
  portal: string;
  portalListingId: string;
  url: string;

  transactionType: TransactionType;
  status: ListingStatus;

  /** Asking price in GBP. For rentals this is the amount for `rentPeriod`. */
  price: number;
  rentPeriod?: "pcm" | "pw";
  /** Furnishing status when reported by the portal (detail pages or filtered search). */
  furnishing?: Furnishing;

  title: string;
  address: string;
  postcode?: string;
  coordinates?: LatLng;

  propertyKind?: PropertyKind;
  bedrooms?: number;
  bathrooms?: number;
  /** Floor area in m², when the portal states it (often absent — EPC fills this). */
  floorAreaSqm?: number;

  description?: string;
  /** Ordered image URLs; index 0..2 feed the perceptual-hash dedup. */
  imageUrls: string[];
  agent?: Agent;

  firstSeen?: string; // ISO timestamp
  lastSeen?: string; // ISO timestamp
  addedOrReduced?: string; // portal's own "added"/"reduced" label
}

// ---------------------------------------------------------------------------
// Property, Transactions, Attributes (the open-data spine)
// ---------------------------------------------------------------------------

/** A completed sale from HM Land Registry Price Paid Data. */
export interface Transaction {
  transactionId: string;
  price: number;
  date: string; // ISO date
  postcode?: string;
  propertyKind?: PropertyKind;
  isNewBuild?: boolean;
  tenure?: "freehold" | "leasehold";
  paon?: string; // primary addressable object name (house number/name)
  saon?: string; // secondary (flat/unit)
  street?: string;
}

export interface EpcRecord {
  lmkKey?: string;
  currentRating?: string; // A–G
  potentialRating?: string;
  currentEnergyEfficiency?: number; // 1–100
  floorAreaSqm?: number;
  inspectionDate?: string;
  propertyType?: string;
  builtForm?: string;
  tenure?: string;
}

export interface EnvironmentalRisk {
  floodZone?: string;
  floodRiskLabel?: "very low" | "low" | "medium" | "high" | "unknown";
  radonAffected?: boolean;
}

/** Durable facts about a dwelling, keyed by UPRN. */
export interface Attributes {
  councilTaxBand?: string;
  epc?: EpcRecord;
  environmental?: EnvironmentalRisk;
  broadbandMaxMbps?: number;
}

/**
 * The physical dwelling. UPRN is the join key across every open-data source.
 * A Property aggregates all Listings that resolved to it, plus its sale history
 * and durable attributes.
 */
export interface Property {
  uprn?: string;
  address: string;
  postcode?: string;
  coordinates?: LatLng;
  propertyKind?: PropertyKind;

  listings: Listing[];
  transactions: Transaction[];
  attributes: Attributes;
}

// ---------------------------------------------------------------------------
// Federation output
// ---------------------------------------------------------------------------

export type Coverage = "complete" | "truncated" | "partial";

/**
 * A deduped, cross-portal result: one physical listing that may have appeared
 * on several portals. `portalListings` keeps each portal's own price/url so
 * cross-portal discrepancies stay visible.
 */
export interface FederatedListing {
  /** The best/merged representative listing. */
  primary: Listing;
  /** Every portal listing that clustered into this result. */
  portalListings: Listing[];
  /** Enrichment joined via UPRN, when resolved. */
  property?: Pick<Property, "uprn" | "transactions" | "attributes">;
  /** Derived £/sqft using the best available floor area (listing or EPC). */
  pricePerSqft?: number;
}

export interface SearchResult {
  results: FederatedListing[];
  coverage: Coverage;
  /** Per-portal provenance for `list_sources`. */
  sources: SourceReport[];
}

export interface SourceReport {
  portal: string;
  status: "ok" | "degraded" | "blocked" | "skipped";
  listingsReturned: number;
  cacheHit: boolean;
  note?: string;
}
