const express = require('express');
const axios = require('axios');
const cheerio = require('cheerio');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const app = express();
const PORT = process.env.PORT || 5174;

app.use(cors());

// Render's deploy probe must get a fast 2xx. Archive routes can take longer
// than the 5s health-check limit, so this stays ahead of them.
app.get('/healthz', (req, res) => {
  res.status(200).type('text/plain').send('ok');
});

// Track ongoing requests to prevent duplicates
const ongoingRequests = new Map();

// Tweets per page, ramping up: a tiny first page paints fast, then larger
// batches fill in on scroll. Pages past the schedule reuse the last size.
const PAGE_SCHEDULE = [15, 40, 100];
const sizeForPage = (page) => PAGE_SCHEDULE[Math.min(page, PAGE_SCHEDULE.length - 1)];
function pageRange(page) {
  let start = 0;
  for (let i = 0; i < page; i++) start += sizeForPage(i);
  return { start, end: start + sizeForPage(page) };
}
 
// Parsed timeline per username. Paging and the profile request share it, so a
// scroll or a repeat search does not hit the archive again.
const ACCOUNT_TTL_MS = 10 * 60 * 1000;
const accounts = new Map(); // lowercase username -> account state

// Cache of fully parsed tweets keyed by snapshot URL. Archived tweets never
// change, so once we've fetched + scraped a snapshot we can serve it from
// memory forever (within TTL) — making re-scrolls and repeat searches instant
// and, crucially, sending zero extra requests to the Wayback Machine.
const TWEET_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const TWEET_CACHE_MAX = 5000; // simple cap to bound memory
const tweetCache = new Map(); // snapshotUrl -> { tweet: object|null, expires: number }

// Simple concurrency limiter: caps simultaneous outbound requests to Wayback
class ConcurrencyLimiter {
  constructor(limit) {
    this.limit = limit;
    this.running = 0;
    this.queue = [];
  }

  async run(fn) {
    if (this.running >= this.limit) {
      // Wait for a slot to become available
      await new Promise(resolve => this.queue.push(resolve));
    }
    
    this.running++;
    try {
      return await fn();
    } finally {
      this.running--;
      if (this.queue.length > 0) {
        this.queue.shift()();
      }
    }
  }
}

const limit = new ConcurrencyLimiter(3);

// Helper: strip surrounding quotes from text (e.g. from og:description)
function stripSurroundingQuotes(text) {
  const trimmed = (text || '').trim();
  const quotePairs = [
    ['"', '"'], ["'", "'"], ['\u201C', '\u201D'], ['\u2018', '\u2019'],
  ];
  for (const [open, close] of quotePairs) {
    if (trimmed.length >= 2 && trimmed.startsWith(open) && trimmed.endsWith(close)) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

// Archived og:description is double-encoded, so cheerio's one decode pass leaves
// a stray layer (e.g. "&amp;" instead of "&"). Decode that remaining layer.
// "&amp;" is handled last so "&amp;lt;" doesn't collapse into "<".
function decodeEntities(text) {
  if (!text) return text;
  return text
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

// Helper: convert Wayback timestamp (YYYYMMDDHHMMSS) to ISO string
function parseWaybackTimestamp(waybackTs) {
  if (!waybackTs || waybackTs.length !== 14) return null;
  const year = waybackTs.substring(0, 4);
  const month = waybackTs.substring(4, 6);
  const day = waybackTs.substring(6, 8);
  const hour = waybackTs.substring(8, 10);
  const minute = waybackTs.substring(10, 12);
  const second = waybackTs.substring(12, 14);
  return `${year}-${month}-${day}T${hour}:${minute}:${second}Z`;
}

const CDX_HEADERS = {
  // A bot-labeled agent gets 503s on status/* lookups that a browser agent completes.
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Accept: 'application/json',
};

// One CDX request at a time. Overlapping index queries were coming back 503.
let cdxChain = Promise.resolve();
function withCdxLock(fn) {
  const run = cdxChain.then(fn, fn);
  cdxChain = run.then(() => {}, () => {});
  return run;
}

function isTimeout(err) {
  if (!err) return false;
  return err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT' || /timeout/i.test(err.message || '');
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Single exact-match CDX lookup. Empty is a normal miss (returns []), not a
// failure worth retrying. Transport errors and 429/503/504 retry once.
async function cdxLookup(params, timeoutMs = 12000, options = {}) {
  const attempt = () => withCdxLock(async () => {
    const u = new URL('https://web.archive.org/cdx/search/cdx');
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
    }
    const res = await axios.get(u.toString(), {
      timeout: timeoutMs,
      headers: CDX_HEADERS,
      validateStatus: () => true,
    });
    if (res.status === 429 || res.status === 503 || res.status === 504) {
      const err = new Error(`CDX HTTP ${res.status}`);
      err.response = { status: res.status };
      throw err;
    }
    if (res.status !== 200 || !Array.isArray(res.data)) {
      const err = new Error(`CDX HTTP ${res.status}`);
      err.response = { status: res.status };
      throw err;
    }
    if (res.data.length <= 1) return [];
    const header = res.data[0];
    const urlIdx = header.indexOf('original');
    const tsIdx = header.indexOf('timestamp');
    if (urlIdx < 0 || tsIdx < 0) return [];
    return res.data.slice(1)
      .map(row => ({ url: row[urlIdx], timestamp: row[tsIdx] }))
      .filter(c => c.url && c.timestamp);
  });

  try {
    return await attempt();
  } catch (err) {
    const status = err.response && err.response.status;
    const retryable = isTimeout(err) || isBlockError(err) || status === 429 || status === 503 || status === 504;
    if (!retryable || options.retry === false) throw err;
    console.log(`CDX lookup failed (${err.message}), retrying once`);
    await sleep(1500);
    return attempt();
  }
}

// How many profile-timeline pages we'll download for one account. Each page
// already contains the tweet text, so this replaces a fan-out of status fetches.
const MAX_SNAPSHOT_FETCHES = 6;
const SNAPSHOT_PAGE = 8;

// A throttled or stalled archive pauses an account for a short cooldown rather
// than for the whole cache lifetime. Without this, one slow download froze the
// account at whatever it had loaded (e.g. 1 tweet, "no more") for 10 minutes.
const BLOCK_COOLDOWN_MS = Number(process.env.WAYBACK_BLOCK_COOLDOWN_MS) || 60 * 1000;
function markBlocked(state, why) {
  state.blocked = true;
  state.blockedUntil = Date.now() + BLOCK_COOLDOWN_MS;
  console.log(`@${state.username}: archive ${why}; pausing ${Math.round(BLOCK_COOLDOWN_MS / 1000)}s`);
}

// Accounts downloaded ahead of time with `npm run preload -- <username>` (run
// from a home connection, which the archive doesn't throttle the way it does
// shared cloud IPs). A preloaded account is served from disk with no archive
// requests at all.
const PRELOAD_DIR = path.join(__dirname, 'preloaded');
const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
function readPreloaded(username) {
  if (!HANDLE_RE.test(username)) return null;
  const file = path.join(PRELOAD_DIR, `${username.toLowerCase()}.json`);
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!saved || !Array.isArray(saved.tweets)) return null;
    return saved;
  } catch (err) {
    if (err.code !== 'ENOENT') console.log(`Preloaded file for @${username} unreadable: ${err.message}`);
    return null;
  }
}

function seedFromPreloaded(state, saved) {
  for (const tweet of saved.tweets) {
    if (!tweet || !tweet.id || state.ids.has(tweet.id)) continue;
    state.ids.add(tweet.id);
    state.tweets.push(tweet);
  }
  sortTweetsNewest(state);
  state.profile = { ...(saved.profile || {}) };
  // Nothing left to look up: pages are just slices of the saved list.
  state.preloaded = true;
  state.exhausted = true;
  state.classicExhausted = true;
  state.repliesTried = true;
  state.modernTried = true;
  state.statusTried = true;
  state.statusQueue = [];
  console.log(`@${state.username}: serving ${state.tweets.length} preloaded tweets (saved ${saved.savedAt || 'unknown'})`);
}

function getAccount(username) {
  const key = username.toLowerCase();
  let state = accounts.get(key);
  if (state && state.blocked && state.blockedUntil <= Date.now()) {
    // Cooldown over: resume where we stopped, redoing any lookup the block cut off.
    state.blocked = false;
    if (state.exhaustedByBlock) {
      state.exhausted = false;
      state.exhaustedByBlock = false;
    }
    if (state.statusCdxFailed) {
      state.statusTried = false;
      state.statusCdxFailed = false;
    }
  }
  if (!state || state.expires <= Date.now()) {
    state = {
      key,
      username,
      expires: Date.now() + ACCOUNT_TTL_MS,
      tweets: [],
      ids: new Set(),
      profile: {},
      snapshots: [],
      seenTs: new Set(),
      snapIdx: 0,
      fetchCount: 0,
      cdxCount: 0,
      nextTo: null, // filled on first use, after PROFILE_CLASSIC_CUTOFF exists
      classicExhausted: false,
      modernTried: false,
      repliesTried: false,
      statusTried: false,
      exhausted: false,
      blocked: false,
      chain: Promise.resolve(),
      preloaded: false,
    };
    const saved = readPreloaded(username);
    if (saved) seedFromPreloaded(state, saved);
    accounts.set(key, state);
  }
  return state;
}

function enqueueAccount(state, fn) {
  const run = state.chain.then(fn, fn);
  state.chain = run.then(() => {}, () => {});
  return run;
}

function statusIdFromUrl(url) {
  const m = String(url || '').match(/\/status(?:es)?\/(\d+)(?:[/?#]|$)/i);
  return m ? m[1] : null;
}

// One second before a Wayback timestamp, so an inclusive `to=` query doesn't
// return the same day again.
function stampOffset(ts, deltaMs) {
  const iso = parseWaybackTimestamp(ts);
  if (!iso) return ts;
  const d = new Date(new Date(iso).getTime() + deltaMs);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

function stampBefore(ts) {
  return stampOffset(ts, -1000);
}

function takeFreshSnapshots(state, rows) {
  const fresh = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!row.timestamp || state.seenTs.has(row.timestamp)) continue;
    state.seenTs.add(row.timestamp);
    fresh.push(row);
  }
  return fresh;
}

async function trackedCdx(state, params, timeoutMs, options) {
  state.cdxCount++;
  return cdxLookup(params, timeoutMs, options);
}

// Queue more profile-timeline captures, newest first. Exact-URL CDX (one
// urlkey) returns in well under a second; a `status/*` prefix scan does not.
async function bufferSnapshots(state) {
  if (state.snapIdx < state.snapshots.length || state.exhausted) return;

  try {
    if (!state.classicExhausted) {
      const to = state.nextTo || PROFILE_CLASSIC_CUTOFF;
      const rows = await trackedCdx(state, {
        url: `twitter.com/${state.username}`,
        matchType: 'exact',
        output: 'json',
        fl: 'original,timestamp',
        filter: 'statuscode:200',
        collapse: 'timestamp:8',
        to,
        limit: `-${SNAPSHOT_PAGE}`,
      });
      const fresh = takeFreshSnapshots(state, rows);
      if (fresh.length) {
        state.snapshots.push(...fresh);
        state.nextTo = stampBefore(fresh[fresh.length - 1].timestamp);
        return;
      }
      state.classicExhausted = true;
    }

    if (!state.repliesTried) {
      state.repliesTried = true;
      const rows = await trackedCdx(state, {
        url: `twitter.com/${state.username}/with_replies`,
        matchType: 'exact',
        output: 'json',
        fl: 'original,timestamp',
        filter: 'statuscode:200',
        collapse: 'timestamp:6',
        to: PROFILE_CLASSIC_CUTOFF,
        limit: '-4',
      });
      const fresh = takeFreshSnapshots(state, rows);
      if (fresh.length) {
        state.snapshots.push(...fresh);
        return;
      }
    }

    if (!state.modernTried) {
      state.modernTried = true;
      const rows = await trackedCdx(state, {
        url: `twitter.com/${state.username}`,
        matchType: 'exact',
        output: 'json',
        fl: 'original,timestamp',
        filter: 'statuscode:200',
        collapse: 'timestamp:8',
        from: PROFILE_CLASSIC_CUTOFF,
        limit: '-4',
      });
      const fresh = takeFreshSnapshots(state, rows);
      if (fresh.length) {
        state.snapshots.push(...fresh);
        return;
      }
    }

    state.exhausted = true;
  } catch (err) {
    console.log(`Timeline index failed for @${state.username}: ${err.message}`);
    if (isBlockError(err) || isTimeout(err) || (err.response && (err.response.status === 429 || err.response.status === 503 || err.response.status === 504))) {
      markBlocked(state, `index failed (${err.message})`);
      state.exhaustedByBlock = true;
    }
    state.exhausted = true;
  }
}

function mergeProfile(state, profile) {
  if (!profile) return;
  for (const f of PROFILE_FIELDS) {
    if (!state.profile[f] && profile[f]) state.profile[f] = profile[f];
  }
}

function rememberTweet(state, tweet) {
  if (!tweet || !tweet.id || state.ids.has(tweet.id)) return false;
  const hasMedia = Array.isArray(tweet.media) && tweet.media.length > 0;
  if ((!tweet.text && !hasMedia) || !tweet.timestamp) return false;
  state.ids.add(tweet.id);
  state.tweets.push(tweet);
  return true;
}

function sortTweetsNewest(state) {
  state.tweets.sort((a, b) => (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0));
}

// Tweets from a classic profile (or with_replies) timeline page. The HTML
// already has the text, time, and media, so we don't fetch each status URL.
function extractTweetsFromProfileHtml(html, username, waybackTimestamp) {
  const $ = cheerio.load(html);
  const handle = String(username || '').toLowerCase();
  const profile = extractProfileFromSnapshot($, waybackTimestamp);
  const tweets = [];

  $('.js-stream-tweet').each((_, el) => {
    const $el = $(el);
    const permalink = $el.attr('data-permalink-path') || '';
    const retweetId = $el.attr('data-retweet-id') || '';
    const retweeter = String($el.attr('data-retweeter') || '').toLowerCase();
    const author = String($el.attr('data-screen-name') || '').replace(/^@/, '');
    const ownPermalink = permalink.toLowerCase().startsWith(`/${handle}/status/`);
    const ownRetweet = Boolean(retweetId) && retweeter === handle;
    if (!ownPermalink && !ownRetweet) return;

    const id = ownRetweet && !ownPermalink ? retweetId : statusIdFromUrl(permalink);
    if (!id) return;

    let textEl = $el.find('.js-tweet-text').filter((__, n) => $(n).closest('.QuoteTweet').length === 0).first();
    if (!textEl.length) textEl = $el.find('.tweet-text').first();
    let text = stripSurroundingQuotes(decodeEntities(textEl.text().replace(/\s+/g, ' ').trim()));
    if (ownRetweet && !ownPermalink && text) text = `RT @${author}: ${text}`;

    const ms = $el.find('[data-time-ms]').first().attr('data-time-ms');
    const secs = $el.find('[data-time]').first().attr('data-time');
    let timestamp = '';
    if (ms && !Number.isNaN(Number(ms))) timestamp = new Date(Number(ms)).toISOString();
    else if (secs && !Number.isNaN(Number(secs))) timestamp = new Date(Number(secs) * 1000).toISOString();
    if (!timestamp) timestamp = parseWaybackTimestamp(waybackTimestamp) || '';
    if (!text || !timestamp || Number.isNaN(new Date(timestamp).getTime())) return;

    const inReplyId = $el.attr('data-in-reply-to-status-id') || $el.attr('data-in-reply-to-status-id-str') || '';
    const replyFlag = String($el.attr('data-is-reply-to') || '');
    const replyCtx = $el.find('.ReplyingToContextBelowAuthor').first().text().trim();
    let isReply = false;
    let replyingTo = '';
    if (inReplyId || replyFlag === 'true') isReply = true;
    if (/replying to/i.test(replyCtx)) {
      isReply = true;
      replyingTo = replyCtx.replace(/replying to/i, '').replace(/\s+/g, ' ').trim();
    }
    const leadingMentions = (text.match(/^(?:@\w{1,15}\s+)+/) || [''])[0].trim();
    if (leadingMentions && !ownRetweet) {
      isReply = true;
      if (!replyingTo) replyingTo = leadingMentions;
    }

    const archiveUrl = `https://web.archive.org/web/${waybackTimestamp}/https://twitter.com/${handle}/status/${id}`;
    const rich = collectRichContent($, $el, waybackTimestamp, archiveUrl, id, false);

    tweets.push({
      id,
      text,
      timestamp,
      isReply,
      replyingTo,
      media: rich.media,
      quote: rich.quote,
      archiveUrl,
      displayName: String($el.attr('data-name') || '').trim(),
    });
  });

  return { profile, tweets };
}

async function fetchTimelineHtml(cap) {
  const snapshotUrl = `https://web.archive.org/web/${cap.timestamp}id_/${cap.url}`;
  const res = await axios.get(snapshotUrl, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    timeout: 20000,
    responseType: 'text',
    transformResponse: [data => data],
    validateStatus: () => true,
  });
  if (res.status === 429 || res.status === 503 || res.status === 504) {
    const err = new Error(`snapshot HTTP ${res.status}`);
    err.response = { status: res.status };
    throw err;
  }
  if (res.status !== 200) {
    const err = new Error(`snapshot HTTP ${res.status}`);
    throw err;
  }
  return typeof res.data === 'string' ? res.data : String(res.data ?? '');
}

function snowflakeToIso(id) {
  try {
    const ms = Number((BigInt(id) >> 22n) + 1288834974657n);
    if (!Number.isFinite(ms) || ms < 1000000000000) return '';
    return new Date(ms).toISOString();
  } catch (err) {
    return '';
  }
}

// A permalink snapshot is a thread, not one tweet. Pull every post by this
// account out of that one download so we don't fetch a page per tweet.
function tweetsFromStatusHtml(html, username, waybackTimestamp, focusedId) {
  const $ = cheerio.load(html);
  const handle = String(username || '').toLowerCase();
  const classic = extractTweetsFromProfileHtml(html, username, waybackTimestamp);
  const tweets = classic.tweets.slice();
  const seen = new Set(tweets.map(t => t.id));
  const archiveFor = (id) => `https://web.archive.org/web/${waybackTimestamp}/https://twitter.com/${handle}/status/${id}`;

  const push = (id, text, timestamp, extra) => {
    text = stripSurroundingQuotes(decodeEntities(String(text || '').replace(/\s+/g, ' ').trim()));
    if (!id || seen.has(id) || !text) return;
    if (!timestamp) timestamp = snowflakeToIso(id) || parseWaybackTimestamp(waybackTimestamp) || '';
    if (!timestamp || Number.isNaN(new Date(timestamp).getTime())) return;
    seen.add(id);
    tweets.push({
      id,
      text,
      timestamp,
      isReply: !!(extra && extra.isReply),
      replyingTo: (extra && extra.replyingTo) || '',
      media: (extra && extra.media) || [],
      quote: (extra && extra.quote) || null,
      archiveUrl: archiveFor(id),
      displayName: (extra && extra.displayName) || '',
    });
  };

  const ogTitle = $('meta[property="og:title"]').attr('content') || '';
  const titleName = (ogTitle.match(/^(.*?)\s+on (?:Twitter|X)\b/i) || [])[1] || '';
  const displayName = titleName.trim();

  $('article').each((_, el) => {
    const $el = $(el);
    let id = '';
    let author = '';
    $el.find('a[href*="/status/"]').each((__, a) => {
      if (id) return;
      const href = $(a).attr('href') || '';
      const m = href.match(/^\/([^/]+)\/status\/(\d+)/i);
      if (!m) return;
      author = m[1];
      id = m[2];
    });
    if (!id || author.toLowerCase() !== handle) return;
    let text = $el.find('[data-testid="tweetText"]').first().text();
    if (!text) text = $el.find('.tweet-text, .js-tweet-text').first().text();
    const time = $el.find('time').first().attr('datetime') || '';
    const media = [];
    $el.find('img').each((__, img) => {
      const src = $(img).attr('src') || '';
      if (/pbs\.twimg\.com\/media\//.test(src)) {
        media.push({ type: 'photo', src: archiveImageUrl(src, waybackTimestamp) });
      }
    });
    const leading = (String(text || '').match(/^(?:@\w{1,15}\s+)+/) || [''])[0].trim();
    push(id, text, time, { isReply: !!leading, replyingTo: leading, media, displayName });
  });

  if (focusedId && !seen.has(focusedId)) {
    const og = $('meta[property="og:description"]').attr('content') || '';
    const published = $('meta[property="article:published_time"]').attr('content')
      || $('time').first().attr('datetime')
      || '';
    const ogImage = $('meta[property="og:image"]').attr('content') || '';
    const media = /pbs\.twimg\.com\/media\//.test(ogImage)
      ? [{ type: 'photo', src: archiveImageUrl(ogImage, waybackTimestamp) }]
      : [];
    const leading = (og.match(/^(?:@\w{1,15}\s+)+/) || [''])[0].trim();
    push(focusedId, og, published, {
      isReply: !!leading,
      replyingTo: leading,
      media,
      displayName,
    });
  }

  return { profile: classic.profile, tweets };
}

// Many 2024+ status captures are X API v2 JSON ({ data, includes: { users,
// media, tweets } }) rather than HTML. Returns null when the body isn't that,
// so the caller falls back to HTML parsing.
function tweetsFromApiJson(body, username, waybackTimestamp) {
  const raw = String(body || '').trimStart();
  if (!raw.startsWith('{')) return null;
  let json;
  try { json = JSON.parse(raw); } catch (err) { return null; }
  const t = json && json.data;
  if (!t || !t.id || !t.created_at) return null;

  const inc = json.includes || {};
  const users = inc.users || [];
  const author = users.find(u => u.id === t.author_id) || {};
  const handle = String(author.username || username || '').toLowerCase();
  if (author.username && handle !== String(username || '').toLowerCase()) return { profile: null, tweets: [] };
  const mediaByKey = new Map((inc.media || []).map(m => [m.media_key, m]));
  const tweetsById = new Map((inc.tweets || []).map(x => [x.id, x]));

  // Expand t.co links; drop the ones that only point at attached media.
  let text = (t.note_tweet && t.note_tweet.text) || t.text || '';
  for (const u of ((t.entities && t.entities.urls) || [])) {
    if (!u.url) continue;
    const isMedia = u.media_key || /\/(photo|video)\/\d+$/.test(u.expanded_url || '');
    text = text.split(u.url).join(isMedia ? '' : (u.display_url || u.expanded_url || u.url));
  }
  text = decodeEntities(text).replace(/\s+/g, ' ').trim();

  const media = [];
  for (const key of ((t.attachments && t.attachments.media_keys) || [])) {
    const m = mediaByKey.get(key);
    if (!m) continue;
    if (m.type === 'photo' && m.url) {
      media.push({ type: 'photo', src: archiveImageUrl(m.url, waybackTimestamp) });
    } else if (m.type === 'video' || m.type === 'animated_gif') {
      const variant = (m.variants || []).filter(v => /mp4/.test(v.content_type || ''))
        .sort((a, b) => (b.bit_rate || 0) - (a.bit_rate || 0))[0];
      media.push({
        type: m.type === 'animated_gif' ? 'gif' : 'video',
        src: variant ? archiveMediaUrl(variant.url, waybackTimestamp) : null,
        poster: m.preview_image_url ? archiveImageUrl(m.preview_image_url, waybackTimestamp) : '',
      });
    }
  }

  const refs = t.referenced_tweets || [];
  const replyRef = refs.find(r => r.type === 'replied_to');
  const isReply = Boolean(replyRef || t.in_reply_to_user_id);
  let replyingTo = '';
  if (isReply) {
    const parent = replyRef && tweetsById.get(replyRef.id);
    const parentUser = users.find(u => u.id === (t.in_reply_to_user_id || (parent && parent.author_id)));
    if (parentUser) replyingTo = `@${parentUser.username}`;
  }

  let quote = null;
  const quoteRef = refs.find(r => r.type === 'quoted');
  if (quoteRef) {
    const q = tweetsById.get(quoteRef.id);
    const qUser = q && users.find(u => u.id === q.author_id);
    const url = qUser ? `https://twitter.com/${qUser.username}/status/${quoteRef.id}` : '';
    quote = q
      ? { available: true, name: (qUser && qUser.name) || '', handle: (qUser && qUser.username) || '', text: decodeEntities(q.text || ''), image: '', url }
      : { available: false, url };
  }

  const profile = {};
  const metrics = author.public_metrics || {};
  const count = (n) => (typeof n === 'number' ? n.toLocaleString('en-US') : '');
  if (author.name) profile.displayName = author.name;
  if (author.profile_image_url) profile.avatarUrl = archiveImageUrl(upgradeAvatarSize(author.profile_image_url), waybackTimestamp);
  if (author.description) profile.bio = decodeEntities(author.description);
  if (author.location) profile.location = author.location;
  if (author.created_at) {
    const d = new Date(author.created_at);
    if (!Number.isNaN(d.getTime())) profile.joinDate = d.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  }
  if (author.url) profile.website = author.url;
  if (metrics.following_count != null) profile.following = count(metrics.following_count);
  if (metrics.followers_count != null) profile.followers = count(metrics.followers_count);

  return {
    profile: Object.keys(profile).length ? profile : null,
    tweets: [{
      id: t.id,
      text,
      timestamp: t.created_at,
      isReply,
      replyingTo,
      media,
      quote,
      archiveUrl: `https://web.archive.org/web/${waybackTimestamp}/https://twitter.com/${handle}/status/${t.id}`,
      displayName: author.name || '',
    }],
  };
}

// Last resort when timeline pages have no tweets. Some accounts were never
// archived as a profile, only as status permalinks. One bounded status/* query,
// then a few sequential page downloads. A burst of one-request-per-tweet is
// what gets the archive to refuse the rest.
// The status/* prefix scan is slow server-side (30-60s observed for an account
// with ~1,800 captures), so it gets its own, longer timeout.
const STATUS_CDX_TIMEOUT_MS = Number(process.env.WAYBACK_STATUS_CDX_TIMEOUT_MS) || 90000;
// One index call lists the whole account (a negative limit still scans every
// capture), so ask for all of it rather than only the newest 100.
const STATUS_QUEUE_MAX = 5000;
// Snapshot downloads stay strictly sequential, spaced out, and bounded per
// request: well under the archive's ~600/min playback limit, and steady
// rather than bursty, which is what gets a shared host IP refused.
const STATUS_FETCH_GAP_MS = Number(process.env.WAYBACK_STATUS_GAP_MS) || 350;
const STATUS_FETCHES_PER_REQUEST = 150;

async function mergeStatusFallback(state, minTweets, isAborted, onProgress) {
  if (!state.statusQueue) state.statusQueue = [];
  if (!state.statusTried) {
    state.statusTried = true;
    let rows = [];
    try {
      rows = await trackedCdx(state, {
        url: `twitter.com/${state.username}/status/*`,
        output: 'json',
        fl: 'original,timestamp',
        // Not statuscode:200: 2024+ captures are X API JSON records that the
        // index lists with statuscode "-". Drop only redirects and errors.
        filter: '!statuscode:[345]..',
        collapse: 'urlkey',
        limit: `-${STATUS_QUEUE_MAX}`,
      }, STATUS_CDX_TIMEOUT_MS, { retry: false });
    } catch (err) {
      console.log(`Status CDX fallback failed for @${state.username}: ${err.message}`);
      if (isBlockError(err) || isTimeout(err)) {
        markBlocked(state, `status index failed (${err.message})`);
        state.statusCdxFailed = true;
        state.exhaustedByBlock = true;
      }
      state.exhausted = true;
      return;
    }

    const captures = [];
    const seen = new Set();
    const own = new RegExp(`/${state.username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/status(?:es)?/(\\d+)(?:[/?#]|$)`, 'i');
    for (const row of rows) {
      const m = String(row.url || '').match(own);
      if (!m) continue;
      const id = m[1];
      if (seen.has(id) || state.ids.has(id)) continue;
      seen.add(id);
      captures.push({ id, url: row.url, timestamp: row.timestamp });
    }
    // CDX returns the window oldest-first. Newest first, so later pages keep going.
    captures.reverse();
    state.statusQueue = captures;
  }

  // Fill this page (pages are index slices, so a short page would skip
  // tweets), one download at a time. API-JSON captures are one tweet per
  // download; HTML permalinks are a thread and usually give several.
  const fetchCap = STATUS_FETCHES_PER_REQUEST;
  let fetched = 0;
  while (state.statusQueue.length && state.tweets.length < minTweets && fetched < fetchCap) {
    if (isAborted && isAborted()) return;
    const cap = state.statusQueue.shift();
    if (state.ids.has(cap.id)) continue;
    fetched++;
    let html = '';
    try {
      html = await fetchTimelineHtml(cap);
    } catch (err) {
      console.log(`Status snapshot ${cap.timestamp} failed: ${err.message}`);
      const status = err.response && err.response.status;
      if (isBlockError(err) || status === 429) {
        // Explicit throttling: put the capture back and pause the account.
        state.statusQueue.unshift(cap);
        markBlocked(state, `refused a download (${err.message})`);
        break;
      }
      if (isTimeout(err) || status === 504) {
        // One slow download isn't a block: retry it next, in place (pages are
        // index slices, so a tweet arriving out of order would shift them).
        // Three timeouts in a row is a block.
        state.statusQueue.unshift(cap);
        state.statusFailStreak = (state.statusFailStreak || 0) + 1;
        if (state.statusFailStreak >= 3) {
          markBlocked(state, 'timed out 3 times in a row');
          break;
        }
        await sleep(2000);
        continue;
      }
      // A plain 404 (the index lists a capture that won't play back): skip it.
      continue;
    }
    state.statusFailStreak = 0;
    const focusedId = statusIdFromUrl(cap.url);
    const parsed = tweetsFromApiJson(html, state.username, cap.timestamp)
      || tweetsFromStatusHtml(html, state.username, cap.timestamp, focusedId);
    mergeProfile(state, parsed.profile);
    let added = 0;
    for (const tweet of parsed.tweets) {
      if (rememberTweet(state, tweet)) added++;
    }
    if (!state.profile.displayName) {
      const named = parsed.tweets.find(t => t.displayName);
      if (named) state.profile.displayName = named.displayName;
    }
    state.statusQueue = state.statusQueue.filter(item => !state.ids.has(item.id));
    sortTweetsNewest(state);
    console.log(`@${state.username} status ${cap.timestamp}: +${added} (total ${state.tweets.length})`);
    if (onProgress && added) onProgress(state);
    if (fetched < fetchCap && state.statusQueue.length && state.tweets.length < minTweets) {
      await sleep(STATUS_FETCH_GAP_MS);
    }
  }
  sortTweetsNewest(state);
  if (!state.statusQueue.length) state.exhausted = true;
  console.log(`Status fallback for @${state.username}: ${fetched} snapshot fetches, ${state.tweets.length} tweets, ${state.statusQueue.length} queued`);
}

// Fetch archived timeline pages until we have at least `minTweets` (or we run
// out of budget). Callers share one queue per account.
async function extendTimeline(username, minTweets, isAborted, onProgress) {
  const state = getAccount(username);
  return enqueueAccount(state, async () => {
    while (state.tweets.length < minTweets && state.fetchCount < MAX_SNAPSHOT_FETCHES && !state.blocked) {
      if (isAborted && isAborted()) return state;
      await bufferSnapshots(state);
      if (state.snapIdx >= state.snapshots.length) {
        if (state.exhausted) break;
        continue;
      }
      const cap = state.snapshots[state.snapIdx++];
      state.fetchCount++;
      let html = '';
      try {
        await sleep(40);
        html = await fetchTimelineHtml(cap);
      } catch (err) {
        console.log(`Timeline snapshot ${cap.timestamp} failed: ${err.message}`);
        if (isBlockError(err)) {
          markBlocked(state, `refused a download (${err.message})`);
          break;
        }
        continue;
      }
      const parsed = extractTweetsFromProfileHtml(html, state.username, cap.timestamp);
      mergeProfile(state, parsed.profile);
      let added = 0;
      for (const tweet of parsed.tweets) {
        if (rememberTweet(state, tweet)) added++;
      }
      if (!state.profile.displayName) {
        const named = parsed.tweets.find(t => t.displayName && !/^RT @/i.test(t.text));
        if (named) state.profile.displayName = named.displayName;
      }
      sortTweetsNewest(state);
      console.log(`@${state.username} ${cap.timestamp}: +${added} tweets (total ${state.tweets.length}, html ${state.fetchCount}, cdx ${state.cdxCount})`);
      // Adjacent days usually archive the same timeline. A page that adds
      // nothing means the next couple of weeks will too, so skip them.
      if (added === 0 && state.tweets.length > 0) {
        const cutoff = stampOffset(cap.timestamp, -14 * 24 * 60 * 60 * 1000);
        while (state.snapIdx < state.snapshots.length && state.snapshots[state.snapIdx].timestamp >= cutoff) {
          state.snapIdx++;
        }
        if (!state.classicExhausted && (!state.nextTo || state.nextTo > cutoff)) state.nextTo = cutoff;
      }
      if (!state.repliesTried && state.tweets.length < minTweets) {
        state.repliesTried = true;
        try {
          const rows = await trackedCdx(state, {
            url: `twitter.com/${state.username}/with_replies`,
            matchType: 'exact',
            output: 'json',
            fl: 'original,timestamp',
            filter: 'statuscode:200',
            collapse: 'timestamp:6',
            to: PROFILE_CLASSIC_CUTOFF,
            limit: '-4',
          });
          const fresh = takeFreshSnapshots(state, rows);
          if (fresh.length) state.snapshots.splice(state.snapIdx, 0, ...fresh);
        } catch (err) {
          console.log(`with_replies lookup failed for @${state.username}: ${err.message}`);
        }
      }
      if (onProgress) onProgress(state);
    }
    // Profile captures can be missing while status permalinks exist. Start
    // that lookup only when the timeline produced nothing, then keep going
    // through the queued permalinks on later pages.
    const startStatus = state.tweets.length === 0 && !state.statusTried;
    const resumeStatus = state.statusTried && state.statusQueue && state.statusQueue.length && state.tweets.length < minTweets;
    if ((startStatus || resumeStatus) && !state.blocked && !(isAborted && isAborted())) {
      await mergeStatusFallback(state, minTweets, isAborted, onProgress);
      if (onProgress) onProgress(state);
    }
    if (state.fetchCount >= MAX_SNAPSHOT_FETCHES && state.snapIdx >= state.snapshots.length && state.classicExhausted && state.repliesTried && state.modernTried) {
      state.exhausted = true;
    }
    return state;
  });
}

function timelineHasMore(state, end) {
  if (state.tweets.length > end) return true;
  if (state.blocked) return false;
  if (state.statusQueue && state.statusQueue.length) return true;
  if (state.fetchCount >= MAX_SNAPSHOT_FETCHES) return false;
  if (state.snapIdx < state.snapshots.length) return true;
  return !state.exhausted;
}

// Helper: build a Wayback URL that serves the raw archived image bytes.
// The `im_` modifier returns the original file (no toolbar), and Wayback
// redirects to the nearest capture, so it works even when the live
// pbs.twimg.com asset is gone (suspended/deleted accounts).
function archiveImageUrl(originalUrl, waybackTimestamp) {
  if (!originalUrl) return '';
  const https = originalUrl.replace(/^http:/, 'https:');
  return `https://web.archive.org/web/${waybackTimestamp}im_/${https}`;
}

// Like archiveImageUrl but uses the `id_` (identity) modifier, which serves the
// raw archived bytes for any resource — used for video/GIF streams where the
// image-only `im_` rewrite isn't appropriate.
function archiveMediaUrl(originalUrl, waybackTimestamp) {
  if (!originalUrl) return '';
  const https = originalUrl.replace(/^http:/, 'https:');
  return `https://web.archive.org/web/${waybackTimestamp}id_/${https}`;
}

// Pull the first CSS background-image URL out of an inline style attribute.
function backgroundImageUrl(style) {
  const m = (style || '').match(/url\(['"]?([^'")]+)['"]?\)/);
  return m ? m[1] : '';
}

// Helper: upgrade a Twitter profile image to a larger variant for crisp avatars
function upgradeAvatarSize(url) {
  return (url || '').replace(/_(normal|bigger|mini|reasonably_small)\./, '_400x400.');
}

// A connection refusal/reset OR an explicit rate-limit status (429/503) from
// Wayback means we're being throttled or IP-blocked; callers use this to stop
// hammering a wall (and to avoid caching the failure as a "no tweet").
function isBlockError(err) {
  const code = err && (err.code || (err.cause && err.cause.code));
  const status = err && err.response && err.response.status;
  return code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EAI_AGAIN'
    || status === 429 || status === 503;
}

// Helper: fetch and extract tweet content + author identity from a Wayback snapshot
// Photos, video, cards, and quote tweets inside `scope`. `pageLevel` is for a
// permalink document: meta tags and the React <article> quote live on the
// page, not on each row of a profile timeline.
function collectRichContent($, scope, waybackTimestamp, archivedPageUrl, currentId, pageLevel) {
  const media = [];
  const seenMedia = new Set();
  const pushMedia = (item) => {
    const key = item.src || item.poster;
    if (!key || seenMedia.has(key)) return;
    seenMedia.add(key);
    media.push(item);
  };

  scope
    .find('.AdaptiveMedia-photoContainer img, .js-adaptive-photo img, .media-thumbnail img')
    .each((i, el) => {
      const src = $(el).attr('src') || $(el).attr('data-image-url') || '';
      if (src && /pbs\.twimg\.com/.test(src) && !/profile_images/.test(src)) {
        pushMedia({ type: 'photo', src: archiveImageUrl(src, waybackTimestamp) });
      }
    });

  scope.find('video').each((i, el) => {
    const poster = $(el).attr('poster') || '';
    const src = $(el).attr('src') || $(el).find('source').first().attr('src') || '';
    const isGif = /tweet_video/.test(src) || $(el).closest('.PlayableMedia--gif').length > 0;
    pushMedia({
      type: isGif ? 'gif' : 'video',
      src: src ? archiveMediaUrl(src, waybackTimestamp) : null,
      poster: poster ? archiveImageUrl(poster, waybackTimestamp) : '',
      href: archivedPageUrl,
    });
  });

  scope
    .find('.PlayableMedia-player, .AdaptiveMedia-videoContainer .AdaptiveMedia-video')
    .each((i, el) => {
      const poster = backgroundImageUrl($(el).attr('style'));
      if (!poster) return;
      const isGif = $(el).closest('.PlayableMedia--gif').length > 0;
      pushMedia({
        type: isGif ? 'gif' : 'video',
        src: null,
        poster: archiveImageUrl(poster, waybackTimestamp),
        href: archivedPageUrl,
      });
    });

  if (pageLevel && media.length === 0) {
    const ogImage = $('meta[property="og:image"]').attr('content')
      || $('meta[name="twitter:image"]').attr('content') || '';
    const playerStream = $('meta[name="twitter:player:stream"]').attr('content')
      || $('meta[property="og:video:url"]').attr('content')
      || $('meta[property="og:video:secure_url"]').attr('content') || '';
    const ogIsVideoThumb = /ext_tw_video_thumb|amplify_video_thumb|tweet_video_thumb/.test(ogImage);
    if (playerStream || ogIsVideoThumb) {
      pushMedia({
        type: 'video',
        src: playerStream ? archiveMediaUrl(playerStream, waybackTimestamp) : null,
        poster: ogImage ? archiveImageUrl(ogImage, waybackTimestamp) : '',
        href: archivedPageUrl,
      });
    } else if (/pbs\.twimg\.com\/media/.test(ogImage)) {
      pushMedia({ type: 'photo', src: archiveImageUrl(ogImage, waybackTimestamp) });
    }
  }

  scope
    .find('.card2, .js-macaw-cards-iframe-container, [data-card2-name], [data-card-name]')
    .each((i, el) => {
      const $el = $(el);
      const cardName = ($el.attr('data-card2-name') || $el.attr('data-card-name') || '').toLowerCase();
      if (/poll/.test(cardName)) return;
      let href = $el.attr('data-card-url') || $el.attr('data-card-href') || '';
      if (/^card:\/\//i.test(href)) href = '';
      const title = $el.find('.card2-text, .SummaryCard-title, [class*="title"]').first().text().trim();
      const description = $el.find('.SummaryCard-description, [class*="description"]').first().text().trim();
      const imgSrc = $el.find('img').first().attr('src')
        || backgroundImageUrl($el.find('[style*="background-image"]').first().attr('style'));
      if (!href && !title && !imgSrc) return;
      media.push({
        type: 'card',
        href,
        title,
        description,
        image: imgSrc && /twimg\.com/.test(imgSrc) ? archiveImageUrl(imgSrc, waybackTimestamp) : imgSrc,
      });
    });

  let quote = null;
  const qEl = scope.find('.QuoteTweet, .QuoteTweet-innerContainer').first();
  if (qEl.length) {
    const href = scope.find('a.QuoteTweet-link').attr('href') || '';
    const url = href ? `https://twitter.com${href}` : '';
    const qName = qEl.find('.QuoteTweet-fullname').first().text().trim();
    const qHandle = qEl.find('.QuoteTweet-screenname, .username').first().text().trim();
    const qText = decodeEntities(qEl.find('.QuoteTweet-text').first().text().trim())
      .replace(/\s*(?:https?:\/\/t\.co\/\w+|pic\.twitter\.com\/\w+)\s*$/i, '')
      .trim();
    let qImg = '';
    qEl.find('img').each((i, el) => {
      const src = $(el).attr('src') || '';
      if (!qImg && /pbs\.twimg\.com\/media/.test(src)) qImg = src;
    });
    if (qName || qText) {
      quote = {
        available: true,
        name: qName,
        handle: qHandle,
        text: qText,
        image: qImg ? archiveImageUrl(qImg, waybackTimestamp) : '',
        url,
      };
    } else {
      quote = { available: false, url };
    }
  }

  if (!quote && pageLevel) {
    $('article').each((i, art) => {
      if (quote) return;
      const $art = $(art);
      if (currentId && $art.find(`a[href*="/status/${currentId}"]`).length === 0) return;
      if ($art.find('[data-testid="tweetText"]').length < 2) return;
      let qHandle = '', qId = '', flEl = null;
      $art.find('a[href*="/status/"]').each((j, a) => {
        if (qId) return;
        const m = ($(a).attr('href') || '').match(/^\/([^/]+)\/status\/(\d+)/);
        if (m && m[2] !== currentId) { qHandle = m[1]; qId = m[2]; flEl = $(a); }
      });
      if (!qId || !flEl) return;
      let box = flEl;
      for (let k = 0; k < 12; k++) {
        box = box.parent();
        if (!box || !box.get(0)) { box = null; break; }
        if (box.find('[data-testid="tweetText"]').length) break;
      }
      if (!box || !box.get(0)) return;
      const qText = decodeEntities(box.find('[data-testid="tweetText"]').first().text().trim());
      const qName = box.find(`a[href="/${qHandle}"]`).first().text().trim();
      let qImg = '';
      box.find('img').each((j, el) => {
        const src = $(el).attr('src') || '';
        if (!qImg && /pbs\.twimg\.com\/media/.test(src)) qImg = src;
      });
      if (qText || qName) {
        quote = {
          available: true,
          name: qName,
          handle: '@' + qHandle,
          text: qText,
          image: qImg ? archiveImageUrl(qImg, waybackTimestamp) : '',
          url: `https://twitter.com/${qHandle}/status/${qId}`,
        };
      }
    });
  }

  return { media, quote };
}

async function extractTweetFromSnapshot(snapshotUrl, waybackTimestamp) {
  const empty = {
    isReply: false,
    replyingTo: '',
    displayName: '',
    avatarUrl: '',
    media: [],
  };
  try {
    // Jitter so the few concurrent workers don't hit Wayback in lockstep bursts.
    await new Promise(r => setTimeout(r, 50 + Math.random() * 150));
    const { data, headers } = await axios.get(snapshotUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      timeout: 7000, // 7 second timeout per request
    });
    
    // Try JSON first
    if (headers['content-type'] && headers['content-type'].includes('application/json')) {
      const json = typeof data === 'string' ? JSON.parse(data) : data;
      if (json && json.data && json.data.text && json.data.created_at) {
        return {
          ...empty,
          text: stripSurroundingQuotes(json.data.text),
          timestamp: json.data.created_at,
        };
      }
    }
    
    // Fallback: HTML parsing
    const $ = cheerio.load(data);

    // The focused tweet on a permalink page. A reply page also renders the
    // parent tweet(s), and every `.tweet` carries `data-permalink-path` with the
    // parent FIRST in the DOM — so `.first()` on that attribute would grab the
    // parent and leak its media/quote into the reply. Prefer the `.permalink-tweet`
    // class (only on the focused tweet), then match by the URL's status id, and
    // only fall back to the first `[data-permalink-path]`.
    const currentId = (snapshotUrl.match(/\/status\/(\d+)/) || [])[1] || '';
    let permalinkTweet = $('.permalink-tweet').first();
    if (!permalinkTweet.length && currentId) {
      permalinkTweet = $(`[data-tweet-id="${currentId}"]`).first();
    }
    if (!permalinkTweet.length) {
      permalinkTweet = $('[data-permalink-path]').first();
    }
    
    // --- tweet text ---
    let text = $('meta[property="og:description"]').attr('content') || '';
    if (!text) {
      text = $('div[data-testid="tweetText"]').text();
    }
    if (!text) {
      // Additional selectors for different Twitter layouts
      text = $('.tweet-text').text() || $('.js-tweet-text').text() || $('[data-testid="tweetText"]').text();
    }
    // Strip wrapping quotes now so downstream checks (e.g. leading @mention
    // reply detection) see the real first character, not a curly quote.
    text = stripSurroundingQuotes(decodeEntities(text));
    
    // Try to find timestamp from tweet content first
    let timestamp = $('meta[property="article:published_time"]').attr('content') || '';
    if (!timestamp) {
      timestamp = $('time').attr('datetime') || '';
    }
    if (!timestamp) {
      // Classic permalink stores a machine-readable epoch on the timestamp
      // element; prefer it over the human title ("4:24 PM - 8 Aug 2021"), which
      // new Date() can't parse and would render as "No date found".
      const tsEl = permalinkTweet.find('[data-time-ms], [data-time]').first();
      const ms = tsEl.attr('data-time-ms');
      const secs = tsEl.attr('data-time');
      if (ms) timestamp = new Date(Number(ms)).toISOString();
      else if (secs) timestamp = new Date(Number(secs) * 1000).toISOString();
    }
    
    // If no tweet timestamp found, use Wayback timestamp as fallback
    if (!timestamp && waybackTimestamp) {
      timestamp = parseWaybackTimestamp(waybackTimestamp);
    }

    // --- reply detection ---
    let isReply = false;
    let replyingTo = '';
    // 1) DOM signals (classic server-rendered layout), when present
    const inReplyId =
      permalinkTweet.attr('data-in-reply-to-status-id') ||
      permalinkTweet.attr('data-in-reply-to-status-id-str') || '';
    const replyCtx = permalinkTweet.find('.ReplyingToContextBelowAuthor').first().text().trim();
    if (inReplyId) isReply = true;
    if (/replying to/i.test(replyCtx)) {
      isReply = true;
      replyingTo = replyCtx.replace(/replying to/i, '').replace(/\s+/g, ' ').trim();
    }
    // 2) Text heuristic: classic replies begin with one or more @mentions
    //    (e.g. "@madwheelclair Science obviously..."). This is the most reliable
    //    signal we have, since og:description rarely includes reply markup.
    const leadingMentions = (text.match(/^(?:@\w{1,15}\s+)+/) || [''])[0].trim();
    if (leadingMentions) {
      isReply = true;
      if (!replyingTo) replyingTo = leadingMentions;
    }

    // --- author display name ---
    let displayName = '';
    const ogTitle = $('meta[property="og:title"]').attr('content') || '';
    const ogMatch = ogTitle.match(/^(.*?)\s+on (?:Twitter|X)\b/i);
    if (ogMatch) displayName = ogMatch[1].trim();
    if (!displayName) {
      // classic title format: "Twitter / Jack Dorsey: ..."
      const classicMatch = ($('title').first().text() || '').match(/^Twitter\s*\/\s*([^:]+)/i);
      if (classicMatch) displayName = classicMatch[1].trim();
    }

    // --- author avatar ---
    let avatarOriginal =
      permalinkTweet.find('img.avatar, img.js-action-profile-avatar, .ProfileAvatar-image').first().attr('src') ||
      $('.permalink-tweet img.avatar').first().attr('src') ||
      $('.profile-pic img').first().attr('src') || '';
    if (!avatarOriginal) {
      // On a text-only tweet, og:image is the author's profile picture.
      const ogImg = $('meta[property="og:image"]').attr('content') || '';
      if (ogImg.includes('profile_images')) avatarOriginal = ogImg;
    }
    if (!avatarOriginal) {
      // Newer/React-era archived pages have no classic avatar markup and put
      // the profile image in a CSS background-image. As a last resort, grab the
      // first profile_images URL anywhere in the page (the author's avatar
      // appears at the top), trimming any trailing quote/paren artifacts.
      const m = data.match(/https?:\/\/pbs\.twimg\.com\/profile_images\/[^\s"'&)\\]+/);
      if (m) avatarOriginal = m[0];
    }
    const avatarUrl = avatarOriginal
      ? archiveImageUrl(upgradeAvatarSize(avatarOriginal), waybackTimestamp)
      : '';

    // The archived page URL (without the `id_` raw modifier), used as the
    // click-through fallback for media we can't play inline.
    const archivedPageUrl = snapshotUrl.replace(/(\/web\/\d+)id_\//, '$1/');
    const scope = permalinkTweet.length ? permalinkTweet : $.root();
    const { media, quote } = collectRichContent($, scope, waybackTimestamp, archivedPageUrl, currentId, true);

    if (text && timestamp) {
      // Classic tweet pages embed the author's ProfileHeaderCard sidebar (bio,
      // location, website, join date, stats, banner). Harvest it so accounts
      // whose profile page was never archived still get a real header.
      const profile = extractProfileFromSnapshot($, waybackTimestamp);
      return {
        text,
        timestamp,
        isReply,
        replyingTo,
        displayName,
        avatarUrl,
        media,
        profile,
        quote,
      };
    }
  } catch (err) {
    if (isBlockError(err) || isTimeout(err)) throw err;
    console.log(`Failed to fetch ${snapshotUrl}: ${err.message}`);
  }
  return null;
}

// Cached wrapper around extractTweetFromSnapshot. Successes stay for the full
// TTL. A parsed miss is cached briefly so a bad URL isn't fetched on every
// page. Timeouts are not cached: the next attempt can still succeed.
const tweetInflight = new Map();
async function getTweet(snapshotUrl, waybackTimestamp) {
  const cached = tweetCache.get(snapshotUrl);
  if (cached && cached.expires > Date.now()) return cached.tweet;
  const inflight = tweetInflight.get(snapshotUrl);
  if (inflight) return inflight;

  const job = (async () => {
    const tweet = await extractTweetFromSnapshot(snapshotUrl, waybackTimestamp);
    if (tweetCache.size >= TWEET_CACHE_MAX) {
      const oldestKey = tweetCache.keys().next().value;
      if (oldestKey !== undefined) tweetCache.delete(oldestKey);
    }
    const ttl = tweet ? TWEET_CACHE_TTL_MS : 2 * 60 * 1000;
    tweetCache.set(snapshotUrl, { tweet, expires: Date.now() + ttl });
    return tweet;
  })().finally(() => tweetInflight.delete(snapshotUrl));

  tweetInflight.set(snapshotUrl, job);
  return job;
}

// --- archived profile (header) support ---
// Profile pages have NO og/twitter meta (unlike tweet pages), so everything
// below is DOM-based against the classic server-rendered `Profile*` markup.
// Post-~2019 captures are empty React shells; those parse to null and are skipped.
const PROFILE_FIELDS = ['displayName', 'avatarUrl', 'bannerUrl', 'bio', 'location', 'joinDate', 'website', 'following', 'followers'];

// The parseable profile markup (ProfileHeaderCard / ProfileNav-stat) only
// exists on the classic server-rendered era; from ~2020 on, twitter.com is a
// React app that archives as an empty shell. So for an active account the
// newest captures are useless and we must reach back to the classic era.
const PROFILE_CLASSIC_CUTOFF = '20200101000000';

// Parse the classic ProfileHeaderCard markup into a fields object. Works on a
// loaded cheerio instance, so it can run against both the profile page AND a
// classic tweet permalink (which embeds the same author sidebar). Returns null
// when no classic markup is present (e.g. empty React-era shells).
function extractProfileFromSnapshot($, waybackTimestamp) {
  const avatarEl = $('.ProfileAvatar-image').first();
  // Empty-shell guard: none of the classic profile markup is present.
  if ($('.ProfileHeaderCard').length === 0 && avatarEl.length === 0 && $('.ProfileNav').length === 0) {
    return null;
  }

  const profile = {};

  const displayName = $('.ProfileHeaderCard-name a, .ProfileHeaderCard-nameLink').first().text().trim();
  if (displayName) profile.displayName = displayName;

  const avatarSrc = avatarEl.attr('src') || $('.ProfileAvatar img').first().attr('src') || '';
  if (avatarSrc && /profile_images/.test(avatarSrc)) {
    profile.avatarUrl = archiveImageUrl(upgradeAvatarSize(avatarSrc), waybackTimestamp);
  }

  const bannerEl = $('.ProfileCanopy-headerBg').first();
  let bannerSrc = bannerEl.find('img').first().attr('src')
    || backgroundImageUrl(bannerEl.attr('style'))
    || backgroundImageUrl(bannerEl.find('[style*="background-image"]').first().attr('style'));
  if (bannerSrc && /profile_banners/.test(bannerSrc)) {
    profile.bannerUrl = archiveImageUrl(bannerSrc, waybackTimestamp);
  }

  const bio = $('.ProfileHeaderCard-bio').first().text().trim();
  if (bio) profile.bio = bio;

  const location = $('.ProfileHeaderCard-locationText').first().text().trim();
  if (location) profile.location = location;

  const joinDateEl = $('.ProfileHeaderCard-joinDateText').first();
  // Prefer the human text ("Joined March 2006") over the title (an exact
  // timestamp); strip a leading "Joined" so the UI can prefix it consistently.
  const joinDate = (joinDateEl.text() || joinDateEl.attr('title') || '')
    .replace(/^\s*Joined\s*/i, '').trim();
  if (joinDate) profile.joinDate = joinDate;

  const urlEl = $('.ProfileHeaderCard-urlText a').first();
  const website = (urlEl.attr('data-original-url') || urlEl.attr('title') || urlEl.text() || '').trim();
  if (website) profile.website = website;

  // Stats live in the nav as title attrs like "2,355 Following" / "3,942,456 Followers".
  $('.ProfileNav-stat').each((i, el) => {
    const title = ($(el).attr('title') || '').trim();
    if (/Following$/i.test(title) && !profile.following) {
      profile.following = title.replace(/\s*Following$/i, '').trim();
    } else if (/Followers$/i.test(title) && !profile.followers) {
      profile.followers = title.replace(/\s*Followers$/i, '').trim();
    }
  });

  return Object.keys(profile).length ? profile : null;
}

// Profile fields come off the same timeline pages as the tweets, so this does
// not start a second CDX pair or a second set of snapshot fetches.
async function getProfile(username) {
  const state = await extendTimeline(username, 1);
  const thin = !state.profile.displayName && !state.profile.bio && !state.profile.avatarUrl;
  if (thin && state.fetchCount < 3 && !state.exhausted && !state.blocked) {
    await extendTimeline(username, state.tweets.length + 1);
  }
  const profile = Object.keys(state.profile).length ? state.profile : null;
  console.log(`Profile for @${username}: ${profile ? `recovered [${Object.keys(profile).join(', ')}]` : 'none'} (html ${state.fetchCount}, cdx ${state.cdxCount})`);
  return profile;
}

// Dedicated profile endpoint. The client fetches this in parallel with the
// tweet stream so the (sometimes slow) profile-page CDX never delays tweets.
// Profile data is optional, so failures resolve to just the handle, not an error.
app.get('/api/profile/:username', async (req, res) => {
  const username = req.params.username.replace(/^@/, '');
  try {
    const profile = await getProfile(username);
    res.json({ handle: username, ...(profile || {}) });
  } catch (err) {
    console.error(`Error fetching profile for @${username}:`, err.message);
    res.json({ handle: username });
  }
});

// Streaming endpoint for progressive loading (paginated for infinite scroll)
app.get('/api/tweets/stream/:username', async (req, res) => {
  const username = req.params.username.replace(/^@/, '');
  const page = Math.max(0, parseInt(req.query.page, 10) || 0);
  
  // Set up Server-Sent Events
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Cache-Control'
  });

  // When the client disconnects (e.g. infinite scroll opens the next page, or
  // the user navigates away), stop processing this page so we don't keep
  // hammering Wayback with fetches whose results nobody will see.
  let aborted = false;
  req.on('close', () => { aborted = true; });

  const sendEvent = (type, data) => {
    if (aborted) return;
    res.write(`data: ${JSON.stringify({ type, data })}\n\n`);
  };

  try {
    const { start, end } = pageRange(page);
    const emitted = new Set();
    let profileSent = false;
    let metaSent = false;

    const emitAvailable = (state) => {
      if (aborted) return;
      const pageTweets = state.tweets.slice(start, end);
      if (!metaSent && pageTweets.length) {
        metaSent = true;
        sendEvent('meta', {
          total: state.tweets.length,
          page,
          hasMore: true,
          count: pageTweets.length,
        });
        sendEvent('progress', { total: pageTweets.length, loaded: 0 });
      }
      if (!profileSent && state.profile && Object.keys(state.profile).length) {
        profileSent = true;
        sendEvent('profile', { handle: username, ...state.profile });
      }
      for (const tweet of pageTweets) {
        if (emitted.has(tweet.id)) continue;
        emitted.add(tweet.id);
        sendEvent('tweet', {
          text: tweet.text,
          timestamp: tweet.timestamp,
          isReply: !!tweet.isReply,
          replyingTo: tweet.replyingTo || '',
          media: tweet.media || [],
          quote: tweet.quote || null,
          archiveUrl: tweet.archiveUrl,
        });
        sendEvent('progress', { total: pageTweets.length, loaded: emitted.size });
      }
    };

    const state = await extendTimeline(username, end, () => aborted, emitAvailable);
    if (aborted) return;
    if (state.blocked && emitted.size === 0 && state.tweets.length === 0) {
      sendEvent('error', { message: 'The archive is rate-limiting requests right now. Wait a moment and try again.' });
      return;
    }
    const pageTweets = state.tweets.slice(start, end);
    const hasMore = timelineHasMore(state, end);
    sendEvent('meta', { total: state.tweets.length, page, hasMore, count: pageTweets.length });
    emitAvailable(state);
    if (aborted) return;
    const cutShort = state.blocked && (
      (state.statusQueue && state.statusQueue.length) || state.statusCdxFailed || !state.exhausted || state.exhaustedByBlock);
    if (cutShort) {
      const secs = Math.max(5, Math.ceil(((state.blockedUntil || Date.now()) - Date.now()) / 1000));
      console.log(`Page ${page} for @${username}: cut short by archive throttling after ${state.tweets.length} tweets`);
      sendEvent('error', {
        message: `The archive is slowing down requests, so only ${state.tweets.length} post${state.tweets.length === 1 ? '' : 's'} loaded. Search again in about ${secs} seconds to load more.`,
      });
      return;
    }
    console.log(`Page ${page} for @${username}: sent ${pageTweets.length}, html ${state.fetchCount}, cdx ${state.cdxCount}, hasMore ${hasMore}`);
    sendEvent('complete', { page, hasMore });
  } catch (err) {
    console.error(`Error fetching tweets for @${username}:`, err.message);
    sendEvent('error', { message: err.message });
  } finally {
    res.end();
  }
});

// Keep original endpoint for backward compatibility
app.get('/api/tweets/:username', async (req, res) => {
  const username = req.params.username.replace(/^@/, '');
  
  // Check if there's already a request in progress for this username
  if (ongoingRequests.has(username)) {
    console.log(`Request already in progress for @${username}, waiting...`);
    try {
      const result = await ongoingRequests.get(username);
      return res.json(result);
    } catch (error) {
      ongoingRequests.delete(username);
      return res.status(500).json({ error: 'Previous request failed' });
    }
  }
  
  // Create a promise for this request
  const requestPromise = (async () => {
    try {
      const state = await extendTimeline(username, 40);
      const tweets = state.tweets.slice(0, 100).map(tweet => ({
        text: tweet.text,
        timestamp: tweet.timestamp,
      }));
      console.log(`Successfully extracted ${tweets.length} tweets for @${username} (html ${state.fetchCount}, cdx ${state.cdxCount})`);
      return tweets;
    } catch (err) {
      console.error(`Error fetching tweets for @${username}:`, err.message);
      
      // Check if it's a timeout error
      if (err.code === 'ECONNABORTED' || err.message.includes('timeout')) {
        throw new Error('Request timeout - Wayback Machine is taking too long to respond. Please try again.');
      }
      
      // Check if it's a network error
      if (err.code === 'ENOTFOUND' || err.code === 'ECONNREFUSED') {
        throw new Error('Wayback Machine is currently unavailable. Please try again later.');
      }
      
      throw new Error('Failed to fetch tweets');
    }
  })();
  
  // Store the promise and handle the response
  ongoingRequests.set(username, requestPromise);
  
  try {
    const tweets = await requestPromise;
    res.json(tweets);
  } catch (error) {
    if (error.message.includes('timeout')) {
      res.status(408).json({ error: error.message });
    } else if (error.message.includes('unavailable')) {
      res.status(503).json({ error: error.message });
    } else {
      res.status(500).json({ error: error.message });
    }
  } finally {
    ongoingRequests.delete(username);
  }
});

// Single-host production: serve the Vite build next to /api. Local `npm run
// server` without a prior client build stays API-only.
const distDir = path.join(__dirname, '..', 'client', 'dist');
if (fs.existsSync(path.join(distDir, 'index.html'))) {
  app.use(express.static(distDir));
  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.path.startsWith('/api')) return next();
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

// Bind every interface. `listen(port)` alone can open IPv6 only, and Render's
// health check connects over IPv4, so the deploy sits until it times out.
const HOST = '0.0.0.0';
// `npm run preload` requires this file for its parsers; only listen when run directly.
if (require.main === module) app.listen(PORT, HOST, (err) => {
  // Express 5 calls this callback on listen errors (e.g. EADDRINUSE).
  // Ignoring `err` logs "running" and then the process exits cleanly.
  if (err) {
    console.error(`Failed to start server on ${HOST}:${PORT}: ${err.message}`);
    process.exit(1);
  }
  console.log(`Server running on ${HOST}:${PORT}`);
});

module.exports = {
  cdxLookup,
  fetchTimelineHtml,
  tweetsFromApiJson,
  tweetsFromStatusHtml,
  statusIdFromUrl,
  isBlockError,
  isTimeout,
  PRELOAD_DIR,
  HANDLE_RE,
};
