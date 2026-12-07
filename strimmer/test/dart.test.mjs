// A Dart client (Kiosk Satellite's own sockets) is not trimmed: it names its own entity_ids, and its
// other reads (entity picker, area names) need the whole house. It still cannot pull the firehose.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { startMockHa, getFreePort, haClient } from './mock-ha.mjs';
import { STATES } from './fixtures.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PROXY = path.join(DIR, '..', 'ha_ws_trim_proxy.mjs');
const DART = { 'User-Agent': 'Dart/3.10 (dart:io)' };

describe('Dart clients', () => {
  let mock, proxy, port, dataDir, out = '';
  const url = () => `ws://127.0.0.1:${port}/api/websocket`;
  const stateCount = async (headers) => {
    const c = haClient(url(), 'kiosk-token', headers);
    await c.authed;
    const n = (await c.rpc({ type: 'get_states' })).result.length;
    c.close();
    return n;
  };
  const injected = async (headers, msg) => {
    const seq = mock.subscribeEntitiesSeq();
    const c = haClient(url(), 'kiosk-token', headers);
    await c.authed;
    c.send({ type: 'subscribe_entities', ...msg });
    const got = await mock.waitForSubscribeEntities(seq);
    c.close();
    return got;
  };

  before(async () => {
    mock = await startMockHa();
    port = await getFreePort();
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'strimmer-dartdata-'));
    proxy = spawn(process.execPath, [PROXY], {
      cwd: path.join(DIR, '..'),
      env: {
        ...process.env, HA_BASE: mock.base, HA_TOKEN: 'test-token', DASH_PATHS: 'test-dash',
        PORT: String(port), STATS_PORT: String(await getFreePort()), STRIP_ENTITIES: '1', CONFIG_DIR: dataDir,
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

  it('serves a Dart client every state, and a browser only its allowlist', async () => {
    assert.equal(await stateCount(DART), STATES.length);
    assert.ok(await stateCount() < STATES.length);
  });

  it('passes a Dart client\'s own entity_ids through', async () => {
    assert.deepEqual(await injected(DART, { entity_ids: ['light.decoy'] }), ['light.decoy']);
  });

  it('still stamps an unfiltered or empty subscribe_entities from a Dart client', async () => {
    for (const msg of [{}, { entity_ids: [] }]) {
      const ids = await injected(DART, msg);
      assert.ok(ids?.length && ids.length < STATES.length, JSON.stringify(ids));
    }
  });
});
