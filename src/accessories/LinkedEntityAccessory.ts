import type { PlatformAccessory, Service } from 'homebridge';
import { BaseAccessory } from './BaseAccessory.js';
import type { ESPHomePlatform } from '../platform.js';
import type { SwitchStateData } from './SwitchAccessory.js';

/** Switch or button entity shown on its climate entity's accessory (climate `linked` option). */
export interface LinkedEntityInfo {
  type: 'switch' | 'button';
  objectId: string;
  name?: string;
}

// HomeKit has no "press" service, so a linked button is a Switch that presses
// the ESPHome button and turns itself off again.
export const MOMENTARY_RESET_MS = 1000;

/**
 * Drives one linked switch or button as a Switch service on the climate
 * accessory. It owns only that service and never touches the accessory context,
 * which still describes the climate entity.
 */
export class LinkedEntityAccessory extends BaseAccessory {
  private readonly service: Service;
  private state = false;
  private resetTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    platform: ESPHomePlatform,
    accessory: PlatformAccessory,
    private readonly entity: LinkedEntityInfo,
  ) {
    super(platform, accessory);

    const C = this.Characteristic;
    const subtype = linkedSubtype(entity);
    const label = entity.name || entity.objectId;
    this.service = accessory.getServiceById(this.Service.Switch, subtype)
      ?? accessory.addService(this.Service.Switch, label, subtype);
    if (!this.service.testCharacteristic(C.ConfiguredName)) {
      this.service.addOptionalCharacteristic(C.ConfiguredName);
      this.service.setCharacteristic(C.ConfiguredName, label);
    }

    const primary = accessory.getService(this.Service.Thermostat) ?? accessory.getService(this.Service.HeaterCooler);
    primary?.addLinkedService(this.service);

    const on = this.service.getCharacteristic(C.On);
    if (entity.type === 'button') {
      this.service.updateCharacteristic(C.On, false);
      on.onGet(() => this.resetTimer !== null)
        .onSet(async (value) => {
          if (!value) {
            return;
          }
          this.platform.getDeviceRef(accessory)?.sendButtonCommand(entity.objectId);
          this.clearResetTimer();
          this.resetTimer = setTimeout(() => {
            this.resetTimer = null;
            this.service.updateCharacteristic(C.On, false);
          }, MOMENTARY_RESET_MS);
        });
    } else {
      on.onGet(() => this.state)
        .onSet(async (value) => {
          this.state = value as boolean;
          this.platform.getDeviceRef(accessory)?.sendSwitchCommand(entity.objectId, this.state);
        });
    }
  }

  handleStateUpdate(data: unknown): void {
    if (this.entity.type !== 'switch') {
      return;
    }
    this.state = (data as SwitchStateData).state ?? false;
    this.service.updateCharacteristic(this.Characteristic.On, this.state);
  }

  destroy(): void {
    this.clearResetTimer();
  }

  private clearResetTimer(): void {
    if (this.resetTimer) {
      clearTimeout(this.resetTimer);
      this.resetTimer = null;
    }
  }
}

/** Service subtype of a linked entity: the plugin's usual "{type}-{object_id}". */
export function linkedSubtype(entity: { type: string; objectId: string }): string {
  return `${entity.type}-${entity.objectId}`;
}

/** True for services created by LinkedEntityAccessory. */
export function isLinkedSubtype(subtype: string | undefined): boolean {
  return subtype !== undefined && (subtype.startsWith('switch-') || subtype.startsWith('button-'));
}
