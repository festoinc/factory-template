import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  buildReleaseManifest,
  isManagedReleasePath,
  serializeReleaseManifest,
  sha256Buffer,
} from './source.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const KNOWN_RELEASE_REFS = ['72b5876', 'c271d72'];

function git(args, options = {}) {
  return execFileSync('git', ['-C', REPO_ROOT, ...args], {
    encoding: options.encoding ?? 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

function currentCommit() {
  try {
    const commit = git(['rev-parse', 'HEAD']).trim();
    return /^[a-f0-9]{7,64}$/i.test(commit) ? commit : null;
  } catch {
    return null;
  }
}

function isDirty() {
  try {
    return git(['status', '--porcelain', '--untracked-files=no']).trim().length > 0;
  } catch {
    return false;
  }
}

function knownRelease(ref) {
  let commit;
  try {
    commit = git(['rev-parse', '--short=7', ref]).trim();
  } catch {
    return null;
  }
  let paths;
  try {
    paths = git(['ls-tree', '-r', '--name-only', ref]).split('\n').filter(Boolean);
  } catch {
    return null;
  }
  const files = {};
  for (const filePath of paths.sort()) {
    if (!isManagedReleasePath(filePath)) continue;
    let content;
    try {
      content = execFileSync('git', ['-C', REPO_ROOT, 'show', `${ref}:${filePath}`], {
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 64 * 1024 * 1024,
      });
    } catch {
      continue;
    }
    files[filePath] = sha256Buffer(content);
  }
  const label = ref === '72b5876' ? 'pre-team.sh' : 'c271d72';
  return { id: commit, label, files };
}

const knownReleases = [];
for (const ref of KNOWN_RELEASE_REFS) {
  const entry = knownRelease(ref);
  if (entry) knownReleases.push(entry);
}

const manifest = buildReleaseManifest(REPO_ROOT, {
  releaseId: process.env.FACTORY_RELEASE_ID || null,
  commit: currentCommit(),
  sourceModified: isDirty(),
  knownReleases,
});
const output = path.join(REPO_ROOT, 'release-manifest.json');
fs.writeFileSync(output, serializeReleaseManifest(manifest));
process.stdout.write(`Wrote ${output} (${manifest.files.length} files, ${manifest.releaseId})\n`);
