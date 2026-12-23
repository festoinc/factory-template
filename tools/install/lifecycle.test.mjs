import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { renderEmergencyLauncher } from './install.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const FAKE_DOCKER = `#!/usr/bin/env node
import fs from 'node:fs';
const statePath = process.env.FAKE_DOCKER_STATE;
const logPath = process.env.FAKE_DOCKER_LOG;
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const args = process.argv.slice(2);
fs.appendFileSync(logPath, args.join(' ') + '\\n');

function labelsMatch(entry, filters) {
  for (const filter of filters) {
    const m = /^label=([^=]+)=(.*)$/.exec(filter);
    if (!m) continue;
    const labels = entry.Labels || (entry.Config && entry.Config.Labels) || {};
    if (labels[m[1]] !== m[2]) return false;
  }
  return true;
}
function filtersOf(prefix) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === prefix) out.push(args[i + 1]);
  }
  return out;
}
function findContainer(id) {
  if (state.containers[id]) return state.containers[id];
  return Object.values(state.containers).find(
    (entry) => entry.Id === id || entry.Name === id || entry.Name === '/' + id,
  );
}
function findNetwork(id) {
  if (state.networks[id]) return { key: id, entry: state.networks[id] };
  const key = Object.keys(state.networks).find((name) => {
    const entry = state.networks[name];
    return name === id || entry.Id === id || entry.Name === id;
  });
  return key ? { key, entry: state.networks[key] } : null;
}
function save() {
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
}

if (args[0] === 'info') {
  process.exit(0);
}
if (args[0] === 'ps' && args[1] === '-aq') {
  const filters = filtersOf('--filter');
  const ids = Object.values(state.containers)
    .filter((entry) => labelsMatch(entry, filters))
    .map((entry) => entry.Id);
  process.stdout.write(ids.join('\\n') + (ids.length ? '\\n' : ''));
  process.exit(0);
}
if (args[0] === 'inspect') {
  if (args.includes('--format')) {
    const target = args[args.length - 1];
    const entry = findContainer(target);
    if (!entry) {
      process.stderr.write('Error response from daemon: No such container: ' + target + '\\n');
      process.exit(1);
    }
    if (String(args[2] || '').includes('State.Running')) {
      process.stdout.write(entry.Name + '\\t' + (entry.State.Running ? 'true' : 'false') + '\\n');
    } else {
      process.stdout.write(entry.Name + '\\n');
    }
    process.exit(0);
  }
  const targets = args.slice(1);
  const entries = [];
  for (const target of targets) {
    const entry = findContainer(target);
    if (!entry) {
      process.stderr.write('Error response from daemon: No such container: ' + target + '\\n');
      process.exit(1);
    }
    entries.push(entry);
  }
  process.stdout.write(JSON.stringify(entries.length === 1 ? entries[0] : entries) + '\\n');
  process.exit(0);
}
if (args[0] === 'stop') {
  const id = args[args.length - 1];
  const entry = findContainer(id);
  if (!entry) {
    process.stderr.write('Error response from daemon: No such container: ' + id + '\\n');
    process.exit(1);
  }
  entry.State.Running = false;
  entry.State.Status = 'exited';
  save();
  process.stdout.write(id + '\\n');
  process.exit(0);
}
if (args[0] === 'rm') {
  const id = args[args.length - 1];
  const entry = findContainer(id);
  if (!entry) {
    process.stderr.write('Error response from daemon: No such container: ' + id + '\\n');
    process.exit(1);
  }
  for (const key of Object.keys(state.containers)) {
    if (state.containers[key] === entry) delete state.containers[key];
  }
  save();
  process.stdout.write(id + '\\n');
  process.exit(0);
}
if (args[0] === 'network' && args[1] === 'ls') {
  const filters = filtersOf('--filter');
  const ids = Object.entries(state.networks)
    .filter(([, entry]) => labelsMatch(entry, filters))
    .map(([name, entry]) => entry.Id || name);
  process.stdout.write(ids.join('\\n') + (ids.length ? '\\n' : ''));
  process.exit(0);
}
if (args[0] === 'network' && args[1] === 'inspect') {
  const found = findNetwork(args[args.length - 1]);
  if (!found) {
    process.stderr.write('Error response from daemon: No such network: ' + args[args.length - 1] + '\\n');
    process.exit(1);
  }
  if (args.includes('--format')) process.stdout.write((found.entry.Name || found.key) + '\\n');
  else process.stdout.write(JSON.stringify(found.entry) + '\\n');
  process.exit(0);
}
if (args[0] === 'network' && args[1] === 'rm') {
  const id = args[args.length - 1];
  const found = findNetwork(id);
  if (!found) {
    process.stderr.write('Error response from daemon: No such network: ' + id + '\\n');
    process.exit(1);
  }
  delete state.networks[found.key];
  save();
  process.stdout.write(id + '\\n');
  process.exit(0);
}
process.stderr.write('unsupported fake docker command: ' + args.join(' ') + '\\n');
process.exit(1);
`;
function setupFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-lifecycle-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixture = path.join(root, 'factory');
  fs.mkdirSync(fixture, { recursive: true });
  fs.writeFileSync(path.join(fixture, '.factory-home'), 'installed\n');
  for (const script of ['stop.sh', 'delete.sh']) {
    fs.copyFileSync(path.join(REPO_ROOT, script), path.join(fixture, script));
    fs.chmodSync(path.join(fixture, script), 0o755);
  }
  fs.mkdirSync(path.join(fixture, 'tools', 'install'), { recursive: true });
  fs.copyFileSync(
    path.join(REPO_ROOT, 'tools', 'install', 'script-ops.mjs'),
    path.join(fixture, 'tools', 'install', 'script-ops.mjs'),
  );
  const installationId = 'a'.repeat(32);
  fs.mkdirSync(path.join(fixture, 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(fixture, 'runtime', 'installation-id'), `${installationId}\n`);
  fs.writeFileSync(path.join(fixture, 'runtime', 'applied.json'), JSON.stringify({
    schemaVersion: 1,
    installationId,
    generation: 1,
    routes: {},
    retired: {},
    shared: {},
  }, null, 2));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'docker'), FAKE_DOCKER, { mode: 0o755 });
  const statePath = path.join(root, 'state.json');
  const logPath = path.join(root, 'docker.log');
  const memberMounts = [
    { Source: path.join(fixture, 'members', 'qa', 'workspace'), Destination: '/workspace', RW: true },
    { Source: path.join(fixture, 'members', 'qa', 'data'), Destination: '/data', RW: true },
    { Source: path.join(fixture, 'roles', 'qa.md'), Destination: '/var/ok.md', RW: false },
    { Source: path.join(fixture, 'PROJECT.md'), Destination: '/seed/PROJECT.md', RW: false },
    { Source: path.join(fixture, 'how_to_work_with_tasks.md'), Destination: '/seed/how_to_work_with_tasks.md', RW: false },
    { Source: path.join(fixture, 'members', 'qa', 'docker-socket'), Destination: '/run/factory-docker', RW: true },
  ];
  const state = {
    containers: {
      'id-nginx': {
        Id: 'id-nginx',
        Name: '/factory-nginx',
        State: { Running: true, Status: 'running' },
        Config: {
          Labels: {
            'factory.managed': 'true',
            'factory.installation': installationId,
            'factory.role': 'nginx',
          },
        },
        Mounts: [{ Source: path.join(fixture, 'nginx', 'conf.d'), Destination: '/etc/nginx/conf.d', RW: false }],
        NetworkSettings: { Networks: { 'factory-net': {} } },
      },
      'id-ui': {
        Id: 'id-ui',
        Name: '/factory-ui',
        State: { Running: true, Status: 'running' },
        Config: {
          Labels: {
            'factory.managed': 'true',
            'factory.installation': installationId,
            'factory.role': 'ui',
          },
        },
        Mounts: [{ Source: path.join(fixture, 'ui-data'), Destination: '/ui-data', RW: false }],
        NetworkSettings: { Networks: { 'factory-net': {} } },
      },
      'id-member': {
        Id: 'id-member',
        Name: '/factory-qa',
        State: { Running: true, Status: 'running' },
        Config: {
          Labels: {
            'factory.managed': 'true',
            'factory.installation': installationId,
            'factory.role': 'member',
            'factory.route': 'qa',
            'factory.docker-access': 'isolated',
          },
        },
        Mounts: memberMounts,
        NetworkSettings: { Networks: { 'factory-net': {}, 'factory-docker-net_qa': {} } },
      },
      'id-docker': {
        Id: 'id-docker',
        Name: '/factory-docker_qa',
        State: { Running: true, Status: 'running' },
        Config: {
          Labels: {
            'factory.managed': 'true',
            'factory.installation': installationId,
            'factory.role': 'docker',
            'factory.route': 'qa',
          },
        },
        Mounts: [
          { Source: path.join(fixture, 'members', 'qa', 'workspace'), Destination: '/workspace', RW: true },
          { Source: path.join(fixture, 'members', 'qa', 'docker-engine'), Destination: '/var/lib/docker', RW: true },
          { Source: path.join(fixture, 'members', 'qa', 'docker-socket'), Destination: '/run/factory-docker', RW: true },
        ],
        NetworkSettings: { Networks: { 'factory-docker-net_qa': {} } },
      },
      'id-foreign': {
        Id: 'id-foreign',
        Name: '/unrelated-db',
        State: { Running: true, Status: 'running' },
        Config: { Labels: { owner: 'someone-else' } },
        Mounts: [],
        NetworkSettings: { Networks: { 'factory-net': {} } },
      },
    },
    networks: {
      'factory-net': {
        Id: 'net-factory',
        Name: 'factory-net',
        Labels: {
          'factory.managed': 'true',
          'factory.installation': installationId,
          'factory.role': 'network',
        },
      },
      'net-route-qa': {
        Id: 'net-route-qa',
        Name: 'factory-docker-net_qa',
        Labels: {
          'factory.managed': 'true',
          'factory.installation': installationId,
          'factory.role': 'docker-network',
          'factory.route': 'qa',
        },
      },
      'net-unrelated': { Id: 'net-unrelated', Name: 'unrelated-net', Labels: {} },
    },
  };
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  fs.writeFileSync(logPath, '');

  // Runtime state created by an installation.
  fs.mkdirSync(path.join(fixture, 'members', 'qa', 'workspace'), { recursive: true });
  fs.mkdirSync(path.join(fixture, 'members', 'qa', 'data'), { recursive: true });
  fs.mkdirSync(path.join(fixture, 'members', 'qa', 'docker-engine'), { recursive: true });
  fs.mkdirSync(path.join(fixture, 'members', 'qa', 'docker-socket'), { recursive: true });
  fs.mkdirSync(path.join(fixture, 'nginx'), { recursive: true });
  fs.mkdirSync(path.join(fixture, 'ui-data'), { recursive: true });
  fs.writeFileSync(path.join(fixture, 'members-map.yaml'), 'members: {}\n');
  fs.writeFileSync(path.join(fixture, 'members', 'qa', 'docker-engine', 'cache-marker'), 'keep on stop\n');
  for (const preserved of ['.env', 'global_config.yaml', 'PROJECT.md', 'roles/qa.md']) {
    const target = path.join(fixture, preserved);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `preserve ${preserved}\n`);
  }
  return {
    fixture,
    statePath,
    logPath,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH || ''}`,
      FAKE_DOCKER_STATE: statePath,
      FAKE_DOCKER_LOG: logPath,
    },
  };
}

test('stop.sh stops nginx, UI, member workers, then engines and preserves state/cache', (t) => {
  const { fixture, statePath, logPath, env } = setupFixture(t);
  const result = spawnSync('bash', [path.join(fixture, 'stop.sh')], {
    env,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  const log = fs.readFileSync(logPath, 'utf8').trim().split('\n');
  const stops = log.filter((line) => line.startsWith('stop '));
  assert.deepEqual(stops, [
    'stop --time 30 id-nginx',
    'stop --time 30 id-ui',
    'stop --time 30 id-member',
    'stop --time 30 id-docker',
  ]);
  assert.equal(log.some((line) => line.startsWith('rm ')), false);
  assert.equal(log.some((line) => line.includes('prune')), false);
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(state.containers['id-nginx'].State.Running, false);
  assert.equal(state.containers['id-docker'].State.Running, false);
  assert.equal(state.containers['id-foreign'].State.Running, true);
  assert.ok(fs.existsSync(path.join(fixture, 'members', 'qa', 'docker-engine', 'cache-marker')));
  assert.equal(
    fs.readFileSync(path.join(fixture, 'members', 'qa', 'docker-engine', 'cache-marker'), 'utf8'),
    'keep on stop\n',
  );
  assert.ok(fs.existsSync(path.join(fixture, 'members', 'qa', 'docker-socket')));
  assert.ok(fs.existsSync(path.join(fixture, 'members-map.yaml')));
  assert.ok(fs.existsSync(path.join(fixture, 'runtime', 'emergency-stop.json')));
});

test('delete.sh stops workers before engines, removes only owned engine resources, and preserves inputs/images', (t) => {
  const { fixture, statePath, logPath, env } = setupFixture(t);
  const result = spawnSync('bash', [path.join(fixture, 'delete.sh')], {
    env,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  const log = fs.readFileSync(logPath, 'utf8').trim().split('\n');
  const stopLines = log.filter((line) => line.startsWith('stop '));
  assert.deepEqual(stopLines, [
    'stop --time 30 id-nginx',
    'stop --time 30 id-ui',
    'stop --time 30 id-member',
    'stop --time 30 id-docker',
  ]);
  const stopIndex = log.indexOf('stop --time 30 id-docker');
  const removeDockerIndex = log.findIndex((line) => line.startsWith('rm -f -v id-docker'));
  assert.ok(removeDockerIndex > stopIndex, 'engine should be removed after graceful stop');
  assert.ok(log.includes('rm -f -v id-member'));
  assert.ok(log.includes('rm -f -v id-docker'));
  assert.equal(log.some((line) => line.includes('rm -f -v id-foreign')), false);
  assert.ok(log.includes('network rm net-route-qa'));
  assert.ok(log.includes('network rm net-factory'));
  assert.equal(log.some((line) => line.includes('net-unrelated')), false);
  assert.equal(log.some((line) => line.includes('prune')), false);
  assert.equal(log.some((line) => /image.*rm/.test(line)), false);

  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(state.containers['id-nginx'], undefined);
  assert.equal(state.containers['id-ui'], undefined);
  assert.equal(state.containers['id-member'], undefined);
  assert.equal(state.containers['id-docker'], undefined);
  assert.ok(state.containers['id-foreign'], 'unrelated container must remain');
  assert.equal(state.networks['factory-net'], undefined);
  assert.equal(state.networks['net-route-qa'], undefined);
  assert.ok(state.networks['net-unrelated'], 'unrelated network must remain');

  for (const removed of ['members', 'nginx', 'ui-data', 'members-map.yaml']) {
    assert.equal(fs.existsSync(path.join(fixture, removed)), false, `${removed} should be deleted`);
  }
  for (const preserved of ['.env', 'global_config.yaml', 'PROJECT.md', 'roles/qa.md']) {
    assert.equal(fs.existsSync(path.join(fixture, preserved)), true, `${preserved} should remain`);
  }

  // Without the deleted installation identity, delete must fail closed without mutations.
  fs.writeFileSync(logPath, '');
  const second = spawnSync('bash', [path.join(fixture, 'delete.sh')], {
    env,
    encoding: 'utf8',
  });
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, /installation-id|factory home/);
  assert.equal(fs.readFileSync(logPath, 'utf8').trim(), '');
  const secondState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.ok(secondState.containers['id-foreign']);
  assert.ok(secondState.networks['net-unrelated']);
});

test('lifecycle shell scripts pass bash syntax checks', () => {
  const scripts = [
    path.join(REPO_ROOT, 'stop.sh'),
    path.join(REPO_ROOT, 'delete.sh'),
    path.join(REPO_ROOT, 'install.sh'),
    path.join(REPO_ROOT, 'docker', 'team-member', 'docker-entrypoint.sh'),
  ];
  for (const script of scripts) {
    const result = spawnSync('bash', ['-n', script], { encoding: 'utf8' });
    assert.equal(result.status, 0, `${script}: ${result.stderr}`);
  }
});

test('stop.sh and delete.sh fail closed without identity or with unverified mounts/networks', (t) => {
  const { fixture, statePath, logPath, env } = setupFixture(t);
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  // Missing identity: neither script may touch Docker or delete data.
  const idFile = path.join(fixture, 'runtime', 'installation-id');
  const idBackup = fs.readFileSync(idFile, 'utf8');
  fs.rmSync(idFile);
  fs.writeFileSync(logPath, '');
  const noIdStop = spawnSync('bash', [path.join(fixture, 'stop.sh')], { env, encoding: 'utf8' });
  assert.notEqual(noIdStop.status, 0);
  assert.match(noIdStop.stderr, /installation-id/);
  const noIdDelete = spawnSync('bash', [path.join(fixture, 'delete.sh')], { env, encoding: 'utf8' });
  assert.notEqual(noIdDelete.status, 0);
  assert.match(noIdDelete.stderr, /installation-id/);
  assert.equal(fs.readFileSync(logPath, 'utf8').trim(), '');
  assert.ok(fs.existsSync(path.join(fixture, 'members-map.yaml')));
  fs.writeFileSync(idFile, idBackup);

  // Wrong mount on an owned container: stop must refuse before stopping anything.
  const outside = path.join(path.dirname(fixture), 'outside-data');
  fs.mkdirSync(outside, { recursive: true });
  state.containers['id-member'].Mounts[1].Source = outside;
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  fs.writeFileSync(logPath, '');
  const badMountStop = spawnSync('bash', [path.join(fixture, 'stop.sh')], { env, encoding: 'utf8' });
  assert.equal(badMountStop.status, 1);
  assert.match(badMountStop.stderr, /mount \/data source|unverified resources/);
  const logLines = fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(logLines.some((line) => line.startsWith('stop ')), false);

  // Foreign factory-net: delete must refuse before removing containers/data.
  state.containers['id-member'].Mounts[1].Source = path.join(fixture, 'members', 'qa', 'data');
  state.networks['factory-net'].Labels = {};
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  fs.writeFileSync(logPath, '');
  const badNetDelete = spawnSync('bash', [path.join(fixture, 'delete.sh')], { env, encoding: 'utf8' });
  assert.equal(badNetDelete.status, 1);
  assert.match(badNetDelete.stderr, /factory-net.*not verified|unverified networks/i);
  const deleteLog = fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(deleteLog.some((line) => line.startsWith('rm ')), false);
  assert.ok(fs.existsSync(path.join(fixture, 'members', 'qa', 'data')));
});

test('copied emergency launcher resolves the original factory home and stops only owned resources', (t) => {
  const { fixture, env } = setupFixture(t);
  const launcher = renderEmergencyLauncher(fixture);
  const outsideDir = fs.mkdtempSync(path.join(path.dirname(fixture), 'launcher-'));
  t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
  const copied = path.join(outsideDir, 'factory-stop.sh');
  fs.writeFileSync(copied, launcher, { mode: 0o755 });
  const result = spawnSync('bash', [copied], { env: { ...env, FACTORY_HOME: '' }, encoding: 'utf8', cwd: outsideDir });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.match(result.stdout, /id-member|factory-member|factory-qa/);
  assert.ok(fs.existsSync(path.join(fixture, 'runtime', 'emergency-stop.json')));
  const state = JSON.parse(fs.readFileSync(path.join(fixture, 'runtime', 'emergency-stop.json'), 'utf8'));
  assert.equal(state.installationId, 'a'.repeat(32));
});

test('stop fences a verified active writer but never signals a reused unrelated PID', async (t) => {
  const { fixture, statePath, logPath, env } = setupFixture(t);
  // Spawn an unrelated process and craft a lock with a mismatched start time.
  const unrelated = spawn('sleep', ['30'], { stdio: 'ignore' });
  const unrelatedPid = unrelated.pid;
  t.after(() => { try { process.kill(unrelatedPid, 'SIGKILL'); } catch { /* gone */ } });
  fs.writeFileSync(path.join(fixture, 'runtime', 'install.lock'), JSON.stringify({
    pid: unrelatedPid,
    hostname: os.hostname(),
    processStartTime: '1',
    owner: 'old-writer',
    operationId: 'op-old',
    lockToken: 'old',
  }));
  fs.writeFileSync(logPath, '');
  const reused = spawnSync('bash', [path.join(fixture, 'stop.sh')], { env, encoding: 'utf8' });
  assert.equal(reused.status, 0, `${reused.stdout}${reused.stderr}`);
  assert.match(reused.stdout, /reused by a different process; not signaling/);
  let alive = true;
  try { process.kill(unrelatedPid, 0); } catch { alive = false; }
  assert.equal(alive, true, 'unrelated reused PID must remain alive');

  // Restore containers for a second stop, then verify a real writer with matching start time is terminated.
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  for (const key of Object.keys(state.containers)) state.containers[key].State.Running = true;
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const childExit = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } });
  const stat = fs.readFileSync(`/proc/${child.pid}/stat`, 'utf8');
  const close = stat.lastIndexOf(')');
  const startTime = stat.slice(close + 2).split(/\s+/)[19];
  fs.writeFileSync(path.join(fixture, 'runtime', 'install.lock'), JSON.stringify({
    pid: child.pid,
    hostname: os.hostname(),
    processStartTime: startTime,
    owner: 'writer',
    operationId: 'op-writer',
    lockToken: 'writer-token',
  }));
  fs.writeFileSync(logPath, '');
  const fenced = spawnSync('bash', [path.join(fixture, 'stop.sh')], {
    env: { ...env, FACTORY_STOP_FENCE_TIMEOUT_MS: '2000' },
    encoding: 'utf8',
  });
  assert.equal(fenced.status, 0, `${fenced.stdout}${fenced.stderr}`);
  assert.match(fenced.stdout, /Signaled active factory writer/);
  const exited = await Promise.race([
    childExit,
    new Promise((resolve) => setTimeout(() => resolve(null), 3000)),
  ]);
  assert.ok(exited, 'fenced writer process did not exit');
  assert.throws(() => process.kill(child.pid, 0));
});

test('delete verifies and removes recorded legacy and staged rollback resources while preserving unrelated ones', (t) => {
  const { fixture, statePath, logPath, env } = setupFixture(t);
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const installationId = 'a'.repeat(32);
  const routeRoot = path.join(fixture, 'members', 'legacy');
  fs.mkdirSync(path.join(routeRoot, 'workspace'), { recursive: true });
  fs.mkdirSync(path.join(routeRoot, 'data'), { recursive: true });
  state.containers['id-legacy'] = {
    Id: 'id-legacy',
    Name: '/factory-legacy',
    State: { Running: true, Status: 'running' },
    Config: {
      Labels: {
        'factory.managed': 'true',
        'factory.role': 'member',
        'factory.route': 'legacy',
        'factory.docker-access': 'disabled',
      },
    },
    Mounts: [
      { Source: path.join(routeRoot, 'workspace'), Destination: '/workspace', RW: true },
      { Source: path.join(routeRoot, 'data'), Destination: '/data', RW: true },
      { Source: path.join(fixture, 'roles', 'qa.md'), Destination: '/var/ok.md', RW: false },
      { Source: path.join(fixture, 'PROJECT.md'), Destination: '/seed/PROJECT.md', RW: false },
      { Source: path.join(fixture, 'how_to_work_with_tasks.md'), Destination: '/seed/how_to_work_with_tasks.md', RW: false },
    ],
    NetworkSettings: { Networks: { 'factory-net': {} } },
  };
  state.containers['id-staged'] = {
    Id: 'id-staged',
    Name: '/factory-qa--rollback-op-abcdef12',
    State: { Running: false, Status: 'exited' },
    Config: {
      Labels: {
        'factory.managed': 'true',
        'factory.installation': installationId,
        'factory.role': 'member',
        'factory.route': 'qa',
        'factory.docker-access': 'isolated',
      },
    },
    Mounts: state.containers['id-member'].Mounts,
    NetworkSettings: { Networks: { 'factory-net': {} } },
  };
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  const appliedPath = path.join(fixture, 'runtime', 'applied.json');
  const applied = JSON.parse(fs.readFileSync(appliedPath, 'utf8'));
  applied.routes.legacy = {
    route: 'legacy',
    containerId: 'id-legacy',
    legacy: true,
  };
  fs.writeFileSync(appliedPath, JSON.stringify(applied, null, 2));
  fs.writeFileSync(logPath, '');
  const result = spawnSync('bash', [path.join(fixture, 'delete.sh')], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  const after = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(after.containers['id-legacy'], undefined);
  assert.equal(after.containers['id-staged'], undefined);
  assert.ok(after.containers['id-foreign']);
  assert.ok(after.networks['net-unrelated']);
  const log = fs.readFileSync(logPath, 'utf8');
  assert.match(log, /rm -f -v id-legacy/);
  assert.match(log, /rm -f -v id-staged/);
  assert.equal(log.includes('rm -f -v id-foreign'), false);
});
