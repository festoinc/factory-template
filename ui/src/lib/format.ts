import type { FlowValue } from './types';

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return 'Never';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatUptime(seconds: number | null | undefined): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '—';
  const total = Math.floor(seconds);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (parts.length === 0 || secs > 0) parts.push(`${secs}s`);
  return parts.join(' ');
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function toDisplayText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function isEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  if (isPlainObject(value)) return Object.keys(value).length === 0;
  return false;
}

export function formatNextSummary(next: FlowValue): string {
  if (isEmptyValue(next)) return '—';
  if (typeof next === 'string') return next;
  if (Array.isArray(next)) {
    return next
      .map((branch) => {
        if (isPlainObject(branch) && (branch.when !== undefined || branch.to !== undefined)) {
          return `${toDisplayText(branch.when) || 'always'} → ${toDisplayText(branch.to)}`;
        }
        return toDisplayText(branch);
      })
      .join('  •  ');
  }
  if (isPlainObject(next)) {
    if (next.when !== undefined || next.to !== undefined) {
      return `${toDisplayText(next.when) || 'always'} → ${toDisplayText(next.to)}`;
    }
  }
  return toDisplayText(next);
}

export function shortHash(hash: string | null | undefined): string {
  if (!hash) return '—';
  return hash.length > 12 ? `${hash.slice(0, 12)}…` : hash;
}

const KIB = 1024;
const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

function trimNumber(value: number, digits = 1): string {
  const fixed = value.toFixed(digits);
  return fixed.includes('.') ? fixed.replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1') : fixed;
}

export function formatMemoryBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return 'Unknown';
  if (bytes >= GIB) return `${trimNumber(bytes / GIB)} GiB`;
  if (bytes >= MIB) return `${trimNumber(bytes / MIB)} MiB`;
  if (bytes >= KIB) return `${trimNumber(bytes / KIB, 0)} KiB`;
  return `${Math.round(bytes)} B`;
}

export function parseMemoryLimitBytes(value: string | number | null | undefined): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? Math.round(value) : null;
  }
  if (typeof value !== 'string') return null;
  const match = /^([0-9]+(?:\.[0-9]+)?|\.[0-9]+)\s*([bkmgt]?)$/i.exec(value.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const unit = match[2].toLowerCase();
  const multiplier =
    unit === 't' ? 1024 ** 4 : unit === 'g' ? GIB : unit === 'm' ? MIB : unit === 'k' ? KIB : 1;
  return Math.round(amount * multiplier);
}

export function formatMemoryLimit(value: string | number | null | undefined): string | null {
  const bytes = parseMemoryLimitBytes(value);
  if (bytes === null) return null;
  return formatMemoryBytes(bytes);
}

export function formatWorkloadMemory(
  bytes: number | null | undefined,
  limit: string | number | null | undefined,
): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return 'Unknown';
  const usage = formatMemoryBytes(bytes);
  const displayLimit = formatMemoryLimit(limit);
  return displayLimit ? `${usage} / ${displayLimit}` : usage;
}

export function parseCpuLimit(value: string | number | null | undefined): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function formatCpuNumber(value: number): string {
  return trimNumber(value, 2);
}

export function formatCpuLimit(value: string | number | null | undefined): string | null {
  const parsed = parseCpuLimit(value);
  if (parsed === null) return null;
  const display = formatCpuNumber(parsed);
  return `${display} ${parsed === 1 ? 'CPU' : 'CPUs'}`;
}

export function formatWorkloadCpu(
  cores: number | null | undefined,
  limit: string | number | null | undefined,
): string {
  if (typeof cores !== 'number' || !Number.isFinite(cores) || cores < 0) return 'Unknown';
  const usage = `${formatCpuNumber(cores)} ${cores === 1 ? 'CPU' : 'CPUs'}`;
  const displayLimit = formatCpuLimit(limit);
  return displayLimit ? `${formatCpuNumber(cores)} / ${displayLimit}` : usage;
}

export function imageProfileLabel(image: string | null | undefined): string {
  if (image === 'debian-full') return 'Debian Full';
  if (image === 'default') return 'Default';
  if (image === 'custom') return 'Custom';
  return image || 'Default';
}

export function dockerStateLabel(state: string | null | undefined): string {
  if (state === 'ready') return 'Ready';
  if (state === 'starting') return 'Starting';
  if (state === 'unavailable') return 'Unavailable';
  if (state === 'stale') return 'Stale';
  if (state === 'disabled') return 'Disabled';
  return 'Unknown';
}

export function shortContainerId(id: string): string {
  return id.length > 12 ? id.slice(0, 12) : id;
}
