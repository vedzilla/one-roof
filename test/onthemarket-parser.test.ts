import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { parseSearchResults, normaliseListItem } from "../src/adapters/onthemarket/parser.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fx = (p: string) => JSON.parse(readFileSync(join(here, "fixtures/onthemarket", p), "utf8"));

test("parseSearchResults reads list + total from the redux shape", () => {
  const fixture = fx("search_leeds.json");
  const nextData = { props: { initialReduxState: { results: fixture } } };
  const page = parseSearchResults(nextData, "sale");
  assert.ok(page);
  assert.equal(page!.totalResults, 3775);
  assert.equal(page!.listings.length, 3);
});

test("normaliseListItem parses price string, coords, and kind", () => {
  const item = fx("search_leeds.json").list[0];
  const l = normaliseListItem(item, "sale");
  assert.equal(l.portal, "onthemarket");
  assert.ok(l.price > 0, "price string should parse to a number");
  assert.ok(l.url.startsWith("https://www.onthemarket.com/details/"));
  assert.ok(l.coordinates && typeof l.coordinates.lat === "number");
  assert.ok(l.address.length > 0);
});

test("extractNextData survives extra attributes on the script tag", async () => {
  const { extractNextData } = await import("../src/adapters/util.ts");
  const blob = JSON.stringify({ props: { initialReduxState: { results: { list: [{ id: "1" }] } } } });

  // Regression: OnTheMarket added crossorigin="anonymous" to the tag. The old
  // pattern required the tag to end right after the type attribute, so every
  // search silently returned zero listings instead of failing loudly.
  const withCrossorigin =
    `<html><script id="__NEXT_DATA__" type="application/json" crossorigin="anonymous">${blob}</script></html>`;
  assert.equal(extractNextData(withCrossorigin)?.props.initialReduxState.results.list.length, 1);

  const plain = `<html><script id="__NEXT_DATA__" type="application/json">${blob}</script></html>`;
  assert.equal(extractNextData(plain)?.props.initialReduxState.results.list.length, 1);

  assert.equal(extractNextData("<html>no blob here</html>"), undefined);
});

test("parseSearchResults reads live pageProps.initialReduxState.results shape", () => {
  const fixture = fx("search_leeds.json");
  const nextData = { props: { pageProps: { initialReduxState: { results: fixture } } } };
  const page = parseSearchResults(nextData, "sale");
  assert.ok(page);
  assert.equal(page!.totalResults, 3775);
  assert.equal(page!.listings.length, 3);
});

test("parsePriceGBP reads the leading amount instead of concatenating dual pcm/pw strings", async () => {
  const { parsePriceGBP } = await import("../src/adapters/util.ts");
  assert.equal(parsePriceGBP("£2,000 pcm (£462 pw)"), 2000);
  assert.equal(parsePriceGBP("£1,850 pcm (£427 pw)"), 1850);
  assert.equal(parsePriceGBP("Guide price £335,000"), 335000);
  assert.equal(parsePriceGBP("£425 pw"), 425);
});
