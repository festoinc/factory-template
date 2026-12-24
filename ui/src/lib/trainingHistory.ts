import type { TrainingHistoryPage, TrainingReviewSummary } from './types';

export interface RefreshHistoryOptions {
  fetchPage: (cursor: string | null) => Promise<TrainingHistoryPage>;
  previousItems: TrainingReviewSummary[] | null;
  previousNextCursor: string | null;
  maxPages?: number;
}

export interface RefreshHistoryResult {
  items: TrainingReviewSummary[];
  total: number;
  nextCursor: string | null;
}

export async function refreshHistoryPages({
  fetchPage,
  previousItems,
  previousNextCursor,
  maxPages = 1000,
}: RefreshHistoryOptions): Promise<RefreshHistoryResult> {
  const previous = previousItems || [];
  const existingIds = new Set(previous.map((entry) => entry.id));
  const existingOldestId = previous.length > 0 ? previous[previous.length - 1].id : null;
  const fetchedItems: TrainingReviewSummary[] = [];
  const fetchedIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  let pageCount = 0;
  let total = 0;
  let nextCursor: string | null = previousNextCursor;
  let finished = false;

  while (!finished) {
    if (cursor !== null) {
      if (seenCursors.has(cursor)) {
        throw new Error('History pagination repeated a cursor; refresh stopped.');
      }
      seenCursors.add(cursor);
      if (++pageCount > maxPages) {
        throw new Error('History pagination limit reached; refresh stopped.');
      }
    }
    const page = await fetchPage(cursor);
    total = page.total;
    for (const item of page.items) {
      if (!fetchedIds.has(item.id)) {
        fetchedIds.add(item.id);
        fetchedItems.push(item);
      }
    }
    const overlapsExisting = page.items.some((item) => existingIds.has(item.id));
    if (existingIds.size === 0) {
      nextCursor = page.next_cursor;
      finished = true;
    } else if (overlapsExisting) {
      if (existingOldestId && page.items.some((item) => item.id === existingOldestId)) {
        nextCursor = page.next_cursor;
      } else {
        nextCursor = previousNextCursor;
      }
      finished = true;
    } else if (page.next_cursor === null) {
      nextCursor = null;
      finished = true;
    } else {
      const next = page.next_cursor;
      if (next === cursor || seenCursors.has(next)) {
        throw new Error('History pagination repeated a cursor; refresh stopped.');
      }
      cursor = next;
    }
  }

  return {
    items: [
      ...fetchedItems,
      ...previous.filter((entry) => !fetchedIds.has(entry.id)),
    ],
    total,
    nextCursor,
  };
}
