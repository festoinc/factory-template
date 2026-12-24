import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createUiServer } from './app.mjs';
import {
  StatusPoller,
  resolvePollIntervalMs,
  resolveRequestTimeoutMs,
} from './poller.mjs';
import { createSnapshotRuntime } from './runtime.mjs';
import { loadSnapshot } from './snapshot.mjs';

function log(message) {
  console.log(`[factory-ui] ${new Date().toISOString()} ${message}`);
}

function snapshotIntervalMs(env = process.env) {
  const parsed = Number(env.UI_SNAPSHOT_CHECK_MS || 5000);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 5000;
}

async function main() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const distDir = path.resolve(here, '..', 'dist');
  const dataDir = path.resolve(process.env.UI_DATA_DIR || '/ui-data');
  const host = process.env.HOST || '0.0.0.0';
  const port = Number(process.env.PORT || 3000);
  const gatewayUrl = (process.env.GATEWAY_URL || 'http://factory-nginx').replace(/\/+$/, '');
  const token = process.env.MEMBER_API_TOKEN || '';
  const uiUser = process.env.UI_USER || '';
  const uiPass = process.env.UI_PASS || '';
  const intervalMs = resolvePollIntervalMs(process.env);
  const requestTimeoutMs = resolveRequestTimeoutMs(process.env);
  const snapshotCheckMs = snapshotIntervalMs(process.env);

  if (!uiUser || !uiPass) {
    console.error('[factory-ui] ERROR UI_USER and UI_PASS are required');
    process.exit(1);
  }

  let initialSnapshot;
  try {
    initialSnapshot = loadSnapshot(dataDir);
  } catch (error) {
    console.error(`[factory-ui] ERROR failed to load UI snapshot: ${error.message}`);
    process.exit(1);
  }

  if (!token) {
    log('MEMBER_API_TOKEN is not set; member status requests will be unauthenticated');
  }

  const runtime = createSnapshotRuntime({
    dataDir,
    snapshot: initialSnapshot,
    makePoller: (nextSnapshot) =>
      new StatusPoller({
        members: nextSnapshot.members,
        gatewayUrl,
        token,
        intervalMs,
        requestTimeoutMs,
      }),
    log,
  });

  const app = createUiServer({
    snapshot: runtime.snapshot,
    poller: runtime.poller,
    runtime,
    distDir,
    host,
    port,
    uiUser,
    uiPass,
    gatewayUrl,
    memberApiToken: token,
    reviewKey: process.env.LESSON_REVIEW_KEY,
    trainingUiKey: process.env.TRAINING_UI_KEY || '',
    generationFile: path.join(dataDir, 'generation.json'),
    requestTimeoutMs,
  });

  let listening;
  try {
    listening = await app.listen();
  } catch (error) {
    console.error(`[factory-ui] ERROR failed to listen on ${host}:${port}: ${error.message}`);
    process.exit(1);
  }

  log(
    `listening on http://${host}:${listening.port} (data=${dataDir}, gateway=${gatewayUrl}, pollIntervalMs=${intervalMs})`,
  );
  runtime.poller.start();
  const snapshotTimer = setInterval(() => {
    void runtime.reload();
  }, snapshotCheckMs);
  snapshotTimer.unref?.();

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`received ${signal}, shutting down`);
    clearInterval(snapshotTimer);
    try {
      runtime.poller.stop();
    } catch {
      // Best effort.
    }
    try {
      await app.close();
    } catch {
      // Best-effort shutdown.
    }
    process.exit(0);
  };
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
}

main().catch((error) => {
  console.error(`[factory-ui] ERROR fatal startup failure: ${error.message}`);
  process.exit(1);
});
