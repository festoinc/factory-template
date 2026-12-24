import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_MANAGER_BASE_URL,
  exportManagerBundle,
  validateManagerBaseUrl,
} from './manager-export.mjs';
import { redact } from './redact.mjs';

function repoRootFromModule() {
  if (process.env.FACTORY_HOME) return path.resolve(process.env.FACTORY_HOME);
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..');
}

export function parseManagerArgs(argv) {
  const input = Array.isArray(argv) ? [...argv] : [];
  const result = { command: null, baseUrl: null, output: null, help: false, errors: [] };
  if (input.length === 0) {
    result.errors.push('Specify a command: export');
    return result;
  }
  if (input[0] === '--help' || input[0] === '-h' || input[0] === 'help') {
    result.help = true;
    return result;
  }
  result.command = input[0];
  if (result.command !== 'export') {
    result.errors.push(`Unknown command "${result.command}". Expected export.`);
    return result;
  }
  let baseSeen = false;
  let outputSeen = false;
  for (let index = 1; index < input.length; index += 1) {
    const arg = input[index];
    if (arg === '--help' || arg === '-h') {
      result.help = true;
      continue;
    }
    const consume = (flag, seen) => {
      if (seen) result.errors.push(`${flag} may only be specified once`);
      const raw = arg.startsWith(`${flag}=`) ? arg.slice(flag.length + 1) : input[++index];
      if (raw === undefined || raw === '' || (raw.startsWith('--') && !arg.startsWith(`${flag}=`))) {
        result.errors.push(`${flag} requires a value`);
        return { value: null, ok: false };
      }
      return { value: raw, ok: true };
    };
    if (arg === '--base-url' || arg.startsWith('--base-url=')) {
      const consumed = consume('--base-url', baseSeen);
      baseSeen = true;
      if (consumed.ok) result.baseUrl = consumed.value;
      continue;
    }
    if (arg === '--output' || arg.startsWith('--output=')) {
      const consumed = consume('--output', outputSeen);
      outputSeen = true;
      if (consumed.ok) result.output = consumed.value;
      continue;
    }
    result.errors.push(`Unknown option or argument: ${arg}`);
  }
  if (result.help) return result;
  if (!result.output) result.errors.push('--output is required');
  if (baseSeen && result.baseUrl !== null) {
    try {
      result.baseUrl = validateManagerBaseUrl(result.baseUrl);
    } catch (error) {
      result.errors.push(error.message);
    }
  } else if (!baseSeen) {
    result.baseUrl = DEFAULT_MANAGER_BASE_URL;
  }
  return result;
}

function usage() {
  return [
    'Usage: .factory/manager.sh export [--base-url https://factory.example.org] --output DIR',
    '',
    'Exports one verified committed generation into a read-only manager bundle.',
    'Omit --base-url for the loopback default http://127.0.0.1:9000 (local manager).',
    'Explicit public URLs must use https:// with no credentials, query string or fragment.',
    'Keep the manager\'s customized AGENTS.md outside the refreshable bundle directory.',
    'Supply MEMBER_API_TOKEN and TRAINING_MANAGER_KEY separately; neither is written into the bundle.',
    '',
  ].join('\n');
}

function printError(message) {
  process.stderr.write(`[manager] ERROR ${redact(message)}\n`);
}

async function main() {
  const parsed = parseManagerArgs(process.argv.slice(2));
  if (parsed.help) {
    process.stdout.write(usage());
    process.exitCode = 0;
    return;
  }
  if (parsed.errors.length > 0) {
    for (const error of parsed.errors) printError(error);
    process.exitCode = 2;
    return;
  }
  const repoRoot = repoRootFromModule();
  if (!fs.existsSync(path.join(repoRoot, '.factory-home'))) {
    printError(`Refusing to run: ${repoRoot} is not an installed factory home (.factory-home is missing).`);
    process.exitCode = 2;
    return;
  }
  if (!fs.existsSync(path.join(repoRoot, 'tools', 'install', 'node_modules', 'yaml'))) {
    printError('Installer dependencies are missing; run .factory/install.sh to restore tools/install/node_modules.');
    process.exitCode = 2;
    return;
  }
  try {
    const result = await exportManagerBundle({
      repoRoot,
      baseUrl: parsed.baseUrl,
      output: parsed.output,
      cwd: process.cwd(),
    });
    process.stdout.write(`[manager] Exported generation ${result.manifest.generation} to ${result.output}\n`);
    process.stdout.write(`[manager] Base URL: ${result.manifest.base_url}\n`);
    process.stdout.write(`[manager] Workflow: ${result.manifest.workflow_file} (${result.manifest.workflow_hash.slice(0, 12)})\n`);
    process.stdout.write(`[manager] Files: ${result.files.join(', ')}\n`);
    process.stdout.write(
      `[manager] Keep the customized manager AGENTS.md outside ${result.output}; supply MEMBER_API_TOKEN and TRAINING_MANAGER_KEY separately (never from the bundle).\n`,
    );
    process.stdout.write(
      `[manager] Before delegating, compare manifest.json with GET ${result.manifest.base_url}/api/manager/generation using the bearer token.\n`,
    );
  } catch (error) {
    printError(error && error.message ? error.message : String(error));
    process.exitCode = Number.isInteger(error?.exitCode) ? error.exitCode : error?.lockActive ? 2 : 1;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const modulePath = fileURLToPath(import.meta.url);
if (invokedPath && modulePath === invokedPath) {
  void main();
}
