/* eslint-disable lingui/no-unlocalized-strings -- test fixtures */
import { describe, expect, it, vi } from 'vitest';
import type { BaseItemDto, SourceInfo } from '@/lib/jellyfin/types';
import {
  checkReleaseForEpisodes,
  selectBackgroundSource,
  type CheckReleaseOptions,
  type ReleaseCheckProgress,
} from './consistency';

function episode(id: string, episodeNumber: number): BaseItemDto {
  return {
    Id: id,
    Type: 'Episode',
    Name: `Episode ${episodeNumber}`,
    ParentIndexNumber: 1,
    IndexNumber: episodeNumber,
  };
}

function source(name: string, bingeGroup?: string): SourceInfo {
  return {
    Id: name,
    Name: name,
    aiostreams: {
      name,
      description: '',
      addon: 'test',
      visualTags: [],
      audioTags: [],
      audioChannels: [],
      languages: [],
      type: 'usenet',
      ...(bingeGroup ? { bingeGroup } : {}),
    },
  };
}

function check(
  overrides: Partial<CheckReleaseOptions> &
    Pick<CheckReleaseOptions, 'episodes' | 'group' | 'loadSources'>
) {
  return checkReleaseForEpisodes({
    isUsable: () => true,
    wait: async () => {},
    ...overrides,
  });
}

describe('whole-show release check', () => {
  it('queues normally when every episode has the chosen release', async () => {
    const episodes = [episode('e1', 1), episode('e2', 2)];
    const progress: ReleaseCheckProgress[] = [];
    const result = await check({
      episodes,
      group: 'group-a',
      concurrency: 1,
      onProgress: (value) => progress.push(value),
      loadSources: async (item) => [
        source(`${item.Id}-other`, 'group-b'),
        source(`${item.Id}-match`, 'group-a'),
      ],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect([...result.picks.keys()]).toEqual(['e1', 'e2']);
    expect(result.picks.get('e1')?.Id).toBe('e1-match');
    expect(result.picks.get('e2')?.Id).toBe('e2-match');
    expect(progress).toEqual([
      { done: 1, total: 2 },
      { done: 2, total: 2 },
    ]);
  });

  it('blocks and lists the episodes missing the chosen release', async () => {
    const episodes = [episode('e1', 1), episode('e2', 2), episode('e3', 3)];
    const result = await check({
      episodes,
      group: 'group-a',
      concurrency: 1,
      loadSources: async (item) =>
        item.Id === 'e2'
          ? [source(`${item.Id}-other`, 'group-b')]
          : [source(`${item.Id}-match`, 'group-a')],
    });

    expect(result).toEqual({
      ok: false,
      reason: 'missing',
      missing: [episodes[1]],
    });
  });

  it('blocks a batch when the chosen source has no release key', async () => {
    const loadSources = vi.fn(async () => []);
    const result = await check({
      episodes: [episode('e1', 1)],
      group: undefined,
      loadSources,
    });

    expect(result).toEqual({ ok: false, reason: 'no-release-key' });
    expect(loadSources).not.toHaveBeenCalled();
  });

  it('ignores unusable sources even when their group matches', async () => {
    const episodes = [episode('e1', 1)];
    const result = await check({
      episodes,
      group: 'group-a',
      isUsable: () => false,
      loadSources: async () => [source('e1-match', 'group-a')],
    });

    expect(result).toEqual({
      ok: false,
      reason: 'missing',
      missing: episodes,
    });
  });

  it('retries rate-limited checks before reporting a missing or failed episode', async () => {
    const episodes = [episode('e1', 1)];
    const rateLimit = Object.assign(new Error('Too Many Requests'), {
      status: 429,
      retryAfterMs: 1234,
    });
    let calls = 0;
    const waits: number[] = [];
    const result = await check({
      episodes,
      group: 'group-a',
      retryDelayMs: (error) =>
        (error as { status?: number }).status === 429
          ? (error as { retryAfterMs?: number }).retryAfterMs
          : undefined,
      wait: async (ms) => {
        waits.push(ms);
      },
      loadSources: async () => {
        calls++;
        if (calls < 3) throw rateLimit;
        return [source('e1-match', 'group-a')];
      },
    });

    expect(result.ok).toBe(true);
    expect(calls).toBe(3);
    expect(waits).toEqual([1234, 1234]);
  });

  it('reports request failures separately from missing releases', async () => {
    const episodes = [episode('e1', 1)];
    let calls = 0;
    const waits: number[] = [];
    const result = await check({
      episodes,
      group: 'group-a',
      retryDelayMs: () => 50,
      wait: async (ms) => {
        waits.push(ms);
      },
      loadSources: async () => {
        calls++;
        throw new Error('server unavailable');
      },
    });

    expect(result).toEqual({
      ok: false,
      reason: 'failed',
      item: episodes[0],
      message: 'server unavailable',
    });
    expect(calls).toBe(3);
    expect(waits).toEqual([50, 50]);
  });
});

describe('background download selection', () => {
  const first = source('first', 'group-first');
  const second = source('second', 'group-second');

  it('keeps the first-version fallback for single episodes', () => {
    expect(
      selectBackgroundSource(
        { batch: undefined, leader: undefined, group: undefined },
        [first, second]
      )
    ).toBe(first);
  });

  it('keeps the first-version choice for an unpicked batch leader', () => {
    expect(
      selectBackgroundSource({ batch: 'batch-1', leader: true, group: null }, [
        first,
        second,
      ])
    ).toBe(first);
  });

  it('picks the exact group for a batch follower', () => {
    expect(
      selectBackgroundSource(
        { batch: 'batch-1', leader: undefined, group: 'group-second' },
        [first, second]
      )
    ).toBe(second);
  });

  it('never substitutes another release when a follower group is absent', () => {
    expect(
      selectBackgroundSource(
        { batch: 'batch-1', leader: undefined, group: 'missing-group' },
        [first, second]
      )
    ).toBeUndefined();
    expect(
      selectBackgroundSource(
        { batch: 'batch-1', leader: undefined, group: null },
        [first, second]
      )
    ).toBeUndefined();
  });
});
