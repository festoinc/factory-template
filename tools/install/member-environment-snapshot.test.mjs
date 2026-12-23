import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { loadAndValidateInputs } from './config.mjs';
import { buildUiSnapshot } from './ui.mjs';

function writeFile(root, relative, content) {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
  return target;
}

function createRepo(t, membersYaml) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-phase15-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  writeFile(
    root,
    '.env',
    [
      'PROVIDER_API_KEY=provider-secret-value',
      'MEMBER_API_TOKEN=member-secret-token',
      'UI_USER=test-user',
      'UI_PASS=test-pass',
      '',
    ].join('\n'),
  );
  writeFile(root, 'PROJECT.md', '# Project\n\nProject description.\n');
  writeFile(root, 'how_to_work_with_tasks.md', '# Tasks\n\nTask guide.\n');
  writeFile(root, 'roles/dev.md', 'Developer role instructions.\n');
  writeFile(root, 'roles/qa.md', 'QA role instructions.\n');
  writeFile(root, 'images/qa/Dockerfile', 'FROM team-member:debian-full\n# CUSTOM_RECIPE_SECRET\n');
  writeFile(root, 'global_config.yaml', `provider: anthropic\nmembers:\n${membersYaml}`);
  return root;
}

test('member environment snapshot carries profile, capability and limit fields without secrets or host paths', (t) => {
  const root = createRepo(
    t,
    `  dev-member:
    model: claude-sonnet-4-6
    instruction_file: roles/dev.md
  qa-member:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
    image: debian-full
    docker_access: isolated
    resources:
      cpus: 2
      memory: 4g
    docker_resources:
      cpus: 4
      memory: 8g
    playwright: true
    git_access: true
    git_repo: git@example.invalid/org/repo.git
    git_ssh_key: GIT_PRIVATE_KEY_SENTINEL
  custom-member:
    model: claude-sonnet-4-6
    instruction_file: roles/qa.md
    image: custom
    dockerfile: images/qa/Dockerfile
`,
  );
  const inputs = loadAndValidateInputs(root);
  const snapshot = buildUiSnapshot(inputs, {
    flow: { name: null, description: null, stages: [] },
  });
  const configText = snapshot.files.get('config.json');
  const config = JSON.parse(configText);
  const byRoute = new Map(config.members.map((member) => [member.route, member]));

  assert.deepEqual(byRoute.get('dev-member'), {
    route: 'dev-member',
    docker_name: 'factory-dev-member',
    base_path: '/v1/dev-member',
    model: 'claude-sonnet-4-6',
    image: 'default',
    docker_access: 'disabled',
    resources: null,
    docker_resources: null,
    playwright: false,
    git_access: false,
    git_repo: null,
    instruction_file: 'roles/dev.md',
  });
  const qa = byRoute.get('qa-member');
  assert.equal(qa.image, 'debian-full');
  assert.equal(qa.docker_access, 'isolated');
  assert.deepEqual(qa.resources, { cpus: '2', memory: '4g' });
  assert.deepEqual(qa.docker_resources, { cpus: '4', memory: '8g' });
  assert.equal(qa.playwright, true);
  assert.equal(qa.git_access, true);
  assert.equal(byRoute.get('custom-member').image, 'custom');
  assert.equal(byRoute.get('custom-member').docker_access, 'disabled');

  for (const secret of [
    'provider-secret-value',
    'member-secret-token',
    'test-pass',
    'GIT_PRIVATE_KEY_SENTINEL',
    'CUSTOM_RECIPE_SECRET',
    'images/qa/Dockerfile',
    path.join(root, 'images'),
  ]) {
    assert.ok(!configText.includes(secret), `snapshot leaked ${secret}`);
  }
});
