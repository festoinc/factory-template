import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadAndValidateInputs } from './config.mjs';
import { DockerClient } from './docker.mjs';
import { redact } from './redact.mjs';
import { MemberClient } from './member-client.mjs';
import { applyTeam, recoverTeam } from './apply.mjs';
import { formatPlan, parseTeamOptions, planTeam } from './plan.mjs';

function repoRootFromModule() {
  if (process.env.FACTORY_HOME) return path.resolve(process.env.FACTORY_HOME);
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..');
}

function printLines(lines) {
  for (const line of lines || []) process.stdout.write(`${redact(line)}\n`);
}

function printError(message) {
  process.stderr.write(`[team] ERROR ${redact(message)}\n`);
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0];
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(
      'Usage: .factory/team.sh plan|apply|recover [--drain-timeout SECONDS] [--restore ROUTE] [--role-source ROUTE=file|live]\n',
    );
    process.exitCode = command ? 0 : 2;
    return;
  }
  if (!['plan', 'apply', 'recover'].includes(command)) {
    printError(`Unknown command "${command}". Expected plan, apply, or recover.`);
    process.exitCode = 2;
    return;
  }

  let options = {};
  if (command === 'plan' || command === 'apply') {
    options = parseTeamOptions(argv.slice(1));
    if ((options.errors || []).length > 0) {
      for (const error of options.errors) printError(error);
      process.exitCode = 2;
      return;
    }
  } else if (argv.length > 1) {
    printError(`recover does not accept options: ${argv.slice(1).join(' ')}`);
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
    printError('Installer dependencies are missing; run the installer to restore tools/install/node_modules.');
    process.exitCode = 2;
    return;
  }

  if (fs.existsSync(path.join(repoRoot, 'runtime', 'emergency-stop.json'))) {
    printError('Factory was emergency-stopped; run .factory/install.sh for an explicit restart before plan/apply/recover.');
    process.exitCode = 2;
    return;
  }

  let docker;
  let memberClient;
  try {
    let token = '';
    try {
      const inputs = loadAndValidateInputs(repoRoot);
      token = inputs.memberApiToken;
    } catch (error) {
      printError(error.message);
      process.exitCode = 2;
      return;
    }
    docker = new DockerClient();
    try {
      docker.info();
    } catch (error) {
      printError(`Docker daemon is not reachable: ${error.message}`);
      process.exitCode = 2;
      return;
    }
    memberClient = new MemberClient({ docker, token });
  } catch (error) {
    printError(error.message);
    process.exitCode = 2;
    return;
  }

  try {
    if (command === 'plan') {
      const plan = await planTeam({ repoRoot, docker, memberClient, options });
      process.stdout.write(formatPlan(plan));
      process.exitCode = plan.exitCode;
      return;
    }
    if (command === 'apply') {
      const result = await applyTeam({ repoRoot, docker, memberClient, options });
      if (result.plan && (!result.ok && result.exitCode === 2)) {
        process.stdout.write(formatPlan(result.plan));
      }
      printLines(result.lines);
      process.exitCode = result.exitCode;
      return;
    }
    const result = await recoverTeam({ repoRoot, docker, memberClient, options });
    printLines(result.lines);
    process.exitCode = result.exitCode;
    return;
  } catch (error) {
    printError(error && error.message ? error.message : String(error));
    if (error && error.stack && process.env.FACTORY_DEBUG === '1') {
      process.stderr.write(`${redact(error.stack)}\n`);
    }
    const exitCode = Number.isInteger(error?.exitCode) ? error.exitCode : error?.lockActive ? 2 : 1;
    process.exitCode = exitCode;
  }
}

void main();
