import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { verifyReleaseManifest } from './source.mjs';

function copyFileSafe(sourceRoot, relative, targetRoot, mode) {
  const source = path.join(sourceRoot, ...relative.split('/'));
  const target = path.join(targetRoot, ...relative.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
  fs.chmodSync(target, mode & 0o777);
}

function copyDirectorySafe(sourceRoot, relative, targetRoot) {
  const source = path.join(sourceRoot, ...relative.split('/'));
  const target = path.join(targetRoot, ...relative.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(source, target, {
    recursive: true,
    dereference: false,
    verbatimSymlinks: true,
    force: true,
  });
}

function installDependencies(stageRoot, { runNpm = null } = {}) {
  const installDir = path.join(stageRoot, 'tools', 'install');
  const yamlPath = path.join(installDir, 'node_modules', 'yaml', 'package.json');
  if (fs.existsSync(yamlPath)) return 'reused staged node_modules';
  fs.mkdirSync(installDir, { recursive: true });
  const runner = runNpm || ((args, options) => {
    const result = spawnSync('npm', args, {
      cwd: options.cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
      maxBuffer: 32 * 1024 * 1024,
    });
    if (result.error) return { status: 1, stdout: result.stdout || '', stderr: result.stderr || result.error.message };
    return { status: result.status === null ? 1 : result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
  });
  const result = runner(['ci', '--no-audit', '--no-fund'], { cwd: installDir });
  if (!result || result.status !== 0) {
    const detail = `${result?.stderr || ''}${result?.stdout || ''}`.trim().split(/\r?\n/).slice(-4).join(' | ');
    throw new Error(`Dependency installation failed in staged installer${detail ? `: ${detail}` : ''}`);
  }
  if (!fs.existsSync(yamlPath)) {
    throw new Error('Dependency installation completed but staged yaml module is missing');
  }
  return 'installed staged dependencies (npm ci)';
}

export function stageRelease({ releaseRoot, runNpm = null, manifest: verified = null } = {}) {
  const root = path.resolve(releaseRoot);
  const verification = verified || verifyReleaseManifest(root);
  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-upgrade-stage-'));
  try {
    for (const entry of verification.files) {
      copyFileSafe(root, entry.path, stageRoot, entry.mode);
    }
    // Keep the manifest available to the staged upgrader; it is release metadata,
    // not an installed managed source file.
    copyFileSafe(root, 'release-manifest.json', stageRoot, 0o644);
    const releaseModules = path.join(root, 'tools', 'install', 'node_modules');
    let dependencyMode;
    if (fs.existsSync(path.join(releaseModules, 'yaml', 'package.json'))) {
      copyDirectorySafe(root, 'tools/install/node_modules', stageRoot);
      dependencyMode = 'copied release node_modules';
    } else {
      dependencyMode = installDependencies(stageRoot, { runNpm });
    }
    return {
      stageRoot,
      verification,
      dependencyMode,
      cleanup() {
        try {
          fs.rmSync(stageRoot, { recursive: true, force: true });
        } catch {
          // Temporary staging outside the target; best-effort cleanup.
        }
      },
    };
  } catch (error) {
    try { fs.rmSync(stageRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    throw error;
  }
}
