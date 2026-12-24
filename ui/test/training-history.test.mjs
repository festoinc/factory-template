import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import { buildSync } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const uiRoot = path.resolve(here, '..');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-ui-training-history-'));
const outfile = path.join(tempDir, 'training-history.cjs');

buildSync({
  stdin: {
    contents: `
      export { refreshHistoryPages } from './src/lib/trainingHistory.ts';
    `,
    resolveDir: uiRoot,
    loader: 'ts',
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  outfile,
  logLevel: 'silent',
});

const { refreshHistoryPages } = createRequire(import.meta.url)(outfile);
after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

function review(id) {
  return { id };
}

function pagedFetcher(fullHistory, pageSize, calls = []) {
  return async (cursor) => {
    const offset = cursor === null ? 0 : Number(cursor);
    calls.push(cursor);
    const items = fullHistory.slice(offset, offset + pageSize);
    const nextOffset = offset + items.length;
    return {
      items,
      total: fullHistory.length,
      next_cursor: nextOffset < fullHistory.length ? String(nextOffset) : null,
    };
  };
}

test('refresh bridges a burst of new reviews with a previously fully loaded page and null cursor', async () => {
  const old1 = review('old-1');
  const old2 = review('old-2');
  const burst = Array.from({ length: 21 }, (_, index) => review(`new-${index + 1}`));
  const fullHistory = [...burst, old1, old2];
  const calls = [];
  const result = await refreshHistoryPages({
    previousItems: [old1, old2],
    previousNextCursor: null,
    fetchPage: pagedFetcher(fullHistory, 20, calls),
  });
  assert.deepEqual(
    result.items.map((entry) => entry.id),
    fullHistory.map((entry) => entry.id),
  );
  assert.equal(result.total, 23);
  assert.equal(result.nextCursor, null);
  assert.equal(new Set(result.items.map((entry) => entry.id)).size, result.total);
  assert.deepEqual(calls, [null, '20']);
});

test('refresh bridges disjoint pages without skipping older loaded rows or advancing past them', async () => {
  const old1 = review('old-1');
  const old2 = review('old-2');
  const older3 = review('older-3');
  const older4 = review('older-4');
  const older5 = review('older-5');
  const burst = Array.from({ length: 20 }, (_, index) => review(`new-${index + 1}`));
  const fullHistory = [...burst, old1, old2, older3, older4, older5];
  const calls = [];
  const result = await refreshHistoryPages({
    previousItems: [old1, old2],
    // Cursor after old-2: older3..older5 were not loaded previously.
    previousNextCursor: '22',
    fetchPage: pagedFetcher(fullHistory, 20, calls),
  });
  const ids = result.items.map((entry) => entry.id);
  assert.equal(ids.length, 25);
  assert.equal(ids[0], 'new-1');
  assert.equal(ids[19], 'new-20');
  assert.equal(ids[20], 'old-1');
  assert.equal(ids[21], 'old-2');
  assert.equal(ids[22], 'older-3');
  assert.equal(ids[23], 'older-4');
  assert.equal(ids[24], 'older-5');
  assert.equal(new Set(ids).size, 25);
  assert.equal(result.total, 25);
  // The refreshed page reached past the previous oldest row, so continue after older-5.
  assert.equal(result.nextCursor, null);
  assert.deepEqual(calls, [null, '20']);
});

test('refresh stops at overlap when the fetched page ends before the previous oldest row', async () => {
  const old1 = review('old-1');
  const old2 = review('old-2');
  const older3 = review('older-3');
  const older4 = review('older-4');
  const fullHistory = [review('new-1'), review('new-2'), old1, old2, older3, older4];
  const result = await refreshHistoryPages({
    previousItems: [old1, old2],
    previousNextCursor: '4',
    fetchPage: pagedFetcher(fullHistory, 2),
  });
  assert.deepEqual(result.items.map((entry) => entry.id), ['new-1', 'new-2', 'old-1', 'old-2']);
  assert.equal(result.nextCursor, '4');
  assert.equal(result.total, 6);
});

test('refresh keeps a later fetched cursor when a page overlaps the oldest row and extends older', async () => {
  const old1 = review('old-1');
  const old2 = review('old-2');
  const older3 = review('older-3');
  const older4 = review('older-4');
  const fullHistory = [review('new-1'), review('new-2'), review('new-3'), old1, old2, older3, older4];
  const calls = [];
  const result = await refreshHistoryPages({
    previousItems: [old1, old2],
    previousNextCursor: '5',
    fetchPage: pagedFetcher(fullHistory, 3, calls),
  });
  assert.deepEqual(
    result.items.map((entry) => entry.id),
    ['new-1', 'new-2', 'new-3', 'old-1', 'old-2', 'older-3'],
  );
  assert.equal(result.nextCursor, '6');
  assert.equal(result.total, 7);
  assert.deepEqual(calls, [null, '3']);
});

test('refresh from empty history keeps the first-page continuation when more reviews arrived', async () => {
  const burst = Array.from({ length: 21 }, (_, index) => review(`new-${index + 1}`));
  const result = await refreshHistoryPages({
    previousItems: [],
    previousNextCursor: null,
    fetchPage: pagedFetcher(burst, 20),
  });
  assert.equal(result.items.length, 20);
  assert.equal(result.total, 21);
  assert.equal(result.nextCursor, '20');
  assert.ok(new Set(result.items.map((entry) => entry.id)).size < result.total);
});

test('refresh stops on repeated cursors instead of looping forever', async () => {
  const old1 = review('old-1');
  let calls = 0;
  await assert.rejects(
    refreshHistoryPages({
      previousItems: [old1],
      previousNextCursor: 'after-old',
      fetchPage: async (cursor) => {
        calls += 1;
        if (cursor === null) {
          return { items: [review('new-1')], next_cursor: 'loop', total: 5 };
        }
        return { items: [review('new-2')], next_cursor: 'loop', total: 5 };
      },
    }),
    /repeated a cursor/,
  );
  assert.equal(calls, 2);
});
