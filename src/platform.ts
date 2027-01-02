import type {
  API,
  Characteristic,
  DynamicPlatformPlugin,
  Logger,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from 'homebridge';
import { ESPHomeDevice, type DeviceRef } from './device.js';
import { ESPHomeDiscovery, type DiscoveredDevice } from './discovery.js';
import {
  entityPassesFilter,
  isSafeDiscoveredHost,
  isStatelessSwitch,
  isValidPort,
  normaliseHost,
  normaliseMacAddress,
  resolveClimateConfig,
  validateDeviceConfig,
  type DeviceConfig,
  type EntityFilter,
  type ESPHomePlatformConfig,
} from './config.js';
import { MAX_DISCOVERED_DEVICES, PLATFORM_NAME, PLUGIN_NAME } from './settings.js';
import { createAccessory, type ESPHomeEntityInfo } from './accessories/AccessoryFactory.js';
import {
  LinkedEntityAccessory,
  isLinkedSubtype,
  linkedSubtype,
  type LinkedEntityInfo,
} from './accessories/LinkedEntityAccessory.js';
import type { BaseAccessory } from './accessories/BaseAccessory.js';

export class ESPHomePlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;
  public readonly platformConfig: ESPHomePlatformConfig;

  private readonly cachedAccessories: PlatformAccessory[] = [];
  private readonly accessoryControllers = new Map<string, BaseAccessory>();
  // Keyed by normaliseHost(host) so hostname casing, trailing dots, and IPv6
  // brackets resolve consistently across config, mDNS discovery, and caching.
  private readonly devices = new Map<string, ESPHomeDevice>();
  private readonly configuredHosts = new Set<string>();
  private readonly discoveredHosts = new Set<string>();
  private discoveryCapWarned = false;
  private readonly deviceInfo = new Map<string, { name?: string; esphomeVersion?: string; model?: string; macAddress?: string }>();
  // Live device ref per accessory. Kept here (not in accessory.context) because
  // Homebridge JSON-serialises context to disk and an ESPHomeDevice is circular.
  private readonly deviceRefs = new WeakMap<PlatformAccessory, DeviceRef>();
  private discovery: ESPHomeDiscovery | null = null;

  constructor(
    public readonly log: Logger,
    config: PlatformConfig,
    public readonly api: API,
  ) {
    this.Service = this.api.hap.Service;
    this.Characteristic = this.api.hap.Characteristic;
    this.platformConfig = config as unknown as ESPHomePlatformConfig;

    this.log.debug('ESPHomePlatform initialising');

    this.api.on('didFinishLaunching', () => {
      this.log.debug('didFinishLaunching');
      this.discoverDevices();
    });

    this.api.on('shutdown', () => {
      this.log.debug('Shutdown: cleaning up');
      for (const dev of this.devices.values()) {
        dev.destroy();
      }
      this.discovery?.stop();
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.log.info('Restoring cached accessory:', accessory.displayName);
    this.cachedAccessories.push(accessory);
  }

  getDeviceRef(accessory: PlatformAccessory): DeviceRef | undefined {
    return this.deviceRefs.get(accessory);
  }

  registerEntityAccessory(
    device: DeviceRef & { config: DeviceConfig },
    entity: ESPHomeEntityInfo,
    filter: EntityFilter,
    buttonIndex: number,
  ): string | undefined {
    if (!entityPassesFilter(entity.objectId, filter)) {
      this.log.debug(`Entity ${entity.type}-${entity.objectId} filtered out.`);
      return undefined;
    }

    const entityId = `${entity.type}-${entity.objectId}`;
    const statelessSwitch = entity.type === 'switch' && isStatelessSwitch(entity.objectId, device.config);
    const programmableEntity = entity.type === 'button' || statelessSwitch;
    const uuidSeed = programmableEntity
      ? `${device.config.host}-buttons`
      : `${device.config.host}-${entityId}`;
    const uuid = this.api.hap.uuid.generate(uuidSeed);
    const entityDisplayName = entity.name || entity.objectId;
    const accessoryDisplayName = programmableEntity
      ? (device.config.name ?? `${device.config.host} Buttons`)
      : entityDisplayName;

    let accessory = this.cachedAccessories.find(a => a.UUID === uuid);

    if (accessory) {
      this.log.debug(`Restoring entity ${entityId}`);
      this.updateAccessoryContext(accessory, device, entity, entityId, entityDisplayName);
      this.api.updatePlatformAccessories([accessory]);
    } else {
      this.log.debug(`Registering new entity ${entityId}`);
      accessory = new this.api.platformAccessory(accessoryDisplayName, uuid);
      this.updateAccessoryContext(accessory, device, entity, entityId, entityDisplayName);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.cachedAccessories.push(accessory);
    }

    const controllerKey = `${uuid}-${entityId}`;
    this.accessoryControllers.get(controllerKey)?.destroy();

    const acc = createAccessory(
      this,
      accessory,
      entity,
      filter,
      device.config.statelessSwitches ?? [],
      buttonIndex,
      entity.type === 'climate' ? resolveClimateConfig(device.config, entity.objectId) : undefined,
    );
    if (acc !== null) {
      this.accessoryControllers.set(controllerKey, acc);
      device.registerAccessory(entity.key, acc);
    }

    return uuid;
  }

  /**
   * Show switch and button entities on their climate entity's accessory (climate
   * `linked` option). The climate accessory keeps its UUID and context; only
   * services are added. The device does not register linked entities on their
   * own, so a cached standalone accessory is pruned by reconcileDeviceAccessories.
   * A linked button's old service in the Buttons accessory is removed here, since
   * that accessory stays claimed while it has other buttons. With `prune`,
   * services of entities that are no longer linked are removed as well.
   */
  linkClimateEntities(
    device: DeviceRef & { config: DeviceConfig },
    climate: ESPHomeEntityInfo,
    linked: ReadonlyArray<ESPHomeEntityInfo & LinkedEntityInfo>,
    prune: boolean,
  ): void {
    const host = device.config.host;
    const uuid = this.api.hap.uuid.generate(`${host}-${climate.type}-${climate.objectId}`);
    const accessory = this.cachedAccessories.find(a => a.UUID === uuid);
    if (!accessory) {
      if (linked.length > 0) {
        throw new Error(`climate accessory ${climate.type}-${climate.objectId} is not registered`);
      }
      return;
    }

    const buttonsUuid = this.api.hap.uuid.generate(`${host}-buttons`);
    const buttons = this.cachedAccessories.find(a => a.UUID === buttonsUuid);
    let buttonsChanged = false;
    const keep = new Set<string>();

    for (const entity of linked) {
      const subtype = linkedSubtype(entity);
      keep.add(subtype);

      const oldButton = buttons?.getServiceById(this.Service.StatelessProgrammableSwitch, subtype);
      if (buttons && oldButton) {
        buttons.removeService(oldButton);
        buttonsChanged = true;
      }
      this.destroyController(`${buttonsUuid}-${subtype}`);

      const controllerKey = `${uuid}-${subtype}`;
      this.destroyController(controllerKey);
      const controller = new LinkedEntityAccessory(this, accessory, entity);
      this.accessoryControllers.set(controllerKey, controller);
      device.registerAccessory(entity.key, controller);
    }

    let climateChanged = linked.length > 0;
    if (prune) {
      for (const service of [...accessory.services]) {
        if (service.UUID === this.Service.Switch.UUID && isLinkedSubtype(service.subtype) && !keep.has(service.subtype as string)) {
          this.destroyController(`${uuid}-${service.subtype as string}`);
          accessory.removeService(service);
          climateChanged = true;
        }
      }
    }

    const changed = [
      ...(climateChanged ? [accessory] : []),
      ...(buttons && buttonsChanged ? [buttons] : []),
    ];
    if (changed.length > 0) {
      this.api.updatePlatformAccessories(changed);
    }
  }

  private destroyController(key: string): void {
    const controller = this.accessoryControllers.get(key);
    if (controller) {
      controller.destroy();
      this.accessoryControllers.delete(key);
    }
  }

  updateDeviceContext(
    host: string,
    info: { name?: string; esphomeVersion?: string; model?: string; macAddress?: string },
  ): void {
    const key = normaliseHost(host);
    const validMac = normaliseMacAddress(info.macAddress);
    this.deviceInfo.set(key, {
      ...info,
      macAddress: validMac,
    });

    for (const acc of this.cachedAccessories) {
      const accHost = acc.context['host'];
      if (typeof accHost === 'string' && normaliseHost(accHost) === key) {
        acc.context['deviceModel'] = info.model ?? 'ESP32';
        acc.context['deviceMac'] = validMac ?? acc.UUID;
        acc.context['firmwareVersion'] = info.esphomeVersion ?? '1.0.0';
      }
    }
  }

  private discoverDevices(): void {
    const rawDevices: unknown = this.platformConfig.devices;
    const rawList = Array.isArray(rawDevices) ? rawDevices : [];
    if (rawDevices !== undefined && !Array.isArray(rawDevices)) {
      this.log.error('Invalid configuration: "devices" must be an array; skipping configured devices.');
    }

    for (const rawEntry of rawList) {
      const result = validateDeviceConfig(rawEntry);
      if (!result.ok) {
        this.log.error(`Skipping invalid device configuration: ${result.reason}`);
        continue;
      }
      this.configuredHosts.add(normaliseHost(result.config.host));
      this.connectDevice(result.config, false);
    }

    if (this.platformConfig.discovery !== false) {
      this.discovery = new ESPHomeDiscovery(this.log);
      this.discovery.start((discovered) => {
        this.handleDiscoveredDevice(discovered);
      });
    }
  }

  /**
   * Connects an auto-discovered mDNS device if it is not already configured or
   * active and the discovery cap has not been reached.
   */
  handleDiscoveredDevice(discovered: DiscoveredDevice): void {
    if (!isSafeDiscoveredHost(discovered.host) || !isValidPort(discovered.port)) {
      this.log.warn(`Ignoring discovered device "${discovered.name}" with unsafe host or invalid port.`);
      return;
    }

    // A configured device may be listed by IP while mDNS advertises it by
    // hostname (or vice versa). Normalise and match every resolved identity
    // so we do not open a second, keyless connection to it.
    const hostKey = normaliseHost(discovered.host);
    const identities = [hostKey, ...discovered.addresses.map(normaliseHost)];
    const alreadyKnown = identities.some(id => this.configuredHosts.has(id) || this.devices.has(id));
    if (alreadyKnown) {
      return;
    }

    if (this.discoveredHosts.size >= MAX_DISCOVERED_DEVICES) {
      if (!this.discoveryCapWarned) {
        this.discoveryCapWarned = true;
        this.log.warn(
          `mDNS discovery limit (${MAX_DISCOVERED_DEVICES}) reached; ignoring additional unconfigured devices.`,
        );
      }
      return;
    }

    this.log.info(`Auto-discovered: ${discovered.name} at ${hostKey}:${discovered.port}`);
    this.discoveredHosts.add(hostKey);
    this.connectDevice({ host: hostKey, port: discovered.port, name: discovered.name }, true);
  }

  private connectDevice(config: DeviceConfig, discovered: boolean): void {
    const key = normaliseHost(config.host);
    if (this.devices.has(key)) {
      return;
    }

    const device = new ESPHomeDevice(this, config, this.log, undefined, {
      discovered,
      onEvict: () => {
        this.devices.delete(key);
        this.deviceInfo.delete(key);
        this.discoveredHosts.delete(key);
      },
    });
    this.devices.set(key, device);
    device.connect();
  }

  // Remove cached accessories a device no longer advertises. Called only after a
  // device reports a complete entity list without registration failures, so it never has
  // its accessories pruned on an incomplete pass. This subsumes the old stateful->stateless switch
  // cleanup and also covers renamed/excluded entities and host-identity drift.
  reconcileDeviceAccessories(host: string, claimedUuids: ReadonlySet<string>, prune = true): void {
    if (!prune) {
      return;
    }
    const stale = this.cachedAccessories.filter(
      accessory => this.accessoryBelongsToDevice(accessory, host) && !claimedUuids.has(accessory.UUID),
    );
    if (stale.length === 0) {
      return;
    }

    for (const accessory of stale) {
      this.log.info(`Removing stale accessory: ${accessory.displayName}`);
      for (const [key, controller] of this.accessoryControllers) {
        if (key.startsWith(`${accessory.UUID}-`)) {
          controller.destroy();
          this.accessoryControllers.delete(key);
        }
      }
      const index = this.cachedAccessories.indexOf(accessory);
      if (index >= 0) {
        this.cachedAccessories.splice(index, 1);
      }
    }

    this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
  }

  private accessoryBelongsToDevice(accessory: PlatformAccessory, host: string): boolean {
    const hostKey = normaliseHost(host);
    const accessoryHost = accessory.context['host'];
    if (typeof accessoryHost === 'string' && normaliseHost(accessoryHost) === hostKey) {
      return true;
    }
    // Cross-identity orphan: the same physical device previously stored under a
    // different host string (e.g. mDNS hostname vs configured IP). Only
    // explicitly configured devices may reclaim cross-host orphans by MAC,
    // never unauthenticated auto-discovered peers, and never from an active device.
    const callerDevice = this.devices.get(hostKey);
    if (callerDevice?.isDiscovered === true) {
      return false;
    }
    if (typeof accessoryHost === 'string' && this.devices.has(normaliseHost(accessoryHost))) {
      return false;
    }
    const mac = normaliseMacAddress(this.deviceInfo.get(hostKey)?.macAddress);
    const accessoryMac = normaliseMacAddress(accessory.context['deviceMac']);
    if (mac === undefined || accessoryMac === undefined) {
      return false;
    }
    return accessoryMac === mac;
  }

  private updateAccessoryContext(
    accessory: PlatformAccessory,
    device: DeviceRef & { config: DeviceConfig },
    entity: ESPHomeEntityInfo,
    entityId: string,
    displayName: string,
  ): void {
    this.deviceRefs.set(accessory, device);
    accessory.context['entityId'] = entityId;
    accessory.context['entityType'] = entity.type;
    accessory.context['entityObjectId'] = entity.objectId;
    accessory.context['displayName'] = displayName;
    accessory.context['host'] = device.config.host;

    const info = this.deviceInfo.get(normaliseHost(device.config.host));
    if (info) {
      accessory.context['deviceModel'] = info.model ?? 'ESP32';
      accessory.context['deviceMac'] = info.macAddress ?? accessory.UUID;
      accessory.context['firmwareVersion'] = info.esphomeVersion ?? '1.0.0';
    }
  }
}
