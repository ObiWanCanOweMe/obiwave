import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import {
  resolveVerifierProvenance,
  verifierHealthFields,
} from '../src/util/verify-provenance.js';

const marker = 'subwave-verify-8de7ba8b-17f5-4d89-9f34-e0f625529b11';
const dummyUrl = 'http://127.0.0.1:9999';

assert.equal(resolveVerifierProvenance({
  nodeEnv: 'production', marker, navidromeUrl: 'https://music.example.test',
}), null, 'production must never expose verifier provenance');
assert.deepEqual(verifierHealthFields(null), {}, 'production /health shape must stay unchanged');

assert.equal(resolveVerifierProvenance({
  nodeEnv: 'development', navidromeUrl: dummyUrl,
}), null, 'an absent marker must expose nothing');
assert.equal(resolveVerifierProvenance({
  nodeEnv: 'test', marker: 'not-a-verifier-marker', navidromeUrl: dummyUrl,
}), null, 'an invalid marker must expose nothing');

assert.throws(
  () => resolveVerifierProvenance({
    nodeEnv: 'development', marker, navidromeUrl: 'https://music.example.test',
  }),
  /loopback dummy Subsonic backend/,
  'a valid verifier marker must reject non-loopback Navidrome before startup',
);

const provenance = resolveVerifierProvenance({
  nodeEnv: 'test', marker, navidromeUrl: `${dummyUrl}/`,
});
assert.equal(
  provenance,
  '38da5b3c3d40ccea2a9ac5188f0ab9edc55b7b2d9b0d42ea95b2b683b781ca9a',
  'development/test attestation must be opaque and deterministic',
);
assert.deepEqual(verifierHealthFields(provenance), { verifyProvenance: provenance });
assert.ok(!provenance?.includes(marker));
assert.ok(!provenance?.includes(dummyUrl));

process.env.NODE_ENV = 'test';
process.env.SUBWAVE_VERIFY_PROVENANCE = marker;
process.env.NAVIDROME_URL = dummyUrl;
const { config } = await import('../src/config.js');
const { loadNavidromeConfig, saveSetupConfig } = await import('../src/setup/config.js');
const { ROUTER_CONFIG_PATH, currentSelection, routerStatus, writeRouterConfig, readSelection } = await import('../src/setup/music-source.js');
const saved = await saveSetupConfig({ music: { mode: 'router', sources: [{ plugin: 'mock', config: {} }] } });
await assert.rejects(writeRouterConfig(readSelection(saved)), /verifier isolation requires the loopback dummy Subsonic backend/);
assert.equal(existsSync(ROUTER_CONFIG_PATH), false);
await assert.rejects(loadNavidromeConfig(), /verifier isolation requires the loopback dummy Subsonic backend/);
assert.equal(config.navidrome.url, dummyUrl);
assert.equal(currentSelection().mode, 'navidrome');
await assert.rejects(routerStatus(), /verifier isolation requires the loopback dummy Subsonic backend/);

console.log('verify provenance tests passed');
