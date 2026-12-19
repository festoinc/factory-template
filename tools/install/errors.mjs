export class InstallError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'InstallError';
    Object.assign(this, details);
  }
}

export class ConfigError extends InstallError {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

export class DockerError extends InstallError {
  constructor(message) {
    super(message);
    this.name = 'DockerError';
  }
}

export class HealthError extends InstallError {
  constructor(message, details = {}) {
    super(message);
    this.name = 'HealthError';
    Object.assign(this, details);
  }
}
