// Regression coverage for the esphome-client 2.x migration.
//
// Runs against the built output in dist/ so the tests exercise the artefact that
// actually ships. MockClient from esphome-client/testing records every command,
// which is what lets us assert on the branded entity ids the plugin mints.

import assert from 'node:assert/strict';
import { describe, it, beforeEach } from 'node:test';

import { MockClient, mockEntityDiscovery } from 'esphome-client/testing';
import { ESPHomeDevice } from '../dist/device.js';

const silentLog = { info() {}, warn() {}, error() {}, debug() {}, log() {} };

// MockClient covers the whole consumer surface except connect(), which is a
// transport concern it has no need for. The device only ever calls it once.
// Since esphome-client 2.1 the mock drops commands for entities it has not
// discovered, as the real client does, so the entities the tests command are
// registered up front.
function makeClient() {
  const client = new MockClient();
  client.connect = () => {};
  client.populateEntities(mockEntityDiscovery({
    switch: ['panel_switch_1'],
    light: ['livingroom_lamp'],
    climate: ['office_hvac'],
    button: ['doorbell'],
  }));
  return client;
}

function makePlatform() {
  return {
    platformConfig: {},
    registered: [],
    reconciled: [],
    deviceContexts: [],
    registerEntityAccessory(device, entity) {
      this.registered.push(entity);
      return `uuid-${entity.objectId}`;
    },
    reconcileDeviceAccessories(host, claimedUuids) {
      this.reconciled.push({ host, claimedUuids: [...claimedUuids] });
    },
    linked: [],
    linkClimateEntities(device, climate, members, prune) {
      this.linked.push({ climate: climate.objectId, members: members.map(e => e.objectId), prune });
    },
    updateDeviceContext(host, info) {
      this.deviceContexts.push({ host, info });
    },
  };
}

function makeDevice(config = { host: '10.0.0.5' }) {
  const platform = makePlatform();
  const client = makeClient();
  const device = new ESPHomeDevice(platform, config, silentLog, () => client);
  return { device, client, platform };
}

describe('command minting', () => {
  let device;
  let client;

  beforeEach(() => {
    ({ device, client } = makeDevice());
    device.connect();
  });

  it('mints a branded switch id from the object id', () => {
    device.sendSwitchCommand('panel_switch_1', true);

    assert.equal(client.commands.length, 1);
    assert.equal(client.commands[0].id, 'switch-panel_switch_1');
    assert.deepEqual(client.commands[0].options, { state: true });
  });

  it('lowercases a mixed-case object id, matching the registry', () => {
    // The pre-2.x plugin built "{type}-{object_id}" by hand and stored it in the
    // accessory context. entityId() lowercases as it mints, so reusing that
    // stored composite would produce "switch-Panel_Switch_1" and silently miss
    // the entity. Commands must be minted from the raw object id instead.
    device.sendSwitchCommand('Panel_Switch_1', false);

    assert.equal(client.commands[0].id, 'switch-panel_switch_1');
  });

  it('mints light commands and preserves the rgb option shape', () => {
    device.sendLightCommand('LivingRoom_Lamp', { state: true, rgb: { r: 1, g: 0.5, b: 0 } });

    assert.equal(client.commands[0].id, 'light-livingroom_lamp');
    assert.deepEqual(client.commands[0].options.rgb, { r: 1, g: 0.5, b: 0 });
  });

  it('mints climate commands', () => {
    device.sendClimateCommand('office_hvac', { mode: 'heat' });

    assert.equal(client.commands[0].id, 'climate-office_hvac');
    assert.deepEqual(client.commands[0].options, { mode: 'heat' });
  });

  it('mints button commands', () => {
    device.sendButtonCommand('doorbell');

    assert.equal(client.commands[0].id, 'button-doorbell');
  });

  it('drops commands issued before connect rather than throwing', () => {
    const { device: fresh } = makeDevice();
    assert.doesNotThrow(() => fresh.sendSwitchCommand('relay', true));
  });
});

describe('entity discovery', () => {
  it('registers every advertised entity and reconciles the claimed set', () => {
    const { device, client, platform } = makeDevice();
    device.connect();

    client.emit('entities', [
      { key: 1, type: 'switch', objectId: 'relay_1', name: 'Relay 1' },
      { key: 2, type: 'light', objectId: 'lamp', name: 'Lamp' },
    ]);

    assert.deepEqual(platform.registered.map(e => e.objectId), ['relay_1', 'lamp']);
    assert.equal(platform.reconciled.length, 1);
    assert.deepEqual(platform.reconciled[0], {
      host: '10.0.0.5',
      claimedUuids: ['uuid-relay_1', 'uuid-lamp'],
    });
  });

  it('forwards device info to the platform', () => {
    const { device, client, platform } = makeDevice();
    device.connect();

    client.emit('deviceInfo', { name: 'panel', model: 'ESP32-S3', macAddress: 'aa:bb' });

    assert.equal(platform.deviceContexts.length, 1);
    assert.equal(platform.deviceContexts[0].info.model, 'ESP32-S3');
  });
});

describe('state routing', () => {
  it('routes a state event to the accessory registered under that key', () => {
    const { device, client } = makeDevice();
    device.connect();

    const seen = [];
    device.registerAccessory(7, { handleStateUpdate: d => seen.push(d), destroy() {} });

    client.emit('switch', { key: 7, state: true });

    assert.equal(seen.length, 1);
    assert.equal(seen[0].state, true);
  });

  it('ignores a state event for an unregistered key', () => {
    const { device, client } = makeDevice();
    device.connect();

    const seen = [];
    device.registerAccessory(7, { handleStateUpdate: d => seen.push(d), destroy() {} });

    assert.doesNotThrow(() => client.emit('switch', { key: 99, state: true }));
    assert.equal(seen.length, 0);
  });
});

describe('subscription lifecycle', () => {
  it('does not accumulate listeners when connect runs again on reconnect', () => {
    // connect() is re-entered by scheduleReconnect() on the same instance. In
    // esphome-client 2.x `on()` returns a Disposable rather than the client, so
    // without explicit disposal each attempt would leave the previous set live
    // and every state event would be handled once per attempt.
    const platform = makePlatform();
    const client = makeClient();
    const device = new ESPHomeDevice(platform, { host: '10.0.0.5' }, silentLog, () => client);

    device.connect();
    device.connect();
    device.connect();

    client.emit('deviceInfo', { name: 'panel' });

    assert.equal(platform.deviceContexts.length, 1,
      'handler fired once per reconnect - previous subscriptions were not disposed');
  });

  it('stops handling events after destroy', () => {
    const { device, client, platform } = makeDevice();
    device.connect();

    device.destroy();
    client.emit('deviceInfo', { name: 'panel' });
    client.emit('entities', [{ key: 1, type: 'switch', objectId: 'relay_1', name: 'Relay 1' }]);

    assert.equal(platform.deviceContexts.length, 0);
    assert.equal(platform.registered.length, 0);
  });

  it('destroys registered accessories on destroy', () => {
    const { device } = makeDevice();
    device.connect();

    let destroyed = false;
    device.registerAccessory(1, { handleStateUpdate() {}, destroy: () => { destroyed = true; } });
    device.destroy();

    assert.equal(destroyed, true);
  });
});

// Additional coverage for per-device lifecycle handling.
import { MAX_ENTITIES_PER_DEVICE } from '../dist/settings.js';
import { ESPHomePlatform } from '../dist/platform.js';
const { HomebridgeAPI } = await import(new URL('./api.js', import.meta.resolve('homebridge')));

function makeLoggedDevice() {
  const warnings = [];
  const infos = [];
  const log = { ...silentLog, warn: message => warnings.push(message), info: message => infos.push(message) };
  const platform = makePlatform();
  const client = makeClient();
  const device = new ESPHomeDevice(platform, { host: '10.0.0.5' }, log, () => client);
  return { device, client, platform, warnings, infos };
}

const relayEntities = count => Array.from({ length: count }, (_, i) => ({
  key: i + 1, type: 'switch', objectId: `relay_${i}`, name: `Relay ${i}`,
}));

const settle = () => new Promise(resolve => setImmediate(resolve));

describe('per-device lifecycle', () => {
  it('keeps running when an entity fails to register', () => {
    const { device, client, platform, warnings } = makeLoggedDevice();
    const reconcile = platform.reconcileDeviceAccessories.bind(platform);
    let prune;
    platform.reconcileDeviceAccessories = (host, claimed, enabled) => {
      prune = enabled;
      reconcile(host, claimed);
    };
    const register = platform.registerEntityAccessory.bind(platform);
    platform.registerEntityAccessory = (dev, entity) => {
      if (entity.key === 2) {
        throw new Error('registration unavailable');
      }
      return register(dev, entity);
    };
    device.connect();
    assert.doesNotThrow(() => client.emit('entities', relayEntities(3)));
    assert.deepEqual(platform.registered.map(e => e.key), [1, 3]);
    assert.deepEqual(platform.reconciled[0].claimedUuids, ['uuid-relay_0', 'uuid-relay_2']);
    assert.equal(prune, false);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /10\.0\.0\.5.*switch-relay_1.*registration unavailable/);
    device.destroy();
  });

  it('preserves cached accessories until a complete registration pass', () => {
    const api = new HomebridgeAPI();
    const removed = [];
    api.unregisterPlatformAccessories = (_plugin, _platform, accessories) => removed.push(...accessories);
    const platform = new ESPHomePlatform(silentLog, { platform: 'ESPHomeMDW' }, api);
    const cached = new api.platformAccessory('Relay', api.hap.uuid.generate('10.0.0.5-switch-relay_0'));
    cached.context.host = '10.0.0.5';
    platform.configureAccessory(cached);
    const client = makeClient();
    const device = new ESPHomeDevice(platform, { host: '10.0.0.5' }, silentLog, () => client);
    api.updatePlatformAccessories = () => { throw new Error('registration unavailable'); };
    device.connect();
    client.emit('entities', relayEntities(1));
    assert.equal(removed.length, 0);
    // A later complete pass can prune an accessory genuinely no longer listed.
    client.emit('entities', []);
    assert.deepEqual(removed, [cached]);
    device.destroy();
  });

  it('bounds each entity pass and preserves cached accessories on a partial pass', () => {
    const { device, client, platform, warnings } = makeLoggedDevice();
    const pruneFlags = [];
    platform.reconcileDeviceAccessories = (_host, _claimed, prune) => pruneFlags.push(prune);
    device.connect();
    for (let pass = 0; pass < 2; pass++) {
      client.emit('entities', relayEntities(MAX_ENTITIES_PER_DEVICE + 10));
      assert.equal(platform.registered.length, MAX_ENTITIES_PER_DEVICE * (pass + 1));
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /skipping 10 entities.*256/);
    }
    client.emit('entities', relayEntities(2));
    assert.equal(platform.registered.length, MAX_ENTITIES_PER_DEVICE * 2 + 2);
    assert.equal(warnings.length, 1);
    assert.deepEqual(pruneFlags, [false, false, true]);
    device.connect();
    client.emit('entities', relayEntities(MAX_ENTITIES_PER_DEVICE + 10));
    assert.equal(warnings.length, 2);
    device.destroy();
  });

  for (const type of ['sensor', 'binary_sensor', 'switch', 'light', 'climate', 'button']) {
    it(`logs a failed ${type} update and handles the next update`, () => {
      const { device, client, warnings } = makeLoggedDevice();
      let updates = 0;
      device.registerAccessory(1, { handleStateUpdate() { throw new Error('update unavailable'); }, destroy() {} });
      device.registerAccessory(2, { handleStateUpdate() { updates++; }, destroy() {} });
      device.connect();
      assert.doesNotThrow(() => client.emit(type, { key: 1 }));
      client.emit(type, { key: 2 });
      assert.equal(updates, 1);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], new RegExp(`10\\.0\\.0\\.5.*${type} key 1.*update unavailable`));
      device.destroy();
    });
  }

  it('handles a rejected connection and retries once', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { device, client, warnings, infos } = makeLoggedDevice();
    const unhandled = [];
    const onUnhandled = error => unhandled.push(error);
    process.on('unhandledRejection', onUnhandled);
    t.after(() => { device.destroy(); process.off('unhandledRejection', onUnhandled); });
    let attempts = 0;
    client.connect = () => {
      attempts++;
      return attempts === 1 ? Promise.reject(new Error('connection unavailable')) : Promise.resolve();
    };
    device.connect();
    await settle();
    assert.deepEqual(unhandled, []);
    assert.match(warnings[0], /10\.0\.0\.5.*connection unavailable/);
    assert.equal(infos.filter(line => line.startsWith('Reconnecting')).length, 1);
    t.mock.timers.tick(30_000);
    assert.equal(attempts, 2);
    await settle();
  });

  for (const disconnectFirst of [false, true]) {
    it(`shares one retry timer when disconnect occurs ${disconnectFirst ? 'before' : 'after'} rejection`, async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const { device, client, infos } = makeLoggedDevice();
      t.after(() => device.destroy());
      let attempts = 0;
      client.connect = () => {
        attempts++;
        if (attempts > 1) {
          return Promise.resolve();
        }
        if (disconnectFirst) {
          client.emit('disconnect', 'connection unavailable');
        }
        return Promise.reject(new Error('connection unavailable'));
      };
      device.connect();
      await settle();
      if (!disconnectFirst) {
        client.emit('disconnect', 'connection unavailable');
      }
      assert.equal(infos.filter(line => line.startsWith('Reconnecting')).length, 1);
      t.mock.timers.tick(30_000);
      assert.equal(attempts, 2);
      await settle();
    });
  }

  it('does not retry a pending connection after destroy', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { device, client, infos } = makeLoggedDevice();
    let reject;
    let attempts = 0;
    client.connect = () => {
      attempts++;
      return new Promise((_resolve, rejectPromise) => { reject = rejectPromise; });
    };
    device.connect();
    device.destroy();
    reject(new Error('connection unavailable'));
    await settle();
    t.mock.timers.tick(300_000);
    assert.equal(attempts, 1);
    assert.equal(infos.filter(line => line.startsWith('Reconnecting')).length, 0);
  });

  it('cancels a scheduled retry on destroy', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { device, client } = makeLoggedDevice();
    let attempts = 0;
    client.connect = () => { attempts++; return Promise.reject(new Error('connection unavailable')); };
    device.connect();
    await settle();
    device.destroy();
    t.mock.timers.tick(300_000);
    assert.equal(attempts, 1);
  });
});

// Climate `linked` option: switch and button entities shown on the climate accessory.
describe('linked climate entities', () => {
  const acEntities = () => [
    { key: 1, type: 'button', objectId: 'restart', name: 'Restart' },
    { key: 2, type: 'button', objectId: 'display_toggle', name: 'Display' },
    { key: 3, type: 'switch', objectId: 'beeper', name: 'Beeper' },
    { key: 4, type: 'button', objectId: 'swing_step', name: 'Swing step' },
    { key: 5, type: 'climate', objectId: 'ac', name: 'AC' },
    { key: 6, type: 'sensor', objectId: 'outdoor', name: 'Outdoor', deviceClass: 'temperature' },
  ];
  const linkedConfig = (linked, extra = {}) => ({ host: '10.0.0.5', climate: [{ objectId: 'ac', linked }], ...extra });

  function makeLinkedDevice(config) {
    const warnings = [];
    const log = { ...silentLog, warn: message => warnings.push(message) };
    const platform = makePlatform();
    const indices = new Map();
    platform.registerEntityAccessory = function (_device, entity, _filter, buttonIndex) {
      this.registered.push(entity);
      indices.set(entity.objectId, buttonIndex);
      return `uuid-${entity.objectId}`;
    };
    const client = makeClient();
    const device = new ESPHomeDevice(platform, config, log, () => client);
    device.connect();
    return { device, client, platform, warnings, indices };
  }

  it('hands linked entities to their climate entity and keeps the other button indices', () => {
    const { device, client, platform, indices } = makeLinkedDevice(linkedConfig(['display_toggle', 'beeper']));
    client.emit('entities', acEntities());

    assert.deepEqual(platform.registered.map(e => e.objectId), ['restart', 'swing_step', 'ac', 'outdoor']);
    assert.equal(indices.get('restart'), 1);
    // display_toggle keeps index 2, so swing_step stays on 3.
    assert.equal(indices.get('swing_step'), 3);
    assert.deepEqual(platform.linked, [{ climate: 'ac', members: ['display_toggle', 'beeper'], prune: true }]);
    device.destroy();
  });

  it('accepts the object form of the climate config', () => {
    const { device, client, platform } = makeLinkedDevice({ host: '10.0.0.5', climate: { ac: { linked: ['beeper'] } } });
    client.emit('entities', acEntities());
    assert.deepEqual(platform.linked[0].members, ['beeper']);
    device.destroy();
  });

  it('lists climate entities without linked entities, so stale services can be pruned', () => {
    const { device, client, platform } = makeLinkedDevice({ host: '10.0.0.5' });
    client.emit('entities', acEntities());
    assert.deepEqual(platform.linked, [{ climate: 'ac', members: [], prune: true }]);
    assert.equal(platform.registered.length, 6);
    device.destroy();
  });

  it('warns once about missing and unsupported linked entities', () => {
    const { device, client, platform, warnings } = makeLinkedDevice(linkedConfig(['missing', 'outdoor', 'beeper']));
    client.emit('entities', acEntities());
    client.emit('entities', acEntities());

    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /10\.0\.0\.5.*"missing".*not found/);
    assert.match(warnings[1], /10\.0\.0\.5.*"outdoor".*sensor.*only switch and button/);
    // The sensor keeps its own accessory.
    assert.ok(platform.registered.some(e => e.objectId === 'outdoor'));
    assert.deepEqual(platform.linked[0].members, ['beeper']);
    device.destroy();
  });

  it('does not bring back an entity hidden by the entity filters', () => {
    const { device, client, platform } = makeLinkedDevice(linkedConfig(['beeper'], { entities: { exclude: ['beeper'] } }));
    client.emit('entities', acEntities());
    // Not linked; the platform's own filter check then keeps it hidden.
    assert.deepEqual(platform.linked[0].members, []);
    device.destroy();
  });

  it('skips pruning when linking fails', () => {
    const { device, client, platform, warnings } = makeLinkedDevice(linkedConfig(['beeper']));
    const reconcile = platform.reconcileDeviceAccessories.bind(platform);
    let prune;
    platform.reconcileDeviceAccessories = (host, claimed, enabled) => {
      prune = enabled;
      reconcile(host, claimed);
    };
    platform.linkClimateEntities = () => {
      throw new Error('link unavailable');
    };
    client.emit('entities', acEntities());
    assert.equal(prune, false);
    assert.match(warnings[0], /10\.0\.0\.5.*climate-ac.*link unavailable/);
    device.destroy();
  });
});

describe('linked climate entities on the platform', () => {
  const host = '10.0.0.5';
  const entities = () => [
    { key: 1, type: 'button', objectId: 'restart', name: 'Restart' },
    { key: 2, type: 'button', objectId: 'display_toggle', name: 'Display' },
    { key: 3, type: 'switch', objectId: 'beeper', name: 'Beeper' },
    { key: 5, type: 'climate', objectId: 'ac', name: 'AC' },
  ];

  function setup(linked, extra = {}) {
    const api = new HomebridgeAPI();
    const removed = [];
    api.unregisterPlatformAccessories = (_plugin, _platform, accessories) => removed.push(...accessories);
    const platform = new ESPHomePlatform(silentLog, { platform: 'ESPHomeMDW' }, api);
    const client = new MockClient();
    client.connect = () => {};
    client.populateEntities(mockEntityDiscovery({ switch: ['beeper'], button: ['restart', 'display_toggle'], climate: ['ac'] }));
    const config = { host, climate: [{ objectId: 'ac', fan: true, linked }], ...extra };
    const device = new ESPHomeDevice(platform, config, silentLog, () => client);
    const find = seed => platform.cachedAccessories.find(a => a.UUID === api.hap.uuid.generate(`${host}-${seed}`));
    return { api, platform, client, device, config, removed, find };
  }

  it('moves linked entities onto the climate accessory without touching its context', () => {
    // First run without the option: standalone beeper, both buttons on the Buttons accessory.
    const { platform, client, device, config, removed, find } = setup([]);
    device.connect();
    client.emit('entities', entities());
    const buttons = find('buttons');
    const standaloneBeeper = find('switch-beeper');
    assert.ok(buttons.getServiceById(platform.Service.StatelessProgrammableSwitch, 'button-display_toggle'));
    assert.ok(standaloneBeeper);

    // Turn the option on and run the next pass.
    config.climate[0].linked = ['beeper', 'display_toggle'];
    client.emit('entities', entities());

    const ac = find('climate-ac');
    const beeper = ac.getServiceById(platform.Service.Switch, 'switch-beeper');
    const display = ac.getServiceById(platform.Service.Switch, 'button-display_toggle');
    assert.ok(beeper);
    assert.ok(display);
    assert.equal(ac.context.entityObjectId, 'ac');
    assert.equal(ac.context.displayName, 'AC');
    // The standalone accessory is pruned; the Buttons accessory keeps its other button.
    assert.deepEqual(removed, [standaloneBeeper]);
    assert.equal(buttons.getServiceById(platform.Service.StatelessProgrammableSwitch, 'button-display_toggle'), undefined);
    assert.ok(buttons.getServiceById(platform.Service.StatelessProgrammableSwitch, 'button-restart'));
    assert.equal(buttons.getServiceById(platform.Service.StatelessProgrammableSwitch, 'button-restart')
      .getCharacteristic(platform.Characteristic.ServiceLabelIndex).value, 1);
    device.destroy();
  });

  it('routes linked state to the linked service and climate state to the climate service', () => {
    const { platform, client, device, find } = setup(['beeper']);
    device.connect();
    client.emit('entities', entities());
    const ac = find('climate-ac');
    const on = () => ac.getServiceById(platform.Service.Switch, 'switch-beeper').getCharacteristic(platform.Characteristic.On).value;

    client.emit('switch', { key: 3, state: true });
    assert.equal(on(), true);
    client.emit('climate', { key: 5, mode: 'cool', currentTemperature: 24, targetTemperature: 22 });
    assert.equal(on(), true);
    assert.equal(ac.getService(platform.Service.HeaterCooler)
      .getCharacteristic(platform.Characteristic.CoolingThresholdTemperature).value, 22);
    client.emit('switch', { key: 3, state: false });
    assert.equal(on(), false);
    device.destroy();
  });

  it('sends switch, button and climate commands to the right entities', async () => {
    const { platform, client, device, find } = setup(['beeper', 'display_toggle']);
    device.connect();
    client.emit('entities', entities());
    const ac = find('climate-ac');

    await ac.getServiceById(platform.Service.Switch, 'switch-beeper')
      .getCharacteristic(platform.Characteristic.On).handleSetRequest(true);
    await ac.getServiceById(platform.Service.Switch, 'button-display_toggle')
      .getCharacteristic(platform.Characteristic.On).handleSetRequest(true);
    await ac.getService(platform.Service.HeaterCooler)
      .getCharacteristic(platform.Characteristic.Active).handleSetRequest(0);

    assert.deepEqual(client.commands.map(c => c.id), ['switch-beeper', 'button-display_toggle', 'climate-ac']);
    device.destroy();
  });

  it('keeps an excluded entity hidden', () => {
    const { platform, client, device, find } = setup(['beeper'], { entities: { exclude: ['beeper'] } });
    device.connect();
    client.emit('entities', entities());
    assert.equal(find('climate-ac').getServiceById(platform.Service.Switch, 'switch-beeper'), undefined);
    assert.equal(find('switch-beeper'), undefined);
    device.destroy();
  });

  it('removes the service of an entity that is no longer linked', () => {
    const { platform, client, device, config, find } = setup(['beeper', 'display_toggle']);
    device.connect();
    client.emit('entities', entities());
    config.climate[0].linked = ['display_toggle'];
    client.emit('entities', entities());

    const ac = find('climate-ac');
    assert.equal(ac.getServiceById(platform.Service.Switch, 'switch-beeper'), undefined);
    assert.ok(ac.getServiceById(platform.Service.Switch, 'button-display_toggle'));
    // The beeper is its own accessory again.
    assert.ok(find('switch-beeper'));
    device.destroy();
  });
});

describe('linked climate entities: object id collisions and config validation', () => {
  function run(config, entities) {
    const warnings = [];
    const log = { ...silentLog, warn: message => warnings.push(message) };
    const platform = makePlatform();
    const client = makeClient();
    const device = new ESPHomeDevice(platform, config, log, () => client);
    device.connect();
    client.emit('entities', entities);
    device.destroy();
    return { platform, warnings };
  }

  it('links the switch even when a sensor shares its object id', () => {
    const { platform, warnings } = run({ host: '10.0.0.5', climate: [{ objectId: 'ac', linked: ['power'] }] }, [
      { key: 1, type: 'switch', objectId: 'power', name: 'Power' },
      { key: 2, type: 'sensor', objectId: 'power', name: 'Power', deviceClass: 'power' },
      { key: 3, type: 'climate', objectId: 'ac', name: 'AC' },
    ]);
    assert.deepEqual(platform.linked, [{ climate: 'ac', members: ['power'], prune: true }]);
    assert.deepEqual(platform.registered.map(e => `${e.type}-${e.objectId}`), ['sensor-power', 'climate-ac']);
    assert.equal(warnings.length, 0);
  });

  it('finds the climate entity when another type shares its object id', () => {
    const { platform } = run({ host: '10.0.0.5', climate: [{ objectId: 'ac', linked: ['beeper'] }] }, [
      { key: 1, type: 'climate', objectId: 'ac', name: 'AC' },
      { key: 2, type: 'switch', objectId: 'ac', name: 'AC power' },
      { key: 3, type: 'switch', objectId: 'beeper', name: 'Beeper' },
    ]);
    assert.deepEqual(platform.linked, [{ climate: 'ac', members: ['beeper'], prune: true }]);
    assert.ok(platform.registered.some(e => e.type === 'switch' && e.objectId === 'ac'));
  });

  it('links both a switch and a button that share an object id', () => {
    const { platform } = run({ host: '10.0.0.5', climate: [{ objectId: 'ac', linked: ['light'] }] }, [
      { key: 1, type: 'switch', objectId: 'light', name: 'Light' },
      { key: 2, type: 'button', objectId: 'light', name: 'Light' },
      { key: 3, type: 'climate', objectId: 'ac', name: 'AC' },
    ]);
    assert.deepEqual(platform.linked[0].members, ['light', 'light']);
    assert.deepEqual(platform.registered.map(e => e.type), ['climate']);
  });

  for (const [label, linked] of [['a string', 'beeper'], ['a number', 42], ['non-string items', [42, null, { id: 'beeper' }, 'beeper']]]) {
    it(`ignores invalid linked values: ${label}`, () => {
      const entities = [
        { key: 1, type: 'switch', objectId: 'beeper', name: 'Beeper' },
        { key: 2, type: 'switch', objectId: 'b', name: 'B' },
        { key: 3, type: 'climate', objectId: 'ac', name: 'AC' },
      ];
      let result;
      assert.doesNotThrow(() => {
        result = run({ host: '10.0.0.5', climate: [{ objectId: 'ac', linked }] }, entities);
      });
      const expected = Array.isArray(linked) ? ['beeper'] : [];
      assert.deepEqual(result.platform.linked, [{ climate: 'ac', members: expected, prune: true }]);
    });
  }

  it('ignores invalid entries in the object form of the climate config', () => {
    const entities = [
      { key: 1, type: 'switch', objectId: 'beeper', name: 'Beeper' },
      { key: 2, type: 'climate', objectId: 'ac', name: 'AC' },
    ];
    assert.doesNotThrow(() => run({ host: '10.0.0.5', climate: { ac: null, other: { linked: 'beeper' } } }, entities));
  });
});

describe('resolveClimateConfig', () => {
  it('skips null entries in the array form of the climate config', async () => {
    const { resolveClimateConfig } = await import('../dist/config.js');
    const config = { host: '10.0.0.5', climate: [null, { objectId: 'ac', thermostat: true }] };
    assert.deepEqual(resolveClimateConfig(config, 'ac'), { objectId: 'ac', thermostat: true });
    assert.deepEqual(resolveClimateConfig({ host: '10.0.0.5', climate: [null] }, 'ac'), {});
  });
});
