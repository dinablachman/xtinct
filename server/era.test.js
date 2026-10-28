const test = require('node:test');
const assert = require('node:assert/strict');
const { eraForCaptures, SNOWFLAKE_EPOCH } = require('./era');

const NOW = Date.parse('2026-10-27T00:00:00.000Z');

function snowflake(iso) {
  const ms = BigInt(Date.parse(iso));
  return ((ms - SNOWFLAKE_EPOCH) << 22n).toString();
}

function cap(iso) {
  return { url: `https://twitter.com/someone/status/${snowflake(iso)}` };
}

test('a March 2019 post keeps the circular skin', () => {
  const era = eraForCaptures([cap('2012-05-01T00:00:00.000Z'), cap('2019-03-02T15:11:00.000Z')], { now: NOW });
  assert.equal(era.id, 'circular');
  assert.equal(era.font, 'gotham');
  assert.equal(era.favorite, 'heart');
  assert.equal(era.noun, 'tweets');
  assert.equal(era.determined, true);
  assert.equal(era.postedAt, '2019-03-02T15:11:00.000Z');
});

test('the day the column layout shipped is column, the moment before is circular', () => {
  const before = eraForCaptures([cap('2019-07-14T23:59:59.000Z')], { now: NOW });
  const on = eraForCaptures([cap('2019-07-15T00:00:00.000Z')], { now: NOW });
  assert.equal(before.id, 'circular');
  assert.equal(on.id, 'column');
  assert.equal(on.font, 'system');
});

test('Chirp starts 11 Aug 2021 inside the same column layout', () => {
  const before = eraForCaptures([cap('2021-08-10T23:00:00.000Z')], { now: NOW });
  const on = eraForCaptures([cap('2021-08-11T00:00:00.000Z')], { now: NOW });
  assert.equal(before.id, 'column');
  assert.equal(before.font, 'system');
  assert.equal(on.id, 'column');
  assert.equal(on.font, 'chirp');
});

test('23 Jul 2023 is the X skin', () => {
  const before = eraForCaptures([cap('2023-07-22T23:00:00.000Z')], { now: NOW });
  const on = eraForCaptures([cap('2023-07-23T12:00:00.000Z')], { now: NOW });
  assert.equal(before.id, 'column');
  assert.equal(on.id, 'x');
  assert.equal(on.noun, 'posts');
  assert.equal(on.font, 'chirp');
});

test('redesign boundaries for the earlier skins', () => {
  // Sequential ids predate snowflakes (4 Nov 2010) and carry no day, so the
  // skin is foundational. The first encodable posts are the cover era.
  assert.equal(eraForCaptures([{ url: 'https://twitter.com/jack/status/20' }], { now: NOW }).id, 'foundational');
  assert.equal(eraForCaptures([cap('2010-11-05T00:00:00.000Z')], { now: NOW }).id, 'cover');
  assert.equal(eraForCaptures([cap('2014-04-07T23:00:00.000Z')], { now: NOW }).id, 'cover');
  const star = eraForCaptures([cap('2014-04-08T00:00:00.000Z')], { now: NOW });
  assert.equal(star.id, 'spread');
  assert.equal(star.favorite, 'star');
  const heart = eraForCaptures([cap('2015-11-03T00:00:00.000Z')], { now: NOW });
  assert.equal(heart.id, 'spread');
  assert.equal(heart.favorite, 'heart');
  assert.equal(eraForCaptures([cap('2017-06-14T23:00:00.000Z')], { now: NOW }).id, 'spread');
  assert.equal(eraForCaptures([cap('2017-06-15T00:00:00.000Z')], { now: NOW }).id, 'circular');
});

test('a newer snowflake wins over an older one and over junk ids', () => {
  const era = eraForCaptures([
    { url: 'https://twitter.com/jack/status/undefined' },
    { url: 'https://twitter.com/jack/status/20' },
    { url: `https://twitter.com/someone/statuses/${snowflake('2016-02-01T00:00:00.000Z')}?lang=en` },
    cap('2014-01-01T00:00:00.000Z'),
  ], { now: NOW });
  assert.equal(era.id, 'spread');
  assert.equal(era.favorite, 'heart');
  assert.equal(era.postedAt, '2016-02-01T00:00:00.000Z');
});

test('only pre-snowflake ids use the foundational skin with no invented date', () => {
  const era = eraForCaptures([
    { url: 'https://twitter.com/jack/status/20' },
    { url: 'https://twitter.com/jack/status/29700859247' },
  ], { now: NOW });
  assert.equal(era.id, 'foundational');
  assert.equal(era.determined, true);
  assert.equal(era.postedAt, null);
  assert.equal(era.noun, 'updates');
});

test('a truncated oldest-first CDX list does not invent an era', () => {
  const era = eraForCaptures([cap('2009-01-01T00:00:00.000Z'), { url: 'https://twitter.com/a/status/20' }], {
    complete: false,
    now: NOW,
  });
  assert.deepEqual(era, {
    id: 'column',
    postedAt: null,
    determined: false,
    font: 'system',
    favorite: 'heart',
    noun: 'tweets',
  });
});

test('no status ids leaves the era undetermined', () => {
  const era = eraForCaptures([{ url: 'https://twitter.com/jack' }], { now: NOW });
  assert.equal(era.determined, false);
  assert.equal(era.id, 'column');
});
