// strimmer/scope: a client names what its own connection shows, as Kiosk Satellite's native
// dashboards do, and get_states and the registries are trimmed to that.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { WebSocket } from 'ws';
import { startMockHa, getFreePort, haClient } from './mock-ha.mjs';
import { STATES } from './fixtures.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PROXY = path.join(DIR, '..', 'ha_ws_trim_proxy.mjs');

describe('strimmer/scope', () => {
  let mock, proxy, port, dataDir, out = '';
  const url = () => `ws://127.0.0.1:${port}/api/websocket`;
  const stateIds = async (c) => (await c.rpc({ type: 'get_states' })).result.map((s) => s.entity_id).sort();

  before(async () => {
    mock = await startMockHa();
    port = await getFreePort();
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'strimmer-scopedata-'));
    proxy = spawn(process.execPath, [PROXY], {
      cwd: path.join(DIR, '..'),
      env: {
        ...process.env, HA_BASE: mock.base, HA_TOKEN: 'test-token', DASH_PATHS: 'test-dash',
        PORT: String(port), STATS_PORT: String(await getFreePort()), STRIP_ENTITIES: '1',
        CONFIG_DIR: dataDir, NEVER_FORWARD: 'sensor.decoy_power',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proxy.stdout.on('data', (b) => { out += b.toString(); });
    proxy.stderr.on('data', (b) => { out += b.toString(); });
    const deadline = Date.now() + 40000;
    while (!/for live allowlist updates/.test(out)) {
      if (Date.now() > deadline) throw new Error(`proxy never started\n${out}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  });

  after(() => {
    proxy?.kill(); mock?.close();
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('refuses a scope before Home Assistant accepted the token', async () => {
    const ws = new WebSocket(url());
    const reply = await new Promise((resolve, reject) => {
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.type === 'auth_required') ws.send(JSON.stringify({ id: 1, type: 'strimmer/scope', entity_ids: ['light.kitchen'] }));
        if (m.id === 1) resolve(m);
      });
      ws.on('error', reject);
    });
    ws.close();
    assert.deepEqual([reply.success, reply.error.code], [false, 'unauthorized']);
  });

  it('trims get_states and the registries to the scope, never past never_forward', async () => {
    const c = haClient(url(), 'kiosk-token');
    await c.authed;
    const r = await c.rpc({ type: 'strimmer/scope', entity_ids: ['light.kitchen', 'sensor.decoy_energy', 'sensor.decoy_power'] });
    assert.deepEqual([r.success, r.result], [true, { strimmer: true, scoped: 2 }]);
    assert.deepEqual(await stateIds(c), ['light.kitchen', 'sensor.decoy_energy']);
    const disp = await c.rpc({ type: 'config/entity_registry/list_for_display' });
    assert.deepEqual(disp.result.entities.map((e) => e.ei), ['light.kitchen']);
    const devices = await c.rpc({ type: 'config/device_registry/list' });
    assert.ok(devices.result.some((d) => d.id === 'dev_kitchen_light'), 'the scoped entity keeps its device');
    assert.ok(!devices.result.some((d) => d.id === 'dev_thermo'), 'other devices go');
    c.close();
  });

  it('replaces the scope, turns trimming off for all: true and back on, without reconnecting', async () => {
    const c = haClient(url(), 'kiosk-token');
    await c.authed;
    let closed = false;
    c.ws.once('close', () => { closed = true; });
    await c.rpc({ type: 'strimmer/scope', entity_ids: ['light.kitchen'] });
    await c.rpc({ type: 'strimmer/scope', entity_ids: ['light.bedroom'] });
    assert.deepEqual(await stateIds(c), ['light.bedroom']);
    const all = await c.rpc({ type: 'strimmer/scope', all: true });
    assert.equal(all.result.scoped, 'all');
    assert.equal((await stateIds(c)).length, STATES.length);
    await c.rpc({ type: 'strimmer/scope', entity_ids: ['light.bedroom'] });
    assert.deepEqual(await stateIds(c), ['light.bedroom']);
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(closed, false);
    c.close();
  });

  it('refuses a malformed scope', async () => {
    const c = haClient(url(), 'kiosk-token');
    await c.authed;
    for (const bad of [{}, { entity_ids: 'light.kitchen' }, { entity_ids: ['Light Kitchen'] },
      { entity_ids: Array.from({ length: 5001 }, (_, i) => `sensor.s${i}`) }]) {
      const r = await c.rpc({ type: 'strimmer/scope', ...bad });
      assert.deepEqual([r.success, r.error.code], [false, 'invalid_format']);
    }
    c.close();
  });

  it('refuses to narrow a subscription it cannot amend, rather than reconnecting', async () => {
    const c = haClient(url(), 'kiosk-token');
    await c.authed;
    let closed = false;
    c.ws.once('close', () => { closed = true; });
    c.send({ type: 'subscribe_entities' });
    const r = await c.rpc({ type: 'strimmer/scope', entity_ids: ['light.bedroom'] });
    assert.deepEqual([r.success, r.error.code], [false, 'resubscribe_required']);

    const d = haClient(url(), 'kiosk-token');
    await d.authed;
    await d.rpc({ type: 'strimmer/scope', all: true });
    d.send({ type: 'subscribe_events', event_type: 'state_changed' });
    const r2 = await d.rpc({ type: 'strimmer/scope', entity_ids: ['light.bedroom'] });
    assert.deepEqual([r2.success, r2.error.code], [false, 'resubscribe_required']);
    await new Promise((x) => setTimeout(x, 600));
    assert.equal(closed, false);
    c.close(); d.close();
  });
});
