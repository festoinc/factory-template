import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createUiServer } from '../server/app.mjs';
import { createSnapshotRuntime } from '../server/runtime.mjs';
import { loadSnapshot } from '../server/snapshot.mjs';
import { writeVersionedUiSnapshot } from '../../tools/install/ui.mjs';

const UI_USER = 'test-user';
const UI_PASS = 'test-pass';

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSnapshot(provider, routes) {
  const files = new Map();
  const members = routes.map((route) => ({
    route,
    docker_name: `factory-${route}`,
    base_path: `/v1/${route}`,
    model: 'model',
    image: 'default',
    docker_access: 'disabled',
    resources: null,
    docker_resources: null,
    playwright: false,
    git_access: false,
    git_repo: null,
    instruction_file: `roles/${route}.md`,
  }));
  const config = {
    schemaVersion: 1,
    provider,
    flow: { name: 'flow', description: 'desc', stages: [] },
    members,
  };
  files.set('config.json', JSON.stringify(config, null, 2));
  files.set('PROJECT.md', '# Project\n');
  files.set('flow.yaml', 'name: flow\nstages: []\n');
  for (const route of routes) {
    files.set(`agents/${route}.md`, `# ${route}\n\nPlease read how to work with tasks here: /var/how_to_work_with_tasks.md\n\nProject details are available in /var/project.md\n`);
  }
  const hash = crypto.createHash('sha256');
  for (const key of [...files.keys()].sort()) {
    hash.update(key);
    hash.update('\0');
    hash.update(files.get(key));
    hash.update('\0');
  }
  return { files, snapshotHash: hash.digest('hex'), members };
}

class FakePoller {
  constructor(members) {
    this.members = members;
    this.started = false;
    this.stopped = false;
  }
  start() { this.started = true; }
  stop() { this.stopped = true; }
  getStatusSnapshot() {
    return {
      lastUpdated: null,
      poll: { state: 'idle' },
      members: this.members.map((member) => ({
        route: member.route,
        health: 'healthy',
        admission_state: 'ready',
      })),
    };
  }
}

test('versioned UI snapshots validate manifests and swap snapshot plus poller atomically', async (t) => {
  const repoRoot = tempDir(t, 'factory-ui-versioned-repo-');
  const dataDir = path.join(repoRoot, 'ui-data');
  const distDir = tempDir(t, 'factory-ui-versioned-dist-');
  fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(distDir, 'index.html'), '<html><body>UI</body></html>');
  fs.writeFileSync(path.join(distDir, 'assets', 'app.js'), 'console.log(1);');

  const snap1 = makeSnapshot('provider-a', ['alpha', 'beta']);
  const written1 = writeVersionedUiSnapshot(repoRoot, snap1, { generation: 'gen-1-test' });
  const loaded1 = loadSnapshot(dataDir);
  assert.equal(loaded1.snapshot.generation, written1.generation);
  assert.equal(loaded1.snapshot.hash, snap1.snapshotHash);
  assert.deepEqual(loaded1.members.map((member) => member.route), ['alpha', 'beta']);

  const pollers = [];
  const logs = [];
  const runtime = createSnapshotRuntime({
    dataDir,
    snapshot: loaded1,
    makePoller: (next) => {
      const poller = new FakePoller(next.members);
      pollers.push(poller);
      return poller;
    },
    log: (line) => logs.push(line),
  });
  assert.equal(pollers.length, 1);
  pollers[0].start();
  assert.equal(pollers[0].started, true);

  const app = createUiServer({
    snapshot: runtime.snapshot,
    poller: runtime.poller,
    runtime,
    distDir,
    host: '127.0.0.1',
    port: 0,
    uiUser: UI_USER,
    uiPass: UI_PASS,
    fetchImpl: async () => new Response(JSON.stringify({ error: 'not found' }), { status: 404 }),
    logger: { warn() {}, error() {} },
  });
  const listening = await app.listen();
  t.after(async () => { await app.close(); });
  const base = listening.url;
  const auth = `Basic ${Buffer.from(`${UI_USER}:${UI_PASS}`).toString('base64')}`;
  const get = async (pathname, authorized = true) => {
    const response = await fetch(`${base}${pathname}`, {
      headers: authorized ? { Authorization: auth } : {},
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* text */ }
    return { status: response.status, json, text };
  };

  const config1 = await get('/api/ui/config');
  assert.equal(config1.status, 200);
  assert.equal(config1.json.snapshot.generation, 'gen-1-test');
  assert.deepEqual(config1.json.members.map((member) => member.route), ['alpha', 'beta']);
  assert.equal((await get('/api/ui/config', false)).status, 401);

  // Publish a new generation removing beta; runtime swaps snapshot and poller together.
  const snap2 = makeSnapshot('provider-b', ['alpha']);
  const written2 = writeVersionedUiSnapshot(repoRoot, snap2, { generation: 'gen-2-test' });
  await runtime.reload();
  assert.equal(runtime.snapshot.snapshot.generation, written2.generation);
  assert.equal(pollers.length, 2);
  assert.equal(pollers[1].started, true);
  assert.equal(pollers[0].stopped, true);
  const config2 = await get('/api/ui/config');
  assert.equal(config2.status, 200);
  assert.equal(config2.json.snapshot.generation, 'gen-2-test');
  assert.deepEqual(config2.json.members.map((member) => member.route), ['alpha']);
  const status2 = await get('/api/ui/status');
  assert.deepEqual(status2.json.members.map((member) => member.route), ['alpha']);
  assert.equal((await get('/api/ui/members/beta/agents')).status, 404, 'retired member must disappear from routes');

  // Invalid manifest or missing generation files keep the previous pair and log a warning.
  fs.writeFileSync(path.join(dataDir, 'manifest.json'), '{"schemaVersion":2,"generation":"broken","directory":"generations/broken","files":["config.json"],"snapshotHash":"not-a-hash","revision":"bad"}\n');
  await runtime.reload();
  assert.equal(runtime.snapshot.snapshot.generation, 'gen-2-test');
  assert.equal(runtime.poller, pollers[1]);
  assert.ok(logs.some((line) => /keeping previous generation/.test(line)));

  // Corrupting a listed file in an otherwise valid generation is rejected by loadSnapshot.
  fs.writeFileSync(path.join(dataDir, 'manifest.json'), `${JSON.stringify(written2.manifest, null, 2)}\n`);
  fs.writeFileSync(path.join(dataDir, 'generations', 'gen-2-test', 'config.json'), '{"tampered":true}');
  assert.throws(() => loadSnapshot(dataDir), /does not match its expected revision/);
});
