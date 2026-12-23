import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
  process.stdout.write((found.entry.Name || found.key) + '\\n');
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
  for (const script of ['stop.sh', 'delete.sh']) {
    fs.copyFileSync(path.join(REPO_ROOT, script), path.join(fixture, script));
    fs.chmodSync(path.join(fixture, script), 0o755);
  }
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'docker'), FAKE_DOCKER, { mode: 0o755 });
  const statePath = path.join(root, 'state.json');
  const logPath = path.join(root, 'docker.log');
  const state = {
    containers: {
      'id-nginx': {
        Id: 'id-nginx',
        Name: '/factory-nginx',
        State: { Running: true, Status: 'running' },
        Config: {
          Labels: {
            'factory.managed': 'true',
            'factory.role': 'nginx',
          },
        },
      },
      'id-ui': {
        Id: 'id-ui',
        Name: '/factory-ui',
        State: { Running: true, Status: 'running' },
        Config: {
          Labels: {
            'factory.managed': 'true',
            'factory.role': 'ui',
          },
        },
      },
      'id-member': {
        Id: 'id-member',
        Name: '/factory-qa',
        State: { Running: true, Status: 'running' },
        Config: {
          Labels: {
            'factory.managed': 'true',
            'factory.role': 'member',
            'factory.route': 'qa',
          },
        },
      },
      'id-docker': {
        Id: 'id-docker',
        Name: '/factory-docker_qa',
        State: { Running: true, Status: 'running' },
        Config: {
          Labels: {
            'factory.managed': 'true',
            'factory.role': 'docker',
            'factory.route': 'qa',
          },
        },
      },
      'id-foreign': {
        Id: 'id-foreign',
        Name: '/unrelated-db',
        State: { Running: true, Status: 'running' },
        Config: { Labels: { owner: 'someone-else' } },
      },
    },
    networks: {
      'factory-net': { Id: 'net-factory', Name: 'factory-net', Labels: {} },
      'net-route-qa': {
        Id: 'net-route-qa',
        Name: 'factory-docker-net_qa',
        Labels: {
          'factory.managed': 'true',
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
  assert.ok(log.includes('network rm factory-net'));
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

  // Second run must be idempotent and leave unrelated resources untouched.
  fs.writeFileSync(logPath, '');
  const second = spawnSync('bash', [path.join(fixture, 'delete.sh')], {
    env,
    encoding: 'utf8',
  });
  assert.equal(second.status, 0, `${second.stdout}${second.stderr}`);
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
