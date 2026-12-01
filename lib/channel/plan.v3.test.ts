import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BUBBLE_GAP_MIN, BUBBLE_WINDOWS, MAX_BUTTONS, MIN_GAP_MIN, POST_WINDOWS, WRITTEN_MIN, WRITTEN_MAX,
  buildDayPlan, dubaiHHMM, dubaiTimeMs, kindWithoutThinNews, planIssues, type PlanFormat,
} from './plan';

const seeded = (seed: number) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const days = ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29'];
const weekendOf = (day: string) => [0, 6].includes(new Date(`${day}T12:00:00Z`).getUTCDay());

function clearsBubbles(at: number, day: string, weekend: boolean): boolean {
  return BUBBLE_WINDOWS[weekend ? 'weekend' : 'weekday'].every((w) => {
    const a = dubaiTimeMs(day, w.start);
    const b = dubaiTimeMs(day, w.end);
    if (at >= a && at <= b) return false;
    if (at < a) return a - at >= BUBBLE_GAP_MIN * 60_000;
    return at - b >= BUBBLE_GAP_MIN * 60_000;
  });
}

test('a weekday and a weekend plan stay inside the v3 quota, window and gaps', () => {
  let bad = 0;
  const detail: string[] = [];
  let prevKind: string | null = null;
  for (let n = 0; n < 400; n++) {
    const day = days[n % days.length];
    const weekend = weekendOf(day);
    const plan = buildDayPlan({
      day, weekend, timeMs: (h) => dubaiTimeMs(day, h), rand: seeded(n + 1), prevKind, trades: !weekend,
      ...(n % 9 === 0 ? { ctas: 2 as const } : {}),
    });
    const issues = planIssues(plan, { weekend, trades: !weekend, prevKind });
    const ctas = plan.filter((p) => p.kind === 'cta').length;
    const open = dubaiTimeMs(day, weekend ? '09:45' : '08:30');
    const close = dubaiTimeMs(day, '00:35');
    const windowOk = plan.every((p) => p.at >= open && p.at <= close);
    const offHour = plan.every((p) => !dubaiHHMM(p.at).endsWith(':00'));
    const bubbleOk = plan.every((p) => clearsBubbles(p.at, day, weekend));
    const inPostWindow = plan.every((p, i) => {
      const w = POST_WINDOWS[weekend ? 'weekend' : 'weekday'][i];
      return p.at >= dubaiTimeMs(day, w.start) && p.at <= dubaiTimeMs(day, w.end);
    });
    if (issues.length || ctas > MAX_BUTTONS || !windowOk || !offHour || !bubbleOk || !inPostWindow || plan.length < WRITTEN_MIN) {
      bad++;
      if (detail.length < 6) detail.push(`${day}#${n} ${issues.join(',') || 'clock'} [${plan.map((p) => p.kind).join(' ')}]`);
    }
    prevKind = plan[plan.length - 1].kind;
  }
  assert.equal(bad, 0, detail.join(' | '));
});

test('10 or 11 written posts, at most 2 buttons, and the hours move', () => {
  const day = '2026-11-25';
  const eleven = buildDayPlan({ day, weekend: false, timeMs: (h) => dubaiTimeMs(day, h), rand: seeded(3), trades: true, count: 11, ctas: 2 });
  assert.equal(eleven.length, 11);
  assert.ok(eleven.length <= WRITTEN_MAX);
  assert.equal(eleven.filter((p) => p.kind === 'cta').length, 2);
  const ten = buildDayPlan({ day, weekend: false, timeMs: (h) => dubaiTimeMs(day, h), rand: seeded(4), trades: true, count: 10, ctas: 1 });
  assert.equal(ten.length, WRITTEN_MIN);
  assert.equal(ten.filter((p) => p.kind === 'cta').length, 1);
  const tenTwo = buildDayPlan({ day, weekend: false, timeMs: (h) => dubaiTimeMs(day, h), rand: seeded(5), trades: true, count: 10, ctas: 2 });
  assert.equal(tenTwo.filter((p) => p.kind === 'cta').length, 2);
  assert.ok(!tenTwo.some((p, i) => p.kind === 'cta' && tenTwo[i + 1]?.kind === 'cta'));
  const a = buildDayPlan({ day, weekend: false, timeMs: (h) => dubaiTimeMs(day, h), rand: seeded(1), trades: true, count: 11, ctas: 1 });
  const b = buildDayPlan({ day: '2026-11-26', weekend: false, timeMs: (h) => dubaiTimeMs('2026-11-26', h), rand: seeded(1), trades: true, count: 11, ctas: 1 });
  assert.notDeepEqual(a.map((p) => p.kind), b.map((p) => p.kind));
  assert.notDeepEqual(a.map((p) => dubaiHHMM(p.at)), b.map((p) => dubaiHHMM(p.at)));
  for (let i = 1; i < a.length; i++) assert.ok(a[i].at - a[i - 1].at >= MIN_GAP_MIN * 60_000);
  assert.ok(a.every((p) => clearsBubbles(p.at, day, false)));
  assert.ok(a[a.length - 1].at >= dubaiTimeMs(day, '23:52'));
  assert.ok(a[a.length - 1].at <= dubaiTimeMs(day, '00:26'));
});

test('weekend has no trade and no invented news, and a day with no facts drops news', () => {
  const day = '2026-11-28';
  const plan = buildDayPlan({ day, weekend: true, timeMs: (h) => dubaiTimeMs(day, h), rand: seeded(8), trades: false, count: 11, ctas: 1 });
  assert.equal(planIssues(plan, { weekend: true, trades: false }).length, 0, plan.map((p) => p.kind).join(','));
  assert.ok(plan.every((p) => p.kind !== 'trade' && p.kind !== 'news' && p.kind !== 'gold'));
  assert.ok(dubaiHHMM(plan[0].at) >= '09:52');
  const taken: PlanFormat[] = ['dubai', 'story', 'news'];
  assert.equal(kindWithoutThinNews('news', false, taken), 'qa');
  assert.equal(kindWithoutThinNews('news', true, taken), 'news');
  assert.equal(kindWithoutThinNews('gold', false, taken), 'gold');
});

test('no win cards means the trade slot is not a CTA', () => {
  const day = '2026-11-24';
  for (let n = 0; n < 30; n++) {
    const plan = buildDayPlan({ day, weekend: false, timeMs: (h) => dubaiTimeMs(day, h), rand: seeded(n + 20), trades: false, count: 11 });
    assert.ok(!plan.some((p) => p.kind === 'trade'));
    assert.ok(plan.filter((p) => p.kind === 'cta').length <= MAX_BUTTONS);
    const tradeAt = plan.findIndex((p) => p.kind === 'cta');
    if (tradeAt > 0) assert.notEqual(plan[tradeAt - 1].kind, 'trade');
  }
});
