// Security regression tests covering Noise downgrade blocking, fail-closed auth,
// mDNS discovery validation & caps, MAC reclamation isolation, config validation,
// and untrusted accessory payload handling.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Accessory, Characteristic, Service, uuid } from '@homebridge/hap-nodejs';
import { MockClient, mockEntityDiscovery } from 'esphome-client/testing';
import {
  isSafeDiscoveredHost,
  isStatelessSwitch,
  isValidEncryptionKey,
  normaliseHost,
  normaliseMacAddress,
  resolveClimateConfig,
  resolveEntityFilter,
  resolveReconnectInterval,
  validateDeviceConfig,
} from '../dist/config.js';
import { selectDiscoveredTarget } from '../dist/discovery.js';
import { ESPHomeDevice } from '../dist/device.js';
import { ESPHomePlatform } from '../dist/platform.js';
import { ClimateAccessory, fanModeToRotationSpeed } from '../dist/accessories/ClimateAccessory.js';
import { SensorAccessory } from '../dist/accessories/SensorAccessory.js';
import { LightAccessory } from '../dist/accessories/LightAccessory.js';
import { MAX_DISCOVERED_CONNECT_ATTEMPTS, MAX_DISCOVERED_DEVICES } from '../dist/settings.js';

const { HomebridgeAPI } = await import(new URL('./api.js', import.meta.resolve('homebridge')));

const VALID_PSK = Buffer.alloc(32, 0xab).toString('base64');
const silentLog = { info() {}, warn() {}, error() {}, debug() {}, log() {} };

function makeClient() {
  const client = new MockClient();
  client.connect = () => {};
  client.populateEntities(mockEntityDiscovery({
    switch: ['relay_1'],
    light: ['lamp'],
    climate: ['ac'],
    button: ['btn'],
  }));
  return client;
}

function makePlatformStub() {
  return {
    platformConfig: {},
    registered: [],
    reconciled: [],
    deviceContexts: [],
    registerEntityAccessory(_device, entity) {
      this.registered.push(entity);
      return `uuid-${entity.objectId}`;
    },
    reconcileDeviceAccessories(host, claimedUuids, prune) {
      this.reconciled.push({ host, claimedUuids: [...claimedUuids], prune });
    },
    linkClimateEntities() {},
    updateDeviceContext(host, info) {
      this.deviceContexts.push({ host, info });
    },
  };
}

describe('Noise downgrade blocking and fail-closed auth', () => {
  it('buffers discovery until connect(true) and rejects connect(false) when encryptionKey is configured', () => {
    const errors = [];
    const log = { ...silentLog, error: msg => errors.push(msg) };
    const platform = makePlatformStub();
    const client = makeClient();
    let disconnected = false;
    const origDisconnect = client.disconnect.bind(client);
    client.disconnect = () => {
      disconnected = true;
      origDisconnect();
    };

    const device = new ESPHomeDevice(platform, { host: '10.0.0.5', encryptionKey: VALID_PSK }, log, () => client);
    device.connect();

    // During handshake, esphome-client emits deviceInfo and entities before connect().
    client.emit('deviceInfo', { name: 'rogue', macAddress: 'AA:BB:CC:DD:EE:FF' });
    client.emit('entities', [{ key: 1, type: 'switch', objectId: 'relay_1', name: 'Relay 1' }]);
    assert.equal(platform.deviceContexts.length, 0);
    assert.equal(platform.registered.length, 0);

    // Commands and state updates are also dropped before encryption is verified.
    let stateUpdates = 0;
    device.registerAccessory(1, { handleStateUpdate() { stateUpdates++; }, destroy() {} });
    client.emit('switch', { key: 1, state: true });
    device.sendSwitchCommand('relay_1', true);
    assert.equal(stateUpdates, 0);
    assert.equal(client.commands.length, 0);

    // Peer downgraded to plaintext: must disconnect and discard buffered discovery.
    client.emit('connect', false);
    assert.equal(disconnected, true);
    assert.equal(platform.deviceContexts.length, 0);
    assert.equal(platform.registered.length, 0);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /Refusing unencrypted connection/);
    device.destroy();
  });

  it('flushes buffered discovery and allows commands once connect(true) confirms encryption', () => {
    const platform = makePlatformStub();
    const client = makeClient();
    const device = new ESPHomeDevice(platform, { host: '10.0.0.5', encryptionKey: VALID_PSK }, silentLog, () => client);
    device.connect();

    client.emit('deviceInfo', { name: 'panel', macAddress: 'AA:BB:CC:DD:EE:FF' });
    client.emit('entities', [{ key: 1, type: 'switch', objectId: 'relay_1', name: 'Relay 1' }]);
    assert.equal(platform.registered.length, 0);

    client.emit('connect', true);
    assert.equal(platform.deviceContexts.length, 1);
    assert.equal(platform.registered.length, 1);

    device.sendSwitchCommand('relay_1', true);
    assert.equal(client.commands.length, 1);

    // After disconnect, commands are blocked again until re-verified.
    client.emit('disconnect', 'closed');
    device.sendSwitchCommand('relay_1', false);
    assert.equal(client.commands.length, 1);
    device.destroy();
  });

  it('fails closed when legacy password is configured without encryptionKey', () => {
    const errors = [];
    const log = { ...silentLog, error: msg => errors.push(msg) };
    let created = false;
    const device = new ESPHomeDevice(
      makePlatformStub(),
      { host: '10.0.0.5', password: 'secret-password' },
      log,
      () => { created = true; return makeClient(); },
    );
    device.connect();
    assert.equal(created, false);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /legacy password authentication is not supported/i);
    assert.doesNotMatch(errors[0], /secret-password/);
    device.destroy();
  });

  it('fails closed without logging the key when encryptionKey is invalid', () => {
    const errors = [];
    const log = { ...silentLog, error: msg => errors.push(msg) };
    let created = false;
    const badKey = 'not-a-32-byte-key-value';
    const device = new ESPHomeDevice(
      makePlatformStub(),
      { host: '10.0.0.5', encryptionKey: badKey },
      log,
      () => { created = true; return makeClient(); },
    );
    device.connect();
    assert.equal(created, false);
    assert.equal(errors.length, 1);
    assert.doesNotMatch(errors[0], /not-a-32-byte-key-value/);
    device.destroy();
  });
});

describe('mDNS discovery validation, normalisation, and caps', () => {
  it('accepts safe local targets and rejects loopback, metadata, external, and privileged ports', () => {
    assert.deepEqual(
      selectDiscoveredTarget({ host: 'Panel-1.LOCAL.', port: 6053, addresses: ['192.168.1.50'] }),
      { host: 'panel-1.local', port: 6053, addresses: ['192.168.1.50'] },
    );
    assert.deepEqual(
      selectDiscoveredTarget({ host: 'evil.example.com', port: 6053, addresses: ['10.0.0.12'] }),
      { host: '10.0.0.12', port: 6053, addresses: ['10.0.0.12'] },
    );
    assert.equal(selectDiscoveredTarget({ host: '127.0.0.1', port: 6053, addresses: [] }), null);
    assert.equal(selectDiscoveredTarget({ host: '::1', port: 6053, addresses: [] }), null);
    assert.equal(selectDiscoveredTarget({ host: '169.254.169.254', port: 6053, addresses: [] }), null);
    assert.equal(selectDiscoveredTarget({ host: '8.8.8.8', port: 6053, addresses: [] }), null);
    assert.equal(selectDiscoveredTarget({ host: 'panel.local', port: 80, addresses: [] }), null);
    assert.equal(selectDiscoveredTarget({ host: 'panel.local', port: 70000, addresses: [] }), null);
    assert.equal(isSafeDiscoveredHost('fd00::1'), true);
    assert.equal(isSafeDiscoveredHost('fe80::1%en0'), true);
    assert.equal(isSafeDiscoveredHost('::ffff:127.0.0.1'), false);
    assert.equal(isSafeDiscoveredHost('panel.local\nfake'), false);
  });

  it('deduplicates normalised hostnames and enforces MAX_DISCOVERED_DEVICES', () => {
    const api = new HomebridgeAPI();
    const platform = new ESPHomePlatform(silentLog, { platform: 'ESPHomeMDW', discovery: false }, api);
    // Seed a configured host with mixed case and trailing dot.
    platform.configuredHosts.add(normaliseHost('Panel-1.Local.'));
    platform.connectDevice = () => { throw new Error('should not connect already-configured host'); };
    platform.handleDiscoveredDevice({ host: 'panel-1.local', port: 6053, name: 'Panel 1', addresses: ['192.168.1.20'] });

    // Now test the cap on fresh hosts.
    let connected = 0;
    platform.connectDevice = (cfg) => {
      connected++;
      platform.devices.set(normaliseHost(cfg.host), { destroy() {} });
    };
    for (let i = 0; i < MAX_DISCOVERED_DEVICES + 5; i++) {
      platform.handleDiscoveredDevice({ host: `10.0.1.${i + 1}`, port: 6053, name: `Dev ${i}`, addresses: [] });
    }
    assert.equal(connected, MAX_DISCOVERED_DEVICES);
  });

  it('evicts an auto-discovered device after repeated failed initial connect attempts', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const platform = makePlatformStub();
    const client = makeClient();
    client.connect = () => Promise.reject(new Error('unreachable'));
    let evicted = false;
    const device = new ESPHomeDevice(
      platform,
      { host: '10.0.0.99' },
      silentLog,
      () => client,
      { discovered: true, onEvict: () => { evicted = true; } },
    );
    device.connect();
    for (let i = 0; i < MAX_DISCOVERED_CONNECT_ATTEMPTS; i++) {
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(300_000);
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(evicted, true);
  });
});

describe('MAC validation and cross-host orphan reclamation isolation', () => {
  it('validates canonical MACs and rejects empty, zero, and broadcast addresses', () => {
    assert.equal(normaliseMacAddress('aa:bb:cc:dd:ee:ff'), 'AA:BB:CC:DD:EE:FF');
    assert.equal(normaliseMacAddress(''), undefined);
    assert.equal(normaliseMacAddress('aa:bb'), undefined);
    assert.equal(normaliseMacAddress('00:00:00:00:00:00'), undefined);
    assert.equal(normaliseMacAddress('FF:FF:FF:FF:FF:FF'), undefined);
  });

  it('prevents an auto-discovered peer from pruning another host via spoofed MAC', () => {
    const api = new HomebridgeAPI();
    const removed = [];
    api.unregisterPlatformAccessories = (_p, _n, accs) => removed.push(...accs);
    const platform = new ESPHomePlatform(silentLog, { platform: 'ESPHomeMDW', discovery: false }, api);

    const victim = new api.platformAccessory('Victim Switch', api.hap.uuid.generate('10.0.0.10-switch-s1'));
    victim.context.host = '10.0.0.10';
    victim.context.deviceMac = 'AA:BB:CC:DD:EE:01';
    platform.configureAccessory(victim);

    // Register a rogue auto-discovered device claiming the victim's MAC.
    const rogue = new ESPHomeDevice(platform, { host: '10.0.0.99' }, silentLog, () => makeClient(), { discovered: true });
    platform.devices.set('10.0.0.99', rogue);
    platform.updateDeviceContext('10.0.0.99', { macAddress: 'AA:BB:CC:DD:EE:01' });

    platform.reconcileDeviceAccessories('10.0.0.99', new Set(), true);
    assert.equal(removed.length, 0);

    // An explicitly configured device with the matching MAC may still reclaim the offline orphan.
    const configured = new ESPHomeDevice(platform, { host: '10.0.0.20' }, silentLog, () => makeClient(), { discovered: false });
    platform.devices.set('10.0.0.20', configured);
    platform.updateDeviceContext('10.0.0.20', { macAddress: 'AA:BB:CC:DD:EE:01' });
    platform.reconcileDeviceAccessories('10.0.0.20', new Set(), true);
    assert.deepEqual(removed, [victim]);
  });
});

describe('config validation and prototype safety', () => {
  it('clamps reconnectInterval to safe bounds', () => {
    assert.equal(resolveReconnectInterval(undefined), 30);
    assert.equal(resolveReconnectInterval(0), 5);
    assert.equal(resolveReconnectInterval(-10), 5);
    assert.equal(resolveReconnectInterval(NaN), 30);
    assert.equal(resolveReconnectInterval(Infinity), 30);
    assert.equal(resolveReconnectInterval(99999999), 300);
    assert.equal(resolveReconnectInterval(60), 60);
  });

  it('rejects non-array entity filters and statelessSwitches instead of substring-matching', () => {
    const filter = resolveEntityFilter({ host: '10.0.0.5', entities: { include: 'btn_1', exclude: 'relay' } });
    assert.deepEqual(filter, { include: [], exclude: [] });
    assert.equal(isStatelessSwitch('b', { host: '10.0.0.5', statelessSwitches: 'btn_1' }), false);
  });

  it('ignores prototype properties in object-form climate config', () => {
    const cfg = { host: '10.0.0.5', climate: { ac: { thermostat: true } } };
    assert.deepEqual(resolveClimateConfig(cfg, 'constructor'), {});
    assert.deepEqual(resolveClimateConfig(cfg, 'toString'), {});
    assert.deepEqual(resolveClimateConfig(cfg, '__proto__'), {});
    assert.deepEqual(resolveClimateConfig(cfg, 'ac'), { thermostat: true });
  });

  it('validates device config entries cleanly without echoing keys', () => {
    assert.equal(validateDeviceConfig(null).ok, false);
    assert.equal(validateDeviceConfig({ host: '' }).ok, false);
    assert.equal(validateDeviceConfig({ host: 'bad host' }).ok, false);
    assert.equal(validateDeviceConfig({ host: '10.0.0.5', port: 0 }).ok, false);
    assert.equal(validateDeviceConfig({ host: '10.0.0.5', port: 65536 }).ok, false);
    const badKey = validateDeviceConfig({ host: '10.0.0.5', encryptionKey: 'short-secret-key' });
    assert.equal(badKey.ok, false);
    if (!badKey.ok) {
      assert.doesNotMatch(badKey.reason, /short-secret-key/);
    }
    assert.equal(isValidEncryptionKey(VALID_PSK), true);
    const good = validateDeviceConfig({ host: ' 10.0.0.5 ', port: 6053, encryptionKey: VALID_PSK });
    assert.equal(good.ok, true);
  });
});

describe('accessory telemetry and trait hardening', () => {
  function makeStubPlatform() {
    return { Service, Characteristic, log: silentLog, api: {}, getDeviceRef: () => undefined };
  }

  it('protects ClimateAccessory against prototype lookups, non-finite numbers, and malformed traits/presets', () => {
    assert.equal(fanModeToRotationSpeed('constructor'), undefined);
    assert.equal(fanModeToRotationSpeed('toString'), undefined);

    const accessory = new Accessory('AC', uuid.generate('sec-climate'));
    accessory.context = { displayName: 'AC', entityObjectId: 'ac' };
    const climate = new ClimateAccessory(
      makeStubPlatform(),
      accessory,
      { visualMinTemperature: 40, visualMaxTemperature: 10, visualTargetTemperatureStep: 0 },
      { fan: true, presets: ['eco', 42, null], customPresets: 'not-an-array' },
    );
    try {
      assert.doesNotThrow(() => {
        climate.handleStateUpdate({
          mode: 'constructor',
          action: 'toString',
          currentTemperature: NaN,
          targetTemperature: Infinity,
          fanMode: 'constructor',
        });
      });
      const hc = accessory.getService(Service.HeaterCooler);
      assert.equal(hc.getCharacteristic(Characteristic.CoolingThresholdTemperature).props.minValue, 16);
      assert.equal(hc.getCharacteristic(Characteristic.CoolingThresholdTemperature).props.maxValue, 30);
    } finally {
      climate.destroy();
    }
  });

  it('clamps SensorAccessory and LightAccessory telemetry and ignores non-finite values', () => {
    const tempAcc = new Accessory('Temp', uuid.generate('sec-temp'));
    tempAcc.context = { displayName: 'Temp', entityObjectId: 't' };
    const temp = new SensorAccessory(makeStubPlatform(), tempAcc, 'temperature');
    temp.handleStateUpdate({ state: 22.5 });
    temp.handleStateUpdate({ state: NaN });
    temp.handleStateUpdate({ state: Infinity });
    assert.equal(tempAcc.getService(Service.TemperatureSensor).getCharacteristic(Characteristic.CurrentTemperature).value, 22.5);
    temp.handleStateUpdate({ state: 500 });
    assert.equal(tempAcc.getService(Service.TemperatureSensor).getCharacteristic(Characteristic.CurrentTemperature).value, 100);

    const lightAcc = new Accessory('Light', uuid.generate('sec-light'));
    lightAcc.context = { displayName: 'Light', entityObjectId: 'l' };
    const light = new LightAccessory(makeStubPlatform(), lightAcc);
    light.handleStateUpdate({ state: true, brightness: 5, red: -10, green: 300, blue: 128 });
    const lb = lightAcc.getService(Service.Lightbulb);
    assert.equal(lb.getCharacteristic(Characteristic.Brightness).value, 100);
    assert.ok(Number.isFinite(lb.getCharacteristic(Characteristic.Hue).value));
    assert.ok(Number.isFinite(lb.getCharacteristic(Characteristic.Saturation).value));
    light.handleStateUpdate({ brightness: NaN, red: NaN, green: 0, blue: 0 });
    assert.equal(lb.getCharacteristic(Characteristic.Brightness).value, 100);
  });
});
