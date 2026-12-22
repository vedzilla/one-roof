import { readFileSync, existsSync } from "node:fs";
import type { FederatedListing, SearchCriteria } from "../core/types.js";

/**
 * In-memory listing store served from a collected snapshot (data/listings.json).
 * This is the "database" the hosted site reads from: fast, never blocked, and
 * every record keeps its original portal URL. A background collector refreshes
 * the snapshot; serving is fully decoupled from scraping.
 */

export interface StoredListing extends FederatedListing {
  /** Collection-area tags (e.g. ["london"]) used for area matching. */
  areas: string[];
}

export interface Snapshot {
  collectedAt: string;
  areas: string[];
  listings: StoredListing[];
}

/**
 * How many incidental snapshot matches count as "we already have this place".
 * Below it, the query gets a real portal search rather than treating a stray
 * address substring (e.g. one listing containing "LS6") as full coverage.
 */
export const CACHE_HIT_FLOOR = 12;

/**
 * Reduce a comma-qualified query to the specific place being requested so
 * "Westminster, London" checks coverage for "westminster", not all of "london",
 * while "London, UK" and "Leeds city centre" keep their leading place name.
 */
function specificArea(query: string): string {
  const q = query.trim().toLowerCase();
  const comma = q.indexOf(",");
  if (comma < 0) return q;
  return q.slice(0, comma).trim() || q;
}

export class ListingStore {
  private snapshot: Snapshot | undefined;
  private areaCollectedAt = new Map<string, string>();

  constructor(path?: string) {
    if (path && existsSync(path)) {
      try {
        this.snapshot = JSON.parse(readFileSync(path, "utf8"));
        if (this.snapshot?.collectedAt) {
          for (const a of this.snapshot.areas ?? []) {
            this.areaCollectedAt.set(a.toLowerCase(), this.snapshot.collectedAt);
          }
        }
      } catch {
        this.snapshot = undefined;
      }
    }
  }

  get loaded(): boolean {
    return !!this.snapshot && this.snapshot.listings.length > 0;
  }

  get collectedAt(): string | undefined {
    return this.snapshot?.collectedAt;
  }

  get coveredAreas(): string[] {
    return this.snapshot?.areas ?? [];
  }

  get size(): number {
    return this.snapshot?.listings.length ?? 0;
  }

  /** Timestamp when the matching covered area was last collected, if known. */
  collectedAtFor(query: string): string | undefined {
    if (!this.snapshot) return undefined;
    const target = specificArea(query);
    if (!target) return this.snapshot.collectedAt;
    const exact = this.areaCollectedAt.get(target);
    if (exact) return exact;
    let oldest: string | undefined;
    let oldestMs = Infinity;
    for (const a of this.snapshot.areas) {
      const area = a.toLowerCase();
      if (target.includes(area)) {
        const ts = this.areaCollectedAt.get(area) ?? this.snapshot.collectedAt;
        const ms = Date.parse(ts);
        if (Number.isFinite(ms) && ms < oldestMs) {
          oldestMs = ms;
          oldest = ts;
        }
      }
    }
    return oldest ?? this.snapshot.collectedAt;
  }

  /** True when the snapshot data for `query` is within `maxAgeMs`. */
  isAreaFresh(query: string, maxAgeMs: number, now = Date.now()): boolean {
    if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) return false;
    const ts = this.collectedAtFor(query);
    if (!ts) return false;
    const ms = Date.parse(ts);
    if (!Number.isFinite(ms)) return false;
    return now - ms <= maxAgeMs;
  }

  /**
   * Cache live-fetched results into the in-memory snapshot so the next identical
   * search is instant. New records are tagged with the area; existing ones are
   * refreshed. This is the "fills itself live" path.
   */
  add(results: FederatedListing[], area: string): void {
    const now = new Date().toISOString();
    if (!this.snapshot) {
      this.snapshot = { collectedAt: now, areas: [], listings: [] };
    }
    const tag = specificArea(area);
    if (tag) {
      if (!this.snapshot.areas.includes(tag)) this.snapshot.areas.push(tag);
      this.areaCollectedAt.set(tag, now);
    }
    const index = new Map(this.snapshot.listings.map((l) => [`${l.primary.portal}:${l.primary.portalListingId}`, l]));
    for (const fed of results) {
      const key = `${fed.primary.portal}:${fed.primary.portalListingId}`;
      const existing = index.get(key);
      if (existing) {
        if (tag && !existing.areas.includes(tag)) existing.areas.push(tag);
      } else {
        // Keep the same object reference so a later background enrichment that
        // mutates the listing is reflected here without re-adding.
        const stored = fed as StoredListing;
        stored.areas = tag ? [tag] : [];
        this.snapshot.listings.push(stored);
        index.set(key, stored);
      }
    }
  }

  /**
   * Search the snapshot and return every match, cheapest first. Callers that
   * only want a page of it use `search`; the web board asks for all of them so
   * a visitor can page through the whole city rather than a silent top slice.
   */
  searchAll(query: string, criteria: SearchCriteria): StoredListing[] {
    if (!this.snapshot) return [];
    const q = specificArea(query);
    const out: StoredListing[] = [];

    // Price floors drop parse errors and shared-ownership "share" prices that
    // would otherwise dominate a cheapest-first list and mislead.
    const floor = criteria.transactionType === "rent" ? 100 : 50_000;

    for (const item of this.snapshot.listings) {
      const p = item.primary;
      if (p.transactionType !== criteria.transactionType) continue;
      if (p.price < floor) continue;
      if (criteria.minPrice != null && p.price < criteria.minPrice) continue;
      if (criteria.maxPrice != null && p.price > criteria.maxPrice) continue;
      if (criteria.minBedrooms != null && (p.bedrooms ?? 0) < criteria.minBedrooms) continue;
      if (criteria.maxBedrooms != null && p.bedrooms != null && p.bedrooms > criteria.maxBedrooms) continue;

      if (q && !this.matchesArea(item, q)) continue;
      out.push(item);
    }
    out.sort((a, b) => a.primary.price - b.primary.price);
    return out;
  }

  /** The first `limit` matches. */
  search(query: string, criteria: SearchCriteria, limit = 120): StoredListing[] {
    return this.searchAll(query, criteria).slice(0, limit);
  }

  /**
   * True when the query names an area the snapshot was actually collected for.
   * A stray address substring is not coverage: "LS6" appears in one Leeds
   * listing's address text, which says nothing about whether we hold LS6.
   * Similarly, "Westminster, London" asks for Westminster, not all of London.
   */
  coversArea(query: string): boolean {
    if (!this.snapshot) return false;
    const target = specificArea(query);
    if (!target) return false;
    return this.snapshot.areas.some((a) => {
      const area = a.toLowerCase();
      return target === area || target.includes(area);
    });
  }

  private matchesArea(item: StoredListing, q: string): boolean {
    if (item.areas.some((a) => a.toLowerCase() === q || q.includes(a.toLowerCase()))) return true;
    const p = item.primary;
    if (p.address.toLowerCase().includes(q)) return true;
    if (p.postcode && p.postcode.toLowerCase().replace(/\s+/g, "").startsWith(q.replace(/\s+/g, ""))) return true;
    return false;
  }
}
