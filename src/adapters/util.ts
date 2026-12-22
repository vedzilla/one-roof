import type { PropertyKind } from "../core/types.js";

/** Shared helpers for Next.js-based portal adapters. */

/** Extract and parse a `<script id="__NEXT_DATA__">` JSON blob. */
export function extractNextData(html: string): any | undefined {
  // Tolerate extra attributes on the tag. OnTheMarket added crossorigin="anonymous"
  // and the stricter pattern silently stopped matching, which turned every
  // OnTheMarket search into zero results with no error to notice.
  const m = html.match(/<script id="__NEXT_DATA__" type="application\/json"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return undefined;
  try {
    return JSON.parse(m[1]!);
  } catch {
    return undefined;
  }
}

/**
 * Parse a UK price display string ("£335,000", "£1,250 pcm", "£1,850 pcm (£427 pw)")
 * to the leading numeric amount. Stopping at the first amount avoids concatenating
 * dual monthly/weekly strings into numbers like 2000462.
 */
export function parsePriceGBP(s?: string): number {
  if (!s) return 0;
  const gbp = s.match(/£\s*([\d,]+(?:\.\d{1,2})?)/);
  const raw = gbp ? gbp[1] : s.match(/([\d,]+(?:\.\d{1,2})?)/)?.[1];
  if (!raw) return 0;
  const n = Number(raw.replace(/,/g, ""));
  return Number.isFinite(n) ? n : 0;
}

/** Turn free text into an OnTheMarket-style location slug. */
export function slugify(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-");
}

const KIND_MAP: Array<[RegExp, PropertyKind]> = [
  [/bungalow/i, "bungalow"],
  [/maisonette/i, "maisonette"],
  [/apartment|flat/i, "flat"],
  [/semi-detached/i, "semi-detached"],
  [/detached/i, "detached"],
  [/terrace/i, "terraced"],
  [/land|plot/i, "land"],
];

export function mapKind(typeText?: string): PropertyKind | undefined {
  if (!typeText) return undefined;
  for (const [re, kind] of KIND_MAP) if (re.test(typeText)) return kind;
  return "other";
}
