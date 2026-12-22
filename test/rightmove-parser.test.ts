import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  parseSearchResults,
  normaliseSearchProperty,
  decodeRefModel,
  mapPropertyKind,
  parseDisplaySize,
  sliceObject,
} from "../src/adapters/rightmove/parser.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fx = (p: string) => JSON.parse(readFileSync(join(here, "fixtures/rightmove", p), "utf8"));

test("sliceObject respects braces inside strings", () => {
  assert.equal(sliceObject('x = {"a":"}{"}; more'), '{"a":"}{"}');
});

test("parseSearchResults maps listings and detects the 1050-cap truncation", () => {
  // Wrap the fixture back into the NEXT_DATA shape the parser expects.
  const sr = fx("search_clapham.json");
  const nextData = { props: { pageProps: { searchResults: sr } } };
  const page = parseSearchResults(nextData);
  assert.ok(page);
  assert.equal(page!.resultCount, 1125);
  assert.ok(page!.truncated, "1,125 results must be flagged as truncated (only ~1,008 reachable)");
  assert.equal(page!.listings.length, 3);
});

test("normaliseSearchProperty produces a clean Listing", () => {
  const sr = fx("search_clapham.json");
  const l = normaliseSearchProperty(sr.properties[0]);
  assert.equal(l.portal, "rightmove");
  assert.ok(l.price > 0);
  assert.ok(l.url.startsWith("https://www.rightmove.co.uk/properties/"));
  assert.equal(typeof l.bedrooms, "number");
  assert.ok(l.address.length > 0);
});

test("decodeRefModel reconstructs the detail page object graph", () => {
  const outer = fx("listing_88193679_pagemodel.json");
  const pd: any = decodeRefModel(outer);
  assert.equal(String(pd.id), "88193679");
  assert.equal(pd.bedrooms, 2);
  assert.equal(pd.bathrooms, 2);
  assert.ok(pd.address?.displayAddress?.includes("Webb"), "address should reconstruct");
  assert.ok(Array.isArray(pd.keyFeatures) && pd.keyFeatures.length > 0);
});

test("mapPropertyKind and parseDisplaySize", () => {
  assert.equal(mapPropertyKind("Apartment"), "flat");
  assert.equal(mapPropertyKind("Semi-Detached"), "semi-detached");
  assert.equal(parseDisplaySize("1,076 sq. ft."), 100); // 1076 * 0.092903 ≈ 100
  assert.equal(parseDisplaySize(undefined), undefined);
});

test("normaliseSearchProperty converts weekly rents to monthly pcm", () => {
  const withDisplay = normaliseSearchProperty({
    id: 96531378,
    transactionType: "rent",
    price: {
      amount: 425,
      frequency: "weekly",
      displayPrices: [
        { displayPrice: "£1,842 pcm" },
        { displayPrice: "£425 pw" },
      ],
    },
    bedrooms: 1,
    propertySubType: "Flat",
    displayAddress: "Westminster, SW1",
  });
  assert.equal(withDisplay.price, 1842);
  assert.equal(withDisplay.rentPeriod, "pcm");

  const fallback = normaliseSearchProperty({
    id: 96223221,
    price: { amount: 375, frequency: "weekly" },
    bedrooms: 1,
    propertySubType: "Flat",
    displayAddress: "Maida Vale, W9",
  });
  assert.equal(fallback.transactionType, "rent");
  assert.equal(fallback.price, 1625);
  assert.equal(fallback.rentPeriod, "pcm");
});
