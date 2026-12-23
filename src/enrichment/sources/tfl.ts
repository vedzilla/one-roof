import type { LatLng } from "../../core/types.js";
import { HttpError, politeFetch } from "../http.js";
import { lookupPostcode } from "./postcodes.js";
import { extractPostcode } from "../../mcp/intelligence.js";

/**
 * TfL Unified API client for London commute times (public transport, cycling,
 * walking). Works keyless for low volume; setting TFL_APP_KEY raises TfL's
 * rate limit significantly (free signup at https://api-portal.tfl.gov.uk/).
 */

const TFL_BASE = "https://api.tfl.gov.uk";
const COORD_RE = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/;

export type CommuteMode = "public_transport" | "driving" | "cycling" | "walking";

export interface TflDestination {
  query: string;
  label: string;
  centroid: LatLng;
}

export interface CommuteEstimate {
  minutes: number;
  changes: number;
  routes: string[];
  summary: string;
  date?: string;
  time?: string;
}

export interface TflJourneyDeps {
  appKey?: string;
  fetchJson?: <T>(url: string) => Promise<T>;
  resolvePostcodeFn?: typeof lookupPostcode;
}

export function tflConfigured(env: NodeJS.ProcessEnv = process.env): { configured: boolean; note?: string } {
  const hasKey = Boolean(env.TFL_APP_KEY?.trim());
  return hasKey
    ? { configured: true }
    : {
        configured: false,
        note: "TfL works keyless at low volume; set TFL_APP_KEY for a higher rate limit (https://api-portal.tfl.gov.uk/)",
      };
}

function withAppKey(url: URL, appKey?: string): string {
  const key = (appKey ?? process.env.TFL_APP_KEY)?.trim();
  if (key) url.searchParams.set("app_key", key);
  return url.toString();
}

/**
 * Round coordinates to ~350–450m cells so nearby listings share one TfL
 * journey lookup instead of hammering the API per flat.
 */
export function commuteCellKey(point: LatLng): string {
  const lat = (Math.round(point.lat * 250) / 250).toFixed(3);
  const lng = (Math.round(point.lng * 250) / 250).toFixed(3);
  return `${lat},${lng}`;
}

/**
 * Pick the next weekday morning Tuesday at 09:00 for realistic peak-hour
 * estimates, skipping the Dec 24 - Jan 2 holiday engineering-work window.
 */
export function nextWeekdayMorning(now = new Date()): { date: string; time: string } {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  // Advance to the next Tuesday (getUTCDay() === 2), strictly in the future.
  const daysUntilTue = ((2 - d.getUTCDay() + 7) % 7) || 7;
  d.setUTCDate(d.getUTCDate() + daysUntilTue);

  // Skip the late-December / New Year window where holiday timetables distort times.
  for (let i = 0; i < 3; i++) {
    const m = d.getUTCMonth() + 1;
    const day = d.getUTCDate();
    if ((m === 12 && day >= 24) || (m === 1 && day <= 2)) {
      d.setUTCDate(d.getUTCDate() + 7);
    } else {
      break;
    }
  }

  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return { date: `${y}${m}${day}`, time: "0900" };
}

/** Resolve a postcode, "lat,lng", or London station/place name via TfL. */
export async function resolveTflDestination(
  query: string,
  deps: TflJourneyDeps = {},
): Promise<TflDestination | undefined> {
  const q = query.trim();
  if (!q) return undefined;

  const coord = q.match(COORD_RE);
  if (coord) {
    const lat = Number(coord[1]);
    const lng = Number(coord[2]);
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      return { query: q, label: `${lat.toFixed(4)},${lng.toFixed(4)}`, centroid: { lat, lng } };
    }
  }

  const pc = extractPostcode(q);
  if (pc) {
    const resolve = deps.resolvePostcodeFn ?? lookupPostcode;
    const info = await resolve(pc);
    if (info) {
      return {
        query: q,
        label: info.postcode,
        centroid: info.centroid,
      };
    }
  }

  const url = new URL(`${TFL_BASE}/StopPoint/Search`);
  url.searchParams.set("query", q);
  url.searchParams.set("modes", "tube,dlr,overground,elizabeth-line,national-rail");
  url.searchParams.set("maxResults", "3");
  const fetchJson = deps.fetchJson ?? ((u: string) => politeFetch(u, { json: true, retries: 1 }));
  try {
    const body = (await fetchJson(withAppKey(url, deps.appKey))) as {
      matches?: Array<{ name?: string; lat?: number; lon?: number }>;
    };
    const best = (body.matches ?? []).find((m) => typeof m.lat === "number" && typeof m.lon === "number");
    if (!best) return undefined;
    return {
      query: q,
      label: best.name ?? q,
      centroid: { lat: best.lat!, lng: best.lon! },
    };
  } catch {
    return undefined;
  }
}

interface RawLeg {
  mode?: { id?: string; name?: string };
  routeOptions?: Array<{ name?: string }>;
}

interface RawJourney {
  duration?: number;
  legs?: RawLeg[];
}

/** Extract the shortest valid journey from a TfL JourneyResults payload. */
export function parseJourneyResult(
  body: { journeys?: RawJourney[] } | undefined,
  mode: CommuteMode,
  meta: { date?: string; time?: string } = {},
): CommuteEstimate | undefined {
  const valid = (body?.journeys ?? []).filter(
    (j): j is RawJourney & { duration: number } =>
      typeof j.duration === "number" && Number.isFinite(j.duration) && j.duration >= 0,
  );
  if (valid.length === 0) return undefined;

  const best = valid.reduce((a, b) => (b.duration < a.duration ? b : a));
  const minutes = Math.round(best.duration);
  const legs = Array.isArray(best.legs) ? best.legs : [];

  if (mode === "walking" || mode === "cycling") {
    const verb = mode === "walking" ? "walk" : "cycle";
    return {
      minutes,
      changes: 0,
      routes: [verb],
      summary: `${minutes} min · ${verb}`,
      date: meta.date,
      time: meta.time,
    };
  }

  const transitLegs = legs.filter(
    (l) => l.mode?.id && l.mode.id !== "walking" && l.mode.id !== "cycle",
  );
  const changes = Math.max(0, transitLegs.length - 1);
  const routes = transitLegs
    .map((l) => l.routeOptions?.[0]?.name?.trim() || l.mode?.name?.trim() || l.mode?.id || "")
    .filter(Boolean);

  const changeLabel = transitLegs.length === 0 ? "walk" : changes === 0 ? "direct" : `${changes} change${changes === 1 ? "" : "s"}`;
  const routeSuffix = routes.length ? ` · ${routes.join(" -> ")}` : "";
  return {
    minutes,
    changes,
    routes,
    summary: `${minutes} min · ${changeLabel}${routeSuffix}`,
    date: meta.date,
    time: meta.time,
  };
}

export class TflRateLimitError extends Error {
  constructor(url: string) {
    super(`TfL API rate limited (429): ${url}`);
    this.name = "TflRateLimitError";
  }
}

/** Query TfL JourneyResults for one origin->destination pair. */
export async function planTflJourney(
  from: LatLng,
  to: LatLng,
  opts: {
    mode: Exclude<CommuteMode, "driving">;
    date?: string;
    time?: string;
  } & TflJourneyDeps,
): Promise<CommuteEstimate | undefined> {
  const fromStr = `${from.lat.toFixed(5)},${from.lng.toFixed(5)}`;
  const toStr = `${to.lat.toFixed(5)},${to.lng.toFixed(5)}`;
  const url = new URL(`${TFL_BASE}/Journey/JourneyResults/${fromStr}/to/${toStr}`);

  if (opts.mode === "cycling") {
    url.searchParams.set("mode", "cycle");
  } else if (opts.mode === "walking") {
    url.searchParams.set("mode", "walking");
  } else {
    url.searchParams.set("timeIs", "Arriving");
    if (opts.date) url.searchParams.set("date", opts.date);
    if (opts.time) url.searchParams.set("time", opts.time);
  }

  const fullUrl = withAppKey(url, opts.appKey);
  const fetchJson = opts.fetchJson ?? ((u: string) => politeFetch(u, { json: true, retries: 1 }));
  try {
    const body = (await fetchJson(fullUrl)) as { journeys?: RawJourney[] };
    return parseJourneyResult(body, opts.mode, {
      date: opts.mode === "public_transport" ? opts.date : undefined,
      time: opts.mode === "public_transport" ? opts.time : undefined,
    });
  } catch (err) {
    if (err instanceof HttpError && err.status === 429) {
      throw new TflRateLimitError(fullUrl);
    }
    return undefined;
  }
}
