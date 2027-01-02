import type { PlatformAccessory, Service } from 'homebridge';
import { BaseAccessory } from './BaseAccessory.js';
import type { ESPHomePlatform } from '../platform.js';

export interface SensorStateData {
  entity: string;
  state?: number;
  missingState?: boolean;
}

export class SensorAccessory extends BaseAccessory {
  private readonly service: Service;

  constructor(
    platform: ESPHomePlatform,
    accessory: PlatformAccessory,
    private readonly sensorType: 'temperature' | 'humidity',
  ) {
    super(platform, accessory);

    this.service = sensorType === 'temperature'
      ? (accessory.getService(this.Service.TemperatureSensor) ?? accessory.addService(this.Service.TemperatureSensor))
      : (accessory.getService(this.Service.HumiditySensor) ?? accessory.addService(this.Service.HumiditySensor));

    this.service.setCharacteristic(
      this.Characteristic.Name,
      accessory.context['displayName'] as string,
    );
  }

  handleStateUpdate(data: unknown): void {
    const d = data as SensorStateData;
    if (d.missingState || typeof d.state !== 'number' || !Number.isFinite(d.state)) {
      return;
    }

    if (this.sensorType === 'temperature') {
      const clamped = Math.max(-270, Math.min(100, d.state));
      this.service.updateCharacteristic(this.Characteristic.CurrentTemperature, clamped);
    } else {
      const clamped = Math.max(0, Math.min(100, d.state));
      this.service.updateCharacteristic(this.Characteristic.CurrentRelativeHumidity, clamped);
    }
  }
}
