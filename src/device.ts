import { EspHomeClient, entityId, type CommandFor, type DeviceInfo, type ENTITY_SCHEMAS, type EspHomeClientOptions } from 'esphome-client';
import type { Entity } from 'esphome-client';
import type { Logger } from 'homebridge';
import type { ESPHomePlatform } from './platform.js';
import {
  entityPassesFilter,
  isStatelessSwitch,
  isValidEncryptionKey,
  isValidPort,
  resolveEntityFilter,
  resolveLinkedEntities,
  resolveReconnectInterval,
  type DeviceConfig,
  type EntityFilter,
} from './config.js';
import type { LinkedEntityInfo } from './accessories/LinkedEntityAccessory.js';
import type { BaseAccessory } from './accessories/BaseAccessory.js';
import {
  DEFAULT_PORT,
  MAX_DISCOVERED_CONNECT_ATTEMPTS,
  MAX_ENTITIES_PER_DEVICE,
  MAX_RECONNECT_INTERVAL,
} from './settings.js';

// esphome-client 2.x derives every command shape from ENTITY_SCHEMAS rather than
// exposing per-entity `send*Command` wrappers, so the option types come from the
// schema table instead of `Parameters<>` on a method that no longer exists.
type CommandOptionsFor<T extends keyof typeof ENTITY_SCHEMAS> = CommandFor<(typeof ENTITY_SCHEMAS)[T]>;

export type LightCommandOptions = CommandOptionsFor<'light'>;
export type ClimateCommandOptions = CommandOptionsFor<'climate'>;

// Injection seam for tests: lets a suite drive the event and command surface
// without opening a socket. Production always takes the default.
export type ClientFactory = (options: EspHomeClientOptions) => EspHomeClient;

const defaultClientFactory: ClientFactory = (options) => new EspHomeClient(options);

// Commands take the entity's ESPHome object id, not the "{type}-{object_id}"
// composite the platform stores for display and service subtypes. esphome-client
// 2.x mints branded entity ids through `entityId()`, which lowercases as it
// builds; re-using a hand-built composite would skip that and silently miss any
// device whose object id is not already lowercase.
export interface DeviceRef {
  registerAccessory(entityKey: number, acc: BaseAccessory): void;
  sendSwitchCommand(objectId: string, state: boolean): void;
  sendLightCommand(objectId: string, opts: LightCommandOptions): void;
  sendClimateCommand(objectId: string, opts: ClimateCommandOptions): void;
  sendButtonCommand(objectId: string): void;
}

export interface ESPHomeDeviceOptions {
  /** True when created from unauthenticated mDNS discovery rather than config.json. */
  discovered?: boolean;
  /** Called if an auto-discovered device gives up after repeated initial connect failures. */
  onEvict?: () => void;
}

export class ESPHomeDevice implements DeviceRef {
  private client: EspHomeClient | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private currentReconnectDelay: number;
  private destroyed = false;
  private encryptionVerified = false;
  private hasConnected = false;
  private failedInitialAttempts = 0;
  private readonly requiresEncryption: boolean;
  // Keyed by the numeric entity key, not the id string: esphome-client emits
  // state events with `.entity` set to the friendly name (e.g. "Panel Switch 1")
  // rather than the "{type}-{object_id}" id, but `.key` is stable across both
  // the entity list and every state event.
  private readonly accessories = new Map<number, BaseAccessory>();
  private readonly entityFilter: EntityFilter;
  // esphome-client 2.x returns a Disposable from `on()` instead of the client.
  // connect() runs again on every reconnect, so without disposing these the
  // listener set grows once per attempt.
  private subscriptions: Disposable[] = [];
  // Problems with the climate `linked` option are reported once per device, not on every reconnect.
  private readonly linkWarnings = new Set<string>();

  constructor(
    private readonly platform: ESPHomePlatform,
    public readonly config: DeviceConfig,
    private readonly log: Logger,
    private readonly createClient: ClientFactory = defaultClientFactory,
    private readonly deviceOptions: ESPHomeDeviceOptions = {},
  ) {
    this.entityFilter = resolveEntityFilter(config);
    this.currentReconnectDelay = this.baseReconnectDelay();
    this.requiresEncryption = typeof config.encryptionKey === 'string' && config.encryptionKey.trim() !== '';
  }

  get isDiscovered(): boolean {
    return this.deviceOptions.discovered === true;
  }

  get isEncryptedSession(): boolean {
    return this.encryptionVerified;
  }

  connect(): void {
    if (this.destroyed) {
      return;
    }

    const trimmedKey = typeof this.config.encryptionKey === 'string' ? this.config.encryptionKey.trim() : '';
    const trimmedPassword = typeof this.config.password === 'string' ? this.config.password.trim() : '';

    if (trimmedKey !== '' && !isValidEncryptionKey(trimmedKey)) {
      this.log.error(
        `Refusing to connect to ${this.config.host}: encryptionKey must be a base64-encoded 32-byte key.`,
      );
      return;
    }

    if (trimmedKey === '' && trimmedPassword !== '') {
      this.log.error(
        `Refusing to connect to ${this.config.host}: legacy password authentication is not supported by `
          + 'esphome-client. Configure Noise encryption (encryptionKey) instead.',
      );
      return;
    }

    // scheduleReconnect() calls back into connect() on the same instance, so drop
    // the previous client's listeners before wiring up a fresh set.
    this.disposeSubscriptions();
    this.encryptionVerified = false;

    const options: EspHomeClientOptions = {
      host: this.config.host,
      port: isValidPort(this.config.port) ? this.config.port : DEFAULT_PORT,
      clientId: 'homebridge-esphome-ts-mdw',
      logger: this.log,
      // esphome-client 2.x auto-reconnects by default. This plugin already owns a
      // reconnect loop driven by the user-facing `reconnectInterval` setting, and
      // running both would leave two schedulers racing to re-establish the same
      // connection. Adopting the library's supervisor instead would change what
      // that config option does, so it stays a separate decision.
      reconnect: false,
    };

    if (trimmedKey !== '') {
      options.psk = trimmedKey;
    }

    this.client = this.createClient(options);

    // esphome-client 2.x runs discovery (emitting deviceInfo and entities) before
    // firing `connect(encrypted)` and automatically falls back to plaintext if a
    // peer closes during Noise. When encryptionKey is configured, hold discovery
    // events until `connect` proves the session is actually encrypted.
    let pendingDeviceInfo: DeviceInfo | null = null;
    let pendingEntities: Entity[] | null = null;
    let capWarningLogged = false;

    const applyEntities = (entities: Entity[]): void => {
      const claimedUuids = new Set<string>();
      let registrationFailed = false;
      const truncated = entities.length > MAX_ENTITIES_PER_DEVICE;
      if (truncated && !capWarningLogged) {
        capWarningLogged = true;
        this.log.warn(`Device ${this.config.host}: skipping ${entities.length - MAX_ENTITIES_PER_DEVICE} entities `
          + `above the per-device limit of ${MAX_ENTITIES_PER_DEVICE}`);
      }
      const pass = entities.slice(0, MAX_ENTITIES_PER_DEVICE);
      const linked = this.resolveLinked(pass);
      let buttonIndex = 0;
      for (const entity of pass) {
        // Linked entities still use up their button index, so the indices of the
        // remaining buttons (and automations bound to them) do not shift.
        if (entity.type === 'button' || (entity.type === 'switch' && isStatelessSwitch(entity.objectId, this.config))) {
          buttonIndex++;
        }
        if (linked.linkedKeys.has(entity.key)) {
          continue;
        }
        try {
          const uuid = this.platform.registerEntityAccessory(this, entity, this.entityFilter, buttonIndex);
          if (uuid !== undefined) {
            claimedUuids.add(uuid);
          }
        } catch (error) {
          registrationFailed = true;
          this.log.warn(`Device ${this.config.host}: could not register ${entity.type}-${entity.objectId}: `
            + `${error instanceof Error ? error.message : String(error)}`);
        }
      }
      // Linked entities go on their climate accessory once it is registered.
      const complete = !registrationFailed && !truncated;
      for (const [climate, members] of linked.byClimate) {
        try {
          this.platform.linkClimateEntities(this, climate, members, complete);
        } catch (error) {
          registrationFailed = true;
          this.log.warn(`Device ${this.config.host}: could not link entities to ${climate.type}-${climate.objectId}: `
            + `${error instanceof Error ? error.message : String(error)}`);
        }
      }
      // An incomplete pass cannot prove a cached accessory is stale, so pruning
      // is skipped until a complete pass.
      this.platform.reconcileDeviceAccessories(this.config.host, claimedUuids, !registrationFailed && !truncated);
    };

    this.subscriptions.push(this.client.on('connect', (encrypted) => {
      if (this.requiresEncryption && !encrypted) {
        this.log.error(
          `Refusing unencrypted connection to ${this.config.host}: encryptionKey is configured, `
            + 'but the peer negotiated plaintext.',
        );
        pendingDeviceInfo = null;
        pendingEntities = null;
        this.encryptionVerified = false;
        this.client?.disconnect();
        if (!this.destroyed) {
          this.scheduleReconnect();
        }
        return;
      }

      if (encrypted) {
        this.encryptionVerified = true;
      }
      this.hasConnected = true;
      this.failedInitialAttempts = 0;
      this.log.info(`Connected to ${this.config.host} (encrypted=${encrypted})`);
      this.resetReconnectDelay();

      if (pendingDeviceInfo !== null) {
        const info = pendingDeviceInfo;
        pendingDeviceInfo = null;
        this.platform.updateDeviceContext(this.config.host, info);
      }
      if (pendingEntities !== null) {
        const entities = pendingEntities;
        pendingEntities = null;
        applyEntities(entities);
      }
    }));

    this.subscriptions.push(this.client.on('deviceInfo', (info: DeviceInfo) => {
      if (this.requiresEncryption && !this.encryptionVerified) {
        pendingDeviceInfo = info;
        return;
      }
      this.platform.updateDeviceContext(this.config.host, info);
    }));

    this.subscriptions.push(this.client.on('entities', (entities: Entity[]) => {
      if (this.requiresEncryption && !this.encryptionVerified) {
        pendingEntities = entities;
        return;
      }
      applyEntities(entities);
    }));

    for (const eventType of ['sensor', 'binary_sensor', 'switch', 'light', 'climate', 'button'] as const) {
      this.subscriptions.push(this.client.on(eventType, (data) => {
        if (this.requiresEncryption && !this.encryptionVerified) {
          return;
        }
        try {
          this.accessories.get(data.key)?.handleStateUpdate(data);
        } catch (error) {
          this.log.warn(`Device ${this.config.host}: could not update ${eventType} key ${data.key}: `
            + `${error instanceof Error ? error.message : String(error)}`);
        }
      }));
    }

    this.subscriptions.push(this.client.on('disconnect', (reason) => {
      this.encryptionVerified = false;
      pendingDeviceInfo = null;
      pendingEntities = null;
      this.log.warn(`Disconnected from ${this.config.host}: ${reason ?? 'unknown reason'}`);
      if (!this.destroyed) {
        this.scheduleReconnect();
      }
    }));

    Promise.resolve(this.client.connect()).catch((error: unknown) => {
      this.encryptionVerified = false;
      this.log.warn(`Could not connect to ${this.config.host}: ${error instanceof Error ? error.message : String(error)}`);
      if (!this.destroyed) {
        this.scheduleReconnect();
      }
    });
  }

  /**
   * Resolves the climate `linked` option against this pass: which entities are
   * shown on which climate entity. Every registered climate entity is listed, so
   * the platform can also drop services of entities that are no longer linked.
   */
  private resolveLinked(pass: Entity[]): {
    linkedKeys: Set<number>;
    byClimate: Map<Entity, Array<Entity & LinkedEntityInfo>>;
  } {
    const linkedKeys = new Set<number>();
    const byClimate = new Map<Entity, Array<Entity & LinkedEntityInfo>>();
    // Object ids are only unique within an entity type (switch.power and
    // sensor.power can coexist), so each lookup is limited to the types it needs.
    const climates = new Map<string, Entity>();
    const linkable = new Map<string, Entity[]>();
    const otherTypes = new Map<string, string>();

    for (const entity of pass) {
      if (entity.type === 'climate') {
        if (entityPassesFilter(entity.objectId, this.entityFilter)) {
          climates.set(entity.objectId, entity);
          byClimate.set(entity, []);
        }
      } else if (entity.type === 'switch' || entity.type === 'button') {
        linkable.set(entity.objectId, [...(linkable.get(entity.objectId) ?? []), entity]);
      } else {
        otherTypes.set(entity.objectId, entity.type);
      }
    }

    for (const [objectId, climateObjectId] of resolveLinkedEntities(this.config)) {
      const climate = climates.get(climateObjectId);
      if (!climate) {
        continue;
      }
      const matches = linkable.get(objectId);
      if (!matches) {
        const otherType = otherTypes.get(objectId);
        this.warnLink(otherType === undefined
          ? `linked entity "${objectId}" of climate ${climateObjectId} was not found on the device`
          : `linked entity "${objectId}" of climate ${climateObjectId} is a ${otherType}; `
            + 'only switch and button entities can be linked');
        continue;
      }
      // An entity hidden through the entity filters stays hidden.
      if (!entityPassesFilter(objectId, this.entityFilter)) {
        this.log.debug(`Linked entity ${objectId} filtered out.`);
        continue;
      }
      // A switch and a button may share an object id; both are linked, and their
      // subtypes ("switch-x" / "button-x") do not clash.
      for (const entity of matches) {
        linkedKeys.add(entity.key);
        byClimate.get(climate)?.push(entity as Entity & LinkedEntityInfo);
      }
    }

    return { linkedKeys, byClimate };
  }

  private warnLink(message: string): void {
    if (!this.linkWarnings.has(message)) {
      this.linkWarnings.add(message);
      this.log.warn(`Device ${this.config.host}: ${message}`);
    }
  }

  registerAccessory(entityKey: number, acc: BaseAccessory): void {
    this.accessories.set(entityKey, acc);
  }

  private canSendCommand(): boolean {
    if (this.client === null) {
      return false;
    }
    if (this.requiresEncryption && !this.encryptionVerified) {
      this.log.warn(`Dropping command for ${this.config.host}: encrypted session is not established.`);
      return false;
    }
    return true;
  }

  sendSwitchCommand(objectId: string, state: boolean): void {
    if (!this.canSendCommand()) {
      return;
    }
    this.client?.command(entityId('switch', objectId), { state });
  }

  sendLightCommand(objectId: string, opts: LightCommandOptions): void {
    if (!this.canSendCommand()) {
      return;
    }
    this.client?.command(entityId('light', objectId), opts);
  }

  sendClimateCommand(objectId: string, opts: ClimateCommandOptions): void {
    if (!this.canSendCommand()) {
      return;
    }
    this.client?.command(entityId('climate', objectId), opts);
  }

  sendButtonCommand(objectId: string): void {
    if (!this.canSendCommand()) {
      return;
    }
    this.client?.command(entityId('button', objectId), {});
  }

  destroy(): void {
    this.destroyed = true;
    this.encryptionVerified = false;

    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    for (const acc of this.accessories.values()) {
      acc.destroy();
    }
    this.accessories.clear();
    this.disposeSubscriptions();
    // With auto-reconnect off, nothing else will close the socket for us.
    this.client?.disconnect();
    this.client = null;
  }

  private disposeSubscriptions(): void {
    for (const sub of this.subscriptions) {
      sub[Symbol.dispose]();
    }
    this.subscriptions = [];
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null) {
      return;
    }

    if (this.deviceOptions.discovered && !this.hasConnected) {
      this.failedInitialAttempts++;
      if (this.failedInitialAttempts >= MAX_DISCOVERED_CONNECT_ATTEMPTS) {
        this.log.warn(
          `Stopping retries for auto-discovered device ${this.config.host} `
            + `after ${MAX_DISCOVERED_CONNECT_ATTEMPTS} failed initial attempts.`,
        );
        this.destroy();
        this.deviceOptions.onEvict?.();
        return;
      }
    }

    this.log.info(`Reconnecting to ${this.config.host} in ${this.currentReconnectDelay / 1000}s`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.client = null;
      this.connect();
    }, this.currentReconnectDelay);
    this.currentReconnectDelay = Math.min(this.currentReconnectDelay * 2, MAX_RECONNECT_INTERVAL * 1000);
  }

  private resetReconnectDelay(): void {
    this.currentReconnectDelay = this.baseReconnectDelay();
  }

  private baseReconnectDelay(): number {
    return resolveReconnectInterval(this.platform.platformConfig.reconnectInterval) * 1000;
  }
}
