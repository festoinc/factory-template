#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { redact } from './redact.mjs';
import { verifyReleaseManifest } from './source.mjs';
import { stageRelease } from './upgrade-stage.mjs';

function fail(message, code = 1) {
  process.stderr.write(`[upgrade] ERROR ${redact(message)}\n`);
  process.exitCode = code;
}

async function main() {
  const releaseRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  let staged = null;
  let verified;
  try {
    verified = verifyReleaseManifest(releaseRoot);
  } catch (error) {
    fail(error && error.message ? error.message : String(error), 2);
    return;
  }
  try {
    process.stderr.write(`[upgrade] Staged release ${verified.manifest.releaseId} (${verified.files.length} managed files)\n`);
    staged = stageRelease({ releaseRoot, manifest: verified });
    process.stderr.write(`[upgrade] ${staged.dependencyMode}\n`);
    const targetModule = path.join(staged.stageRoot, 'tools', 'install', 'upgrade.mjs');
    const mod = await import(pathToFileURL(targetModule).href);
    const result = await mod.runUpgradeCli({
      releaseRoot: staged.stageRoot,
      originalReleaseRoot: releaseRoot,
      args: process.argv.slice(2),
    });
    process.exitCode = Number.isInteger(result?.exitCode) ? result.exitCode : 0;
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    fail(message, Number.isInteger(error?.exitCode) ? error.exitCode : 1);
  } finally {
    if (staged) staged.cleanup();
  }
}

void main();
