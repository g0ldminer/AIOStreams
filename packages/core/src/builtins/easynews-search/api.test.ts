import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { initialiseConfig } from '../../config/index.js';
import { closeDb, initDb } from '../../db/db.js';
import {
  EasynewsApi,
  EasynewsApiError,
  type EasynewsSearchItem,
  type EasynewsSearchResult,
} from './api.js';
import { EasynewsSearchAddonConfigSchema } from './addon.js';
import FileParser from '../../parser/file.js';

const downloadInfo = {
  dlFarm: 'auto',
  dlPort: 'auto',
  downURL: 'https://example.test/dl',
};

let testDir = '';
before(async () => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiostreams-easynews-test-'));
  await initDb(`sqlite://${path.join(testDir, 'test.sqlite')}`);
  await initialiseConfig();
});
after(async () => {
  await closeDb();
  fs.rmSync(testDir, { recursive: true, force: true });
});

function makeItem(hash: string): EasynewsSearchItem {
  return {
    hash,
    filename: `${hash}.mkv`,
    ext: 'mkv',
    size: 1024,
    title: `${hash}.mkv`,
  };
}

function makeParsedResult(hashes: string[], numPages = 1) {
  return {
    items: hashes.map(makeItem),
    numPages,
    currentPage: 1,
    downloadInfo,
  };
}

async function withImmediateTimeouts(fn: () => Promise<void>) {
  const original = globalThis.setTimeout;
  const delays: number[] = [];
  globalThis.setTimeout = ((
    callback: (...args: unknown[]) => void,
    ms?: number
  ) => {
    delays.push(ms ?? 0);
    callback();
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  try {
    await fn();
  } finally {
    globalThis.setTimeout = original;
  }
  return delays;
}

describe('Easynews API version', () => {
  it('defaults to 2.0 paging', () => {
    const api = new EasynewsApi('test', 'test') as unknown as {
      apiVersion: string;
    };
    assert.equal(api.apiVersion, '2.0');
  });

  it('defaults addon config to 2.0', () => {
    const config = EasynewsSearchAddonConfigSchema.parse({
      services: [],
      authentication: Buffer.from(
        JSON.stringify({ username: 'test', password: 'test' })
      ).toString('base64'),
    });
    assert.equal(config.apiVersion, '2.0');
  });
});

describe('Easynews rate limit handling', () => {
  it('retries a rate-limited request after the fallback delay', async () => {
    const api = new EasynewsApi('test', 'test', '2.0') as unknown as {
      _searchOnce: (url: string) => Promise<unknown>;
      _performSearch: (
        query: string,
        page: number,
        perPage: number,
        url: string
      ) => Promise<{ items: EasynewsSearchItem[] }>;
    };
    let calls = 0;
    api._searchOnce = async () => {
      calls++;
      if (calls === 1) {
        throw new EasynewsApiError(
          'Search failed: HTTP 429',
          429,
          'Too Many Requests'
        );
      }
      return makeParsedResult(['first']);
    };

    let result: { items: EasynewsSearchItem[] } | undefined;
    const delays = await withImmediateTimeouts(async () => {
      result = await api._performSearch(
        'query',
        1,
        250,
        'https://example.test'
      );
    });

    assert.equal(calls, 2);
    assert.deepEqual(
      result?.items.map((item) => item.hash),
      ['first']
    );
    assert.deepEqual(delays, [5000]);
  });

  it('parses a retry-after delay from the error message', async () => {
    const api = new EasynewsApi('test', 'test', '2.0') as unknown as {
      _searchOnce: (url: string) => Promise<unknown>;
      _performSearch: (
        query: string,
        page: number,
        perPage: number,
        url: string
      ) => Promise<{ items: EasynewsSearchItem[] }>;
    };
    let calls = 0;
    api._searchOnce = async () => {
      calls++;
      if (calls === 1) {
        throw new EasynewsApiError(
          'Search request failed: Too Many Requests (retry after 2s)'
        );
      }
      return makeParsedResult(['second']);
    };

    const delays = await withImmediateTimeouts(async () => {
      await api._performSearch('query', 1, 250, 'https://example.test');
    });

    assert.equal(calls, 2);
    assert.deepEqual(delays, [3000]);
  });

  it('fails fast on a long cooldown', async () => {
    const api = new EasynewsApi('test', 'test', '2.0') as unknown as {
      _searchOnce: (url: string) => Promise<unknown>;
      _performSearch: (
        query: string,
        page: number,
        perPage: number,
        url: string
      ) => Promise<unknown>;
    };
    let calls = 0;
    api._searchOnce = async () => {
      calls++;
      throw new EasynewsApiError(
        'Search request failed: Too Many Requests (retry after 20s)'
      );
    };

    await assert.rejects(
      () =>
        withImmediateTimeouts(async () => {
          await api._performSearch('query', 1, 250, 'https://example.test');
        }),
      /retry after 20s/
    );

    assert.equal(calls, 1);
  });

  it('fails fast on a formatted long cooldown', async () => {
    const api = new EasynewsApi('test', 'test', '2.0') as unknown as {
      _searchOnce: (url: string) => Promise<unknown>;
      _performSearch: (
        query: string,
        page: number,
        perPage: number,
        url: string
      ) => Promise<unknown>;
    };
    let calls = 0;
    api._searchOnce = async () => {
      calls++;
      throw new EasynewsApiError(
        'Search request failed: Too Many Requests (retry after 2m)'
      );
    };

    await assert.rejects(
      () =>
        withImmediateTimeouts(async () => {
          await api._performSearch('query', 1, 250, 'https://example.test');
        }),
      /retry after 2m/
    );

    assert.equal(calls, 1);
  });

  it('caps rate-limit attempts', async () => {
    const api = new EasynewsApi('test', 'test', '2.0') as unknown as {
      _searchOnce: (url: string) => Promise<unknown>;
      _performSearch: (
        query: string,
        page: number,
        perPage: number,
        url: string
      ) => Promise<unknown>;
    };
    let calls = 0;
    api._searchOnce = async () => {
      calls++;
      throw new EasynewsApiError(
        'Search failed: HTTP 429',
        429,
        'Too Many Requests'
      );
    };

    const delays = await withImmediateTimeouts(async () => {
      await assert.rejects(
        () => api._performSearch('query', 1, 250, 'https://example.test'),
        /HTTP 429/
      );
    });

    assert.equal(calls, 3);
    assert.deepEqual(delays, [5000, 5000]);
  });
});

describe('Easynews search caching', () => {
  it('does not cache incomplete paginated results', async () => {
    const api = new EasynewsApi('test', 'test', '2.0') as unknown as {
      performSearch: (options: { page?: number }) => Promise<unknown>;
      search: (options: {
        query: string;
        paginate?: boolean;
      }) => Promise<EasynewsSearchResult>;
    };
    let failPageTwo = true;
    let firstPageCalls = 0;
    api.performSearch = async (options) => {
      if ((options.page ?? 1) === 1) {
        firstPageCalls++;
        return makeParsedResult(['first'], 2);
      }
      if (failPageTwo) throw new Error('page 2 failed');
      return {
        ...makeParsedResult(['second'], 2),
        currentPage: 2,
      };
    };

    const query = `pagination-failure-${Date.now()}-${Math.random()}`;
    await assert.rejects(
      () => api.search({ query, paginate: true }),
      /page 2 failed/
    );

    failPageTwo = false;
    const result = await api.search({ query, paginate: true });
    assert.deepEqual(
      result.results.map((item) => item.hash),
      ['first', 'second']
    );
    assert.equal(firstPageCalls, 2);
  });

  it('caches empty query results', async () => {
    const api = new EasynewsApi('test', 'test', '2.0') as unknown as {
      performSearchWithPagination: () => Promise<EasynewsSearchResult>;
      search: (options: { query: string }) => Promise<EasynewsSearchResult>;
    };
    let fetches = 0;
    api.performSearchWithPagination = async () => {
      fetches++;
      return { results: [], downloadInfo };
    };

    const query = `empty-result-${Date.now()}-${Math.random()}`;
    const first = await api.search({ query });
    const second = await api.search({ query });

    assert.equal(fetches, 1);
    assert.deepEqual(first.results, []);
    assert.deepEqual(second.results, []);
  });
});

describe('Easynews filename separators', () => {
  for (const fixture of [
    {
      input: 'Show Name S03 - 09',
      title: 'Show.Name.S03.-.09.mkv',
      seasons: [3],
      episodes: [9],
    },
    {
      input: 'Show Name S03-09',
      title: 'Show.Name.S03-09.mkv',
      seasons: [3, 4, 5, 6, 7, 8, 9],
      episodes: [],
    },
    {
      input: 'Show Name S03E09',
      title: 'Show.Name.S03E09.mkv',
      seasons: [3],
      episodes: [9],
    },
  ]) {
    it(fixture.input, () => {
      // Exercise the production result parser without an authenticated search.
      const api = new EasynewsApi('test', 'test') as unknown as {
        parseItem(raw: unknown): EasynewsSearchItem | null;
      };
      const item = api.parseItem({
        hash: 'test-hash',
        fn: fixture.input,
        ext: '.mkv',
        runtime: 1440,
      });
      assert.ok(item);
      assert.equal(item.title, fixture.title);
      const parsed = FileParser.parse(item.title);
      assert.deepEqual(parsed.seasons, fixture.seasons);
      assert.deepEqual(parsed.episodes ?? [], fixture.episodes);
    });
  }
});
