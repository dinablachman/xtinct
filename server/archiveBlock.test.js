const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {
  BLOCK_COOLDOWN_MS,
  ARCHIVE_BLOCK_MESSAGE,
  archiveIsBlocked,
  blockRemainingMs,
  noteArchiveSuccess,
  noteArchiveFailure,
  archiveBlockResponse,
  resetArchiveBlockForTests,
} = require('./archiveBlock');

const refusal = (code = 'ECONNREFUSED') => ({ code });
const statusErr = (status) => ({ response: { status } });

function mockRes() {
  const headers = {};
  return {
    headers,
    statusCode: null,
    body: null,
    set(name, value) { headers[name] = value; },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) { this.body = body; },
  };
}

describe('archive block rules', { concurrency: false }, () => {
  beforeEach(() => {
    resetArchiveBlockForTests();
  });

  test('a 429 blocks for 45 seconds and a second 429 does not extend it', () => {
    const start = 1_000_000;
    noteArchiveFailure(statusErr(429), start);
    assert.equal(archiveIsBlocked(start), true);
    assert.equal(blockRemainingMs(start), BLOCK_COOLDOWN_MS);

    noteArchiveFailure(statusErr(429), start + 10_000);
    assert.equal(blockRemainingMs(start + 10_000), BLOCK_COOLDOWN_MS - 10_000);
    assert.equal(archiveIsBlocked(start + BLOCK_COOLDOWN_MS), false);
  });

  test('a 503 blocks the same way', () => {
    const start = 5_000;
    noteArchiveFailure(statusErr(503), start);
    assert.equal(blockRemainingMs(start), BLOCK_COOLDOWN_MS);
  });

  test('connection refusals block only on the third in a row', () => {
    const now = 50_000;
    noteArchiveFailure(refusal('ECONNREFUSED'), now);
    noteArchiveFailure(refusal('ECONNRESET'), now);
    assert.equal(archiveIsBlocked(now), false);
    noteArchiveFailure({ cause: { code: 'EAI_AGAIN' } }, now);
    assert.equal(archiveIsBlocked(now), true);
  });

  test('a successful response clears the refusal run', () => {
    const now = 80_000;
    noteArchiveFailure(refusal(), now);
    noteArchiveFailure(refusal(), now);
    noteArchiveSuccess();
    noteArchiveFailure(refusal(), now);
    noteArchiveFailure(refusal(), now);
    assert.equal(archiveIsBlocked(now), false);
    noteArchiveFailure(refusal(), now);
    assert.equal(archiveIsBlocked(now), true);
  });

  test('timeouts do not count toward the run or clear it', () => {
    const now = 90_000;
    noteArchiveFailure(refusal(), now);
    noteArchiveFailure({ code: 'ECONNABORTED' }, now);
    noteArchiveFailure(refusal(), now);
    assert.equal(archiveIsBlocked(now), false);
    noteArchiveFailure(refusal(), now);
    assert.equal(archiveIsBlocked(now), true);
  });

  test('a 429 clears a partial refusal run', () => {
    const start = 200_000;
    noteArchiveFailure(refusal(), start);
    noteArchiveFailure(refusal(), start);
    noteArchiveFailure(statusErr(429), start);
    assert.equal(archiveIsBlocked(start + BLOCK_COOLDOWN_MS), false);
    noteArchiveFailure(refusal(), start + BLOCK_COOLDOWN_MS);
    noteArchiveFailure(refusal(), start + BLOCK_COOLDOWN_MS);
    assert.equal(archiveIsBlocked(start + BLOCK_COOLDOWN_MS), false);
  });

  test('archiveBlockResponse sends 503 and Retry-After', () => {
    const start = 300_000;
    noteArchiveFailure(statusErr(429), start);
    const res = mockRes();
    assert.equal(archiveBlockResponse(res, start + 1500), true);
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers['Retry-After'], '44');
    assert.equal(res.body.error, ARCHIVE_BLOCK_MESSAGE);

    resetArchiveBlockForTests();
    const open = mockRes();
    assert.equal(archiveBlockResponse(open, start), false);
    assert.equal(open.statusCode, null);
  });
});

describe('blocked routes', { concurrency: false }, () => {
  const app = require('./index');
  let server;
  let port;

  beforeEach(async () => {
    resetArchiveBlockForTests();
    noteArchiveFailure(statusErr(429));
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });

  afterEach(async () => {
    resetArchiveBlockForTests();
    if (!server) return;
    const current = server;
    server = null;
    await new Promise((resolve, reject) => current.close((err) => (err ? reject(err) : resolve())));
  });

  test('GET /api/tweets/stream/:username returns 503 while the archive is blocked', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/tweets/stream/jack`);
    assert.equal(res.status, 503);
    const retry = Number(res.headers.get('retry-after'));
    assert.ok(retry >= 1 && retry <= 45);
    const body = await res.json();
    assert.equal(body.error, ARCHIVE_BLOCK_MESSAGE);
  });

  test('GET /api/profile/:username returns 503 while the archive is blocked', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/profile/jack`);
    assert.equal(res.status, 503);
    assert.ok(res.headers.get('retry-after'));
    const body = await res.json();
    assert.equal(body.error, ARCHIVE_BLOCK_MESSAGE);
  });
});
