import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildSync } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const uiRoot = path.resolve(here, '..');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-ui-members-view-'));
const outfile = path.join(tempDir, 'members-harness.cjs');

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

function baseProps(overrides = {}) {
  return {
    config: {
      provider: 'test-provider',
      projectMarkdown: '# Project\n',
      flow: { name: 'flow', description: null, stages: [] },
      members: [
        {
          route: 'alpha',
          docker_name: 'factory-alpha',
          base_path: '/v1/alpha',
          model: 'model-alpha',
          image: 'debian-full',
          docker_access: 'isolated',
          resources: { cpus: '2', memory: '4g' },
          docker_resources: { cpus: '4', memory: '8g' },
          playwright: true,
          git_access: true,
          git_repo: 'git@example.invalid/org/repo.git',
          instruction_file: 'roles/alpha.md',
        },
        {
          route: 'beta',
          docker_name: 'factory-beta',
          base_path: '/v1/beta',
          model: 'model-beta',
          image: 'default',
          docker_access: 'disabled',
          resources: null,
          docker_resources: null,
          playwright: false,
          git_access: false,
          git_repo: null,
          instruction_file: 'roles/beta.md',
        },
        {
          route: 'gamma',
          docker_name: 'factory-gamma',
          base_path: '/v1/gamma',
          model: 'model-gamma',
          image: 'custom',
          docker_access: 'isolated',
          resources: { cpus: '1' },
          docker_resources: null,
          playwright: false,
          git_access: true,
          git_repo: null,
          instruction_file: 'roles/gamma.md',
        },
      ],
      snapshot: { schemaVersion: 1, hash: 'abc' },
    },
    status: {
      lastUpdated: '2025-01-02T03:04:05.000Z',
      poll: {
        intervalMs: 60000,
        inFlight: false,
        lastStartedAt: '2025-01-02T03:04:00.000Z',
        lastCompletedAt: '2025-01-02T03:04:05.000Z',
        lastError: null,
      },
      members: [
        {
          route: 'alpha',
          health: 'healthy',
          reachable: true,
          error: null,
          busy: true,
          current_task_id: 'tsk_alpha_1',
          current_task: {
            id: 'tsk_alpha_1',
            status: 'running',
            message: 'Implement feature one',
            message_preview: 'Implement feature one',
            started_at: '2025-01-02T03:00:00.000Z',
          },
          queue_counts: { queued: 1, running: 1, done: 2, failed: 0, cancelled: 0, interrupted: 0 },
          queued: 1,
          running: 1,
          flags: {
            model_ready: true,
            git_access: true,
            playwright_enabled: true,
            playwright_ready: true,
          },
          model_ready: true,
          git_access: true,
          playwright_enabled: true,
          playwright_ready: true,
          session_id: 'session-alpha',
          uptime: 120,
          lastChecked: '2025-01-02T03:04:05.000Z',
          lastSuccessAt: '2025-01-02T03:04:05.000Z',
          updatedAt: '2025-01-02T03:04:05.000Z',
          environment: {
            state: 'ready',
            docker_access: 'isolated',
            running_containers: 5,
            containers_total: 5,
            memory_usage_bytes: Math.round(3.2 * 1024 ** 3),
            cpu_usage_cores: 1.4,
            stale: false,
            updated_at: '2025-01-02T03:04:05.000Z',
            collected_at: '2025-01-02T03:04:05.000Z',
            error: null,
          },
        },
        {
          route: 'beta',
          health: 'degraded',
          reachable: true,
          error: null,
          busy: false,
          current_task_id: null,
          current_task: null,
          queue_counts: { queued: 0, running: 0, done: 0, failed: 0, cancelled: 0, interrupted: 0 },
          queued: 0,
          running: 0,
          flags: {
            model_ready: false,
            git_access: false,
            playwright_enabled: false,
            playwright_ready: false,
          },
          model_ready: false,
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
        },
        {
          route: 'gamma',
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
            git_access: true,
            playwright_enabled: false,
            playwright_ready: false,
          },
          model_ready: true,
          git_access: true,
          playwright_enabled: false,
          playwright_ready: false,
          session_id: 'session-gamma',
          uptime: 30,
          lastChecked: '2025-01-02T03:04:05.000Z',
          lastSuccessAt: '2025-01-02T03:04:05.000Z',
          updatedAt: '2025-01-02T03:04:05.000Z',
          environment: {
            state: 'unavailable',
            docker_access: 'isolated',
            running_containers: null,
            containers_total: null,
            memory_usage_bytes: null,
            cpu_usage_cores: null,
            stale: false,
            updated_at: null,
            collected_at: null,
            error: 'Probe failed <script>alert(1)</script>',
          },
        },
      ],
    },
    configLoading: false,
    statusLoading: false,
    configError: null,
    statusError: null,
    refreshToken: 0,
    onRefresh() {},
    ...overrides,
  };
}

test('Members view renders mixed profiles, environment states, limits and escaped errors', () => {
  const html = renderMembers(baseProps());

  assert.match(html, /Member environment/);
  assert.match(html, /Debian Full/);
  assert.match(html, /Isolated · Ready/);
  assert.match(html, /Running containers/);
  assert.match(html, />5</);
  assert.match(html, /3\.2 GiB \/ 8 GiB/);
  assert.match(html, /1\.4 \/ 4 CPUs/);
  assert.match(html, /View containers/);
  assert.match(html, /View logs/);
  assert.match(html, /Implement feature one/);
  assert.match(html, /Healthy/);
  assert.match(html, /git enabled/);
  assert.match(html, /playwright enabled/);

  assert.match(html, /Docker disabled/);
  assert.match(html, /Degraded/);
  assert.match(html, /Custom/);
  assert.match(html, /Isolated · Unavailable/);
  assert.match(html, /Probe failed &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /Unknown/);
  assert.ok(!html.includes('<script>alert(1)</script>'));
  // Unspecified limits are omitted rather than rendered as empty slashes.
  assert.ok(!html.includes('Unknown /'));
  assert.ok(!html.includes('null /'));
});

test('Members view handles loading, empty and configuration error fixtures', () => {
  const loadingHtml = renderMembers(
    baseProps({
      config: null,
      status: null,
      configLoading: true,
      statusLoading: true,
    }),
  );
  assert.match(loadingHtml, /animate-pulse|skeleton|Loading/i);

  const emptyHtml = renderMembers(
    baseProps({
      config: { ...baseProps().config, members: [] },
      status: { lastUpdated: null, poll: baseProps().status.poll, members: [] },
    }),
  );
  assert.match(emptyHtml, /No members configured/);

  const errorHtml = renderMembers(
    baseProps({
      config: null,
      status: null,
      configLoading: false,
      configError: 'Snapshot unavailable <img src=x onerror=alert(1)>',
    }),
  );
  assert.match(errorHtml, /Unable to load member configuration/);
  assert.match(errorHtml, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.ok(!errorHtml.includes('<img src=x'));
});
