import fs from 'node:fs';
import path from 'node:path';

import { loadSnapshot } from './snapshot.mjs';

export function snapshotManifestSignature(dataDir) {
  try {
    return fs.readFileSync(path.join(dataDir, 'manifest.json'), 'utf8');
  } catch {
    return null;
  }
}

export function createSnapshotRuntime({
  dataDir,
  snapshot,
  makePoller,
  log = () => {},
}) {
  let currentSnapshot = snapshot;
  let currentPoller = makePoller(snapshot);
  let lastSignature = snapshotManifestSignature(dataDir);
  let lastRevision = snapshot.snapshot?.revision || snapshot.snapshot?.hash || null;
  let reloadInFlight = null;

  const runtime = {
    get snapshot() {
      return currentSnapshot;
    },
    get poller() {
      return currentPoller;
    },
    async reload() {
      if (reloadInFlight) return reloadInFlight;
      reloadInFlight = (async () => {
        const signature = snapshotManifestSignature(dataDir);
        if (signature !== null && signature === lastSignature && runtime.snapshot) return;
        try {
          const next = loadSnapshot(dataDir);
          const nextRevision = next.snapshot?.revision || next.snapshot?.hash || null;
          if (runtime.snapshot && nextRevision === lastRevision && signature === lastSignature) {
            lastSignature = signature;
            return;
          }
          const nextPoller = makePoller(next);
          const previousPoller = currentPoller;
          currentSnapshot = next;
          currentPoller = nextPoller;
          lastSignature = signature;
          lastRevision = nextRevision;
          nextPoller.start();
          try {
            previousPoller.stop();
          } catch {
            // Best effort stop of the previous poller and its in-flight requests.
          }
          log(
            `snapshot generation ${next.snapshot?.generation || 'legacy'} loaded (${next.members.length} member(s))`,
          );
        } catch (error) {
          log(`snapshot refresh failed; keeping previous generation: ${error.message}`);
        }
      })();
      try {
        await reloadInFlight;
      } finally {
        reloadInFlight = null;
      }
    },
  };
  return runtime;
}
