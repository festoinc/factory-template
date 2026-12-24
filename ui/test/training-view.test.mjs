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
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-ui-training-view-'));
const outfile = path.join(tempDir, 'training-harness.cjs');

buildSync({
  stdin: {
    contents: `
      import React from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      import MembersPage from './src/pages/MembersPage.tsx';
      export function renderMembers(props) {
        return renderToStaticMarkup(React.createElement(MembersPage, props));
      }
    `,
    resolveDir: uiRoot,
    loader: 'tsx',
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  outfile,
  logLevel: 'silent',
});

const { renderMembers } = createRequire(import.meta.url)(outfile);

after(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function props() {
  const member = (route) => ({
    route,
    docker_name: `factory-${route}`,
    base_path: `/v1/${route}`,
    model: `model-${route}`,
    image: 'default',
    docker_access: 'disabled',
    resources: null,
    docker_resources: null,
    playwright: false,
    git_access: false,
    git_repo: null,
    instruction_file: `roles/${route}.md`,
  });
  return {
    config: {
      provider: 'test-provider',
      projectMarkdown: '# Project\n',
      flow: { name: 'flow', description: null, stages: [] },
      members: [member('alpha'), member('beta')],
      snapshot: { schemaVersion: 1, hash: 'abc' },
    },
    status: {
      lastUpdated: '2025-01-02T03:04:05.000Z',
      poll: {
        intervalMs: 60000,
        inFlight: false,
        lastStartedAt: null,
        lastCompletedAt: null,
        lastError: null,
      },
      members: ['alpha', 'beta'].map((route) => ({
        route,
        health: 'healthy',
        reachable: true,
        error: null,
        busy: false,
        current_task_id: null,
        current_task: null,
        queue_counts: { queued: 0, running: 0, done: 0, failed: 0, cancelled: 0, interrupted: 0 },
        queued: 0,
        running: 0,
        flags: {
          model_ready: true,
          git_access: false,
          playwright_enabled: false,
          playwright_ready: false,
        },
        model_ready: true,
        git_access: false,
        playwright_enabled: false,
        playwright_ready: false,
        session_id: null,
        uptime: 10,
        lastChecked: '2025-01-02T03:04:05.000Z',
        lastSuccessAt: '2025-01-02T03:04:05.000Z',
        updatedAt: '2025-01-02T03:04:05.000Z',
        environment: {
          state: 'disabled',
          docker_access: 'disabled',
          running_containers: null,
          containers_total: null,
          memory_usage_bytes: null,
          cpu_usage_cores: null,
          stale: false,
          updated_at: null,
          collected_at: null,
          error: null,
        },
      })),
    },
    configLoading: false,
    statusLoading: false,
    configError: null,
    statusError: null,
    refreshToken: 0,
    onRefresh() {},
  };
}

test('Members view shows one accessible Training switch and lazy history per member without inventing a default', () => {
  const html = renderMembers(props());

  assert.equal((html.match(/data-testid="member-training"/g) || []).length, 2);
  assert.equal((html.match(/data-testid="training-switch"/g) || []).length, 2);
  assert.match(html, /aria-label="Training for alpha"/);
  assert.match(html, /aria-label="Training for beta"/);
  assert.match(html, /role="switch"/);
  assert.match(html, /aria-checked="mixed"/);
  assert.match(html, /disabled=""/);
  assert.match(html, /Loading…/);
  assert.match(html, /Switching Training off stops future automatic role edits immediately/);
  assert.match(html, /Training history/);
  assert.match(html, /aria-label="Training history for alpha"/);
  assert.match(html, /aria-label="Training history for beta"/);
  assert.ok(!html.includes('aria-checked="true"'));
  assert.ok(!html.includes('aria-checked="false"'));
});
