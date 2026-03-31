import * as fs from "fs";
import * as path from "path";
import { createObjectCsvWriter } from "csv-writer";

// ─── Types ────────────────────────────────────────────────────────────────────

/** A single entry from skus.json. Keys match the JSON exactly (case-sensitive). */
export interface SkuEntry {
  Type: "Amazon" | "Walmart";
  SKU: string;
}

/** A scraped product record written to product_data.csv. */
export interface ProductData {
  sku: string;
  source: string;
  title: string;
  description: string;
  price: string;
  numberOfReviews: string;
  rating: string;
}

// ─── Paths ────────────────────────────────────────────────────────────────────

const ROOT_DIR = path.resolve(__dirname, "..");
export const CSV_PATH = path.join(ROOT_DIR, "product_data.csv");
export const ERROR_LOG_PATH = path.join(ROOT_DIR, "errors.log");
export const SKUS_PATH = path.join(ROOT_DIR, "skus.json");

// ─── Logger ───────────────────────────────────────────────────────────────────

/**
 * Appends a timestamped ERROR message to errors.log and prints it to stderr.
 */
export function logError(message: string): void {
  const timestamp = new Date().toISOString();
  const line = `[${timestamp}] ERROR: ${message}\n`;
  fs.appendFileSync(ERROR_LOG_PATH, line, "utf-8");
  process.stderr.write(line);
}

/**
 * Prints a timestamped INFO message to stdout.
 */
export function logInfo(message: string): void {
  const timestamp = new Date().toISOString();
  console.log(`[${timestamp}] INFO: ${message}`);
}

// ─── SKU Loader ───────────────────────────────────────────────────────────────

/**
 * Reads and parses skus.json, returning the array of SKU entries.
 * Throws if the file is missing or does not contain a "skus" array.
 */
export function loadSkus(): SkuEntry[] {
  if (!fs.existsSync(SKUS_PATH)) {
    throw new Error(`skus.json not found at: ${SKUS_PATH}`);
  }
  const raw = fs.readFileSync(SKUS_PATH, "utf-8");
  const parsed = JSON.parse(raw) as { skus: SkuEntry[] };
  if (!Array.isArray(parsed.skus)) {
    throw new Error('skus.json must contain a "skus" array.');
  }
  return parsed.skus;
}

// ─── CSV Writer ───────────────────────────────────────────────────────────────

/**
 * Clears product_data.csv and writes a fresh header row.
 * Called once at the start of each run so the file always contains
 * only the results of the current scrape.
 */
export function initCsv(): void {
  const header =
    "SKU,Source,Title,Description,Price,Number of Reviews,Rating\n";
  fs.writeFileSync(CSV_PATH, header, "utf-8");
  logInfo(`Initialised CSV file at ${CSV_PATH}`);
}

/**
 * Appends one or more product records to product_data.csv.
 * Uses csv-writer to ensure fields containing commas or quotes are
 * properly escaped per the CSV spec.
 */
export async function appendToCsv(records: ProductData[]): Promise<void> {
  const writer = createObjectCsvWriter({
    path: CSV_PATH,
    header: [
      { id: "sku", title: "SKU" },
      { id: "source", title: "Source" },
      { id: "title", title: "Title" },
      { id: "description", title: "Description" },
      { id: "price", title: "Price" },
      { id: "numberOfReviews", title: "Number of Reviews" },
      { id: "rating", title: "Rating" },
    ],
    append: true, // header already written by initCsv; just append data rows
  });

  await writer.writeRecords(records);
}

// ─── Retry Helper ─────────────────────────────────────────────────────────────

/**
 * Retries an async operation up to `maxAttempts` times with linear back-off.
 * Each retry waits `delayMs * attempt` milliseconds before the next attempt.
 * Throws the last error if all attempts fail.
 *
 * @param fn           - The async function to retry.
 * @param maxAttempts  - Maximum number of attempts (default 3).
 * @param delayMs      - Base delay in milliseconds between retries (default 2000).
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  maxAttempts = 3,
  delayMs = 2000
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const wait = delayMs * attempt;
      logError(
        `Attempt ${attempt}/${maxAttempts} failed: ${
          err instanceof Error ? err.message : String(err)
        }. Retrying in ${wait}ms…`
      );
      if (attempt < maxAttempts) {
        await sleep(wait);
      }
    }
  }

  throw lastError;
}

// ─── Walmart JSON Cache ───────────────────────────────────────────────────────

/** Path to the Walmart product cache file. */
const WALMART_JSON_PATH = path.join(ROOT_DIR, "walmart_product.json");

/**
 * Reads walmart_product.json and returns a ProductData object for the given SKU.
 *
 * Returns null when:
 *  - walmart_product.json does not exist, or
 *  - the cached SKU does not match the requested SKU, or
 *  - any critical field (title, price, rating, review count) is missing.
 *
 * A null return tells the caller to fall back to a live web scrape.
 */
export function getWalmartProductData(sku: string): ProductData | null {
  if (!fs.existsSync(WALMART_JSON_PATH)) {
    logError(`[getWalmartProductData] walmart_product.json not found at: ${WALMART_JSON_PATH}`);
    return null;
  }

  let json: Record<string, unknown>;
  try {
    json = JSON.parse(fs.readFileSync(WALMART_JSON_PATH, "utf-8")) as Record<string, unknown>;
  } catch (err) {
    logError(
      `[getWalmartProductData] Failed to parse walmart_product.json: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    return null;
  }

  // Only use the cache if the SKU matches
  const product = json.product as Record<string, unknown> | undefined;
  const fileSku = product?.sku != null ? String(product.sku) : "";
  if (fileSku !== String(sku)) return null;

  const pricing = json.pricing as Record<string, unknown> | undefined;
  const ratings = json.ratings as Record<string, unknown> | undefined;

  const title           = product?.title       != null ? String(product.title)       : "N/A";
  const description     = product?.description != null ? String(product.description) : "N/A";
  const price           = pricing?.price       != null ? `$${pricing.price}`         : "N/A";
  const numberOfReviews = ratings?.review_count   != null ? String(ratings.review_count)   : "N/A";
  const rating          = ratings?.average_rating != null ? String(ratings.average_rating) : "N/A";

  // Treat the cache as stale if any critical field is missing
  if (
    title === "N/A" || title === "Search Results" ||
    price === "N/A" ||
    rating === "N/A" ||
    numberOfReviews === "N/A"
  ) {
    logInfo(`[getWalmartProductData] Cached data for SKU ${sku} is incomplete – forcing re-scrape`);
    return null;
  }

  return { sku: String(sku), source: "Walmart", title, description, price, numberOfReviews, rating };
}

/**
 * The shape of data returned by extractProductData.
 * Numeric fields are numbers (not strings) because they come directly from
 * structured JSON embedded in the page HTML.
 */
export interface WalmartExtractedData {
  price:           number | null;
  title:           string | null;
  description:     string | null;
  numberOfReviews: number | null;
  rating:          number | null;
}

/**
 * Extracts product details from a Walmart item-page HTML string.
 *
 * Parsing strategies (tried in order):
 *  1. JSON-LD <script data-seo-id="schema-org-product"> block – most reliable.
 *  2. Embedded __NEXT_DATA__ JSON blob – fallback when JSON-LD is absent.
 *
 * Returns null for any field that cannot be found.
 */
export function extractProductData(html: string): WalmartExtractedData {
  // ── Strategy 1: JSON-LD schema-org block ──────────────────────────────────
  const ldJsonMatch = html.match(
    /<script[^>]+data-seo-id="schema-org-product"[^>]*>([\s\S]*?)<\/script>/
  );

  if (ldJsonMatch) {
    try {
      const ldData = JSON.parse(ldJsonMatch[1]) as Record<string, unknown>;
      const productGroup = (Array.isArray(ldData) ? ldData[0] : ldData) as Record<string, unknown>;

      const title       = (productGroup?.name        ?? null) as string | null;
      const description = (productGroup?.description ?? null) as string | null;

      const aggregateRating = (productGroup?.aggregateRating ?? {}) as Record<string, unknown>;
      const rating          = (aggregateRating?.ratingValue  ?? null) as number | null;
      const numberOfReviews = (aggregateRating?.reviewCount  ?? null) as number | null;

      // Price is nested inside hasVariant[n].offers[n].price
      let price: number | null = null;
      for (const variant of (productGroup?.hasVariant ?? []) as Record<string, unknown>[]) {
        for (const offer of (variant?.offers ?? []) as Record<string, unknown>[]) {
          if (offer?.price != null) {
            price = offer.price as number;
            break;
          }
        }
        if (price !== null) break;
      }

      return { price, title, description, numberOfReviews, rating };
    } catch (e) {
      console.warn("JSON-LD parse error:", (e as Error).message);
    }
  }

  // ── Strategy 2: __NEXT_DATA__ fallback ────────────────────────────────────
  const nextDataMatch = html.match(
    /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/
  );

  if (nextDataMatch) {
    try {
      const nextData = JSON.parse(nextDataMatch[1]) as Record<string, unknown>;
      const props      = nextData?.props      as Record<string, unknown> | undefined;
      const pageProps  = props?.pageProps     as Record<string, unknown> | undefined;
      const initialData = pageProps?.initialData as Record<string, unknown> | undefined;
      const data       = initialData?.data    as Record<string, unknown> | undefined;
      const product    = (data?.product ?? {}) as Record<string, unknown>;

      const priceInfo    = product?.priceInfo    as Record<string, unknown> | undefined;
      const currentPrice = priceInfo?.currentPrice as Record<string, unknown> | undefined;

      return {
        price:           (currentPrice?.price       ?? null) as number | null,
        title:           (product?.name             ?? null) as string | null,
        description:     (product?.shortDescription ?? null) as string | null,
        numberOfReviews: (product?.numberOfReviews  ?? null) as number | null,
        rating:          (product?.averageRating     ?? null) as number | null,
      };
    } catch (e) {
      console.warn("__NEXT_DATA__ parse error:", (e as Error).message);
    }
  }

  // ── Nothing found ─────────────────────────────────────────────────────────
  return { price: null, title: null, description: null, numberOfReviews: null, rating: null };
}

/**
 * Saves a scraped Walmart ProductData object to walmart_product.json.
 * The file is used as a cache so subsequent runs can skip re-scraping
 * the same SKU (see getWalmartProductData).
 */
export function saveWalmartProductData(data: ProductData): void {
  // Strip the leading "$" added by getWalmartProductData so we store the raw number
  const rawPrice = data.price.startsWith("$") ? data.price.slice(1) : data.price;

  const json = {
    product: {
      sku:         data.sku,
      title:       data.title       !== "N/A" ? data.title       : null,
      description: data.description !== "N/A" ? data.description : null,
    },
    pricing: {
      price: rawPrice !== "N/A" ? rawPrice : null,
    },
    ratings: {
      review_count:   data.numberOfReviews !== "N/A" ? data.numberOfReviews : null,
      average_rating: data.rating          !== "N/A" ? data.rating          : null,
    },
  };

  fs.writeFileSync(WALMART_JSON_PATH, JSON.stringify(json, null, 2), "utf-8");
  logInfo(`[Walmart] Saved product data for SKU ${data.sku} to walmart_product.json`);
}

// ─── Misc Helpers ─────────────────────────────────────────────────────────────

/** Returns a promise that resolves after `ms` milliseconds. Used by withRetry. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Sanitises a raw text string extracted from the DOM:
 * - Collapses consecutive whitespace into a single space
 * - Trims leading/trailing whitespace
 * - Returns "N/A" when the value is empty, null, or undefined
 */
export function sanitise(value: string | null | undefined): string {
  if (!value) return "N/A";
  return value.replace(/\s+/g, " ").trim() || "N/A";
}
