'use strict';

const fs = require('node:fs');
const net = require('node:net');

const HARNESS_ID = 'node-crud';
const HARNESS_VERSION = '1.0.0';
const MAX_RESPONSE_BYTES = 65_536;
const DEFAULT_PORT = 3000;
const DEFAULT_READY_TIMEOUT_MS = 10_000;
const DEFAULT_TOTAL_BUDGET_MS = 60_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 2_000;
const POLL_INTERVAL_MS = 100;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Single source of truth for accepted HTTP status codes per check.
 * Mirrors docs/runners/node-crud.md.
 */
const ACCEPTED_STATUSES = {
  listPersons: [200],
  createPerson: [200, 201],
  createEmptyHobbies: [200, 201],
  serverGeneratesId: [200, 201],
  getPersonById: [200],
  listContainsCreated: [200],
  updatePerson: [200],
  deletePerson: [200, 204],
  validationInvalid: [400, 422],
  unknownRoute: [404],
  malformedJson: { min: 400, max: 499 },
  corsSimple: [200],
  getUnknownPerson: [404],
  updateUnknownPerson: [404],
  deleteUnknownPerson: [404],
  invalidUuid: [400],
  corsPreflight: [200, 204],
  jsonContentType: [200],
  noStackLeak: [400, 404, 422],
};

function isAcceptedStatus(spec, status) {
  if (Array.isArray(spec)) {
    return spec.includes(status);
  }
  return status >= spec.min && status <= spec.max;
}

function clampDurationMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 0;
  if (ms > 60_000) return 60_000;
  return Math.round(ms);
}

function clampStatusForReport(status) {
  if (!Number.isInteger(status) || status < 0 || status > 999) {
    return undefined;
  }
  return status;
}

function randomHex(random, len) {
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += Math.floor(random() * 16).toString(16);
  }
  return out;
}

function randomUuid(random) {
  return (
    randomHex(random, 8) +
    '-' +
    randomHex(random, 4) +
    '-4' +
    randomHex(random, 3) +
    '-8' +
    randomHex(random, 3) +
    '-' +
    randomHex(random, 12)
  );
}

function randomPersonPayload(random) {
  const names = ['Ada', 'Linus', 'Grace', 'Alan', 'Margaret', 'Ken', 'Barbara', 'Donald'];
  const hobbyPool = ['reading', 'cycling', 'chess', 'cooking', 'hiking', 'music', 'swimming'];
  const name = `${names[Math.floor(random() * names.length)]}-${randomHex(random, 4)}`;
  const age = 18 + Math.floor(random() * 60);
  const hobbyCount = 1 + Math.floor(random() * 3);
  const hobbies = [];
  for (let i = 0; i < hobbyCount; i += 1) {
    hobbies.push(`${hobbyPool[Math.floor(random() * hobbyPool.length)]}-${randomHex(random, 2)}`);
  }
  return { name, age, hobbies };
}

function parseProcNetTcpPorts(content) {
  const ports = new Set();
  const lines = content.split(/\r?\n/);
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    const cols = line.split(/\s+/);
    if (cols.length < 4) continue;
    const localAddr = cols[1];
    const state = cols[3];
    if (state !== '0A') continue; // TCP_LISTEN
    const colonIdx = localAddr.lastIndexOf(':');
    if (colonIdx < 0) continue;
    const port = parseInt(localAddr.slice(colonIdx + 1), 16);
    if (Number.isInteger(port) && port > 0 && port <= 65_535) {
      ports.add(port);
    }
  }
  return Array.from(ports);
}

function discoverSingleListeningPort() {
  const discovered = new Set();
  for (const procPath of ['/proc/net/tcp', '/proc/net/tcp6']) {
    try {
      const content = fs.readFileSync(procPath, 'utf8');
      for (const p of parseProcNetTcpPorts(content)) {
        discovered.add(p);
      }
    } catch {
      // Ignore missing proc file
    }
  }
  if (discovered.size === 1) {
    return Array.from(discovered)[0];
  }
  return null;
}

function probeTcpPort(port, timeoutMs = 200) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForServerPort({ expectedPort, explicitPort, readyTimeoutMs, now }) {
  const startMs = now();
  while (true) {
    if (explicitPort !== null) {
      if (await probeTcpPort(explicitPort)) {
        return { port: explicitPort, readyMs: Math.max(0, Math.round(now() - startMs)) };
      }
    } else {
      if (await probeTcpPort(expectedPort)) {
        return { port: expectedPort, readyMs: Math.max(0, Math.round(now() - startMs)) };
      }
      const discovered = discoverSingleListeningPort();
      if (discovered !== null && (await probeTcpPort(discovered))) {
        return { port: discovered, readyMs: Math.max(0, Math.round(now() - startMs)) };
      }
    }

    if (now() - startMs >= readyTimeoutMs) {
      return { port: null, readyMs: null };
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

async function readCappedBody(res) {
  if (!res.body) {
    return { text: '', tooLarge: false };
  }
  const reader = res.body.getReader();
  const chunks = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > MAX_RESPONSE_BYTES) {
          try {
            await reader.cancel();
          } catch {
            // Ignore cancel errors
          }
          return { text: '', tooLarge: true };
        }
        chunks.push(Buffer.from(value));
      }
    }
    return { text: Buffer.concat(chunks).toString('utf8'), tooLarge: false };
  } catch (err) {
    throw err;
  }
}

async function safeRequest(baseUrl, path, options, requestTimeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), requestTimeoutMs);

  try {
    const res = await fetch(`${baseUrl}${path}`, {
      method: options.method || 'GET',
      headers: options.headers || {},
      body: options.body,
      redirect: 'manual',
      signal: controller.signal,
    });

    const { text, tooLarge } = await readCappedBody(res);
    if (tooLarge) {
      return { ok: false, errorCode: 'body_too_large' };
    }

    let json = undefined;
    let jsonError = false;
    if (text.length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        jsonError = true;
      }
    }

    return {
      ok: true,
      status: res.status,
      headers: res.headers,
      text,
      json,
      jsonError,
    };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      return { ok: false, errorCode: 'timeout' };
    }
    return { ok: false, errorCode: 'connection_error' };
  } finally {
    clearTimeout(timer);
  }
}

function isPersonShape(obj) {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    return false;
  }
  if (typeof obj.id !== 'string' || !UUID_REGEX.test(obj.id)) {
    return false;
  }
  if (typeof obj.name !== 'string' || obj.name.length === 0) {
    return false;
  }
  if (typeof obj.age !== 'number' || !Number.isFinite(obj.age)) {
    return false;
  }
  if (!Array.isArray(obj.hobbies) || !obj.hobbies.every((h) => typeof h === 'string')) {
    return false;
  }
  return true;
}

function personMatchesInput(person, expected) {
  if (!isPersonShape(person)) return false;
  if (person.name !== expected.name) return false;
  if (person.age !== expected.age) return false;
  if (person.hobbies.length !== expected.hobbies.length) return false;
  for (let i = 0; i < expected.hobbies.length; i += 1) {
    if (person.hobbies[i] !== expected.hobbies[i]) return false;
  }
  return true;
}

function hasStackTraceLeak(text) {
  if (!text) return false;
  if (text.includes('node_modules')) return true;
  if (/\.js:\d+/.test(text)) return true;
  return false;
}

const TEST_SPECS = [
  { id: 'list-persons', requirement: 'README-2', level: 'required' },
  { id: 'create-person', requirement: 'README-2', level: 'required' },
  { id: 'create-empty-hobbies', requirement: 'README-3', level: 'required' },
  { id: 'server-generates-id', requirement: 'README-3', level: 'required' },
  { id: 'get-person-by-id', requirement: 'README-2', level: 'required' },
  { id: 'list-contains-created', requirement: 'README-2', level: 'required' },
  { id: 'update-person', requirement: 'README-2', level: 'required' },
  { id: 'delete-person', requirement: 'README-2', level: 'required' },
  { id: 'validation-missing-name', requirement: 'README-3', level: 'required' },
  { id: 'validation-age-not-number', requirement: 'README-3', level: 'required' },
  { id: 'validation-hobbies-not-array', requirement: 'README-3', level: 'required' },
  { id: 'validation-hobbies-not-strings', requirement: 'README-3', level: 'required' },
  { id: 'unknown-route', requirement: 'README-4', level: 'required' },
  { id: 'malformed-json', requirement: 'README-5', level: 'required' },
  { id: 'cors-simple', requirement: 'README-6', level: 'required' },
  { id: 'get-unknown-person', requirement: 'README-2', level: 'recommended' },
  { id: 'update-unknown-person', requirement: 'README-2', level: 'recommended' },
  { id: 'delete-unknown-person', requirement: 'README-2', level: 'recommended' },
  { id: 'invalid-uuid', requirement: 'README-2', level: 'recommended' },
  { id: 'cors-preflight', requirement: 'README-6', level: 'recommended' },
  { id: 'json-content-type', requirement: 'README-2', level: 'recommended' },
  { id: 'no-stack-leak', requirement: 'README-5', level: 'recommended' },
];

async function runHarness(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const random = typeof options.random === 'function' ? options.random : () => Math.random();
  const expectedPort = Number.isInteger(options.expectedPort) ? options.expectedPort : DEFAULT_PORT;
  const readyTimeoutMs =
    typeof options.readyTimeoutMs === 'number' ? options.readyTimeoutMs : DEFAULT_READY_TIMEOUT_MS;
  const totalBudgetMs =
    typeof options.totalBudgetMs === 'number' ? options.totalBudgetMs : DEFAULT_TOTAL_BUDGET_MS;
  const requestTimeoutMs =
    typeof options.requestTimeoutMs === 'number'
      ? options.requestTimeoutMs
      : DEFAULT_REQUEST_TIMEOUT_MS;

  let explicitPort = null;
  if (options.baseUrl !== undefined) {
    const parsed = new URL(options.baseUrl);
    if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') {
      throw new Error('Harness baseUrl must target http://127.0.0.1');
    }
    explicitPort = parsed.port ? Number(parsed.port) : 80;
  } else if (Number.isInteger(options.port)) {
    explicitPort = options.port;
  }

  const { port: activePort, readyMs } = await waitForServerPort({
    expectedPort,
    explicitPort,
    readyTimeoutMs,
    now,
  });

  if (activePort === null) {
    return {
      schemaVersion: 1,
      harness: { id: HARNESS_ID, version: HARNESS_VERSION },
      port: null,
      serverReady: false,
      readyMs: null,
      tests: [],
    };
  }

  const baseUrl = `http://127.0.0.1:${activePort}`;
  const budgetStartMs = now();
  const tests = [];

  let createdPerson = null;
  const errorBodies = [];

  const req = (path, reqOpts = {}) => safeRequest(baseUrl, path, reqOpts, requestTimeoutMs);

  function failResult(spec, startedAt, code, expected, actual) {
    const res = {
      id: spec.id,
      requirement: spec.requirement,
      level: spec.level,
      status: code === 'timeout' || code === 'connection_error' ? 'error' : 'failed',
      durationMs: clampDurationMs(now() - startedAt),
      code,
    };
    if (expected !== undefined) res.expected = clampStatusForReport(expected);
    if (actual !== undefined) res.actual = clampStatusForReport(actual);
    return res;
  }

  function passResult(spec, startedAt) {
    return {
      id: spec.id,
      requirement: spec.requirement,
      level: spec.level,
      status: 'passed',
      durationMs: clampDurationMs(now() - startedAt),
    };
  }

  async function runSingleTest(spec) {
    const startedAt = now();

    switch (spec.id) {
      case 'list-persons': {
        const r = await req('/person');
        if (!r.ok) return failResult(spec, startedAt, r.errorCode);
        if (!isAcceptedStatus(ACCEPTED_STATUSES.listPersons, r.status)) {
          return failResult(spec, startedAt, 'status_mismatch', 200, r.status);
        }
        if (r.jsonError || !Array.isArray(r.json)) {
          return failResult(spec, startedAt, r.jsonError ? 'invalid_json' : 'shape_mismatch');
        }
        return passResult(spec, startedAt);
      }

      case 'create-person': {
        const payload = randomPersonPayload(random);
        const r = await req('/person', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!r.ok) return failResult(spec, startedAt, r.errorCode);
        if (!isAcceptedStatus(ACCEPTED_STATUSES.createPerson, r.status)) {
          return failResult(spec, startedAt, 'status_mismatch', 201, r.status);
        }
        if (r.jsonError || !personMatchesInput(r.json, payload)) {
          return failResult(spec, startedAt, r.jsonError ? 'invalid_json' : 'shape_mismatch');
        }
        createdPerson = r.json;
        return passResult(spec, startedAt);
      }

      case 'create-empty-hobbies': {
        const base = randomPersonPayload(random);
        const payload = { name: base.name, age: base.age, hobbies: [] };
        const r = await req('/person', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!r.ok) return failResult(spec, startedAt, r.errorCode);
        if (!isAcceptedStatus(ACCEPTED_STATUSES.createEmptyHobbies, r.status)) {
          return failResult(spec, startedAt, 'status_mismatch', 201, r.status);
        }
        if (r.jsonError || !personMatchesInput(r.json, payload)) {
          return failResult(spec, startedAt, r.jsonError ? 'invalid_json' : 'shape_mismatch');
        }
        return passResult(spec, startedAt);
      }

      case 'server-generates-id': {
        const base = randomPersonPayload(random);
        const clientId = randomUuid(random);
        const r = await req('/person', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: clientId, ...base }),
        });
        if (!r.ok) return failResult(spec, startedAt, r.errorCode);
        if (!isAcceptedStatus(ACCEPTED_STATUSES.serverGeneratesId, r.status)) {
          return failResult(spec, startedAt, 'status_mismatch', 201, r.status);
        }
        if (r.jsonError || !personMatchesInput(r.json, base) || r.json.id === clientId) {
          return failResult(spec, startedAt, r.jsonError ? 'invalid_json' : 'shape_mismatch');
        }
        return passResult(spec, startedAt);
      }

      case 'get-person-by-id': {
        if (!createdPerson) {
          return failResult(spec, startedAt, 'shape_mismatch');
        }
        const r = await req(`/person/${createdPerson.id}`);
        if (!r.ok) return failResult(spec, startedAt, r.errorCode);
        if (!isAcceptedStatus(ACCEPTED_STATUSES.getPersonById, r.status)) {
          return failResult(spec, startedAt, 'status_mismatch', 200, r.status);
        }
        if (
          r.jsonError ||
          !personMatchesInput(r.json, createdPerson) ||
          r.json.id !== createdPerson.id
        ) {
          return failResult(spec, startedAt, r.jsonError ? 'invalid_json' : 'shape_mismatch');
        }
        return passResult(spec, startedAt);
      }

      case 'list-contains-created': {
        if (!createdPerson) {
          return failResult(spec, startedAt, 'shape_mismatch');
        }
        const r = await req('/person');
        if (!r.ok) return failResult(spec, startedAt, r.errorCode);
        if (!isAcceptedStatus(ACCEPTED_STATUSES.listContainsCreated, r.status)) {
          return failResult(spec, startedAt, 'status_mismatch', 200, r.status);
        }
        if (r.jsonError || !Array.isArray(r.json)) {
          return failResult(spec, startedAt, r.jsonError ? 'invalid_json' : 'shape_mismatch');
        }
        const found = r.json.some(
          (item) => item && item.id === createdPerson.id && personMatchesInput(item, createdPerson),
        );
        if (!found) {
          return failResult(spec, startedAt, 'shape_mismatch');
        }
        return passResult(spec, startedAt);
      }

      case 'update-person': {
        if (!createdPerson) {
          return failResult(spec, startedAt, 'shape_mismatch');
        }
        const updated = randomPersonPayload(random);
        const r = await req(`/person/${createdPerson.id}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(updated),
        });
        if (!r.ok) return failResult(spec, startedAt, r.errorCode);
        if (!isAcceptedStatus(ACCEPTED_STATUSES.updatePerson, r.status)) {
          return failResult(spec, startedAt, 'status_mismatch', 200, r.status);
        }
        if (
          r.jsonError ||
          !personMatchesInput(r.json, updated) ||
          r.json.id !== createdPerson.id
        ) {
          return failResult(spec, startedAt, r.jsonError ? 'invalid_json' : 'shape_mismatch');
        }
        const follow = await req(`/person/${createdPerson.id}`);
        if (!follow.ok) return failResult(spec, startedAt, follow.errorCode);
        if (!isAcceptedStatus(ACCEPTED_STATUSES.getPersonById, follow.status)) {
          return failResult(spec, startedAt, 'status_mismatch', 200, follow.status);
        }
        if (
          follow.jsonError ||
          !personMatchesInput(follow.json, updated) ||
          follow.json.id !== createdPerson.id
        ) {
          return failResult(spec, startedAt, follow.jsonError ? 'invalid_json' : 'shape_mismatch');
        }
        createdPerson = follow.json;
        return passResult(spec, startedAt);
      }

      case 'delete-person': {
        if (!createdPerson) {
          return failResult(spec, startedAt, 'shape_mismatch');
        }
        const r = await req(`/person/${createdPerson.id}`, { method: 'DELETE' });
        if (!r.ok) return failResult(spec, startedAt, r.errorCode);
        if (!isAcceptedStatus(ACCEPTED_STATUSES.deletePerson, r.status)) {
          return failResult(spec, startedAt, 'status_mismatch', 204, r.status);
        }
        const follow = await req(`/person/${createdPerson.id}`);
        if (!follow.ok) return failResult(spec, startedAt, follow.errorCode);
        if (!isAcceptedStatus(ACCEPTED_STATUSES.getUnknownPerson, follow.status)) {
          return failResult(spec, startedAt, 'status_mismatch', 404, follow.status);
        }
        return passResult(spec, startedAt);
      }

      case 'validation-missing-name': {
        const base = randomPersonPayload(random);
        const r = await req('/person', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ age: base.age, hobbies: base.hobbies }),
        });
        if (!r.ok) return failResult(spec, startedAt, r.errorCode);
        errorBodies.push(r.text);
        if (!isAcceptedStatus(ACCEPTED_STATUSES.validationInvalid, r.status)) {
          return failResult(spec, startedAt, 'status_mismatch', 400, r.status);
        }
        return passResult(spec, startedAt);
      }

      case 'validation-age-not-number': {
        const base = randomPersonPayload(random);
        const r = await req('/person', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: base.name, age: 'not-a-number', hobbies: base.hobbies }),
        });
        if (!r.ok) return failResult(spec, startedAt, r.errorCode);
        errorBodies.push(r.text);
        if (!isAcceptedStatus(ACCEPTED_STATUSES.validationInvalid, r.status)) {
          return failResult(spec, startedAt, 'status_mismatch', 400, r.status);
        }
        return passResult(spec, startedAt);
      }

      case 'validation-hobbies-not-array': {
        const base = randomPersonPayload(random);
        const r = await req('/person', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: base.name, age: base.age, hobbies: 'reading' }),
        });
        if (!r.ok) return failResult(spec, startedAt, r.errorCode);
        errorBodies.push(r.text);
        if (!isAcceptedStatus(ACCEPTED_STATUSES.validationInvalid, r.status)) {
          return failResult(spec, startedAt, 'status_mismatch', 400, r.status);
        }
        return passResult(spec, startedAt);
      }

      case 'validation-hobbies-not-strings': {
        const base = randomPersonPayload(random);
        const r = await req('/person', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: base.name, age: base.age, hobbies: [123, true] }),
        });
        if (!r.ok) return failResult(spec, startedAt, r.errorCode);
        errorBodies.push(r.text);
        if (!isAcceptedStatus(ACCEPTED_STATUSES.validationInvalid, r.status)) {
          return failResult(spec, startedAt, 'status_mismatch', 400, r.status);
        }
        return passResult(spec, startedAt);
      }

      case 'unknown-route': {
        const r = await req(`/some-non/existing/${randomHex(random, 8)}`);
        if (!r.ok) return failResult(spec, startedAt, r.errorCode);
        errorBodies.push(r.text);
        if (!isAcceptedStatus(ACCEPTED_STATUSES.unknownRoute, r.status)) {
          return failResult(spec, startedAt, 'status_mismatch', 404, r.status);
        }
        return passResult(spec, startedAt);
      }

      case 'malformed-json': {
        const r = await req('/person', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{"name": ',
        });
        if (!r.ok) return failResult(spec, startedAt, r.errorCode);
        errorBodies.push(r.text);
        if (!isAcceptedStatus(ACCEPTED_STATUSES.malformedJson, r.status)) {
          return failResult(spec, startedAt, 'status_mismatch', 400, r.status);
        }
        const follow = await req('/person');
        if (!follow.ok) return failResult(spec, startedAt, follow.errorCode);
        if (!isAcceptedStatus(ACCEPTED_STATUSES.listPersons, follow.status)) {
          return failResult(spec, startedAt, 'status_mismatch', 200, follow.status);
        }
        return passResult(spec, startedAt);
      }

      case 'cors-simple': {
        const r = await req('/person', {
          headers: { origin: 'http://example.com' },
        });
        if (!r.ok) return failResult(spec, startedAt, r.errorCode);
        if (!isAcceptedStatus(ACCEPTED_STATUSES.corsSimple, r.status)) {
          return failResult(spec, startedAt, 'status_mismatch', 200, r.status);
        }
        if (!r.headers.get('access-control-allow-origin')) {
          return failResult(spec, startedAt, 'header_missing');
        }
        return passResult(spec, startedAt);
      }

      case 'get-unknown-person': {
        const r = await req(`/person/${randomUuid(random)}`);
        if (!r.ok) return failResult(spec, startedAt, r.errorCode);
        errorBodies.push(r.text);
        if (!isAcceptedStatus(ACCEPTED_STATUSES.getUnknownPerson, r.status)) {
          return failResult(spec, startedAt, 'status_mismatch', 404, r.status);
        }
        return passResult(spec, startedAt);
      }

      case 'update-unknown-person': {
        const payload = randomPersonPayload(random);
        const r = await req(`/person/${randomUuid(random)}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!r.ok) return failResult(spec, startedAt, r.errorCode);
        errorBodies.push(r.text);
        if (!isAcceptedStatus(ACCEPTED_STATUSES.updateUnknownPerson, r.status)) {
          return failResult(spec, startedAt, 'status_mismatch', 404, r.status);
        }
        return passResult(spec, startedAt);
      }

      case 'delete-unknown-person': {
        const r = await req(`/person/${randomUuid(random)}`, { method: 'DELETE' });
        if (!r.ok) return failResult(spec, startedAt, r.errorCode);
        errorBodies.push(r.text);
        if (!isAcceptedStatus(ACCEPTED_STATUSES.deleteUnknownPerson, r.status)) {
          return failResult(spec, startedAt, 'status_mismatch', 404, r.status);
        }
        return passResult(spec, startedAt);
      }

      case 'invalid-uuid': {
        const r = await req('/person/not-a-uuid');
        if (!r.ok) return failResult(spec, startedAt, r.errorCode);
        errorBodies.push(r.text);
        if (!isAcceptedStatus(ACCEPTED_STATUSES.invalidUuid, r.status)) {
          return failResult(spec, startedAt, 'status_mismatch', 400, r.status);
        }
        return passResult(spec, startedAt);
      }

      case 'cors-preflight': {
        const r = await req('/person', {
          method: 'OPTIONS',
          headers: {
            origin: 'http://example.com',
            'access-control-request-method': 'POST',
          },
        });
        if (!r.ok) return failResult(spec, startedAt, r.errorCode);
        if (!isAcceptedStatus(ACCEPTED_STATUSES.corsPreflight, r.status)) {
          return failResult(spec, startedAt, 'status_mismatch', 204, r.status);
        }
        const allowOrigin = r.headers.get('access-control-allow-origin');
        const allowMethods = r.headers.get('access-control-allow-methods') || '';
        if (!allowOrigin || !allowMethods.toUpperCase().includes('POST')) {
          return failResult(spec, startedAt, 'header_missing');
        }
        return passResult(spec, startedAt);
      }

      case 'json-content-type': {
        const r = await req('/person');
        if (!r.ok) return failResult(spec, startedAt, r.errorCode);
        if (!isAcceptedStatus(ACCEPTED_STATUSES.jsonContentType, r.status)) {
          return failResult(spec, startedAt, 'status_mismatch', 200, r.status);
        }
        const ct = r.headers.get('content-type') || '';
        if (!ct.toLowerCase().includes('application/json')) {
          return failResult(spec, startedAt, 'header_missing');
        }
        return passResult(spec, startedAt);
      }

      case 'no-stack-leak': {
        if (errorBodies.length === 0) {
          const r = await req(`/person/${randomUuid(random)}`);
          if (!r.ok) return failResult(spec, startedAt, r.errorCode);
          errorBodies.push(r.text);
        }
        if (errorBodies.some((body) => hasStackTraceLeak(body))) {
          return failResult(spec, startedAt, 'shape_mismatch');
        }
        return passResult(spec, startedAt);
      }

      default:
        return failResult(spec, startedAt, 'shape_mismatch');
    }
  }

  for (let i = 0; i < TEST_SPECS.length; i += 1) {
    const spec = TEST_SPECS[i];
    if (now() - budgetStartMs >= totalBudgetMs) {
      for (let j = i; j < TEST_SPECS.length; j += 1) {
        const rem = TEST_SPECS[j];
        tests.push({
          id: rem.id,
          requirement: rem.requirement,
          level: rem.level,
          status: 'skipped',
          durationMs: 0,
          code: 'budget_exceeded',
        });
      }
      break;
    }

    const result = await runSingleTest(spec);
    tests.push(result);
  }

  return {
    schemaVersion: 1,
    harness: { id: HARNESS_ID, version: HARNESS_VERSION },
    port: activePort,
    serverReady: true,
    readyMs,
    tests,
  };
}

module.exports = {
  ACCEPTED_STATUSES,
  MAX_RESPONSE_BYTES,
  parseProcNetTcpPorts,
  runHarness,
};
