import { platform } from '@/lib/platform';
import {
  fuzzyReasonForStatus,
  fuzzyRetryDelayMs,
  sleep,
  type FuzzyDegradationReason,
} from '@/lib/fuzzy-degradation';

// 匹配 Rust 类型的接口定义
export interface SearchItem {
  id?: string;
  desc?: string;
  title?: string;
  article?: string;
  url?: string;
  path?: string;
  searchType?: string;
  type?: string;
  tagId?: number;
  tagName?: string;
  content?: string;
  createdAt?: number;
  score?: number;
  // Matches an item may already carry (an array, like the result
  // level matches); the scorer fills matches per result, never
  // from this field.
  matches?: MatchInfo[];
}

// 匹配信息接口
export interface MatchInfo {
  key: string;
  indices: [number, number][];
  value: string;
}

// 模糊搜索结果接口
export interface FuzzySearchResult {
  item: SearchItem;
  refIndex: number;
  matches: MatchInfo[];
  score: number;
}

// 模糊搜索选项接口
export interface FuzzySearchOptions {
  keys: string[];
  threshold?: number;
  includeScore?: boolean;
  includeMatches?: boolean;
}

/**
 * Degradation signal for a fuzzy call (Fase 2, G-F2-4; D.3). The
 * old shape returned a bare array and let the catch return [] on
 * any failure, so a dead scorer looked exactly like "no match".
 * Callers now receive the signal and keep their keyword results:
 * - success: { results, fuzzyDegraded: false }.
 * - 501 / not implemented: { results: [], fuzzyDegraded: false,
 *   reason: 'unavailable' }. That is the declared MVP state, not
 *   a degradation, and it is never retried.
 * - runtime failure (503, 429 after one retry, timeout, network):
 *   { results: [], fuzzyDegraded: true, reason }.
 */
export type FuzzySearchOutcomeReason = FuzzyDegradationReason | 'unavailable';

export interface FuzzySearchOutcome {
  results: FuzzySearchResult[];
  fuzzyDegraded: boolean;
  reason?: FuzzySearchOutcomeReason;
}

type RawFuzzyResult = {
  item: SearchItem;
  refindex: number;
  score: number;
  matches: MatchInfo[];
};

function mapRawResults(rawResults: RawFuzzyResult[]): FuzzySearchResult[] {
  return rawResults.map((result) => {
    const item = result.item;
    if ('search_type' in item && typeof item.search_type === 'string') {
      item.searchType = item.search_type;
      delete item.search_type;
    }

    return {
      item: result.item,
      refIndex: result.refindex,
      score: result.score,
      matches: result.matches,
    };
  });
}

interface ClassifiedInvokeFailure {
  retryable: boolean;
  reason: FuzzySearchOutcomeReason;
}

/**
 * Classify an invoke failure without depending on the error class:
 * the web adapter throws PlatformCapabilityError (code + reason),
 * the Tauri transport throws its own shapes, and a future handler
 * may throw an ApiError-like object with a numeric status. The
 * HTTP status is read from a numeric status field first, then
 * from the backend rejection detail ("Backend request failed with
 * HTTP 503."). Only 503/429 are retryable, exactly once (D.3).
 */
function classifyInvokeFailure(error: unknown): ClassifiedInvokeFailure {
  const record =
    typeof error === 'object' && error !== null
      ? (error as Record<string, unknown>)
      : {};
  const code = typeof record['code'] === 'string' ? record['code'] : undefined;
  const reasonText =
    typeof record['reason'] === 'string' ? record['reason'] : undefined;
  const message = error instanceof Error ? error.message : '';
  const name = error instanceof Error ? error.name : '';

  let status: number | undefined;
  if (typeof record['status'] === 'number') {
    status = record['status'];
  } else {
    const haystack = `${reasonText ?? ''} ${message}`;
    const match = /HTTP\s+(501|503|429)\b/.exec(haystack);
    if (match) {
      status = Number(match[1]);
    }
  }

  if (code === 'not_implemented' || status === 501) {
    return { retryable: false, reason: 'unavailable' };
  }
  const byStatus = fuzzyReasonForStatus(status);
  if (byStatus !== null) {
    return { retryable: true, reason: byStatus };
  }
  if (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    /timeout/i.test(message) ||
    /timeout/i.test(reasonText ?? '')
  ) {
    return { retryable: false, reason: 'timeout' };
  }
  return { retryable: false, reason: 'unknown' };
}

function degradedOutcome(reason: FuzzySearchOutcomeReason): FuzzySearchOutcome {
  return {
    results: [],
    fuzzyDegraded: reason !== 'unavailable',
    reason,
  };
}

/**
 * One fuzzy invoke with the D.3 contract: a single retry for
 * 503/429, honoring Retry-After when the error carries it (the
 * invoke channel does not surface the header today, so the
 * default wait applies there; the ApiClient path surfaces it),
 * then the degradation signal instead of a thrown error or a
 * silent empty list. Used by RustFuzzySearch and by RAG, so both
 * callers share one retry and one signal.
 */
export async function invokeFuzzySearch(
  command: 'fuzzy_search' | 'fuzzy_search_parallel',
  args: {
    items: SearchItem[];
    query: string;
    keys: string[];
    threshold: number;
    includeScore: boolean;
    includeMatches: boolean;
  },
): Promise<FuzzySearchOutcome> {
  const attempt = async (): Promise<FuzzySearchOutcome> => {
    const rawResults = await platform.invoke.invoke<RawFuzzyResult[]>(command, args);
    return { results: mapRawResults(rawResults), fuzzyDegraded: false };
  };

  try {
    return await attempt();
  } catch (error) {
    const failure = classifyInvokeFailure(error);
    if (!failure.retryable) {
      console.error('[fuzzy-search] fuzzy search degraded:', failure.reason, error);
      return degradedOutcome(failure.reason);
    }
    await sleep(fuzzyRetryDelayMs(error));
    try {
      return await attempt();
    } catch (retryError) {
      const retryFailure = classifyInvokeFailure(retryError);
      console.error(
        '[fuzzy-search] fuzzy search degraded after retry:',
        retryFailure.reason,
        retryError,
      );
      return degradedOutcome(retryFailure.reason);
    }
  }
}

// Rust 模糊搜索包装类
export class RustFuzzySearch {
  private items: SearchItem[];
  private options: FuzzySearchOptions;

  // 构造函数
  constructor(items: any[], options: Partial<FuzzySearchOptions> = {}) {
    this.items = items;
    this.options = {
      keys: options.keys || [], // 确保有默认的键值
      threshold: 0.3,
      includeScore: true,
      includeMatches: true,
      ...options
    };
  }

  // 执行模糊搜索
  async search(query: string): Promise<FuzzySearchOutcome> {
    if (!query) return { results: [], fuzzyDegraded: false };

    return invokeFuzzySearch('fuzzy_search', {
      items: this.items,
      query,
      keys: this.options.keys,
      threshold: this.options.threshold || 0.3,
      includeScore: this.options.includeScore ?? true,
      includeMatches: this.options.includeMatches ?? true,
    });
  }

  // 执行并行模糊搜索（适用于大数据集）
  async searchParallel(query: string): Promise<FuzzySearchOutcome> {
    if (!query) return { results: [], fuzzyDegraded: false };

    return invokeFuzzySearch('fuzzy_search_parallel', {
      items: this.items,
      query,
      keys: this.options.keys,
      threshold: this.options.threshold || 0.3,
      includeScore: this.options.includeScore ?? true,
      includeMatches: this.options.includeMatches ?? true,
    });
  }
}
