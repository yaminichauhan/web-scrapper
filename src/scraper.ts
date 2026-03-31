import { chromium, Browser, BrowserContext, Page } from "playwright";
import {
  loadSkus,
  initCsv,
  appendToCsv,
  logError,
  logInfo,
  withRetry,
  sanitise,
  getWalmartProductData,
  saveWalmartProductData,
  extractProductData,
  ProductData,
  SkuEntry,
} from "./utils";

// ─── Constants ────────────────────────────────────────────────────────────────

/** Maximum number of SKUs processed simultaneously. */
const CONCURRENCY = 2;

/** Playwright launch options for the Amazon scraper (headless Chromium). */
const LAUNCH_OPTIONS = {
  headless: true,
  args: [
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-blink-features=AutomationControlled",
  ],
};

// ─── Amazon Scraper ───────────────────────────────────────────────────────────

/**
 * Navigates to an Amazon product page using Playwright and extracts product
 * details via CSS selectors.
 *
 * Throws if a CAPTCHA or "product not found" page is detected so the
 * withRetry wrapper can re-attempt.
 */
export async function scrapeAmazon(page: Page, sku: string): Promise<ProductData> {
  const url = `https://www.amazon.com/dp/${sku}`;
  logInfo(`[Amazon] Fetching SKU ${sku} -> ${url}`);

  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });

  // ── CAPTCHA / bot-check detection ──────────────────────────────────────────
  const bodyText = await page.evaluate(() => document.body.innerText);
  if (
    bodyText.includes("Enter the characters you see below") ||
    bodyText.includes("Sorry, we just need to make sure you") ||
    bodyText.includes("Type the characters you see in this image")
  ) {
    throw new Error(`[Amazon] CAPTCHA detected for SKU ${sku}`);
  }

  // ── Product not found ──────────────────────────────────────────────────────
  if (
    bodyText.includes("Looking for something?") ||
    bodyText.includes("Page Not Found") ||
    bodyText.includes("isn't available")
  ) {
    throw new Error(`[Amazon] Product not found for SKU ${sku}`);
  }

  // Wait for the title element to appear (best-effort)
  await page
    .waitForSelector("#productTitle", { timeout: 15_000 })
    .catch(() => { /* continue even if selector never appears */ });

  // ── Extract fields ─────────────────────────────────────────────────────────
  const title = sanitise(
    await page.$eval("#productTitle", (el) => el.textContent).catch(() => null)
  );

  // Try feature bullets first, then fall back to the product description section
  const description = sanitise(
    await page
      .$eval("#feature-bullets", (el) => el.textContent)
      .catch(async () =>
        page
          .$eval("#productDescription", (el) => el.textContent)
          .catch(() => null)
      )
  );

  // Amazon uses different price selectors across page layouts – try each in order
  const priceSelectors = [
    ".a-price .a-offscreen",
    "#priceblock_ourprice",
    "#priceblock_dealprice",
    "#price_inside_buybox",
    ".a-price-whole",
    "#corePrice_feature_div .a-offscreen",
  ];
  let price = "N/A";
  for (const sel of priceSelectors) {
    const val = await page
      .$eval(sel, (el) => el.textContent)
      .catch(() => null);
    if (val && val.trim()) {
      price = sanitise(val);
      break;
    }
  }

  // Amazon renders review count as "(3,194)" – strip parentheses and commas to get a plain number
  const rawReviews = await page
    .$eval("#acrCustomerReviewText", (el) => el.textContent)
    .catch(() => null);
  const numberOfReviews = rawReviews
    ? rawReviews.replace(/[(),\s]/g, "").trim() || "N/A"
    : "N/A";

  const rating = sanitise(
    await page
      .$eval(
        "#acrPopover .a-icon-alt, [data-hook='rating-out-of-text']",
        (el) => el.textContent
      )
      .catch(() => null)
  );

  logInfo(`[Amazon] SKU ${sku} -> title="${title}", price="${price}"`);

  return { sku, source: "Amazon", title, description, price, numberOfReviews, rating };
}

// ─── Walmart Scraper ──────────────────────────────────────────────────────────

/**
 * Fetches a Walmart product page via a plain HTTP GET request (no browser)
 * and extracts product details by parsing structured data embedded in the HTML:
 *   1. JSON-LD <script data-seo-id="schema-org-product"> block
 *   2. __NEXT_DATA__ JSON blob (fallback)
 *
 * Using fetch() instead of Playwright avoids the overhead of launching a
 * browser and sidesteps many of Walmart's bot-detection checks.
 */
export async function scrapeWalmart(sku: string): Promise<ProductData> {
  const url = `https://www.walmart.com/ip/${sku}`;
  logInfo(`[Walmart] Fetching SKU ${sku} -> ${url}`);

  // Send a realistic browser-like request to avoid Walmart's bot detection
  const response = await fetch(url, {
    method: "GET",
    headers: {
      // Impersonate a real Chrome browser on Windows
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      // Tell the server we accept HTML (as a real browser would)
      "Accept":
        "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
      // Real browsers always send this; its absence is a bot signal
      "Accept-Language": "en-US,en;q=0.9",
    },
    redirect: "follow", // automatically follow HTTP redirects
  });

  if (!response.ok) {
    throw new Error(`[Walmart] HTTP error for SKU ${sku}: ${response.status}`);
  }

  const html = await response.text();

  // Parse JSON-LD / __NEXT_DATA__ from the raw HTML
  const extracted = extractProductData(html);

  // extractProductData returns numbers (or null); ProductData requires strings
  const productData: ProductData = {
    sku,
    source: "Walmart",
    title:           extracted.title           != null ? String(extracted.title)           : "N/A",
    description:     extracted.description     != null ? String(extracted.description)     : "N/A",
    price:           extracted.price           != null ? String(extracted.price)           : "N/A",
    numberOfReviews: extracted.numberOfReviews != null ? String(extracted.numberOfReviews) : "N/A",
    rating:          extracted.rating          != null ? String(extracted.rating)          : "N/A",
  };

  logInfo(`[Walmart] SKU ${sku} -> title="${productData.title}", price="${productData.price}"`);
  return productData;
}

// ─── Per-SKU Worker ───────────────────────────────────────────────────────────

/**
 * Processes a single SKU entry: scrapes the product page and writes the
 * result to product_data.csv. Errors are logged to errors.log.
 *
 * Walmart flow:
 *   1. Check walmart_product.json for a valid cached result -> use it if found.
 *   2. Otherwise fetch the live page, save to walmart_product.json, write to CSV.
 *
 * Amazon flow:
 *   Uses a Playwright browser page (already open in the shared context).
 */
async function processSku(
  context: BrowserContext,
  entry: SkuEntry
): Promise<void> {
  const { Type, SKU } = entry;

  // ── Walmart ────────────────────────────────────────────────────────────────
  if (Type === "Walmart") {
    // Use cached data from walmart_product.json if available and complete
    const localData = getWalmartProductData(SKU);
    if (localData) {
      await appendToCsv([localData]);
      logInfo(`Saved data for Walmart SKU ${SKU} (from walmart_product.json)`);
      return;
    }

    // No valid cache – fall back to a live web scrape
    logInfo(`[Walmart] No valid cache for SKU ${SKU} – fetching from web`);
    try {
      const data = await withRetry(() => scrapeWalmart(SKU), 3, 3000);
      saveWalmartProductData(data); // cache result for future runs
      await appendToCsv([data]);
      logInfo(`Saved data for Walmart SKU ${SKU}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logError(`Failed to scrape Walmart SKU ${SKU}: ${msg}`);
    }
    return;
  }

  // ── Amazon ─────────────────────────────────────────────────────────────────
  const page = await context.newPage();

  // Hide the webdriver property to reduce bot-detection fingerprinting
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => false });
  });

  try {
    const data = await withRetry(() => scrapeAmazon(page, SKU), 3, 3000);
    await appendToCsv([data]);
    logInfo(`Saved data for Amazon SKU ${SKU}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logError(`Failed to scrape Amazon SKU ${SKU}: ${msg}`);
  } finally {
    await page.close();
  }
}

// ─── Concurrency Pool ─────────────────────────────────────────────────────────

/**
 * Runs an array of async task functions with a maximum concurrency limit.
 * Tasks are pulled from a shared queue so workers stay busy until all are done.
 */
async function runWithConcurrency<T>(
  tasks: (() => Promise<T>)[],
  limit: number
): Promise<void> {
  const queue = [...tasks];
  const workers: Promise<void>[] = [];

  async function worker(): Promise<void> {
    while (queue.length > 0) {
      const task = queue.shift();
      if (task) await task();
    }
  }

  for (let i = 0; i < Math.min(limit, tasks.length); i++) {
    workers.push(worker());
  }

  await Promise.all(workers);
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  logInfo("=== Amazon / Walmart Product Scraper Starting ===");

  const skus = loadSkus();
  logInfo(`Loaded ${skus.length} SKU(s) from skus.json`);

  // Clear product_data.csv and write a fresh header row
  initCsv();

  // Launch Chromium – used only for Amazon SKUs
  const browser: Browser = await chromium.launch(LAUNCH_OPTIONS);

  // Create a browser context that looks like a real user's Chrome session
  const context: BrowserContext = await browser.newContext({
    // Realistic Mac Chrome User-Agent (Playwright's default exposes headless mode)
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) " +
      "AppleWebKit/537.36 (KHTML, like Gecko) " +
      "Chrome/122.0.0.0 Safari/537.36",
    // Normal desktop viewport (headless default is tiny / null)
    viewport: { width: 1280, height: 800 },
    locale: "en-US",
    // Real browsers always send Accept-Language; its absence is a bot signal
    extraHTTPHeaders: {
      "Accept-Language": "en-US,en;q=0.9",
    },
  });

  try {
    const tasks = skus.map((entry) => () => processSku(context, entry));
    await runWithConcurrency(tasks, CONCURRENCY);
  } finally {
    await context.close();
    await browser.close();
  }

  logInfo("=== Scraping complete. Results saved to product_data.csv ===");
}

// Only run main() when this file is executed directly (not when imported by tests)
if (require.main === module) {
  main().catch((err) => {
    logError(`Fatal error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
