import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { configureReview, computeMemberSpecHash, computeUiSpecHash } from './config.mjs';

test('review credentials survive reinstalls, stay outside member mounts and rotate with the key', (t) => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-review-'));
  t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
  const members = ['dev', 'qa'].map(route => ({ route, env: {} }));
  const inputs = { repoRoot, members, secrets: [] };
  const key = configureReview(inputs);
  const file = path.join(repoRoot, 'members', '.lesson-review-key');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(configureReview(inputs), key);
  for (const { route, env } of members) {
    const credential = crypto.createHmac('sha256', key).update(route).digest('hex');
    assert.deepEqual(env, {
      LESSON_REVIEW_HASH: crypto.createHash('sha256').update(credential).digest('hex'),
    });
  }
  assert.notEqual(members[0].env.LESSON_REVIEW_HASH, members[1].env.LESSON_REVIEW_HASH);
  const before = computeMemberSpecHash(members[0], 'image');
  fs.unlinkSync(file);
  const rotated = configureReview(inputs);
  assert.notEqual(computeMemberSpecHash(members[0], 'image'), before);
  assert.notEqual(computeUiSpecHash({ reviewKey: key }), computeUiSpecHash({ reviewKey: rotated }));
});
