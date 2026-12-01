import assert from 'node:assert/strict';
import { test } from 'node:test';
import { humanize } from '@/lib/member/replyDraft';
import { check, leadIssue } from './writer';

test('humanize(biz=true) still adds a space before ? and ! (support business unchanged)', () => {
  assert.equal(humanize('You have the app?', true), 'You have the app ?');
  assert.equal(humanize("Let's go!", true), "Let's go !");
  assert.equal(humanize('See https://t.me/algoriadeskbot?start=ch_1118_1712', true).includes('bot?start='), true);
});

test('channel check() keeps English punctuation without a space before ? and !', () => {
  const raw = '👉 Want the next one on your account? Free through the app.';
  const r = check(raw, { tokens: {}, noButton: true, allowedUsd: [], maxChars: 760 });
  assert.equal(r.ok, true, r.ok ? '' : r.why);
  if (r.ok) {
    assert.match(r.text, /account\?/);
    assert.doesNotMatch(r.text, /account \?/);
  }
});

test('channel check() does not insert a space before ? stuck to a closing italic tag', () => {
  const raw = '👉 <i>Want the next one on your account?</i>';
  const r = check(raw, { tokens: {}, noButton: true, allowedUsd: [], maxChars: 760 });
  assert.equal(r.ok, true, r.ok ? '' : r.why);
  if (r.ok) {
    assert.match(r.text, /account\?<\/i>/);
    assert.doesNotMatch(r.text, /account \?/);
  }
});

test('a post with no emoji is refused, and a multi-line post needs a bold hook', () => {
  const base = { tokens: {}, noButton: true, allowedUsd: [] as number[] };
  const bare = check('Gold is open and I am already at the desk.', base);
  assert.equal(bare.ok, false);
  if (!bare.ok) assert.match(bare.why, /emoji/i);
  const oneLine = check('🟡 Gold is open, and I am at the desk with my coffee.', base);
  assert.equal(oneLine.ok, true, oneLine.ok ? '' : oneLine.why);
  const noHook = check('🟡 Friday feels short\n\nCoffee first, then the chart.', base);
  assert.equal(noHook.ok, false);
  if (!noHook.ok) assert.match(noHook.why, /bold hook/i);
  const hooked = check('☕ <b>Friday feels like a short day</b>\n\nCoffee first, then the chart.', base);
  assert.equal(hooked.ok, true, hooked.ok ? '' : hooked.why);
  assert.equal(leadIssue('🟡 One line only.'), null);
  assert.notEqual(leadIssue('No emoji here.\n\nSecond line.'), null);
});
