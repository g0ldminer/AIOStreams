import type { BaseItemDto, SourceInfo } from '@/lib/jellyfin/types';
import type { Download } from './types';

export interface ReleaseCheckProgress {
  done: number;
  total: number;
}

export type ReleaseCheckResult =
  | { ok: true; picks: Map<string, SourceInfo> }
  | { ok: false; reason: 'no-release-key' }
  | { ok: false; reason: 'missing'; missing: BaseItemDto[] }
  | { ok: false; reason: 'failed'; item: BaseItemDto; message: string };

export type ReleaseCheckFailure = Extract<ReleaseCheckResult, { ok: false }>;

export interface CheckReleaseOptions {
  episodes: BaseItemDto[];
  group: string | null | undefined;
  loadSources: (item: BaseItemDto) => Promise<SourceInfo[]>;
  isUsable: (source: SourceInfo) => boolean;
  onProgress?: (progress: ReleaseCheckProgress) => void;
  concurrency?: number;
  maxAttempts?: number;
  retryDelayMs?: (error: unknown) => number | undefined;
  wait?: (ms: number) => Promise<void>;
}

const defaultWait = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Checks every episode for a source with the chosen binge group before a
 * batch is queued. Episodes are checked a few at a time; a 429/rate-limit
 * response is retried separately from a genuinely missing release.
 */
export async function checkReleaseForEpisodes({
  episodes,
  group,
  loadSources,
  isUsable,
  onProgress,
  concurrency = 2,
  maxAttempts = 3,
  retryDelayMs,
  wait = defaultWait,
}: CheckReleaseOptions): Promise<ReleaseCheckResult> {
  if (!group) return { ok: false, reason: 'no-release-key' };

  const total = episodes.length;
  if (total === 0) return { ok: true, picks: new Map() };

  const picks = new Map<string, SourceInfo>();
  const missing = new Map<number, BaseItemDto>();
  let failure: { item: BaseItemDto; message: string } | undefined;
  let next = 0;
  let done = 0;

  const worker = async () => {
    while (!failure) {
      const index = next++;
      if (index >= total) return;
      const item = episodes[index];
      try {
        let match: SourceInfo | undefined;
        for (let attempt = 1; ; attempt++) {
          try {
            const sources = await loadSources(item);
            match = sources.find(
              (source) =>
                isUsable(source) && source.aiostreams?.bingeGroup === group
            );
            break;
          } catch (error) {
            const delay = retryDelayMs?.(error);
            if (delay === undefined || attempt >= maxAttempts) throw error;
            await wait(delay);
          }
        }
        if (match) picks.set(item.Id!, match);
        else missing.set(index, item);
      } catch (error) {
        failure ??= {
          item,
          message: error instanceof Error ? error.message : String(error),
        };
      } finally {
        done++;
        onProgress?.({ done, total });
      }
    }
  };

  const workers = Math.max(1, Math.min(concurrency, total));
  await Promise.all(Array.from({ length: workers }, worker));

  if (failure) {
    return { ok: false, reason: 'failed', ...failure };
  }
  if (missing.size > 0) {
    return {
      ok: false,
      reason: 'missing',
      missing: [...missing.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, item]) => item),
    };
  }
  return { ok: true, picks };
}

/**
 * Picks the source for a background download. Single episodes and a batch
 * leader choosing its first version keep the existing first-source fallback;
 * batch followers must match the chosen group exactly or be left for the user.
 */
export function selectBackgroundSource(
  download: Pick<Download, 'batch' | 'leader' | 'group'>,
  sources: SourceInfo[]
): SourceInfo | undefined {
  if (!download.batch) return sources[0];
  if (download.leader) return sources[0];
  const group = download.group;
  if (!group) return undefined;
  return sources.find((source) => source.aiostreams?.bingeGroup === group);
}
