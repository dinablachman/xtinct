// Process-wide pause when Wayback is refusing this server.
// A single 429 or 503 trips it. Connection refusals trip it only as a run,
// so one reset does not take the app offline. The window does not extend
// while it is already active, so in-flight failures cannot hold it open.

const BLOCK_COOLDOWN_MS = 45 * 1000;
const REFUSAL_RUN = 3;
const REFUSAL_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN']);

const ARCHIVE_BLOCK_MESSAGE = 'The archive is rate-limiting requests right now. Wait a moment and try again.';

let blockedUntil = 0;
let consecutiveRefusals = 0;

function errorCode(err) {
  return err && (err.code || (err.cause && err.cause.code));
}

function errorStatus(err) {
  return err && err.response && err.response.status;
}

function isBlockError(err) {
  const status = errorStatus(err);
  return REFUSAL_CODES.has(errorCode(err)) || status === 429 || status === 503;
}

function archiveIsBlocked(now = Date.now()) {
  return blockedUntil > now;
}

function blockRemainingMs(now = Date.now()) {
  return Math.max(0, blockedUntil - now);
}

function trip(now) {
  if (blockedUntil > now) return;
  blockedUntil = now + BLOCK_COOLDOWN_MS;
  console.warn(`Archive blocked until ${new Date(blockedUntil).toISOString()}`);
}

function noteArchiveSuccess() {
  consecutiveRefusals = 0;
}

function noteArchiveFailure(err, now = Date.now()) {
  if (!isBlockError(err)) return;
  const status = errorStatus(err);
  if (status === 429 || status === 503) {
    trip(now);
    consecutiveRefusals = 0;
    return;
  }
  if (REFUSAL_CODES.has(errorCode(err))) {
    consecutiveRefusals += 1;
    if (consecutiveRefusals >= REFUSAL_RUN) {
      trip(now);
      consecutiveRefusals = 0;
    }
  }
}

function archiveBlockResponse(res, now = Date.now()) {
  const ms = blockRemainingMs(now);
  if (ms <= 0) return false;
  res.set('Retry-After', String(Math.max(1, Math.ceil(ms / 1000))));
  res.status(503).json({ error: ARCHIVE_BLOCK_MESSAGE });
  return true;
}

function resetArchiveBlockForTests() {
  blockedUntil = 0;
  consecutiveRefusals = 0;
}

module.exports = {
  BLOCK_COOLDOWN_MS,
  REFUSAL_RUN,
  ARCHIVE_BLOCK_MESSAGE,
  isBlockError,
  archiveIsBlocked,
  blockRemainingMs,
  noteArchiveSuccess,
  noteArchiveFailure,
  archiveBlockResponse,
  resetArchiveBlockForTests,
};
