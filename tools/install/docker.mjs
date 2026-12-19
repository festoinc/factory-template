import { spawnSync } from 'node:child_process';

import { DockerError } from './errors.mjs';
import { redact } from './redact.mjs';

const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;

function quoteArg(arg) {
  const text = String(arg);
  if (/^[A-Za-z0-9_./:=@?&+%,-]+$/.test(text)) return text;
  return JSON.stringify(text);
}

function displayCommand(args) {
  return `docker ${args.map(quoteArg).join(' ')}`;
}

export class DockerClient {
  run(args, { env = {}, allowFailure = false } = {}) {
    const result = spawnSync('docker', args, {
      encoding: 'utf8',
      env: { ...process.env, ...env },
      maxBuffer: DEFAULT_MAX_BUFFER,
    });
    if (result.error) {
      throw new DockerError(`Failed to run docker: ${result.error.message}`);
    }
    const status = result.status === null ? 1 : result.status;
    const stdout = result.stdout || '';
    const stderr = result.stderr || '';
    if (!allowFailure && status !== 0) {
      const detail = redact(`${stderr}${stdout}`.trim());
      const suffix = detail ? `\n${detail}` : '';
      throw new DockerError(
        `Command failed (exit ${status}): ${displayCommand(args)}${suffix}`,
      );
    }
    return { status, stdout, stderr };
  }

  info() {
    const result = this.run(['version', '--format', '{{.Server.Version}}'], {
      allowFailure: true,
    });
    const version = result.stdout.trim();
    if (result.status !== 0 || !version) {
      const detail = redact(`${result.stderr}${result.stdout}`.trim());
      throw new DockerError(
        `Docker daemon is not reachable or not ready${detail ? `: ${detail}` : ''}`,
      );
    }
    return version;
  }

  buildImage(tag, contextDir) {
    const result = this.run(['build', '-t', tag, contextDir], { allowFailure: true });
    if (result.status !== 0) {
      const output = redact(`${result.stdout}${result.stderr}`.trim());
      throw new DockerError(`Failed to build image ${tag}\n${output}`);
    }
    return `${result.stdout}${result.stderr}`;
  }

  imageId(image) {
    const result = this.run(['image', 'inspect', '--format', '{{.Id}}', image]);
    return result.stdout.trim();
  }

  ensureNetwork(network) {
    const inspect = this.run(['network', 'inspect', network], { allowFailure: true });
    if (inspect.status === 0) return false;
    this.run(['network', 'create', network]);
    return true;
  }

  listManagedContainers() {
    const idsResult = this.run(
      ['ps', '-aq', '--filter', 'label=factory.managed=true'],
      { allowFailure: false },
    );
    const ids = idsResult.stdout
      .split(/\s+/)
      .map((value) => value.trim())
      .filter(Boolean);
    if (ids.length === 0) return [];
    const inspect = this.run(['inspect', ...ids]);
    const parsed = JSON.parse(inspect.stdout);
    return Array.isArray(parsed) ? parsed : [parsed];
  }

  inspectContainer(name) {
    const result = this.run(['container', 'inspect', name], { allowFailure: true });
    if (result.status === 0) {
      const parsed = JSON.parse(result.stdout);
      return Array.isArray(parsed) ? parsed[0] : parsed;
    }
    const message = `${result.stderr}${result.stdout}`.trim();
    if (/no such (object|container)/i.test(message)) return null;
    throw new DockerError(
      `Unable to inspect container ${name}: ${redact(message) || `exit ${result.status}`}`,
    );
  }

  removeContainer(nameOrId) {
    this.run(['rm', '-f', nameOrId]);
  }

  startContainer(nameOrId) {
    this.run(['start', nameOrId]);
  }

  runDetached(args, env = {}) {
    const result = this.run(['run', '-d', ...args], { env });
    return result.stdout.trim();
  }

  exec(containerName, args) {
    const result = this.run(['exec', containerName, ...args]);
    return result.stdout;
  }

  logsTail(containerName, lines = 200) {
    const result = this.run(
      ['logs', '--tail', String(lines), containerName],
      { allowFailure: true },
    );
    if (result.status !== 0 && !result.stdout && !result.stderr) {
      return null;
    }
    const combined = `${result.stdout || ''}${result.stderr || ''}`.trimEnd();
    return redact(combined);
  }

  validateNginxConfig({ image, configPath, network }) {
    const result = this.run(
      [
        'run',
        '--rm',
        '--network',
        network,
        '--entrypoint',
        'nginx',
        '-v',
        `${configPath}:/etc/nginx/conf.d/default.conf:ro`,
        image,
        '-t',
      ],
      { allowFailure: true },
    );
    if (result.status !== 0) {
      const output = redact(`${result.stdout}${result.stderr}`.trim());
      throw new DockerError(`Generated nginx config failed nginx -t\n${output}`);
    }
    return `${result.stdout}${result.stderr}`.trim();
  }
}

