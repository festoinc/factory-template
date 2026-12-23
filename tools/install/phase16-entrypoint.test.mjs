import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ENTRYPOINT = path.join(REPO_ROOT, 'docker', 'team-member', 'docker-entrypoint.sh');

function setupEntrypointHarness(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-entrypoint-key-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = fs.readFileSync(ENTRYPOINT, 'utf8').replace(
    'exec node /app/dist/server.js',
    'exit 0',
  );
  const entrypoint = path.join(root, 'entrypoint.sh');
  fs.writeFileSync(entrypoint, script, { mode: 0o755 });
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const gitLog = path.join(root, 'git.log');
  fs.writeFileSync(path.join(bin, 'git'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> '${gitLog}'
exit 0
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'ssh-keyscan'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  const dataDir = path.join(root, 'data');
  const workspace = path.join(root, 'workspace');
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const run = (env = {}) => spawnSync('bash', [entrypoint], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: home,
      DATA_DIR: dataDir,
      WORKSPACE: workspace,
      PLAYWRIGHT: '0',
      GIT_ACCESS: '1',
      ...env,
    },
  });
  return { root, run, dataDir, gitLog, workspace };
}

test('entrypoint never reuses stale factory SSH keys and preserves/archives previous keys', (t) => {
  const { run, dataDir, gitLog, workspace } = setupEntrypointHarness(t);
  const sshDir = path.join(dataDir, 'ssh');
  const keyPath = path.join(sshDir, 'id_key');
  const markerPath = path.join(sshDir, '.factory-key.sha256');
  const archiveDir = path.join(sshDir, 'factory-key-archive');
  const key1 = '-----BEGIN OPENSSH PRIVATE KEY-----\nKEY_ONE\n-----END OPENSSH PRIVATE KEY-----';
  const key2 = '-----BEGIN OPENSSH PRIVATE KEY-----\nKEY_TWO\n-----END OPENSSH PRIVATE KEY-----';
  const key3 = '-----BEGIN OPENSSH PRIVATE KEY-----\nKEY_THREE\n-----END OPENSSH PRIVATE KEY-----';

  let result = run({ GIT_SSH_KEY: key1 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(keyPath, 'utf8').trim(), key1.trim());
  assert.equal(fs.existsSync(markerPath), true);
  let gitLines = fs.readFileSync(gitLog, 'utf8');
  assert.match(gitLines, /-i .*\/data\/ssh\/id_key/);

  // Next run without a configured key must archive the stale factory key and not use it.
  fs.writeFileSync(gitLog, '');
  result = run({});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(keyPath), false, 'stale factory key must not remain active');
  assert.equal(fs.existsSync(markerPath), false);
  const archived1 = fs.readdirSync(archiveDir);
  assert.equal(archived1.length, 1);
  assert.equal(fs.readFileSync(path.join(archiveDir, archived1[0]), 'utf8').trim(), key1.trim());
  gitLines = fs.readFileSync(gitLog, 'utf8');
  assert.doesNotMatch(gitLines, /-i .*id_key/);

  // New credentials replace/activate a new key and update the marker.
  fs.writeFileSync(gitLog, '');
  result = run({ GIT_SSH_KEY: key2 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(keyPath, 'utf8').trim(), key2.trim());
  gitLines = fs.readFileSync(gitLog, 'utf8');
  assert.match(gitLines, /-i .*\/data\/ssh\/id_key/);

  // A user-modified key is preserved (not archived) but not silently reused without configuration.
  fs.writeFileSync(keyPath, 'USER_MANAGED_KEY_CONTENT\n', { mode: 0o600 });
  const archiveCountBefore = fs.readdirSync(archiveDir).length;
  fs.writeFileSync(gitLog, '');
  result = run({});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(keyPath, 'utf8'), 'USER_MANAGED_KEY_CONTENT\n');
  assert.equal(fs.readdirSync(archiveDir).length, archiveCountBefore);
  gitLines = fs.readFileSync(gitLog, 'utf8');
  assert.doesNotMatch(gitLines, /-i .*id_key/);

  // Changing credentials again archives the previous file before installing the new key.
  fs.writeFileSync(gitLog, '');
  result = run({ GIT_SSH_KEY: key3 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(keyPath, 'utf8').trim(), key3.trim());
  assert.ok(fs.readdirSync(archiveDir).some((name) => fs.readFileSync(path.join(archiveDir, name), 'utf8') === 'USER_MANAGED_KEY_CONTENT\n'));
  gitLines = fs.readFileSync(gitLog, 'utf8');
  assert.match(gitLines, /-i .*\/data\/ssh\/id_key/);

  // GIT_ACCESS=0 logic is covered by shell/unit inspection; avoid writing host /opt paths in this offline test.
  assert.ok(fs.existsSync(workspace));
});
