// Era of a profile, taken from the newest status the account posted.
// Status ids after the snowflake epoch encode the post time. The Wayback
// capture time is a different clock: a 2024 recrawl of a 2019 tweet must not
// change the skin.

const SNOWFLAKE_EPOCH = 1288834974657n;
const SNOWFLAKE_MIN = Date.parse('2010-11-04T00:00:00.000Z');
// Sequential ids topped out near 3e10. About 24 seconds after the snowflake
// epoch, ids are already past 1e11, so anything smaller is pre-snowflake.
const SNOWFLAKE_ID_MIN = 100000000000n;

const FOUNDATIONAL_END = Date.parse('2010-09-14T00:00:00.000Z');
const COVER_END = Date.parse('2014-04-08T00:00:00.000Z');
const HEART_START = Date.parse('2015-11-03T00:00:00.000Z');
const SPREAD_END = Date.parse('2017-06-15T00:00:00.000Z');
const CIRCULAR_END = Date.parse('2019-07-15T00:00:00.000Z');
const CHIRP_START = Date.parse('2021-08-11T00:00:00.000Z');
const COLUMN_END = Date.parse('2023-07-23T00:00:00.000Z');

const COLUMN_FALLBACK = {
  id: 'column',
  postedAt: null,
  determined: false,
  font: 'system',
  favorite: 'heart',
  noun: 'tweets',
};

function statusId(url) {
  // Archived URLs use both /status/123 and the older /statuses/123 form.
  const match = String(url || '').match(/\/status(?:es)?\/(\d+)/);
  return match ? match[1] : null;
}

// Milliseconds the status was posted, or null when the id is not a snowflake
// (sequential ids from before 4 Nov 2010, or a number that does not land in
// a plausible range).
function snowflakePostedAt(id, now) {
  if (!/^\d+$/.test(id)) return null;
  let n;
  try {
    n = BigInt(id);
  } catch {
    return null;
  }
  if (n < SNOWFLAKE_ID_MIN) return null;
  const ms = Number((n >> 22n) + SNOWFLAKE_EPOCH);
  if (!Number.isFinite(ms) || ms < SNOWFLAKE_MIN || ms > now + 86400000) return null;
  return ms;
}

function describe(ms) {
  const postedAt = new Date(ms).toISOString();
  if (ms < FOUNDATIONAL_END) {
    return { id: 'foundational', postedAt, determined: true, font: 'lucida', favorite: 'star', noun: 'updates' };
  }
  if (ms < COVER_END) {
    return { id: 'cover', postedAt, determined: true, font: 'helvetica', favorite: 'star', noun: 'tweets' };
  }
  if (ms < SPREAD_END) {
    return {
      id: 'spread',
      postedAt,
      determined: true,
      font: 'gotham',
      favorite: ms < HEART_START ? 'star' : 'heart',
      noun: 'tweets',
    };
  }
  if (ms < CIRCULAR_END) {
    return { id: 'circular', postedAt, determined: true, font: 'gotham', favorite: 'heart', noun: 'tweets' };
  }
  if (ms < COLUMN_END) {
    return {
      id: 'column',
      postedAt,
      determined: true,
      font: ms < CHIRP_START ? 'system' : 'chirp',
      favorite: 'heart',
      noun: 'tweets',
    };
  }
  return { id: 'x', postedAt, determined: true, font: 'chirp', favorite: 'heart', noun: 'posts' };
}

// captures: [{ url }] from the CDX status list.
// complete: false when the list came from the oldest-first limit= fallback,
// which cannot be trusted as "the latest post".
function eraForCaptures(captures, { complete = true, now = Date.now() } = {}) {
  if (!complete) return { ...COLUMN_FALLBACK };

  let best = null;
  let sawPreSnowflake = false;
  for (const cap of captures || []) {
    const id = statusId(cap && cap.url);
    if (!id) continue;
    const ms = snowflakePostedAt(id, now);
    if (ms == null) {
      sawPreSnowflake = true;
      continue;
    }
    if (best == null || ms > best) best = ms;
  }

  if (best != null) return describe(best);
  if (sawPreSnowflake) {
    return { id: 'foundational', postedAt: null, determined: true, font: 'lucida', favorite: 'star', noun: 'updates' };
  }
  return { ...COLUMN_FALLBACK };
}

module.exports = {
  eraForCaptures,
  snowflakePostedAt,
  statusId,
  SNOWFLAKE_EPOCH,
};
