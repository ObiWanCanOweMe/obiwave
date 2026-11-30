import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';

import {
  DeploymentRolledBackError,
  DeploymentVerificationError,
  PortainerClient,
  PortainerRequestTimeoutError,
  RollbackIncidentError,
  deployWithRollback,
  probeHealth,
  probeStream,
  renderReleaseManifest,
  upsertEnv,
} from './portainer-client.mjs';
import { runRelease } from './portainer-release.mjs';

const oldFile = 'services:\n  controller:\n    image: old\n';
const newFile = 'services:\n  controller:\n    image: new\n';
const releaseManifest = `services:
  controller:
    image: ghcr.io/obiwancanoweme/subwave-controller:\${SUBWAVE_VERSION:?required}
  analyzer:
    image: ghcr.io/obiwancanoweme/subwave-analyzer-cuda:\${SUBWAVE_VERSION:?required}
`;
const renderedManifest = `services:
  controller:
    image: ghcr.io/obiwancanoweme/subwave-controller:v0.42.0-obiwave.1
  analyzer:
    image: ghcr.io/obiwancanoweme/subwave-analyzer-cuda:v0.42.0-obiwave.1
`;
const oldEnv = [
  { name: 'ADMIN_USER', value: 'operator', preserved: 'exactly' },
  { name: 'SUBWAVE_VERSION', value: 'v0.41.0-obiwave.3' },
];

function jsonResponse(body, init = {}) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
}

function streamResponse(chunk = new Uint8Array([1, 2, 3])) {
  return new Response(chunk, {
    status: 200,
    headers: { 'Content-Type': 'audio/mpeg' },
  });
}

function clientFor(fetchImpl, options = {}) {
  return new PortainerClient({
    baseUrl: 'https://portainer.example/',
    apiKey: 'secret-token',
    stackId: '7',
    endpointId: '2',
    fetchImpl,
    ...options,
  });
}

function analyzerSummary(overrides = {}) {
  return {
    Id: 'analyzer-container-id',
    Names: ['/sub-wave-analyzer'],
    Labels: {
      'com.docker.compose.project': 'subwave',
      'com.docker.compose.service': 'analyzer',
    },
    ...overrides,
  };
}

function analyzerInspection(overrides = {}) {
  return {
    Id: 'analyzer-container-id',
    Config: { Image: 'ghcr.io/obiwancanoweme/subwave-analyzer-cuda:v0.42.0-obiwave.1' },
    State: { Running: true, Health: { Status: 'healthy' } },
    RestartCount: 0,
    ...overrides,
  };
}

function analyzerFetch({ summary = analyzerSummary(), inspection = analyzerInspection() } = {}) {
  return async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/api/stacks/7') return jsonResponse({ Name: 'subwave', Env: oldEnv });
    if (parsed.pathname.endsWith('/docker/containers/json')) {
      return jsonResponse(summary ? [summary] : []);
    }
    if (parsed.pathname.endsWith('/docker/containers/analyzer-container-id/json')) {
      return jsonResponse(inspection);
    }
    throw new Error(`Unexpected request: ${url}`);
  };
}

const ttsReleaseTag = 'v0.42.0-obiwave.1';
const ttsImage = `ghcr.io/obiwancanoweme/subwave-tts-heavy-cuda:${ttsReleaseTag}`;
const ttsImageId = `sha256:${'a'.repeat(64)}`;
const ttsRepoDigest = `ghcr.io/obiwancanoweme/subwave-tts-heavy-cuda@sha256:${'b'.repeat(64)}`;
const ttsExpectedDigest = `sha256:${'b'.repeat(64)}`;

function ttsSummary(overrides = {}) {
  return {
    Id: 'tts-container-id',
    Names: ['/sub-wave-tts-heavy'],
    Labels: {
      'com.docker.compose.project': 'subwave',
      'com.docker.compose.service': 'tts-heavy',
    },
    ...overrides,
  };
}

function ttsInspection(overrides = {}) {
  return {
    Id: 'tts-container-id',
    Image: ttsImageId,
    Config: { Image: ttsImage },
    State: { Running: true, Health: { Status: 'healthy' } },
    RestartCount: 0,
    ...overrides,
  };
}

function ttsImageInspection(overrides = {}) {
  return {
    Id: ttsImageId,
    RepoDigests: [ttsRepoDigest],
    ...overrides,
  };
}

function ttsFetch({
  summary = ttsSummary(),
  inspection = ttsInspection(),
  imageInspection = ttsImageInspection(),
} = {}) {
  return async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/api/stacks/7') return jsonResponse({ Name: 'subwave', Env: oldEnv });
    if (parsed.pathname.endsWith('/docker/containers/json')) {
      return jsonResponse(summary ? [summary] : []);
    }
    if (parsed.pathname.endsWith('/docker/containers/tts-container-id/json')) {
      return jsonResponse(inspection);
    }
    if (parsed.pathname.endsWith(`/docker/images/${encodeURIComponent(ttsImage)}/json`)) {
      return jsonResponse(imageInspection);
    }
    throw new Error(`Unexpected request: ${url}`);
  };
}

function analyzerDockerResponse(url, releaseTag) {
  const parsed = new URL(url);
  if (parsed.pathname.endsWith('/docker/containers/json')) {
    return jsonResponse([analyzerSummary(), ttsSummary()]);
  }
  if (parsed.pathname.endsWith('/docker/containers/analyzer-container-id/json')) {
    return jsonResponse(analyzerInspection({
      Config: { Image: `ghcr.io/obiwancanoweme/subwave-analyzer-cuda:${releaseTag}` },
    }));
  }
  if (parsed.pathname.endsWith('/docker/containers/tts-container-id/json')) {
    return jsonResponse(ttsInspection({
      Config: { Image: `ghcr.io/obiwancanoweme/subwave-tts-heavy-cuda:${releaseTag}` },
    }));
  }
  const releaseImage = `ghcr.io/obiwancanoweme/subwave-tts-heavy-cuda:${releaseTag}`;
  if (parsed.pathname.endsWith(`/docker/images/${encodeURIComponent(releaseImage)}/json`)) {
    return jsonResponse(ttsImageInspection());
  }
  return null;
}

test('Portainer inspects the exact analyzer container through the endpoint Docker proxy', async () => {
  const calls = [];
  const client = clientFor(async (url) => {
    calls.push(url);
    return analyzerFetch()(url);
  });

  assert.equal(typeof client.inspectContainer, 'function');
  const container = await client.inspectContainer('analyzer-container-id');

  assert.equal(container.Id, 'analyzer-container-id');
  assert.match(calls[0], /\/api\/endpoints\/2\/docker\/containers\/analyzer-container-id\/json$/);
});

test('Portainer analyzer verification requires the exact running healthy restart-free release container', async () => {
  const releaseTag = 'v0.42.0-obiwave.1';
  assert.equal(typeof DeploymentVerificationError, 'function');
  assert.equal(typeof PortainerClient.prototype.verifyAnalyzerDeployment, 'function');
  await clientFor(analyzerFetch()).verifyAnalyzerDeployment({ releaseTag });

  const cases = [
    ['missing', { summary: null }, /missing/],
    ['wrong tag', {
      inspection: analyzerInspection({
        Config: { Image: 'ghcr.io/obiwancanoweme/subwave-analyzer-cuda:v0.41.0-obiwave.3' },
      }),
    }, /release image/],
    ['unhealthy', {
      inspection: analyzerInspection({ State: { Running: true, Health: { Status: 'unhealthy' } } }),
    }, /healthy/],
    ['starting', {
      inspection: analyzerInspection({ State: { Running: true, Health: { Status: 'starting' } } }),
    }, /healthy/],
    ['exited', {
      inspection: analyzerInspection({ State: { Running: false, Health: { Status: 'healthy' } } }),
    }, /running/],
    ['restarted', { inspection: analyzerInspection({ RestartCount: 1 }) }, /restart count/],
  ];

  for (const [name, fixture, expected] of cases) {
    await assert.rejects(
      clientFor(analyzerFetch(fixture)).verifyAnalyzerDeployment({ releaseTag }),
      (error) => {
        assert.ok(error instanceof DeploymentVerificationError, name);
        assert.match(error.message, expected, name);
        return true;
      },
    );
  }
});

test('Portainer CUDA TTS verification binds a healthy container to the exact tagged digest-bearing image', async () => {
  assert.equal(typeof PortainerClient.prototype.verifyTtsDeployment, 'function');
  await clientFor(ttsFetch()).verifyTtsDeployment({
    releaseTag: ttsReleaseTag,
    expectedDigest: ttsExpectedDigest,
  });

  const cases = [
    ['missing', { summary: null }, /missing/],
    ['wrong repository', {
      inspection: ttsInspection({
        Config: { Image: `ghcr.io/other/subwave-tts-heavy-cuda:${ttsReleaseTag}` },
      }),
    }, /release image/],
    ['wrong tag', {
      inspection: ttsInspection({
        Config: { Image: 'ghcr.io/obiwancanoweme/subwave-tts-heavy-cuda:v0.41.0-obiwave.3' },
      }),
    }, /release image/],
    ['unhealthy', {
      inspection: ttsInspection({ State: { Running: true, Health: { Status: 'unhealthy' } } }),
    }, /healthy/],
    ['starting', {
      inspection: ttsInspection({ State: { Running: true, Health: { Status: 'starting' } } }),
    }, /healthy/],
    ['exited', {
      inspection: ttsInspection({ State: { Running: false, Health: { Status: 'healthy' } } }),
    }, /running/],
    ['restarted', { inspection: ttsInspection({ RestartCount: 1 }) }, /restart count/],
    ['different local image', {
      inspection: ttsInspection({ Image: `sha256:${'c'.repeat(64)}` }),
    }, /image identity/],
    ['missing repository digest', {
      imageInspection: ttsImageInspection({ RepoDigests: [] }),
    }, /repository digest/],
    ['wrong repository digest', {
      imageInspection: ttsImageInspection({
        RepoDigests: [`ghcr.io/other/subwave-tts-heavy-cuda@sha256:${'b'.repeat(64)}`],
      }),
    }, /repository digest/],
    ['wrong same-repository digest', {
      imageInspection: ttsImageInspection({
        RepoDigests: [`ghcr.io/obiwancanoweme/subwave-tts-heavy-cuda@sha256:${'c'.repeat(64)}`],
      }),
    }, /expected repository digest/],
    ['duplicated expected digest', {
      imageInspection: ttsImageInspection({
        RepoDigests: [ttsRepoDigest, ttsRepoDigest],
      }),
    }, /exactly/],
    ['expected digest plus foreign evidence', {
      imageInspection: ttsImageInspection({
        RepoDigests: [
          ttsRepoDigest,
          `ghcr.io/other/subwave-tts-heavy-cuda@sha256:${'d'.repeat(64)}`,
        ],
      }),
    }, /exactly one/],
    ['malformed repository digest', {
      imageInspection: ttsImageInspection({ RepoDigests: ['not-a-repository-digest'] }),
    }, /expected repository digest/],
  ];

  for (const [name, fixture, expected] of cases) {
    await assert.rejects(
      clientFor(ttsFetch(fixture)).verifyTtsDeployment({
        releaseTag: ttsReleaseTag,
        expectedDigest: ttsExpectedDigest,
      }),
      (error) => {
        assert.ok(error instanceof DeploymentVerificationError, name);
        assert.match(error.message, expected, name);
        return true;
      },
    );
  }
});

test('CUDA TTS Portainer reads cap every request timeout by the monotonic deadline', async () => {
  let clockMs = 0;
  const timeouts = [];
  const client = clientFor(async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/docker/containers/json')) {
      clockMs += 15_000;
      return jsonResponse([ttsSummary()]);
    }
    if (parsed.pathname.endsWith('/docker/containers/tts-container-id/json')) {
      clockMs += 5_000;
      return jsonResponse(ttsInspection());
    }
    throw new Error(`request escaped deadline: ${url}`);
  }, {
    now: () => clockMs,
    signalFactory: (milliseconds) => {
      timeouts.push(milliseconds);
      return new AbortController().signal;
    },
  });

  await assert.rejects(client.verifyTtsDeployment({
    releaseTag: ttsReleaseTag,
    expectedDigest: ttsExpectedDigest,
    deadlineMs: 20_000,
  }), /deadline/i);
  assert.deepEqual(timeouts, [15_000, 5_000]);
});

test('an unhealthy router restores a snapshot without a router', async () => {
  const manifests = [];
  const client = {
    snapshotStack: async () => ({ Env: oldEnv, StackFileContent: oldFile }),
    updateStack: async ({ StackFileContent }) => { manifests.push(StackFileContent); },
    verifyAnalyzerDeployment: async () => {},
    verifyRouterDeployment: async () => {
      assert.equal(manifests.length, 1);
      throw new DeploymentVerificationError('Router is not running the healthy release image');
    },
  };
  await assert.rejects(deployWithRollback({
    client,
    manifest: releaseManifest + '  router:\n    image: ghcr.io/obiwancanoweme/subwave-router:${SUBWAVE_VERSION:?required}\n',
    targetVersion: 'v1.35.0-obiwave.1',
    healthUrl: 'https://radio.example/health',
    streamUrl: 'https://radio.example/stream.mp3',
    fetchImpl: async (url) => url.endsWith('/health') ? jsonResponse({ status: 'on-air' }) : streamResponse(),
    attempts: 1,
  }), (error) => error instanceof DeploymentRolledBackError && /Router/.test(error.cause.message));
  assert.equal(manifests[1], oldFile);
});

test('analyzer verification failure enters the existing verified rollback path', async () => {
  assert.equal(typeof DeploymentVerificationError, 'function');
  const releases = [];
  let updates = 0;
  const client = {
    snapshotStack: async () => ({ Env: oldEnv, StackFileContent: oldFile }),
    updateStack: async () => { updates += 1; },
    verifyAnalyzerDeployment: async ({ releaseTag }) => {
      releases.push(releaseTag);
      if (updates === 1) throw new DeploymentVerificationError('Analyzer is unhealthy');
    },
  };
  const fetchImpl = async (url) => url.endsWith('/health')
    ? jsonResponse({ status: 'on-air' })
    : streamResponse();

  await assert.rejects(deployWithRollback({
    client,
    manifest: releaseManifest,
    targetVersion: 'v0.42.0-obiwave.1',
    healthUrl: 'https://radio.example/health',
    streamUrl: 'https://radio.example/stream.mp3',
    fetchImpl,
    attempts: 1,
  }), (error) => {
    assert.ok(error instanceof DeploymentRolledBackError);
    assert.ok(error.cause instanceof DeploymentVerificationError);
    return true;
  });

  assert.equal(updates, 2);
  assert.deepEqual(releases, ['v0.42.0-obiwave.1', 'v0.41.0-obiwave.3']);
});

test('target CUDA TTS failure triggers rollback while the historical .1 snapshot verifies without TTS', async () => {
  let clockMs = 0;
  const ttsReleases = [];
  let updates = 0;
  const client = {
    snapshotStack: async () => ({
      Env: [
        { name: 'ADMIN_USER', value: 'operator' },
        { name: 'SUBWAVE_VERSION', value: 'v1.7.0-obiwave.1' },
      ],
      StackFileContent: oldFile,
    }),
    updateStack: async () => { updates += 1; },
    verifyAnalyzerDeployment: async () => {},
    verifyTtsDeployment: async ({ releaseTag }) => {
      ttsReleases.push(releaseTag);
      throw new DeploymentVerificationError('CUDA TTS is unhealthy');
    },
  };
  const fetchImpl = async (url) => url.endsWith('/health')
    ? jsonResponse({ status: 'on-air' })
    : streamResponse();

  await assert.rejects(deployWithRollback({
    client,
    manifest: releaseManifest,
    targetVersion: 'v1.7.0-obiwave.2',
    healthUrl: 'https://radio.example/health',
    streamUrl: 'https://radio.example/stream.mp3',
    fetchImpl,
    attempts: 1,
    ttsWindowMs: 1,
    now: () => clockMs,
    sleep: async (milliseconds) => { clockMs += milliseconds; },
  }), (error) => {
    assert.ok(error instanceof DeploymentRolledBackError);
    assert.match(error.cause.message, /CUDA TTS/);
    return true;
  });

  assert.equal(updates, 2);
  assert.deepEqual(ttsReleases, ['v1.7.0-obiwave.2']);
});

test('an exhausted CUDA TTS read deadline returns immediately to rollback without update grace', async () => {
  let clockMs = 0;
  const sleeps = [];
  let updates = 0;
  const client = {
    snapshotStack: async () => ({ Env: oldEnv, StackFileContent: oldFile }),
    updateStack: async () => { updates += 1; },
    verifyAnalyzerDeployment: async () => {},
    verifyTtsDeployment: async () => {
      throw new PortainerRequestTimeoutError('TTS container listing', 1);
    },
  };
  const fetchImpl = async (url) => url.endsWith('/health')
    ? jsonResponse({ status: 'on-air' })
    : streamResponse();

  await assert.rejects(deployWithRollback({
    client,
    manifest: releaseManifest,
    targetVersion: 'v1.7.0-obiwave.2',
    healthUrl: 'https://radio.example/health',
    streamUrl: 'https://radio.example/stream.mp3',
    fetchImpl,
    attempts: 1,
    ttsWindowMs: 1,
    now: () => clockMs,
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
      clockMs += milliseconds;
    },
  }), DeploymentRolledBackError);

  assert.equal(updates, 2);
  assert.deepEqual(sleeps, [1]);
});

test('target CUDA TTS verification keeps a full twenty-minute cold-start deadline', async () => {
  let clockMs = 0;
  let ttsCalls = 0;
  const sleeps = [];
  const client = {
    snapshotStack: async () => ({ Env: oldEnv, StackFileContent: oldFile }),
    updateStack: async () => {},
    verifyAnalyzerDeployment: async () => {},
    verifyTtsDeployment: async ({ deadlineMs }) => {
      ttsCalls += 1;
      assert.equal(deadlineMs, 20 * 60_000);
      throw new DeploymentVerificationError('models still loading');
    },
  };
  const fetchImpl = async (url) => url.endsWith('/health')
    ? jsonResponse({ status: 'on-air' })
    : streamResponse();

  await assert.rejects(deployWithRollback({
    client,
    manifest: releaseManifest,
    targetVersion: 'v0.42.0-obiwave.1',
    healthUrl: 'https://radio.example/health',
    streamUrl: 'https://radio.example/stream.mp3',
    fetchImpl,
    attempts: 1,
    now: () => clockMs,
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
      clockMs += milliseconds;
    },
  }), DeploymentRolledBackError);

  assert.equal(ttsCalls, 80);
  assert.equal(sleeps.length, 80);
  assert.ok(sleeps.every((milliseconds) => milliseconds === 15_000));
  assert.equal(clockMs, 20 * 60_000);
});

test('slow target reads and sleeps preserve verified rollback with a six-minute job safety margin', async () => {
  const JOB_TIMEOUT_MS = 50 * 60_000;
  const REQUIRED_SAFETY_MARGIN_MS = 6 * 60_000;
  let clockMs = 0;
  let updates = 0;
  let phase = 'target';
  const attemptsByPhase = new Map();
  const advanceWithin = (durationMs, deadlineMs = Number.POSITIVE_INFINITY) => {
    const elapsed = Math.min(durationMs, Math.max(0, deadlineMs - clockMs));
    clockMs += elapsed;
  };
  const attempt = (kind) => {
    const key = `${phase}:${kind}`;
    const count = (attemptsByPhase.get(key) ?? 0) + 1;
    attemptsByPhase.set(key, count);
    return count;
  };
  const client = {
    snapshotStack: async ({ deadlineMs } = {}) => {
      advanceWithin(15_000, deadlineMs);
      return { Env: oldEnv, StackFileContent: oldFile };
    },
    updateStack: async (_snapshot, { deadlineMs } = {}) => {
      advanceWithin(300_000, deadlineMs);
      updates += 1;
      if (updates === 2) phase = 'rollback';
    },
    verifyAnalyzerDeployment: async ({ deadlineMs }) => {
      advanceWithin(30_000, deadlineMs);
      if (attempt('analyzer') < 6) throw new DeploymentVerificationError('analyzer starting');
    },
    verifyTtsDeployment: async ({ deadlineMs }) => {
      advanceWithin(45_000, deadlineMs);
      throw new DeploymentVerificationError('models still loading');
    },
  };
  const fetchImpl = async (url) => {
    const kind = url.endsWith('/health') ? 'health' : 'stream';
    advanceWithin(10_000);
    const currentAttempt = attempt(kind);
    if (kind === 'health') {
      return currentAttempt < 6
        ? jsonResponse({ status: 'starting' }, { status: 503 })
        : jsonResponse({ status: 'on-air' });
    }
    return currentAttempt < 6
      ? new Response(null, { status: 503, headers: { 'Content-Type': 'audio/mpeg' } })
      : streamResponse();
  };

  await assert.rejects(deployWithRollback({
    client,
    manifest: releaseManifest,
    targetVersion: 'v1.7.0-obiwave.2',
    healthUrl: 'https://radio.example/health',
    streamUrl: 'https://radio.example/stream.mp3',
    fetchImpl,
    now: () => clockMs,
    sleep: async (milliseconds) => { clockMs += milliseconds; },
  }), DeploymentRolledBackError);

  assert.equal(updates, 2);
  assert.ok(clockMs <= JOB_TIMEOUT_MS - REQUIRED_SAFETY_MARGIN_MS, `elapsed ${clockMs}ms`);
});

function releaseEnv(overrides = {}) {
  return {
    PORTAINER_URL: 'https://portainer.example',
    PORTAINER_API_KEY: 'secret-token',
    PORTAINER_STACK_ID: '7',
    PORTAINER_ENDPOINT_ID: '2',
    SUBWAVE_RELEASE_TAG: 'v0.42.0-obiwave.1',
    SUBWAVE_HEALTH_URL: 'https://radio.example/health',
    SUBWAVE_STREAM_URL: 'https://radio.example/stream.mp3',
    ...overrides,
  };
}

async function recordingServer(handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.close();
      await once(server, 'close');
    },
  };
}

test('upsertEnv changes only the requested entry without mutating input', () => {
  const env = [
    { name: 'ADMIN_USER', value: 'operator' },
    { name: 'SUBWAVE_VERSION', value: 'v0.41.0-obiwave.3' },
  ];

  assert.deepEqual(upsertEnv(env, 'SUBWAVE_VERSION', 'v0.42.0-obiwave.1'), [
    { name: 'ADMIN_USER', value: 'operator' },
    { name: 'SUBWAVE_VERSION', value: 'v0.42.0-obiwave.1' },
  ]);
  assert.equal(env[1].value, 'v0.41.0-obiwave.3');
});

test('upsertEnv collapses duplicate target entries while preserving unrelated order and fields', () => {
  const env = [
    { name: 'ADMIN_USER', value: 'operator', preserved: 'first' },
    { name: 'SUBWAVE_VERSION', value: 'v0.40.0-obiwave.1', preserved: 'kept-target' },
    { name: 'SITE_URL', value: 'https://radio.example', preserved: 'middle' },
    { name: 'SUBWAVE_VERSION', value: 'v0.41.0-obiwave.3', discarded: true },
    { name: 'ADMIN_PASS', value: 'password', preserved: 'last' },
  ];

  const result = upsertEnv(env, 'SUBWAVE_VERSION', 'v0.42.0-obiwave.1');

  assert.deepEqual(result, [
    { name: 'ADMIN_USER', value: 'operator', preserved: 'first' },
    { name: 'SUBWAVE_VERSION', value: 'v0.42.0-obiwave.1', preserved: 'kept-target' },
    { name: 'SITE_URL', value: 'https://radio.example', preserved: 'middle' },
    { name: 'ADMIN_PASS', value: 'password', preserved: 'last' },
  ]);
  assert.equal(result.filter((entry) => entry.name === 'SUBWAVE_VERSION').length, 1);
  assert.equal(env[1].value, 'v0.40.0-obiwave.1');
});

test('renders every exact release placeholder with the immutable target tag', () => {
  const twice = `${releaseManifest}${releaseManifest.replace('controller:', 'web:')}`;
  const rendered = renderReleaseManifest(twice, 'v0.42.0-obiwave.1');

  assert.equal(rendered.match(/v0\.42\.0-obiwave\.1/g)?.length, 4);
  assert.doesNotMatch(rendered, /\$\{SUBWAVE_VERSION[^}]*\}/);
  assert.doesNotMatch(rendered, /UPSTREAM_ANALYZER_VERSION/);
});

test('rejects missing or unsupported release placeholders before deployment', () => {
  assert.throws(
    () => renderReleaseManifest('services: {}\n', 'v0.42.0-obiwave.1'),
    /no exact SUBWAVE_VERSION placeholder/,
  );
  assert.throws(
    () => renderReleaseManifest(
      `${releaseManifest}\n# \${SUBWAVE_VERSION:-latest}\n`,
      'v0.42.0-obiwave.1',
    ),
    /unresolved SUBWAVE_VERSION placeholder/,
  );
});

test('rejects an invalid release manifest before reading Portainer state', async () => {
  let snapshotCalled = false;
  await assert.rejects(deployWithRollback({
    client: {
      snapshotStack: async () => {
        snapshotCalled = true;
        return { Env: [], StackFileContent: oldFile };
      },
    },
    manifest: 'services: {}\n',
    targetVersion: 'v0.42.0-obiwave.1',
    healthUrl: 'https://radio.example/health',
    streamUrl: 'https://radio.example/stream.mp3',
  }), /no exact SUBWAVE_VERSION placeholder/);
  assert.equal(snapshotCalled, false);
});

test('Portainer update requests pruning and image pulls for the selected endpoint', async () => {
  const calls = [];
  const client = clientFor(async (url, options) => {
    calls.push({ url, ...options });
    return jsonResponse({});
  });

  await client.updateStack({ Env: oldEnv, StackFileContent: newFile });

  const [updateCall] = calls;
  assert.equal(JSON.parse(updateCall.body).Prune, true);
  assert.equal(JSON.parse(updateCall.body).PullImage, true);
  assert.match(updateCall.url, /\/api\/stacks\/7\?endpointId=2$/);
});

test('Portainer uses separate short read and realistic update timeouts', async () => {
  const timeoutSignals = [];
  const signalFactory = (milliseconds) => {
    timeoutSignals.push(milliseconds);
    return new AbortController().signal;
  };
  const client = clientFor(async (url, options = {}) => {
    const parsed = new URL(url);
    if (options.method === 'PUT') return jsonResponse({});
    if (parsed.pathname.endsWith('/file')) return jsonResponse({ StackFileContent: oldFile });
    return jsonResponse({ Env: oldEnv });
  }, { readTimeoutMs: 7_000, updateTimeoutMs: 240_000, signalFactory, now: () => 0 });

  await client.snapshotStack();
  await client.updateStack({ Env: oldEnv, StackFileContent: newFile });

  assert.deepEqual(timeoutSignals.sort((a, b) => a - b), [7_000, 7_000, 240_000]);
});

test('Portainer HTTP errors do not include response bodies', async () => {
  const client = clientFor(async () => new Response('token=do-not-print', { status: 500 }));

  await assert.rejects(client.snapshotStack(), (error) => {
    assert.match(error.message, /HTTP 500/);
    assert.doesNotMatch(error.message, /do-not-print/);
    return true;
  });
});

test('probes require on-air JSON and a non-empty MP3 body chunk', async () => {
  const cancelled = [];
  const fetchImpl = async (url) => {
    if (url.endsWith('/health')) return jsonResponse({ status: 'on-air' });
    return new Response(new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array([9]));
      },
      cancel() {
        cancelled.push(true);
      },
    }), { status: 200, headers: { 'Content-Type': 'audio/mpeg; charset=binary' } });
  };

  await probeHealth('https://radio.example/health', { fetchImpl, attempts: 1 });
  await probeStream('https://radio.example/stream.mp3', { fetchImpl, attempts: 1 });
  assert.equal(cancelled.length, 1);
});

test('regression: stream probe authenticates a private mount without putting the secret in its URL', async () => {
  const expected = `Basic ${Buffer.from('listener:mount-secret').toString('base64')}`;
  const requests = [];
  const server = await recordingServer((req, res) => {
    requests.push({ url: req.url, authorization: req.headers.authorization ?? null });
    if (req.url === '/public' || req.headers.authorization === expected) {
      res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      res.end(Buffer.from([1, 2, 3]));
      return;
    }
    res.writeHead(401, { 'Content-Type': 'text/plain' });
    res.end('private');
  });

  try {
    await probeStream(`${server.baseUrl}/public`, { attempts: 1 });
    await assert.rejects(
      probeStream(`${server.baseUrl}/private`, { attempts: 1 }),
      /HTTP 401/,
    );
    await probeStream(`${server.baseUrl}/private`, {
      attempts: 1,
      streamPassword: 'mount-secret',
    });
  } finally {
    await server.close();
  }

  assert.deepEqual(requests, [
    { url: '/public', authorization: null },
    { url: '/private', authorization: null },
    { url: '/private', authorization: expected },
  ]);
  assert.ok(requests.every(({ url }) => !url.includes('mount-secret')));
});

test('regression: target and rollback stream verification both retain private-mount auth', async () => {
  const expected = `Basic ${Buffer.from('listener:mount-secret').toString('base64')}`;
  const streamAuthorizations = [];
  let streamProbeCount = 0;
  const server = await recordingServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'on-air' }));
      return;
    }
    streamAuthorizations.push(req.headers.authorization ?? null);
    streamProbeCount += 1;
    if (req.headers.authorization !== expected || streamProbeCount === 1) {
      res.writeHead(streamProbeCount === 1 ? 503 : 401, { 'Content-Type': 'text/plain' });
      res.end('not ready');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
    res.end(Buffer.from([9]));
  });
  let updates = 0;
  const client = {
    snapshotStack: async () => ({ Env: oldEnv, StackFileContent: oldFile }),
    updateStack: async () => { updates += 1; },
    verifyAnalyzerDeployment: async () => {},
  };

  try {
    await assert.rejects(deployWithRollback({
      client,
      manifest: releaseManifest,
      targetVersion: 'v0.42.0-obiwave.1',
      healthUrl: `${server.baseUrl}/health`,
      streamUrl: `${server.baseUrl}/private`,
      streamPassword: 'mount-secret',
      attempts: 1,
    }), DeploymentRolledBackError);
  } finally {
    await server.close();
  }

  assert.equal(updates, 2);
  assert.deepEqual(streamAuthorizations, [expected, expected]);
});

test('probes use an independently injected short timeout', async () => {
  const timeoutSignals = [];
  const signalFactory = (milliseconds) => {
    timeoutSignals.push(milliseconds);
    return new AbortController().signal;
  };
  const fetchImpl = async (url) => url.endsWith('/health')
    ? jsonResponse({ status: 'on-air' })
    : streamResponse();

  await probeHealth('https://radio.example/health', {
    fetchImpl, attempts: 1, probeTimeoutMs: 3_000, signalFactory,
  });
  await probeStream('https://radio.example/stream.mp3', {
    fetchImpl, attempts: 1, probeTimeoutMs: 3_000, signalFactory,
  });

  assert.deepEqual(timeoutSignals, [3_000, 3_000]);
});

test('stream probe cancels response bodies rejected by HTTP status or content type', async () => {
  for (const fixture of [
    { status: 503, contentType: 'audio/mpeg', expected: /HTTP 503/ },
    { status: 200, contentType: 'text/html', expected: /unexpected content type text\/html/ },
  ]) {
    let cancelled = 0;
    const body = {
      getReader() {
        return {
          read: async () => ({ value: new Uint8Array([1]), done: false }),
          cancel: async () => { cancelled += 1; },
        };
      },
    };
    const fetchImpl = async () => ({
      status: fixture.status,
      headers: { get: () => fixture.contentType },
      body,
    });

    await assert.rejects(
      probeStream('https://radio.example/stream.mp3', { fetchImpl, attempts: 1 }),
      fixture.expected,
    );
    assert.equal(cancelled, 1);
  }
});

test('stream probe preserves the original read error when cancellation also fails', async () => {
  const readError = new Error('stream read failed');
  const fetchImpl = async () => ({
    status: 200,
    headers: { get: () => 'audio/mpeg' },
    body: {
      getReader() {
        return {
          read: async () => { throw readError; },
          cancel: async () => { throw new Error('cancel failed'); },
        };
      },
    },
  });

  await assert.rejects(
    probeStream('https://radio.example/stream.mp3', { fetchImpl, attempts: 1 }),
    (error) => error === readError,
  );
});

test('deploys the rendered checked-in manifest without an upstream analyzer pin', async () => {
  const unseededEnv = [
    { name: 'ADMIN_USER', value: 'operator', preserved: 'exactly' },
  ];
  const successfulUpdateCalls = [];
  const portainerFetch = async (url, options = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/api/stacks/7' && options.method === 'PUT') {
      successfulUpdateCalls.push({ url, ...options });
      return jsonResponse({});
    }
    if (parsed.pathname === '/api/stacks/7') return jsonResponse({ Env: unseededEnv });
    if (parsed.pathname === '/api/stacks/7/file') return jsonResponse({ StackFileContent: oldFile });
    const analyzerResponse = analyzerDockerResponse(url, 'v0.42.0-obiwave.1');
    if (analyzerResponse) return analyzerResponse;
    throw new Error(`Unexpected request: ${url}`);
  };
  const probeFetch = async (url) => url.endsWith('/health')
    ? jsonResponse({ status: 'on-air' })
    : streamResponse();

  const result = await deployWithRollback({
    client: clientFor(portainerFetch),
    manifest: releaseManifest,
    targetVersion: 'v0.42.0-obiwave.1',
    healthUrl: 'https://radio.example/health',
    streamUrl: 'https://radio.example/stream.mp3',
    fetchImpl: probeFetch,
    attempts: 1,
    expectedTtsDigest: ttsExpectedDigest,
  });

  assert.equal(successfulUpdateCalls.length, 1);
  const update = JSON.parse(successfulUpdateCalls[0].body);
  assert.deepEqual(update.Env, [
    { name: 'ADMIN_USER', value: 'operator', preserved: 'exactly' },
    { name: 'SUBWAVE_VERSION', value: 'v0.42.0-obiwave.1' },
  ]);
  assert.equal(update.StackFileContent, renderedManifest);
  assert.doesNotMatch(update.StackFileContent, /\$\{SUBWAVE_VERSION[^}]*\}/);
  assert.deepEqual(result, {
    previousVersion: null,
    targetVersion: 'v0.42.0-obiwave.1',
  });
});

test('restores the full snapshot and verifies it after a failed target probe', async () => {
  const rolledBackUpdateCalls = [];
  let updateCount = 0;
  const portainerFetch = async (url, options = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/api/stacks/7' && options.method === 'PUT') {
      updateCount += 1;
      rolledBackUpdateCalls.push({ url, ...options });
      return jsonResponse({});
    }
    if (parsed.pathname === '/api/stacks/7') return jsonResponse({ Env: oldEnv });
    if (parsed.pathname === '/api/stacks/7/file') return jsonResponse({ StackFileContent: oldFile });
    const analyzerResponse = analyzerDockerResponse(url, 'v0.41.0-obiwave.3');
    if (analyzerResponse) return analyzerResponse;
    throw new Error(`Unexpected request: ${url}`);
  };
  const probeFetch = async (url) => {
    if (updateCount === 1 && url.endsWith('/health')) {
      return jsonResponse({ status: 'starting' }, { status: 503 });
    }
    return url.endsWith('/health') ? jsonResponse({ status: 'on-air' }) : streamResponse();
  };
  const sleeps = [];

  await assert.rejects(
    deployWithRollback({
      client: clientFor(portainerFetch),
      manifest: releaseManifest,
      targetVersion: 'v0.42.0-obiwave.1',
      healthUrl: 'https://radio.example/health',
      streamUrl: 'https://radio.example/stream.mp3',
      fetchImpl: probeFetch,
      attempts: 2,
      retryDelayMs: 5_000,
      sleep: async (milliseconds) => sleeps.push(milliseconds),
    }),
    (error) => {
      assert.ok(error instanceof DeploymentRolledBackError);
      assert.equal(error.targetVersion, 'v0.42.0-obiwave.1');
      assert.equal(error.previousVersion, 'v0.41.0-obiwave.3');
      return true;
    },
  );

  assert.equal(rolledBackUpdateCalls.length, 2);
  assert.equal(JSON.parse(rolledBackUpdateCalls[1].body).StackFileContent, oldFile);
  assert.deepEqual(JSON.parse(rolledBackUpdateCalls[1].body).Env, oldEnv);
  assert.deepEqual(sleeps, [5_000]);
});

test('a timed-out target update waits for a bounded grace period before rollback', async () => {
  const updates = [];
  const sleeps = [];
  const client = clientFor(async (url, options = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/api/stacks/7' && options.method === 'PUT') {
      updates.push(JSON.parse(options.body));
      if (updates.length === 1) throw new DOMException('timed out', 'TimeoutError');
      return jsonResponse({});
    }
    if (parsed.pathname === '/api/stacks/7') return jsonResponse({ Env: oldEnv, Status: 1 });
    if (parsed.pathname === '/api/stacks/7/file') return jsonResponse({ StackFileContent: oldFile });
    const analyzerResponse = analyzerDockerResponse(url, 'v0.41.0-obiwave.3');
    if (analyzerResponse) return analyzerResponse;
    throw new Error(`Unexpected request: ${url}`);
  });
  const probeFetch = async (url) => url.endsWith('/health')
    ? jsonResponse({ status: 'on-air' })
    : streamResponse();

  await assert.rejects(deployWithRollback({
    client,
    manifest: releaseManifest,
    targetVersion: 'v0.42.0-obiwave.1',
    healthUrl: 'https://radio.example/health',
    streamUrl: 'https://radio.example/stream.mp3',
    fetchImpl: probeFetch,
    attempts: 1,
    rollbackGraceMs: 12_000,
    sleep: async (milliseconds) => sleeps.push(milliseconds),
  }), DeploymentRolledBackError);

  assert.equal(updates.length, 2);
  assert.deepEqual(updates[1].Env, oldEnv);
  assert.equal(updates[1].StackFileContent, oldFile);
  assert.deepEqual(sleeps, [12_000]);
});

test('an update timeout while reading the response body waits before rollback', async () => {
  const updates = [];
  const sleeps = [];
  const client = clientFor(async (url, options = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/api/stacks/7' && options.method === 'PUT') {
      updates.push(JSON.parse(options.body));
      if (updates.length === 1) {
        return {
          ok: true,
          status: 200,
          text: async () => { throw new DOMException('body timed out', 'TimeoutError'); },
        };
      }
      return jsonResponse({});
    }
    if (parsed.pathname === '/api/stacks/7') return jsonResponse({ Env: oldEnv, Status: 1 });
    if (parsed.pathname === '/api/stacks/7/file') return jsonResponse({ StackFileContent: oldFile });
    const analyzerResponse = analyzerDockerResponse(url, 'v0.41.0-obiwave.3');
    if (analyzerResponse) return analyzerResponse;
    throw new Error(`Unexpected request: ${url}`);
  });
  const probeFetch = async (url) => url.endsWith('/health')
    ? jsonResponse({ status: 'on-air' })
    : streamResponse();

  await assert.rejects(deployWithRollback({
    client,
    manifest: releaseManifest,
    targetVersion: 'v0.42.0-obiwave.1',
    healthUrl: 'https://radio.example/health',
    streamUrl: 'https://radio.example/stream.mp3',
    fetchImpl: probeFetch,
    attempts: 1,
    rollbackGraceMs: 9_000,
    sleep: async (milliseconds) => sleeps.push(milliseconds),
  }), (error) => {
    assert.ok(error instanceof DeploymentRolledBackError);
    assert.ok(error.cause instanceof PortainerRequestTimeoutError);
    assert.equal(error.cause.operation, 'stack update');
    return true;
  });

  assert.equal(updates.length, 2);
  assert.deepEqual(sleeps, [9_000]);
});

test('a failed rollback is a typed incident with sanitized version metadata', async () => {
  let updateCount = 0;
  const client = {
    snapshotStack: async () => ({ Env: oldEnv, StackFileContent: oldFile }),
    updateStack: async () => {
      updateCount += 1;
      if (updateCount === 1) throw new Error('target failed with token=secret');
      throw new Error('rollback failed with manifest=secret');
    },
  };

  await assert.rejects(deployWithRollback({
    client,
    manifest: releaseManifest,
    targetVersion: 'v0.42.0-obiwave.1',
    healthUrl: 'https://radio.example/health',
    streamUrl: 'https://radio.example/stream.mp3',
    attempts: 1,
  }), (error) => {
    assert.ok(error instanceof RollbackIncidentError);
    assert.equal(error.targetVersion, 'v0.42.0-obiwave.1');
    assert.equal(error.previousVersion, 'v0.41.0-obiwave.3');
    assert.doesNotMatch(error.message, /token|manifest|secret/);
    return true;
  });
});

test('release validation rejects malformed tags before any deployment work', async () => {
  let touchedDeployment = false;
  const env = {
    PORTAINER_URL: 'https://portainer.example',
    PORTAINER_API_KEY: 'secret-token',
    PORTAINER_STACK_ID: '7',
    PORTAINER_ENDPOINT_ID: '2',
    SUBWAVE_RELEASE_TAG: 'v0.42.0',
    SUBWAVE_HEALTH_URL: 'https://radio.example/health',
    SUBWAVE_STREAM_URL: 'https://radio.example/stream.mp3',
  };

  await assert.rejects(runRelease({
    env,
    readFile: async () => {
      touchedDeployment = true;
      return newFile;
    },
    clientFactory: () => {
      touchedDeployment = true;
      return {};
    },
  }), /fork-qualified release tag/);
  assert.equal(touchedDeployment, false);
});

test('release forwards the optional production listener secret only as probe configuration', async () => {
  const calls = [];
  await runRelease({
    env: releaseEnv({ SUBWAVE_STREAM_PASSWORD: 'mount-secret' }),
    readFile: async () => releaseManifest,
    clientFactory: () => ({}),
    deploy: async (options) => {
      calls.push(options);
      return {
        previousVersion: 'v0.41.0-obiwave.3',
        targetVersion: options.targetVersion,
      };
    },
    log: () => {},
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].streamPassword, 'mount-secret');
  assert.doesNotMatch(calls[0].streamUrl, /mount-secret/);
});

test('release reports a verified rollback without logging sensitive causes', async () => {
  const logs = [];
  const summaries = [];
  const failure = new DeploymentRolledBackError({
    targetVersion: 'v0.42.0-obiwave.1',
    previousVersion: 'v0.41.0-obiwave.3',
    cause: new Error('token=do-not-print'),
  });

  await assert.rejects(runRelease({
    env: releaseEnv({ GITHUB_STEP_SUMMARY: '/tmp/summary' }),
    readFile: async () => newFile,
    clientFactory: () => ({}),
    deploy: async () => { throw failure; },
    log: (message) => logs.push(message),
    appendFile: async (_path, value) => summaries.push(value),
  }), (error) => error === failure);

  const output = [...logs, ...summaries].join('\n');
  assert.match(output, /Target version: `?v0\.42\.0-obiwave\.1`?/);
  assert.match(output, /Restored previous version: `?v0\.41\.0-obiwave\.3`?/);
  assert.match(output, /rollback verified/i);
  assert.doesNotMatch(output, /do-not-print|token=/);
});

test('release clearly flags an unverified rollback incident without sensitive causes', async () => {
  const logs = [];
  const summaries = [];
  const failure = new RollbackIncidentError({
    targetVersion: 'v0.42.0-obiwave.1',
    previousVersion: 'unexpected\nsecret-previous-value',
    deploymentError: new Error('headers=do-not-print'),
    rollbackError: new Error('response=do-not-print'),
  });

  await assert.rejects(runRelease({
    env: releaseEnv({ GITHUB_STEP_SUMMARY: '/tmp/summary' }),
    readFile: async () => newFile,
    clientFactory: () => ({}),
    deploy: async () => { throw failure; },
    log: (message) => logs.push(message),
    appendFile: async (_path, value) => summaries.push(value),
  }), (error) => error === failure);

  const output = [...logs, ...summaries].join('\n');
  assert.match(output, /Target version: `?v0\.42\.0-obiwave\.1`?/);
  assert.match(output, /Previous version: `?\(not set or unrecognized\)`?/);
  assert.match(output, /ROLLBACK FAILED OR UNVERIFIED/);
  assert.doesNotMatch(output, /do-not-print|headers=|response=|secret-previous-value/);
});

test('release reports sanitized target and rollback HTTP failures for operator diagnosis', async () => {
  const logs = [];
  const failure = new RollbackIncidentError({
    targetVersion: 'v0.42.0-obiwave.1',
    previousVersion: 'v0.41.0-obiwave.3',
    deploymentError: new Error('Portainer stack update failed with HTTP 500'),
    rollbackError: new Error('Portainer stack update failed with HTTP 409'),
  });

  await assert.rejects(runRelease({
    env: releaseEnv(),
    readFile: async () => newFile,
    clientFactory: () => ({}),
    deploy: async () => { throw failure; },
    log: (message) => logs.push(message),
  }), (error) => error === failure);

  const output = logs.join('\n');
  assert.match(output, /Target failure: Portainer stack update failed with HTTP 500/);
  assert.match(output, /Rollback failure: Portainer stack update failed with HTTP 409/);
});

test('release redacts unrecognized target and rollback failure details', async () => {
  const logs = [];
  const failure = new RollbackIncidentError({
    targetVersion: 'v0.42.0-obiwave.1',
    previousVersion: 'v0.41.0-obiwave.3',
    deploymentError: new Error('target token=do-not-print'),
    rollbackError: new Error('rollback response=do-not-print'),
  });

  await assert.rejects(runRelease({
    env: releaseEnv(),
    readFile: async () => newFile,
    clientFactory: () => ({}),
    deploy: async () => { throw failure; },
    log: (message) => logs.push(message),
  }), (error) => error === failure);

  const output = logs.join('\n');
  assert.match(output, /Target failure: Error \(details redacted\)/);
  assert.match(output, /Rollback failure: Error \(details redacted\)/);
  assert.doesNotMatch(output, /do-not-print|token=|response=/);
});

test('release validation reports all missing required configuration before deployment work', async () => {
  let touchedDeployment = false;

  await assert.rejects(runRelease({
    env: { SUBWAVE_RELEASE_TAG: 'v0.42.0-obiwave.1' },
    readFile: async () => {
      touchedDeployment = true;
      return newFile;
    },
    clientFactory: () => {
      touchedDeployment = true;
      return {};
    },
  }), (error) => {
    assert.match(error.message, /PORTAINER_URL/);
    assert.match(error.message, /PORTAINER_API_KEY/);
    assert.match(error.message, /SUBWAVE_STREAM_URL/);
    return true;
  });
  assert.equal(touchedDeployment, false);
});

test('transport loss after accepted deployment waits for terminal status before verified rollback', async () => {
  const sequence = [];
  let pending = false;
  let updates = 0;
  let statusReads = 0;
  const client = clientFor(async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/stacks/7' && options.method === 'PUT') {
      sequence.push('PUT');
      assert.equal(pending, false, 'Portainer would reject overlapping update with HTTP 409');
      updates++;
      if (updates === 1) {
        pending = true;
        throw new TypeError('response lost after request accepted');
      }
      assert.deepEqual(JSON.parse(options.body).Env, oldEnv);
      return jsonResponse({ Status: 1 });
    }
    if (path === '/api/stacks/7') {
      if (updates === 0) return jsonResponse({ Env: oldEnv, Status: 1 });
      sequence.push('GET');
      if (++statusReads === 1) return jsonResponse({ Status: 3 });
      pending = false;
      return jsonResponse({ Status: 1 });
    }
    if (path === '/api/stacks/7/file') return jsonResponse({ StackFileContent: oldFile });
    const analyzer = analyzerDockerResponse(url, 'v0.41.0-obiwave.3');
    if (analyzer) return analyzer;
    throw new Error('Unexpected request');
  });
  client.sleep = async () => {};
  await assert.rejects(deployWithRollback({
    client, manifest: releaseManifest, targetVersion: 'v0.42.0-obiwave.1',
    healthUrl: 'https://radio.example/health', streamUrl: 'https://radio.example/stream.mp3',
    fetchImpl: async url => url.endsWith('/health') ? jsonResponse({ status: 'on-air' }) : streamResponse(),
    attempts: 1,
  }), DeploymentRolledBackError);
  assert.deepEqual(sequence, ['PUT', 'GET', 'GET', 'PUT']);
});
