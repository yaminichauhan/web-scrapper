import * as fs from "fs";

// ─── Mock fs so no real files are read/written during tests ──────────────────
jest.mock("fs");
const mockFs = fs as jest.Mocked<typeof fs>;

import {
  sanitise,
  sleep,
  loadSkus,
  initCsv,
  logError,
  logInfo,
  withRetry,
  extractProductData,
  getWalmartProductData,
  saveWalmartProductData,
  ProductData,
} from "../src/utils";

// ─── sanitise ─────────────────────────────────────────────────────────────────

describe("sanitise", () => {
  it("returns N/A for null", () => {
    expect(sanitise(null)).toBe("N/A");
  });

  it("returns N/A for undefined", () => {
    expect(sanitise(undefined)).toBe("N/A");
  });

  it("returns N/A for empty string", () => {
    expect(sanitise("")).toBe("N/A");
  });

  it("returns N/A for whitespace-only string", () => {
    expect(sanitise("   ")).toBe("N/A");
  });

  it("trims leading and trailing whitespace", () => {
    expect(sanitise("  hello  ")).toBe("hello");
  });

  it("collapses multiple spaces into one", () => {
    expect(sanitise("hello   world")).toBe("hello world");
  });

  it("collapses newlines and tabs into a single space", () => {
    expect(sanitise("hello\n\tworld")).toBe("hello world");
  });

  it("returns the value unchanged when already clean", () => {
    expect(sanitise("hello world")).toBe("hello world");
  });
});

// ─── sleep ────────────────────────────────────────────────────────────────────

describe("sleep", () => {
  it("resolves after approximately the given delay", async () => {
    const start = Date.now();
    await sleep(50);
    expect(Date.now() - start).toBeGreaterThanOrEqual(40);
  });

  it("returns a Promise", () => {
    expect(sleep(0)).toBeInstanceOf(Promise);
  });
});

// ─── logError / logInfo ───────────────────────────────────────────────────────

describe("logError", () => {
  beforeEach(() => {
    mockFs.appendFileSync.mockClear();
    jest.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  it("appends a timestamped ERROR line to errors.log", () => {
    logError("something went wrong");
    expect(mockFs.appendFileSync).toHaveBeenCalledTimes(1);
    const [, content] = mockFs.appendFileSync.mock.calls[0];
    expect(String(content)).toMatch(/ERROR: something went wrong/);
  });

  it("writes to stderr", () => {
    const spy = jest.spyOn(process.stderr, "write").mockImplementation(() => true);
    logError("oops");
    expect(spy).toHaveBeenCalled();
  });
});

describe("logInfo", () => {
  it("logs a timestamped INFO message to stdout", () => {
    const spy = jest.spyOn(console, "log").mockImplementation(() => {});
    logInfo("all good");
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("INFO: all good"));
    spy.mockRestore();
  });
});

// ─── loadSkus ─────────────────────────────────────────────────────────────────

describe("loadSkus", () => {
  it("throws when skus.json does not exist", () => {
    mockFs.existsSync.mockReturnValue(false);
    expect(() => loadSkus()).toThrow("skus.json not found");
  });

  it("throws when the skus array is missing", () => {
    mockFs.existsSync.mockReturnValue(true);
    mockFs.readFileSync.mockReturnValue(JSON.stringify({ other: [] }) as any);
    expect(() => loadSkus()).toThrow('"skus" array');
  });

  it("returns the parsed SKU entries", () => {
    const skus = [
      { Type: "Amazon", SKU: "B0CT4BB651" },
      { Type: "Walmart", SKU: "5326288985" },
    ];
    mockFs.existsSync.mockReturnValue(true);
    mockFs.readFileSync.mockReturnValue(JSON.stringify({ skus }) as any);
    expect(loadSkus()).toEqual(skus);
  });
});

// ─── initCsv ──────────────────────────────────────────────────────────────────

describe("initCsv", () => {
  it("always overwrites the CSV file with a header row", () => {
    mockFs.writeFileSync.mockImplementation(() => {});
    jest.spyOn(console, "log").mockImplementation(() => {});
    initCsv();
    expect(mockFs.writeFileSync).toHaveBeenCalledTimes(1);
    const [, content] = mockFs.writeFileSync.mock.calls[0];
    expect(String(content)).toContain("SKU,Source,Title,Description,Price,Number of Reviews,Rating");
  });
});

// ─── withRetry ────────────────────────────────────────────────────────────────

describe("withRetry", () => {
  beforeEach(() => {
    mockFs.appendFileSync.mockClear();
    jest.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  it("returns the result immediately on first success", async () => {
    const fn = jest.fn().mockResolvedValue("ok");
    const result = await withRetry(fn, 3, 0);
    expect(result).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retries on failure and succeeds on second attempt", async () => {
    const fn = jest
      .fn()
      .mockRejectedValueOnce(new Error("fail"))
      .mockResolvedValue("ok");
    const result = await withRetry(fn, 3, 0);
    expect(result).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("throws after all attempts are exhausted", async () => {
    const fn = jest.fn().mockRejectedValue(new Error("always fails"));
    await expect(withRetry(fn, 3, 0)).rejects.toThrow("always fails");
    expect(fn).toHaveBeenCalledTimes(3);
  });
});

// ─── extractProductData ───────────────────────────────────────────────────────

describe("extractProductData", () => {
  const makeJsonLdHtml = (data: object) => `
    <html><body>
    <script type="application/ld+json" data-seo-id="schema-org-product">
      ${JSON.stringify(data)}
    </script>
    </body></html>
  `;

  const makeNextDataHtml = (data: object) => `
    <html><body>
    <script id="__NEXT_DATA__" type="application/json">
      ${JSON.stringify(data)}
    </script>
    </body></html>
  `;

  it("returns all nulls for empty HTML", () => {
    const result = extractProductData("<html></html>");
    expect(result).toEqual({
      price: null,
      title: null,
      description: null,
      numberOfReviews: null,
      rating: null,
    });
  });

  it("extracts data from JSON-LD block", () => {
    const ldData = {
      name: "Test Product",
      description: "A great product",
      aggregateRating: { ratingValue: 4.5, reviewCount: 1000 },
      hasVariant: [{ offers: [{ price: 29.99 }] }],
    };
    const result = extractProductData(makeJsonLdHtml(ldData));
    expect(result.title).toBe("Test Product");
    expect(result.description).toBe("A great product");
    expect(result.rating).toBe(4.5);
    expect(result.numberOfReviews).toBe(1000);
    expect(result.price).toBe(29.99);
  });

  it("returns null price when hasVariant is empty", () => {
    const ldData = {
      name: "Test Product",
      description: "Desc",
      aggregateRating: { ratingValue: 4.0, reviewCount: 500 },
      hasVariant: [],
    };
    const result = extractProductData(makeJsonLdHtml(ldData));
    expect(result.price).toBeNull();
  });

  it("falls back to __NEXT_DATA__ when JSON-LD is absent", () => {
    const nextData = {
      props: {
        pageProps: {
          initialData: {
            data: {
              product: {
                name: "Fallback Product",
                shortDescription: "Fallback desc",
                numberOfReviews: 200,
                averageRating: 3.8,
                priceInfo: {
                  currentPrice: { price: 19.99 },
                },
              },
            },
          },
        },
      },
    };
    const result = extractProductData(makeNextDataHtml(nextData));
    expect(result.title).toBe("Fallback Product");
    expect(result.description).toBe("Fallback desc");
    expect(result.numberOfReviews).toBe(200);
    expect(result.rating).toBe(3.8);
    expect(result.price).toBe(19.99);
  });

  it("returns nulls when JSON-LD is malformed", () => {
    const html = `<script type="application/ld+json" data-seo-id="schema-org-product">NOT JSON</script>`;
    const result = extractProductData(html);
    expect(result.title).toBeNull();
  });
});

// ─── getWalmartProductData ────────────────────────────────────────────────────

describe("getWalmartProductData", () => {
  const validJson = {
    product: {
      sku: "12345",
      title: "Test Headphones",
      description: "Great headphones",
    },
    pricing: { price: "49.99" },
    ratings: { review_count: "500", average_rating: "4.5" },
  };

  beforeEach(() => {
    mockFs.appendFileSync.mockClear();
    jest.spyOn(process.stderr, "write").mockImplementation(() => true);
    jest.spyOn(console, "log").mockImplementation(() => {});
  });

  it("returns null when walmart_product.json does not exist", () => {
    mockFs.existsSync.mockReturnValue(false);
    expect(getWalmartProductData("12345")).toBeNull();
  });

  it("returns null when the cached SKU does not match", () => {
    mockFs.existsSync.mockReturnValue(true);
    mockFs.readFileSync.mockReturnValue(JSON.stringify(validJson) as any);
    expect(getWalmartProductData("99999")).toBeNull();
  });

  it("returns null when a critical field is missing (price)", () => {
    const incomplete = {
      ...validJson,
      pricing: { price: null },
    };
    mockFs.existsSync.mockReturnValue(true);
    mockFs.readFileSync.mockReturnValue(JSON.stringify(incomplete) as any);
    expect(getWalmartProductData("12345")).toBeNull();
  });

  it("returns a ProductData object for a valid matching cache", () => {
    mockFs.existsSync.mockReturnValue(true);
    mockFs.readFileSync.mockReturnValue(JSON.stringify(validJson) as any);
    const result = getWalmartProductData("12345");
    expect(result).not.toBeNull();
    expect(result?.sku).toBe("12345");
    expect(result?.title).toBe("Test Headphones");
    expect(result?.price).toBe("$49.99");
    expect(result?.numberOfReviews).toBe("500");
    expect(result?.rating).toBe("4.5");
    expect(result?.source).toBe("Walmart");
  });

  it("returns null when json is malformed", () => {
    mockFs.existsSync.mockReturnValue(true);
    mockFs.readFileSync.mockReturnValue("NOT JSON" as any);
    expect(getWalmartProductData("12345")).toBeNull();
  });
});

// ─── saveWalmartProductData ───────────────────────────────────────────────────

describe("saveWalmartProductData", () => {
  beforeEach(() => {
    mockFs.writeFileSync.mockClear();
    jest.spyOn(console, "log").mockImplementation(() => {});
  });

  const sampleData: ProductData = {
    sku: "12345",
    source: "Walmart",
    title: "Test Product",
    description: "A description",
    price: "49.99",
    numberOfReviews: "300",
    rating: "4.2",
  };

  it("writes a JSON file to disk", () => {
    saveWalmartProductData(sampleData);
    expect(mockFs.writeFileSync).toHaveBeenCalledTimes(1);
  });

  it("stores the correct structure in walmart_product.json", () => {
    saveWalmartProductData(sampleData);
    const [, content] = mockFs.writeFileSync.mock.calls[0];
    const json = JSON.parse(String(content));
    expect(json.product.sku).toBe("12345");
    expect(json.product.title).toBe("Test Product");
    expect(json.pricing.price).toBe("49.99");
    expect(json.ratings.review_count).toBe("300");
    expect(json.ratings.average_rating).toBe("4.2");
  });

  it("strips a leading $ from the price before saving", () => {
    saveWalmartProductData({ ...sampleData, price: "$49.99" });
    const [, content] = mockFs.writeFileSync.mock.calls[0];
    const json = JSON.parse(String(content));
    expect(json.pricing.price).toBe("49.99");
  });

  it("stores null for N/A fields", () => {
    saveWalmartProductData({
      ...sampleData,
      title: "N/A",
      description: "N/A",
      price: "N/A",
      numberOfReviews: "N/A",
      rating: "N/A",
    });
    const [, content] = mockFs.writeFileSync.mock.calls[0];
    const json = JSON.parse(String(content));
    expect(json.product.title).toBeNull();
    expect(json.product.description).toBeNull();
    expect(json.pricing.price).toBeNull();
    expect(json.ratings.review_count).toBeNull();
    expect(json.ratings.average_rating).toBeNull();
  });
});
