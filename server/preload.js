#!/usr/bin/env node
// Download an account's archived tweets ahead of time and save them to
// server/preloaded/<username>.json, which the server then serves instantly
// without contacting the Wayback Machine.
//
// Run this from a home connection: the archive throttles shared cloud IPs
// (like Render's) after a handful of downloads, but not ordinary ones.
//
//   npm run preload -- Acnewarrior72
//   npm run preload -- Acnewarrior72 --gap 800   # slower, gentler
//
// Safe to stop (Ctrl+C) and re-run: progress is saved as it goes and a re-run
// skips tweets that are already in the file.
const fs = require('fs');
const path = require('path');
const {
  cdxLookup, fetchTimelineHtml, tweetsFromApiJson, tweetsFromStatusHtml,
  statusIdFromUrl, isBlockError, isTimeout, PRELOAD_DIR, HANDLE_RE,
} = require('./index.js');

const PROFILE_FIELDS = ['displayName', 'avatarUrl', 'bannerUrl', 'bio', 'location', 'joinDate', 'website', 'following', 'followers'];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function parseArgs(argv) {
  const args = { username: '', gapMs: 500 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--gap') args.gapMs = Math.max(100, Number(argv[++i]) || 500);
    else if (!args.username) args.username = argv[i].replace(/^@/, '');
  }
  return args;
}

function saveFile(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
  fs.renameSync(tmp, file);
}

async function main() {
  const { username, gapMs } = parseArgs(process.argv.slice(2));
  if (!HANDLE_RE.test(username)) {
    console.error('Usage: npm run preload -- <username> [--gap ms]');
    process.exit(1);
  }
  const file = path.join(PRELOAD_DIR, `${username.toLowerCase()}.json`);

  let data = { username, savedAt: null, complete: false, profile: {}, tweets: [] };
  if (fs.existsSync(file)) {
    data = { ...data, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
    console.log(`Resuming: ${data.tweets.length} tweets already saved in ${path.relative(process.cwd(), file)}`);
  }
  const ids = new Set(data.tweets.map(t => t.id));
  const save = (complete) => {
    data.savedAt = new Date().toISOString();
    data.complete = complete;
    data.tweets.sort((a, b) => (a.timestamp < b.timestamp ? 1 : a.timestamp > b.timestamp ? -1 : 0));
    saveFile(file, data);
  };
  process.on('SIGINT', () => {
    save(false);
    console.log(`\nStopped. Saved ${data.tweets.length} tweets; run the same command again to continue.`);
    process.exit(0);
  });

  console.log(`Listing @${username}'s archived tweets (this one query can take a minute or two)...`);
  const rows = await cdxLookup({
    url: `twitter.com/${username}/status/*`,
    output: 'json',
    fl: 'original,timestamp',
    filter: '!statuscode:[345]..', // keep API-JSON captures (statuscode "-")
    collapse: 'urlkey',
  }, 180000);

  // Newest capture per tweet id, newest tweets first.
  const own = new RegExp(`/${username}/status(?:es)?/(\\d+)(?:[/?#]|$)`, 'i');
  const byId = new Map();
  for (const row of rows) {
    const m = String(row.url || '').match(own);
    if (!m) continue;
    const prev = byId.get(m[1]);
    if (!prev || row.timestamp > prev.timestamp) byId.set(m[1], { id: m[1], url: row.url, timestamp: row.timestamp });
  }
  const queue = [...byId.values()]
    .sort((a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : -1))
    .filter(c => !ids.has(c.id));
  console.log(`Found ${byId.size} archived tweets; ${queue.length} left to download (about ${Math.ceil(queue.length * (gapMs + 600) / 60000)} min).`);

  let done = 0;
  let skipped = 0;
  // Every refusal slows the whole run down for good (up to 8s between
  // downloads), so after a pause it doesn't go straight back to the pace
  // that got it refused.
  let gap = gapMs;
  const MAX_GAP_MS = 8000;
  let backoff = Number(process.env.PRELOAD_BACKOFF_MS) || 60000;
  for (const cap of queue) {
    if (ids.has(cap.id)) continue;
    let body = null;
    for (let attempt = 1; body === null; attempt++) {
      try {
        body = await fetchTimelineHtml(cap);
        backoff = Number(process.env.PRELOAD_BACKOFF_MS) || 60000;
      } catch (err) {
        const status = err.response && err.response.status;
        if (isBlockError(err) || status === 429) {
          save(false);
          gap = Math.min(MAX_GAP_MS, Math.max(gap * 2, 1000));
          console.log(`  archive is refusing requests (${err.message}); waiting ${backoff / 1000}s, then 1 download every ${(gap / 1000).toFixed(1)}s (${done}/${queue.length} done so far)`);
          await sleep(backoff);
          backoff = Math.min(backoff * 2, 10 * 60000);
          continue;
        }
        if ((isTimeout(err) || status === 504) && attempt < 3) {
          await sleep(3000);
          continue;
        }
        body = ''; // 404 (listed but not playable) or repeated timeouts: skip
        skipped++;
      }
    }
    if (body) {
      const parsed = tweetsFromApiJson(body, username, cap.timestamp)
        || tweetsFromStatusHtml(body, username, cap.timestamp, statusIdFromUrl(cap.url));
      for (const f of PROFILE_FIELDS) {
        if (!data.profile[f] && parsed.profile && parsed.profile[f]) data.profile[f] = parsed.profile[f];
      }
      for (const tweet of parsed.tweets) {
        if (!tweet || !tweet.id || ids.has(tweet.id)) continue;
        if (!tweet.timestamp || (!tweet.text && !(tweet.media && tweet.media.length))) continue;
        ids.add(tweet.id);
        data.tweets.push(tweet);
      }
    }
    done++;
    if (done % 10 === 0) {
      save(false);
      console.log(`  ${done}/${queue.length} downloaded, ${data.tweets.length} tweets saved, ${skipped} unavailable`);
    }
    await sleep(gap);
  }

  save(true);
  console.log(`Done: ${data.tweets.length} tweets saved to ${path.relative(process.cwd(), file)} (${skipped} captures unavailable).`);
  console.log('Commit that file and deploy; the site will serve this account without contacting the archive.');
}

main().catch(err => {
  console.error(`Preload failed: ${err.message}`);
  process.exit(1);
});
