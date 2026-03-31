// ─── Mock all dependencies before importing scraper ──────────────────────────
jest.mock("playwright");
jest.mock("../src/utils");

import * as utils from "../src/utils";
import { scrapeAmazon, scrapeWalmart } from "../src/scraper";

const mockUtils = utils as jest.Mocked<typeof utils>;

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makePage(overrides: Record<string, jest.Mock> = {}) {
  return {
    goto: jest.fn().mockResolvedValue(null),
    evaluate: jest.fn().mockResolvedValue(""),
    waitForSelector: jest.fn().mockResolvedValue(null),
    $eval: jest.fn().mockResolvedValue(null),
    addInitScript: jest.fn().mockResolvedValue(null),
    close: jest.fn().mockResolvedValue(null),
    ...overrides,
  } as any;
}

const walmartHtml = `
  <script type="application/ld+json" data-seo-id="schema-org-product">
    {"name":"Beats Solo4","description":"Great headphones","aggregateRating":{"ratingValue":4.4,"reviewCount":26795},"hasVariant":[{"offers":[{"price":129.95}]}]}
  </script>`;

// ─── scrapeAmazon ─────────────────────────────────────────────────────────────

describe("scrapeAmazon", () => {
  beforeEach(() => {
    mockUtils.logInfo.mockImplementation(() => {});
    mockUtils.logError.mockImplementation(() => {});
    mockUtils.sanitise.mockImplementation((v) => (v ? v.trim() || "N/A" : "N/A"));
  });

  it("returns product data for a normal page", async () => {
    const page = makePage({
      evaluate: jest.fn().mockResolvedValue("Some product page"),
      $eval: jest.fn().mockImplementation((sel: string) => {
        if (sel === "#productTitle") return Promise.resolve("Echo Dot");
        if (sel === "#feature-bullets") return Promise.resolve("Great speaker");
        if (sel === ".a-price .a-offscreen") return Promise.resolve("$49.99");
        // Amazon returns review count wrapped in parentheses e.g. "(3,194)"
        if (sel.includes("#acrCustomerReviewText")) return Promise.resolve("(3,194)");
        if (sel.includes("#acrPopover")) return Promise.resolve("4.7 out of 5 stars");
        return Promise.reject(new Error("not found"));
      }),
    });

    const result = await scrapeAmazon(page, "B001");
    expect(result.sku).toBe("B001");
    expect(result.source).toBe("Amazon");
    expect(result.title).toBe("Echo Dot");
    // Parentheses and commas should be stripped → plain number
    expect(result.numberOfReviews).toBe("3194");
  });

  it("strips parentheses and commas from review count", async () => {
    const page = makePage({
      evaluate: jest.fn().mockResolvedValue("Normal page"),
      $eval: jest.fn().mockImplementation((sel: string) => {
        if (sel === "#acrCustomerReviewText") return Promise.resolve("(124,949)");
        return Promise.reject(new Error("not found"));
      }),
    });
    const result = await scrapeAmazon(page, "B001");
    expect(result.numberOfReviews).toBe("124949");
  });

  it("throws when CAPTCHA is detected", async () => {
    const page = makePage({
      evaluate: jest.fn().mockResolvedValue("Enter the characters you see below"),
    });
    await expect(scrapeAmazon(page, "B001")).rejects.toThrow("CAPTCHA detected");
  });

  it("throws when product is not found", async () => {
    const page = makePage({
      evaluate: jest.fn().mockResolvedValue("Looking for something?"),
    });
    await expect(scrapeAmazon(page, "B001")).rejects.toThrow("Product not found");
  });

  it("returns N/A for missing fields", async () => {
    const page = makePage({
      evaluate: jest.fn().mockResolvedValue("Normal page content"),
      $eval: jest.fn().mockRejectedValue(new Error("not found")),
    });
    const result = await scrapeAmazon(page, "B001");
    expect(result.title).toBe("N/A");
    expect(result.price).toBe("N/A");
    expect(result.numberOfReviews).toBe("N/A");
    expect(result.rating).toBe("N/A");
  });

  it("falls back to productDescription when feature-bullets is missing", async () => {
    const page = makePage({
      evaluate: jest.fn().mockResolvedValue("Normal page"),
      $eval: jest.fn().mockImplementation((sel: string) => {
        if (sel === "#productTitle") return Promise.resolve("My Product");
        if (sel === "#feature-bullets") return Promise.reject(new Error("missing"));
        if (sel === "#productDescription") return Promise.resolve("Fallback description");
        return Promise.reject(new Error("not found"));
      }),
    });
    const result = await scrapeAmazon(page, "B001");
    expect(result.description).toBe("Fallback description");
  });
});

// ─── scrapeWalmart ────────────────────────────────────────────────────────────

describe("scrapeWalmart", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    mockUtils.logInfo.mockImplementation(() => {});
    mockUtils.logError.mockImplementation(() => {});
    mockUtils.extractProductData.mockReturnValue({
      title: "Beats Solo4",
      description: "Great headphones",
      price: 129.95,
      numberOfReviews: 26795,
      rating: 4.4,
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("returns product data when fetch succeeds", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      text: jest.fn().mockResolvedValue(walmartHtml),
    }) as any;

    const result = await scrapeWalmart("5326288985");
    expect(result.sku).toBe("5326288985");
    expect(result.source).toBe("Walmart");
    expect(result.title).toBe("Beats Solo4");
    expect(result.price).toBe("129.95");
    expect(result.numberOfReviews).toBe("26795");
    expect(result.rating).toBe("4.4");
  });

  it("throws when HTTP response is not ok", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 403,
    }) as any;

    await expect(scrapeWalmart("5326288985")).rejects.toThrow("HTTP error");
  });

  it("returns N/A for null fields from extractProductData", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      text: jest.fn().mockResolvedValue("<html></html>"),
    }) as any;

    mockUtils.extractProductData.mockReturnValue({
      title: null,
      description: null,
      price: null,
      numberOfReviews: null,
      rating: null,
    });

    const result = await scrapeWalmart("5326288985");
    expect(result.title).toBe("N/A");
    expect(result.price).toBe("N/A");
    expect(result.numberOfReviews).toBe("N/A");
    expect(result.rating).toBe("N/A");
  });

  it("calls extractProductData with the fetched HTML", async () => {
    const html = "<html>some html</html>";
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      text: jest.fn().mockResolvedValue(html),
    }) as any;

    await scrapeWalmart("5326288985");
    expect(mockUtils.extractProductData).toHaveBeenCalledWith(html);
  });
});
