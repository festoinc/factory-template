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
  run(args, { env = {}, allowFailure = false, timeoutMs } = {}) {
    const spawnOptions = {
      encoding: 'utf8',
      env: { ...process.env, ...env },
      maxBuffer: DEFAULT_MAX_BUFFER,
    };
    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      spawnOptions.timeout = Math.max(1, Math.floor(timeoutMs));
    }
    const result = spawnSync('docker', args, spawnOptions);
    if (result.error) {
      const code = result.error.code || '';
      if (code === 'ETIMEDOUT') {
        const detail = redact(`${result.stderr || ''}${result.stdout || ''}`.trim());
        const suffix = detail ? `\n${detail}` : '';
        throw new DockerError(
          `Command timed out after ${spawnOptions.timeout ?? 'unknown'}ms: ${displayCommand(args)}${suffix}`,
        );
      }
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

  buildImage(tag, contextDir, options = {}) {
    const hasStructuredOptions =
      options &&
      typeof options === 'object' &&
      !Array.isArray(options) &&
      (Object.prototype.hasOwnProperty.call(options, 'buildArgs') ||
        Object.prototype.hasOwnProperty.call(options, 'dockerfile'));
    const supplied = hasStructuredOptions ? options.buildArgs : options;
    const dockerfile = hasStructuredOptions ? options.dockerfile : undefined;
    const buildArgs = [];
    if (Array.isArray(supplied)) {
      for (const entry of supplied) {
        if (typeof entry !== 'string' || entry.length === 0) continue;
        buildArgs.push('--build-arg', entry);
      }
    } else if (supplied && typeof supplied === 'object') {
      for (const key of Object.keys(supplied).sort()) {
        const value = supplied[key];
        if (value === undefined || value === null) continue;
        buildArgs.push('--build-arg', `${key}=${String(value)}`);
      }
    }
    const args = ['build', ...buildArgs];
    if (typeof dockerfile === 'string' && dockerfile.length > 0) {
      args.push('-f', dockerfile);
    }
    args.push('-t', tag, contextDir);
    const result = this.run(args, {
      allowFailure: true,
    });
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

  ensureImage(image) {
    const inspect = this.run(['image', 'inspect', '--format', '{{.Id}}', image], {
      allowFailure: true,
    });
    if (inspect.status === 0) {
      const existingId = inspect.stdout.trim();
      if (existingId) return existingId;
    }
    this.run(['pull', image]);
    const pulled = this.run(['image', 'inspect', '--format', '{{.Id}}', image]);
    const imageId = pulled.stdout.trim();
    if (!imageId) {
      throw new DockerError(`Docker did not return an image ID for ${image} after pulling it`);
    }
    return imageId;
  }

  inspectImage(image) {
    const result = this.run(['image', 'inspect', image], { allowFailure: true });
    if (result.status !== 0) {
      const detail = redact(`${result.stderr}${result.stdout}`.trim());
      throw new DockerError(
        `Unable to inspect image ${image}${detail ? `: ${detail}` : ` (exit ${result.status})`}`,
      );
    }
    let parsed;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      throw new DockerError(`Unable to parse docker image inspect output for ${image}`);
    }
    const info = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!info || typeof info !== 'object') {
      throw new DockerError(`Docker returned no image metadata for ${image}`);
    }
    return info;
  }

  probeImage(image, script) {
    const result = this.run(
      [
        'run',
        '--rm',
        '--network',
        'none',
        '--entrypoint',
        '/bin/sh',
        image,
        '-c',
        script,
      ],
      { allowFailure: true },
    );
    return {
      status: result.status,
      stdout: result.stdout || '',
      stderr: result.stderr || '',
    };
  }

  ensureNetwork(network, { labels = {} } = {}) {
    const inspect = this.run(['network', 'inspect', network], { allowFailure: true });
    if (inspect.status === 0) return false;
    const args = ['network', 'create'];
    for (const key of Object.keys(labels).sort()) {
      if (labels[key] === undefined || labels[key] === null) continue;
      args.push('--label', `${key}=${String(labels[key])}`);
    }
    args.push(network);
    this.run(args);
    return true;
  }

  inspectNetwork(network) {
    const result = this.run(['network', 'inspect', network], { allowFailure: true });
    if (result.status === 0) {
      let parsed;
      try {
        parsed = JSON.parse(result.stdout);
      } catch {
        throw new DockerError(`Unable to parse docker network inspect output for ${network}`);
      }
      return Array.isArray(parsed) ? parsed[0] : parsed;
    }
    const message = `${result.stderr}${result.stdout}`.trim();
    if (/no such network|not found/i.test(message)) return null;
    throw new DockerError(
      `Unable to inspect network ${network}: ${redact(message) || `exit ${result.status}`}`,
    );
  }

  networkConnect(network, container, { alias } = {}) {
    const args = ['network', 'connect'];
    if (typeof alias === 'string' && alias.length > 0) {
      args.push('--alias', alias);
    }
    args.push(network, container);
    this.run(args);
  }

  listManagedNetworks() {
    const namesResult = this.run(
      [
        'network',
        'ls',
        '-q',
        '--filter',
        'label=factory.managed=true',
        '--filter',
        'label=factory.role=docker-network',
      ],
      { allowFailure: false },
    );
    const names = namesResult.stdout
      .split(/\s+/)
      .map((value) => value.trim())
      .filter(Boolean);
    if (names.length === 0) return [];
    const inspect = this.run(['network', 'inspect', ...names]);
    const parsed = JSON.parse(inspect.stdout);
    return Array.isArray(parsed) ? parsed : [parsed];
  }

  removeNetwork(networkOrId) {
    this.run(['network', 'rm', networkOrId]);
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

  inspectContainer(name, { timeoutMs } = {}) {
    const result = this.run(['container', 'inspect', name], {
      allowFailure: true,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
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
    this.run(['rm', '-f', '-v', nameOrId]);
  }

  stopContainer(nameOrId, timeoutSeconds = 30) {
    this.run(['stop', '--time', String(timeoutSeconds), nameOrId]);
  }

  startContainer(nameOrId) {
    this.run(['start', nameOrId]);
  }

  runDetached(args, env = {}) {
    const result = this.run(['run', '-d', ...args], { env });
    return result.stdout.trim();
  }

  execResult(containerName, args, { allowFailure = false, timeoutMs } = {}) {
    const result = this.run(['exec', containerName, ...args], { allowFailure, timeoutMs });
    return {
      status: result.status,
      stdout: result.stdout || '',
      stderr: result.stderr || '',
    };
  }

  exec(containerName, args) {
    const result = this.execResult(containerName, args);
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

