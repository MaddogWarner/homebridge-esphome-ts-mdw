import Bonjour from 'bonjour-service';
import type { EventEmitter } from 'node:events';
import type { Logger } from 'homebridge';
import { isSafeDiscoveredHost, isValidPort, normaliseHost } from './config.js';
import { DEFAULT_PORT } from './settings.js';

export interface DiscoveredDevice {
  host: string;
  port: number;
  name: string;
  addresses: string[];
}

export type DiscoveryCallback = (device: DiscoveredDevice) => void;

type BonjourInstance = InstanceType<typeof Bonjour>;
type BonjourBrowser = ReturnType<BonjourInstance['find']>;
type BonjourService = Parameters<NonNullable<Parameters<BonjourInstance['find']>[1]>>[0];

const MIN_DISCOVERED_PORT = 1024;

export function selectDiscoveredTarget(service: {
  host?: string;
  port?: number;
  addresses?: string[];
}): { host: string; port: number; addresses: string[] } | null {
  const validAddresses = (service.addresses ?? [])
    .filter((addr): addr is string => typeof addr === 'string' && isSafeDiscoveredHost(addr))
    .map(normaliseHost);

  const candidateHost = typeof service.host === 'string' && isSafeDiscoveredHost(service.host)
    ? normaliseHost(service.host)
    : (validAddresses[0] ?? '');

  if (candidateHost === '') {
    return null;
  }

  const rawPort = service.port ?? DEFAULT_PORT;
  if (!isValidPort(rawPort) || rawPort < MIN_DISCOVERED_PORT) {
    return null;
  }

  return { host: candidateHost, port: rawPort, addresses: validAddresses };
}

export class ESPHomeDiscovery {
  private readonly bonjour: BonjourInstance;
  private browser: BonjourBrowser | null = null;

  constructor(private readonly log: Logger) {
    this.bonjour = new Bonjour({}, (err: unknown) => {
      this.log.warn(`mDNS error: ${err instanceof Error ? err.message : String(err)}`);
    });

    // bonjour-service creates a multicast-dns EventEmitter without attaching an
    // 'error' listener; attach one so socket faults (e.g. EACCES/EADDRINUSE) do
    // not terminate Homebridge with an unhandled error event.
    const internal = this.bonjour as unknown as { server?: { mdns?: EventEmitter } };
    internal.server?.mdns?.on('error', (err: unknown) => {
      this.log.warn(`mDNS socket error: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  start(onDevice: DiscoveryCallback): void {
    this.browser = this.bonjour.find(
      { type: 'esphomelib', protocol: 'tcp' },
      (service: BonjourService) => {
        try {
          const target = selectDiscoveredTarget(service);
          if (target === null) {
            this.log.warn(
              `mDNS: ignoring ESPHome advertisement "${service.name}" with unsafe or invalid host/port.`,
            );
            return;
          }

          this.log.info(`mDNS: discovered ESPHome device "${service.name}" at ${target.host}:${target.port}`);
          onDevice({
            host: target.host,
            port: target.port,
            name: service.name,
            addresses: target.addresses,
          });
        } catch (err) {
          this.log.warn(`mDNS discovery callback error: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    );
    this.browser.start();
    this.log.debug('mDNS discovery started (_esphomelib._tcp)');
  }

  stop(): void {
    try {
      this.browser?.stop();
      this.bonjour.destroy();
    } catch (err) {
      this.log.warn(`mDNS shutdown error: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.log.debug('mDNS discovery stopped');
  }
}
