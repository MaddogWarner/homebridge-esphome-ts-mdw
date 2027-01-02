import { isIP } from 'node:net';
import { DEFAULT_RECONNECT_INTERVAL, MAX_RECONNECT_INTERVAL, MIN_RECONNECT_INTERVAL } from './settings.js';

export interface EntityFilter {
  include: string[];
  exclude: string[];
}

export interface ClimateEntityConfig {
  /** ESPHome object id of the climate entity (only used in the array form). */
  objectId?: string;
  /** Expose the entity as a Thermostat (single target temperature) instead of a HeaterCooler. */
  thermostat?: boolean;
  /** Add a linked Fanv2 service for fan speed and swing. */
  fan?: boolean;
  /** Standard ESPHome presets to expose as switches, e.g. ["boost", "eco", "sleep"]. */
  presets?: string[];
  /** Custom presets to expose as switches, e.g. ["Freeze Protection"]. */
  customPresets?: string[];
  /**
   * Object ids of switch and button entities of the same device to show on this
   * climate accessory instead of as their own accessories, e.g. ["beeper", "display_toggle"].
   */
  linked?: string[];
}

export interface DeviceConfig {
  host: string;
  port?: number;
  encryptionKey?: string;
  password?: string;
  name?: string;
  statelessSwitches?: string[];
  entities?: Partial<EntityFilter>;
  /**
   * Per climate entity options. Either an array of { objectId, ... } (what the
   * config UI produces) or an object keyed by objectId.
   */
  climate?: ClimateEntityConfig[] | Record<string, ClimateEntityConfig>;
}

export interface ESPHomePlatformConfig {
  platform: string;
  name: string;
  discovery?: boolean;
  reconnectInterval?: number;
  devices?: DeviceConfig[];
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const MAC_ADDRESS_PATTERN = /^[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){5}$/;
const HOSTNAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === 'string');
}

export function isValidPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function resolveReconnectInterval(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_RECONNECT_INTERVAL;
  }
  return Math.min(MAX_RECONNECT_INTERVAL, Math.max(MIN_RECONNECT_INTERVAL, value));
}

export function isValidEncryptionKey(key: unknown): key is string {
  if (typeof key !== 'string') {
    return false;
  }
  const trimmed = key.trim();
  if (trimmed.length === 0 || !BASE64_PATTERN.test(trimmed)) {
    return false;
  }
  return Buffer.from(trimmed, 'base64').length === 32;
}

export function normaliseHost(host: string): string {
  let value = host.trim().toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) {
    value = value.slice(1, -1);
  }
  return value.replace(/\.+$/, '');
}

export function normaliseMacAddress(mac: unknown): string | undefined {
  if (typeof mac !== 'string') {
    return undefined;
  }
  const trimmed = mac.trim();
  if (!MAC_ADDRESS_PATTERN.test(trimmed)) {
    return undefined;
  }
  const upper = trimmed.toUpperCase();
  if (upper === '00:00:00:00:00:00' || upper === 'FF:FF:FF:FF:FF:FF') {
    return undefined;
  }
  return upper;
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(p => !Number.isInteger(p) || p < 0 || p > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 10) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  return false;
}

function isLocalIpv6(ip: string): boolean {
  const withoutZone = ip.split('%')[0].toLowerCase();
  if (isIP(withoutZone) !== 6) {
    return false;
  }
  if (withoutZone === '::' || withoutZone === '::1') {
    return false;
  }
  // Reject IPv4-mapped IPv6 unless the embedded IPv4 address is RFC1918.
  if (withoutZone.startsWith('::ffff:')) {
    const mapped = withoutZone.slice('::ffff:'.length);
    return isIP(mapped) === 4 && isPrivateIpv4(mapped);
  }
  const firstGroup = withoutZone.split(':')[0];
  if (firstGroup === '') {
    return false;
  }
  const firstHextet = Number.parseInt(firstGroup, 16);
  if (!Number.isFinite(firstHextet)) {
    return false;
  }
  // Link-local fe80::/10 or Unique Local fc00::/7.
  const isLinkLocal = (firstHextet & 0xffc0) === 0xfe80;
  const isUniqueLocal = (firstHextet & 0xfe00) === 0xfc00;
  return isLinkLocal || isUniqueLocal;
}

/**
 * True when an mDNS-advertised host is a safe local-network target: either a
 * `.local` hostname or a private/local IP address (RFC1918 IPv4, ULA/link-local IPv6).
 * Rejects loopback, unspecified, cloud metadata, and external/public targets.
 */
export function isSafeDiscoveredHost(host: string): boolean {
  if (typeof host !== 'string' || host.trim() === '' || hasControlOrWhitespace(host)) {
    return false;
  }
  const normalised = normaliseHost(host);
  if (normalised === '' || normalised.length > 253) {
    return false;
  }
  const withoutZone = normalised.split('%')[0];
  const ipVersion = isIP(withoutZone);
  if (ipVersion === 4) {
    return isPrivateIpv4(withoutZone);
  }
  if (ipVersion === 6) {
    return isLocalIpv6(normalised);
  }
  return HOSTNAME_PATTERN.test(normalised) && normalised.endsWith('.local');
}

export type DeviceConfigValidation =
  | { ok: true; config: DeviceConfig }
  | { ok: false; reason: string };

export function validateDeviceConfig(raw: unknown): DeviceConfigValidation {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'device entry must be an object' };
  }
  const record = raw as Record<string, unknown>;
  if (typeof record['host'] !== 'string') {
    return { ok: false, reason: 'device host must be a non-empty string' };
  }
  const host = record['host'].trim();
  if (host === '' || hasControlOrWhitespace(host)) {
    return { ok: false, reason: 'device host must be a non-empty string without whitespace or control characters' };
  }
  if (record['port'] !== undefined && !isValidPort(record['port'])) {
    return { ok: false, reason: `invalid port for ${host}: expected an integer between 1 and 65535` };
  }
  const rawKey = record['encryptionKey'];
  let encryptionKey: string | undefined;
  if (rawKey !== undefined) {
    if (typeof rawKey !== 'string') {
      return { ok: false, reason: `invalid encryptionKey for ${host}: expected a base64 string` };
    }
    const trimmedKey = rawKey.trim();
    if (trimmedKey !== '') {
      if (!isValidEncryptionKey(trimmedKey)) {
        return { ok: false, reason: `invalid encryptionKey for ${host}: must be a base64-encoded 32-byte key` };
      }
      encryptionKey = trimmedKey;
    }
  }
  const rawPassword = record['password'];
  const password = typeof rawPassword === 'string' && rawPassword.trim() !== '' ? rawPassword : undefined;

  return {
    ok: true,
    config: {
      ...(raw as DeviceConfig),
      host,
      ...(encryptionKey !== undefined ? { encryptionKey } : { encryptionKey: undefined }),
      ...(password !== undefined ? { password } : { password: undefined }),
    },
  };
}

export function resolveEntityFilter(config: DeviceConfig): EntityFilter {
  return {
    include: toStringArray(config.entities?.include),
    exclude: toStringArray(config.entities?.exclude),
  };
}

export function entityPassesFilter(objectId: string, filter: EntityFilter): boolean {
  if (filter.include.length > 0 && !filter.include.includes(objectId)) {
    return false;
  }

  if (filter.exclude.includes(objectId)) {
    return false;
  }

  return true;
}

export function isStatelessSwitch(objectId: string, config: DeviceConfig): boolean {
  return toStringArray(config.statelessSwitches).includes(objectId);
}

export function resolveClimateConfig(config: DeviceConfig, objectId: string): ClimateEntityConfig {
  const climate = config.climate;
  if (Array.isArray(climate)) {
    return climate.find(c => c !== null && typeof c === 'object' && c.objectId === objectId) ?? {};
  }
  if (climate !== null && typeof climate === 'object' && Object.hasOwn(climate, objectId)) {
    const entry = climate[objectId];
    return entry !== null && typeof entry === 'object' ? entry : {};
  }
  return {};
}

/**
 * Linked entity object id -> object id of the climate entity it is shown on. An
 * entity listed under more than one climate entity stays with the first one.
 */
export function resolveLinkedEntities(config: DeviceConfig): Map<string, string> {
  const owners = new Map<string, string>();
  const climate = config.climate;
  const entries: Array<[string, ClimateEntityConfig | undefined]> = Array.isArray(climate)
    ? climate.filter(c => typeof c?.objectId === 'string').map(c => [c.objectId as string, c])
    : Object.entries(climate ?? {});
  for (const [climateObjectId, options] of entries) {
    // A hand-edited config.json can hold anything here; only a list of strings counts.
    const linked: unknown = options?.linked;
    if (!Array.isArray(linked)) {
      continue;
    }
    for (const objectId of linked) {
      if (typeof objectId !== 'string') {
        continue;
      }
      const id = objectId.trim();
      if (id !== '' && id !== climateObjectId && !owners.has(id)) {
        owners.set(id, climateObjectId);
      }
    }
  }
  return owners;
}
