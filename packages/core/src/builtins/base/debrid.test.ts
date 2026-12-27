import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// Use the normal core entry point to initialise the builtins' dependency graph.
import '../../index.js';
import { initialiseConfig } from '../../config/index.js';
import { closeDb, initDb } from '../../db/db.js';
import { BaseDebridAddon, type SearchMetadata } from './debrid.js';
import StreamParser from '../../parser/streams.js';
import type { Stream, ParsedStream } from '../../db/schemas.js';
import type { ParsedId } from '../../utils/id-parser.js';
import type {
  TorrentWithSelectedFile,
  NZBWithSelectedFile,
} from '../../debrid/utils.js';

type SelectedFile = TorrentWithSelectedFile | NZBWithSelectedFile;

// Exercise stream creation and parsing without starting addon searches.
const addon = Object.assign(Object.create(BaseDebridAddon.prototype), {
  name: 'Test',
  userData: {},
}) as {
  _createStream: (
    result: SelectedFile,
    metadataId: string,
    encryptedStoreAuths: {}
  ) => Stream;
};
const queryAddon = Object.assign(Object.create(BaseDebridAddon.prototype), {
  name: 'Test',
  userData: {},
}) as unknown as {
  buildQueries: (
    parsedId: ParsedId,
    metadata: SearchMetadata,
    options?: {
      addYear?: boolean;
      addSeasonEpisode?: boolean;
      useAllTitles?: boolean;
      titleLanguages?: string[];
    }
  ) => string[];
};

function seriesId(season = '6', episode = '5'): ParsedId {
  return {
    type: 'imdbId',
    value: 'tt0000001',
    fullId: `tt0000001:${season}:${episode}`,
    externalType: 'imdb_id',
    mediaType: 'series',
    season,
    episode,
    generator: () => '',
  };
}

let testDir = '';
before(async () => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiostreams-debrid-test-'));
  await initDb(`sqlite://${path.join(testDir, 'test.sqlite')}`);
  await initialiseConfig();
});
after(async () => {
  await closeDb();
  fs.rmSync(testDir, { recursive: true, force: true });
});
const parser = Object.create(StreamParser.prototype) as {
  getSeeders: (stream: Stream, parsed: ParsedStream) => number | undefined;
};

function makeTorrent(): TorrentWithSelectedFile {
  return {
    type: 'torrent',
    title: 'Test.1080p.WEB-DL',
    hash: '0'.repeat(40),
    sources: [],
    size: 1024,
    file: { index: 0, name: 'Test.1080p.WEB-DL.mkv', size: 1024 },
  };
}

function assertSeeders(result: SelectedFile, expected: number | undefined) {
  const stream = addon._createStream(result, 'tt0000001', {});
  assert.equal(parser.getSeeders(stream, {} as ParsedStream), expected);
  if (expected === undefined) {
    assert.doesNotMatch(stream.description ?? '', /👤/u);
  } else {
    assert.ok(stream.description?.includes(`👤 ${expected}`));
  }
}

describe('BaseDebridAddon query generation', () => {
  it('adds a season-relative episode query first when absolute differs', () => {
    const queries = queryAddon.buildQueries(
      seriesId('6', '5'),
      {
        primaryTitle: 'Steel Ball Run',
        titles: ['Steel Ball Run'],
        titlesWithLang: [{ title: 'Steel Ball Run', language: 'en' }],
        absoluteEpisode: 195,
        isAnime: true,
      },
      { titleLanguages: ['default', 'all'] }
    );

    assert.equal(queries[0], 'Steel Ball Run 05');
    assert.ok(queries.includes('Steel Ball Run 195'));
    assert.ok(queries.includes('Steel Ball Run S06E05'));
  });

  it('does not add the relative episode query without all titles', () => {
    const queries = queryAddon.buildQueries(
      seriesId('6', '5'),
      {
        primaryTitle: 'Steel Ball Run',
        titles: ['Steel Ball Run'],
        titlesWithLang: [{ title: 'Steel Ball Run', language: 'en' }],
        absoluteEpisode: 195,
        isAnime: true,
      },
      { titleLanguages: ['default'] }
    );

    assert.ok(!queries.includes('Steel Ball Run 05'));
  });

  it('does not add the relative episode query when absolute equals episode', () => {
    const queries = queryAddon.buildQueries(
      seriesId('6', '5'),
      {
        primaryTitle: 'Show',
        titles: ['Show'],
        titlesWithLang: [{ title: 'Show', language: 'en' }],
        absoluteEpisode: 5,
        isAnime: false,
      },
      { titleLanguages: ['default', 'all'] }
    );

    assert.ok(!queries.includes('Show 05'));
    assert.ok(queries.includes('Show E05'));
  });

  it('deduplicates punctuation/whitespace-equivalent titles', () => {
    const queries = queryAddon.buildQueries(
      seriesId('1', '5'),
      {
        primaryTitle: 'Chainsaw Man',
        titles: ['Chainsaw Man', 'chainsawman'],
        titlesWithLang: [
          { title: 'Chainsaw Man', language: 'en' },
          { title: 'chainsawman', language: 'en' },
        ],
      },
      { titleLanguages: ['default', 'all'] }
    );

    assert.deepEqual(
      queries.filter((q) => q.endsWith('S01')),
      ['Chainsaw Man S01']
    );
    assert.deepEqual(
      queries.filter((q) => q.endsWith('S01E05')),
      ['Chainsaw Man S01E05']
    );
  });

  it('preserves non-Latin episode queries', () => {
    const queries = queryAddon.buildQueries(
      seriesId('6', '5'),
      {
        primaryTitle: '進撃の巨人',
        titles: ['進撃の巨人'],
        titlesWithLang: [{ title: '進撃の巨人', language: 'ja' }],
        absoluteEpisode: 195,
        isAnime: true,
      },
      { titleLanguages: ['default', 'all'] }
    );

    assert.equal(queries[0], '進撃の巨人 05');
  });
});

describe('BaseDebridAddon seeder metadata', () => {
  it('preserves an explicitly reported zero through stream parsing', () => {
    assertSeeders({ ...makeTorrent(), seeders: 0 }, 0);
  });

  it('preserves a positive seeder count through stream parsing', () => {
    assertSeeders({ ...makeTorrent(), seeders: 42 }, 42);
  });

  it('does not invent a zero when the seeder property is absent', () => {
    assertSeeders(makeTorrent(), undefined);
  });

  it('omits an explicitly undefined seeder count', () => {
    assertSeeders({ ...makeTorrent(), seeders: undefined }, undefined);
  });

  it('does not add seeder metadata to a Usenet result without it', () => {
    assertSeeders(
      {
        type: 'usenet',
        title: 'Test.1080p.WEB-DL',
        hash: '0'.repeat(40),
        nzb: 'https://example.com/test.nzb',
        size: 1024,
        file: { index: 0, name: 'Test.1080p.WEB-DL.mkv', size: 1024 },
      },
      undefined
    );
  });
});
