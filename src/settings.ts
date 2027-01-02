export const PLATFORM_NAME = 'ESPHomeMDW';
export const PLUGIN_NAME = 'homebridge-esphome-ts-mdw';

export const DEFAULT_PORT = 6053;
export const MIN_RECONNECT_INTERVAL = 5;
export const DEFAULT_RECONNECT_INTERVAL = 30;
export const MAX_RECONNECT_INTERVAL = 300;

// Allow grouped button entities beyond a single bridge's accessory capacity,
// while bounding registration work per device. Normal fixtures use two entities.
export const MAX_ENTITIES_PER_DEVICE = 256;

// Bound auto-discovered mDNS devices and failed initial reconnects so forged
// advertisements cannot exhaust memory, timers, or HomeKit accessory slots.
export const MAX_DISCOVERED_DEVICES = 32;
export const MAX_DISCOVERED_CONNECT_ATTEMPTS = 5;
