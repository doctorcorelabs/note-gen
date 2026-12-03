// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Unit tests for the fuzzy degradation adapter (Fase 2, G-F2-4;
// D.3): RustFuzzySearch and invokeFuzzySearch return the
// degradation signal instead of a silent empty list, retry 503/429
// exactly once, and never retry the 501 MVP state. Runs under the
// vitest unit project; platform.invoke is mocked, no HTTP happens.

import { beforeEach, describe, expect, it, vi } from "vitest";

const mockInvoke = vi.hoisted(() => vi.fn());

vi.mock("@/lib/platform", () => ({
  platform: { invoke: { invoke: mockInvoke } },
}));

import {
  fuzzyRetryDelayMs,
  parseRetryAfterSeconds,
} from "./fuzzy-degradation";
import { invokeFuzzySearch, RustFuzzySearch } from "./fuzzy-search";

function backendError(status: 503 | 429, code: string): Error {
  return Object.assign(new Error("backend failed"), {
    code: "backend_error",
    reason: `Backend request failed with HTTP ${status} (server code ${code}).`,
    retryAfterSeconds: 0,
  });
}

function notImplementedError(): Error {
  return Object.assign(new Error("not implemented"), {
    code: "not_implemented",
    reason:
      "Backend is not ready yet (HTTP 501: POST /api/search/fuzzy is not implemented yet.)",
  });
}

const ITEMS = [
  { id: "a", title: "Alpha", article: "first article" },
  { id: "b", title: "Beta", article: "second article" },
];

const RAW_RESULTS = [
  {
    item: { id: "a", title: "Alpha", article: "first article" },
    refindex: 0,
    score: 0.9,
    matches: [{ key: "title", indices: [[0, 2]], value: "Alpha" }],
  },
];

describe("RustFuzzySearch", () => {
  beforeEach(() => {
    mockInvoke.mockReset();
  });

  it("returns mapped results with fuzzyDegraded false on success", async () => {
    mockInvoke.mockResolvedValue(RAW_RESULTS);
    const search = new RustFuzzySearch(ITEMS, { keys: ["title"] });
    const outcome = await search.search("alp");
    expect(outcome).toEqual({
      results: [
        {
          item: { id: "a", title: "Alpha", article: "first article" },
          refIndex: 0,
          score: 0.9,
          matches: [{ key: "title", indices: [[0, 2]], value: "Alpha" }],
        },
      ],
      fuzzyDegraded: false,
    });
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    expect(mockInvoke.mock.calls[0]?.[0]).toBe("fuzzy_search");
  });

  it("maps search_type to searchType on raw items", async () => {
    mockInvoke.mockResolvedValue([
      {
        item: { id: "a", title: "Alpha", search_type: "record" },
        refindex: 0,
        score: 0.5,
        matches: [],
      },
    ]);
    const search = new RustFuzzySearch(ITEMS, { keys: ["title"] });
    const outcome = await search.search("alp");
    expect(outcome.results[0]?.item.searchType).toBe("record");
    expect("search_type" in (outcome.results[0]?.item ?? {})).toBe(false);
  });

  it("returns an empty non-degraded outcome for an empty query without invoking", async () => {
    const search = new RustFuzzySearch(ITEMS, { keys: ["title"] });
    const outcome = await search.search("");
    expect(outcome).toEqual({ results: [], fuzzyDegraded: false });
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it("maps 501 to unavailable without retrying and without degrading", async () => {
    mockInvoke.mockRejectedValue(notImplementedError());
    const search = new RustFuzzySearch(ITEMS, { keys: ["title"] });
    const outcome = await search.search("alp");
    expect(outcome).toEqual({
      results: [],
      fuzzyDegraded: false,
      reason: "unavailable",
    });
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  it("retries a 503 once and returns success when the retry succeeds", async () => {
    mockInvoke
      .mockRejectedValueOnce(backendError(503, "service_unavailable"))
      .mockResolvedValueOnce(RAW_RESULTS);
    const search = new RustFuzzySearch(ITEMS, { keys: ["title"] });
    const outcome = await search.search("alp");
    expect(outcome.fuzzyDegraded).toBe(false);
    expect(outcome.results).toHaveLength(1);
    expect(mockInvoke).toHaveBeenCalledTimes(2);
  });

  it("retries a 503 once, then degrades with service_unavailable", async () => {
    mockInvoke.mockRejectedValue(backendError(503, "service_unavailable"));
    const search = new RustFuzzySearch(ITEMS, { keys: ["title"] });
    const outcome = await search.search("alp");
    expect(outcome).toEqual({
      results: [],
      fuzzyDegraded: true,
      reason: "service_unavailable",
    });
    expect(mockInvoke).toHaveBeenCalledTimes(2);
  });

  it("retries a 429 once, then degrades with rate_limited", async () => {
    mockInvoke.mockRejectedValue(backendError(429, "rate_limited"));
    const search = new RustFuzzySearch(ITEMS, { keys: ["title"] });
    const outcome = await search.search("alp");
    expect(outcome.reason).toBe("rate_limited");
    expect(outcome.fuzzyDegraded).toBe(true);
    expect(mockInvoke).toHaveBeenCalledTimes(2);
  });

  it("degrades with timeout at once, without retrying", async () => {
    mockInvoke.mockRejectedValue(
      Object.assign(new Error("timed out"), { name: "TimeoutError" }),
    );
    const search = new RustFuzzySearch(ITEMS, { keys: ["title"] });
    const outcome = await search.search("alp");
    expect(outcome).toEqual({
      results: [],
      fuzzyDegraded: true,
      reason: "timeout",
    });
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  it("degrades with unknown at once for an unclassified error", async () => {
    mockInvoke.mockRejectedValue(new Error("boom"));
    const search = new RustFuzzySearch(ITEMS, { keys: ["title"] });
    const outcome = await search.search("alp");
    expect(outcome).toEqual({
      results: [],
      fuzzyDegraded: true,
      reason: "unknown",
    });
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  it("searchParallel uses the parallel command and the same signal", async () => {
    mockInvoke.mockResolvedValue(RAW_RESULTS);
    const search = new RustFuzzySearch(ITEMS, { keys: ["title"] });
    const outcome = await search.searchParallel("alp");
    expect(outcome.fuzzyDegraded).toBe(false);
    expect(outcome.results).toHaveLength(1);
    expect(mockInvoke.mock.calls[0]?.[0]).toBe("fuzzy_search_parallel");
  });
});

describe("invokeFuzzySearch", () => {
  beforeEach(() => {
    mockInvoke.mockReset();
  });

  it("is the shared path RAG uses: same retry and signal", async () => {
    mockInvoke.mockRejectedValue(backendError(503, "service_unavailable"));
    const outcome = await invokeFuzzySearch("fuzzy_search", {
      items: ITEMS,
      query: "alp",
      keys: ["title"],
      threshold: 0.3,
      includeScore: true,
      includeMatches: true,
    });
    expect(outcome.fuzzyDegraded).toBe(true);
    expect(outcome.reason).toBe("service_unavailable");
    expect(mockInvoke).toHaveBeenCalledTimes(2);
  });
});

describe("fuzzy retry helpers", () => {
  it("parses Retry-After seconds and caps them", () => {
    expect(parseRetryAfterSeconds("120")).toBe(120);
    expect(parseRetryAfterSeconds(2)).toBe(2);
    expect(parseRetryAfterSeconds(500)).toBe(300);
    expect(parseRetryAfterSeconds("abc")).toBe(null);
    expect(parseRetryAfterSeconds(-1)).toBe(null);
    expect(parseRetryAfterSeconds(undefined)).toBe(null);
  });

  it("derives the retry delay from the error, with default and cap", () => {
    expect(fuzzyRetryDelayMs({ details: { retryAfterSeconds: 2 } })).toBe(2000);
    expect(fuzzyRetryDelayMs({ retryAfterSeconds: 0 })).toBe(0);
    expect(fuzzyRetryDelayMs({ details: { retryAfterSeconds: 99 } })).toBe(5000);
    expect(fuzzyRetryDelayMs(new Error("boom"))).toBe(1000);
  });
});
