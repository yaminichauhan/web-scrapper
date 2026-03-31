# Amazon & Walmart Product Scraper

A TypeScript web scraper that fetches product details (title, description, price, reviews, and rating) for a list of SKUs from Amazon and Walmart, and saves the results to a CSV file.

- **Amazon** – scraped using **Playwright** (headless Chromium browser)
- **Walmart** – scraped using a lightweight **`fetch`** HTTP request + HTML parsing (no browser needed)

---

## Project Structure

```
/project-root
|-- /src
|   |-- scraper.ts          # Main scraper logic (Amazon & Walmart)
|   |-- utils.ts            # Helpers: CSV writer, logger, retry, sanitiser, extractors
|-- skus.json               # Input: list of SKUs to scrape
|-- package.json
|-- tsconfig.json
|-- product_data.csv        # Output: scraped product data (overwritten on each run)
|-- walmart_product.json    # Cache: last scraped Walmart product (used to skip re-scraping)
|-- errors.log              # Output: error log
|-- README.md
```

---

## Prerequisites

- **Node.js** v18 or later
- **npm** v9 or later

---

## Installation

1. **Clone / download** the repository and navigate into the project root:

   ```bash
   cd "New folder"
   ```

2. **Install Node dependencies** (TypeScript, Playwright, csv-writer, etc.):

   ```bash
   npm install
   ```

3. **Install Playwright browser binaries** (Chromium, used for Amazon only):

   ```bash
   npx playwright install chromium
   ```

---

## Configuration

Edit **`skus.json`** to add or change the SKUs you want to scrape:

```json
{
  "skus": [
    { "Type": "Amazon",  "SKU": "B0CT4BB651"  },
    { "Type": "Walmart", "SKU": "5326288985"  },
    { "Type": "Amazon",  "SKU": "B01LR5S6HK"  }
  ]
}
```

- `Type` must be either `"Amazon"` or `"Walmart"`.
- `SKU` is the product identifier (ASIN for Amazon, item ID for Walmart).

---

## Running the Scraper

### Option A – Build then run (recommended)

```bash
npm run scrape
```

This compiles TypeScript to `dist/` and then executes the compiled JavaScript.

### Option B – Run directly with ts-node (development)

```bash
npm run dev
```

### Manual steps

```bash
# 1. Compile
npm run build

# 2. Execute
npm start
```

---

## How It Works

### Amazon
1. Opens a headless Chromium browser via Playwright
2. Navigates to `https://www.amazon.com/dp/<SKU>`
3. Detects CAPTCHAs and "product not found" pages
4. Extracts title, description, price, reviews, and rating using CSS selectors
5. Writes the result to `product_data.csv`

### Walmart
1. Checks `walmart_product.json` for a valid cached result for the SKU
   - If found and complete → uses cached data directly (no web request)
   - If not found or incomplete → fetches the page
2. Sends a plain HTTP GET request to `https://www.walmart.com/ip/<SKU>` using `fetch()`
3. Parses the HTML to extract structured data in priority order:
   - **Strategy 1**: JSON-LD `<script data-seo-id="schema-org-product">` block
   - **Strategy 2**: Embedded `__NEXT_DATA__` JSON blob
4. Saves the result to `walmart_product.json` (cache for future runs)
5. Writes the result to `product_data.csv`

---

## Output

| File | Description |
|------|-------------|
| `product_data.csv` | Scraped product records — **overwritten fresh on every run** |
| `walmart_product.json` | Cached Walmart product data — reused on subsequent runs to skip re-scraping |
| `errors.log` | Timestamped error messages for any failed fetches |


## Running Tests

Unit tests are located in the `tests/` directory and use **Jest** with **ts-jest**:

```bash
npm test
```

---

## Assumptions

1. **Amazon ASINs** are accessed via `https://www.amazon.com/dp/<ASIN>`.
2. **Walmart item IDs** are accessed via `https://www.walmart.com/ip/<ID>`.
3. The Amazon scraper runs in **headless Chromium** by default. To debug visually, set `headless: false` in `LAUNCH_OPTIONS` inside `src/scraper.ts`.
4. The Walmart scraper uses a plain `fetch()` request with a realistic `User-Agent` header to reduce bot detection.
5. Fields that cannot be found on a page are recorded as `"N/A"` rather than causing a hard failure.
6. `product_data.csv` is **overwritten** (not appended) on each run, so it always reflects the latest scrape results.

---

## Limitations

1. **Anti-bot measures**: Amazon actively detects and blocks automated browsers. The scraper includes basic fingerprint masking and retry logic, but CAPTCHAs or IP bans may still occur.
2. **Walmart HTML structure**: The Walmart scraper relies on JSON-LD and `__NEXT_DATA__` blobs embedded in the page HTML. If Walmart changes how it embeds this data, the parser may need updating.
3. **Rate limiting**: Running too many concurrent requests may trigger rate limiting. The default concurrency is set to **2** to be conservative.
4. **Geographic restrictions**: Product availability and pricing may differ by region. The scraper targets the US storefronts (`amazon.com` / `walmart.com`).
5. **Legal / ToS**: Web scraping may violate the Terms of Service of Amazon and Walmart. Use this tool responsibly and only for permitted purposes.

---

## Key Features

- ✅ **Dual scraping strategy** – Playwright for Amazon, lightweight `fetch` for Walmart
- ✅ **Walmart caching** – `walmart_product.json` caches results to skip re-scraping on subsequent runs
- ✅ **HTML parsing** – Walmart data extracted from JSON-LD and `__NEXT_DATA__` embedded in page HTML
- ✅ **Retry logic** – up to 3 attempts with exponential back-off per SKU
- ✅ **Concurrency control** – processes up to 2 SKUs simultaneously
- ✅ **CAPTCHA detection** – detects Amazon bot-check pages and logs them as errors
- ✅ **Graceful error handling** – failed SKUs are logged; the scraper continues with remaining SKUs
- ✅ **Fresh CSV output** – `product_data.csv` is overwritten on every run with the latest data
- ✅ **Modular code** – scraping logic, utilities, and entry point are cleanly separated
