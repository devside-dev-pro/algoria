// 🗓 LE PLAN DU JOUR DU CM — GRILLE v3 (27/11/2026, brief Mathieu).
//
// 10 ou 11 posts écrits, plus 4 bulles vidéo placées à part (lib/channel/bubbles.ts).
// Heures de Dubaï (UTC+4), de ~08:30 à ~00:30, jamais à l'heure pile.
// Au moins 20 min entre une bulle et un post écrit. 1 ou 2 CTA (donc 2 boutons au plus) :
// seuls les CTA reçoivent un bouton, dans lib/channel/cm.ts. Le week-end : pas de trade,
// pas d'actu inventée, matinée plus tardive. Deux jours ne répètent ni l'ordre ni les heures.
//
// L'horloge injectée (`timeMs`) doit résoudre une heure de Dubaï : dubaiTimeMs(day, hhmm).
// 00:00–03:59 est le lendemain calendaire à Dubaï, encore le même jour de trading (Paris).

export type PlanFormat =
  | 'backstage' | 'gold' | 'qa' | 'story' | 'trade' | 'poll' | 'lesson' | 'cta'
  | 'dubai' | 'short' | 'news' | 'vip_teaser';

export type PlannedPost = { slot: string; kind: PlanFormat; at: number };

export type ClockWindow = { start: string; end: string };

/** Fenêtres des posts écrits, déjà écartées de 20 min des fenêtres de bulles. */
export const POST_WINDOWS: Record<'weekday' | 'weekend', ClockWindow[]> = {
  weekday: [
    { start: '08:32', end: '09:12' },
    { start: '10:24', end: '10:48' },
    { start: '11:36', end: '12:02' },
    { start: '13:18', end: '13:52' },
    { start: '14:42', end: '15:18' },
    { start: '16:05', end: '16:30' },
    { start: '17:55', end: '18:28' },
    { start: '19:16', end: '19:48' },
    { start: '20:36', end: '20:58' },
    { start: '22:12', end: '22:46' },
    { start: '23:52', end: '00:26' },
  ],
  weekend: [
    { start: '09:52', end: '10:32' },
    { start: '11:55', end: '12:28' },
    { start: '13:12', end: '13:48' },
    { start: '14:55', end: '15:25' },
    { start: '16:05', end: '16:35' },
    { start: '17:15', end: '17:20' },
    { start: '18:25', end: '18:55' },
    { start: '19:40', end: '20:12' },
    { start: '20:55', end: '21:24' },
    { start: '22:35', end: '23:05' },
    { start: '23:50', end: '00:22' },
  ],
};

/** Ancres des 4 bulles, décalées dans la fenêtre, jamais à l'heure pile. */
export const BUBBLE_WINDOWS: Record<'weekday' | 'weekend', ClockWindow[]> = {
  weekday: [
    { start: '09:42', end: '10:02' },
    { start: '12:28', end: '12:52' },
    { start: '16:55', end: '17:18' },
    { start: '21:22', end: '21:48' },
  ],
  weekend: [
    { start: '11:12', end: '11:32' },
    { start: '14:12', end: '14:32' },
    { start: '17:42', end: '18:02' },
    { start: '21:48', end: '22:12' },
  ],
};

/** Écart minimal entre deux posts écrits. Les bulles tiennent dans les trous, à 20 min des posts. */
export const MIN_GAP_MIN = 40;
export const BUBBLE_GAP_MIN = 20;
export const WRITTEN_MIN = 10;
export const WRITTEN_MAX = 11;
export const MAX_BUTTONS = 2;

const WEEKDAY: PlanFormat[][] = [
  ['dubai', 'short', 'news', 'lesson', 'vip_teaser', 'trade', 'gold', 'qa', 'cta', 'short', 'story'],
  ['short', 'dubai', 'gold', 'backstage', 'qa', 'trade', 'news', 'vip_teaser', 'cta', 'short', 'story'],
  ['news', 'short', 'dubai', 'lesson', 'vip_teaser', 'qa', 'trade', 'gold', 'cta', 'short', 'story'],
  ['story', 'short', 'news', 'backstage', 'vip_teaser', 'trade', 'qa', 'gold', 'cta', 'short', 'dubai'],
  ['backstage', 'dubai', 'gold', 'short', 'vip_teaser', 'trade', 'news', 'qa', 'cta', 'lesson', 'short'],
  ['lesson', 'short', 'news', 'dubai', 'qa', 'trade', 'gold', 'vip_teaser', 'cta', 'short', 'story'],
];

const WEEKEND: PlanFormat[][] = [
  ['dubai', 'short', 'story', 'backstage', 'vip_teaser', 'qa', 'lesson', 'short', 'cta', 'story', 'dubai'],
  ['story', 'short', 'dubai', 'lesson', 'qa', 'vip_teaser', 'backstage', 'short', 'cta', 'dubai', 'story'],
  ['short', 'dubai', 'story', 'qa', 'backstage', 'vip_teaser', 'lesson', 'short', 'cta', 'story', 'dubai'],
  ['qa', 'short', 'dubai', 'backstage', 'vip_teaser', 'story', 'lesson', 'short', 'cta', 'story', 'dubai'],
];

const SHORT_KIND: ReadonlySet<string> = new Set(['short', 'vip_teaser', 'qa']);
const LONG_KIND: ReadonlySet<string> = new Set(['news', 'gold']);

export type PlanInput = {
  /** 'YYYY-MM-DD' (journée de trading, Paris). Les heures ci-dessous sont à Dubaï. */
  day: string;
  weekend: boolean;
  /** Instant d'une heure de Dubaï ce jour-là. 00:00–03:59 = lendemain calendaire à Dubaï. */
  timeMs: (hhmm: string) => number;
  /** tirage dans [0, 1[ (Math.random en production ; une graine dans les tests) */
  rand: () => number;
  /** le format du dernier post de la veille (l'ouverture du jour ne le reprend pas) */
  prevKind?: string | null;
  /** cartes de gain actives et jour de séance : sinon le créneau trade devient une phrase courte */
  trades: boolean;
  /** nombre de CTA imposé (webinaire du jour : 2) ; sinon 1 ou 2 */
  ctas?: 1 | 2;
  /** nombre de posts imposé (tests) ; sinon 10 ou 11. Jamais sous 10. */
  count?: number;
};

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** Instant d'une heure de Dubaï sur la journée de trading `day`. */
export function dubaiTimeMs(day: string, hhmm: string): number {
  const h = Number(hhmm.slice(0, 2));
  const date = h < 4 ? addDays(day, 1) : day;
  return Date.parse(`${date}T${hhmm}:00+04:00`);
}

export function dubaiHHMM(ms: number): string {
  return new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Dubai' });
}

const hash = (s: string) => {
  let h = 2166136261;
  for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return h >>> 0;
};

const clone = (row: PlanFormat[]) => row.slice();

function replaceTrade(kinds: PlanFormat[]): void {
  const i = kinds.indexOf('trade');
  if (i < 0) return;
  const neighbors = new Set([kinds[i - 1], kinds[i + 1]]);
  kinds[i] = neighbors.has('short') ? (neighbors.has('lesson') ? 'backstage' : 'lesson') : 'short';
}

/** 2e CTA en fin de grille, séparé du premier par le post d'avant. */
function placeSecondCta(kinds: PlanFormat[], ctas: number): void {
  if (ctas < 2 || kinds.length < 11) return;
  if (kinds[8] !== 'cta') return;
  if (kinds[9] === 'cta' || kinds[9] === 'trade') return;
  kinds[10] = 'cta';
}

type Quota = { weekend: boolean; trades: boolean; prevKind?: string | null; minCtas?: number };

/** À 10 posts, on retire le créneau qui laisse la grille encore valide (CTA séparés, quotas tenus). */
function shrinkTo(kinds: PlanFormat[], n: number, q: Quota): PlanFormat[] {
  const out = kinds.slice();
  while (out.length > n) {
    let cut = -1;
    for (let i = out.length - 1; i >= 0; i--) {
      const next = out.filter((_, idx) => idx !== i);
      if (quotaIssues(next, q).length === 0) { cut = i; break; }
    }
    if (cut < 0) break;
    out.splice(cut, 1);
  }
  return out.slice(0, n);
}

function swapOpen(kinds: PlanFormat[], q: Quota): void {
  const prev = q.prevKind;
  if (!prev || kinds[0] !== prev) return;
  for (let j = 1; j < kinds.length; j++) {
    if (kinds[j] === prev || kinds[j] === 'cta' || kinds[j] === 'trade') continue;
    const next = kinds.slice();
    [next[0], next[j]] = [next[j], next[0]];
    if (quotaIssues(next, { ...q, prevKind: prev }).length === 0) {
      kinds.splice(0, kinds.length, ...next);
      return;
    }
  }
}

/** Pas d'actu solide : le créneau `news` devient du perso, une question ou une phrase courte. Jamais un CTA. */
export function kindWithoutThinNews(kind: PlanFormat, hasFacts: boolean, taken: readonly string[]): PlanFormat {
  if (kind !== 'news' || hasFacts) return kind;
  if (!taken.includes('dubai')) return 'dubai';
  if (!taken.includes('story')) return 'story';
  if (!taken.includes('qa')) return 'qa';
  return 'short';
}

function pickMinute(day: string, win: ClockWindow, timeMs: (hhmm: string) => number, rand: () => number): number {
  const a = timeMs(win.start);
  const b = timeMs(win.end);
  const mins = Math.max(1, Math.round((b - a) / 60_000));
  const skew = hash(`${day}:${win.start}`) % (mins + 1);
  for (let i = 0; i < 24; i++) {
    const step = Math.floor(rand() * (mins + 1));
    const at = a + ((step + skew) % (mins + 1)) * 60_000;
    if (at >= a && at <= b && !dubaiHHMM(at).endsWith(':00')) return at;
  }
  for (let m = 0; m <= mins; m++) {
    const at = a + ((m + skew) % (mins + 1)) * 60_000;
    if (!dubaiHHMM(at).endsWith(':00')) return at;
  }
  return a + 7 * 60_000;
}

/** Le plan d'un jour : 10 ou 11 posts écrits. Les bulles sont choisies ensuite, dans leurs fenêtres. */
export function buildDayPlan(o: PlanInput): PlannedPost[] {
  const count = Math.max(WRITTEN_MIN, Math.min(WRITTEN_MAX, o.count ?? (o.rand() < 0.5 ? 10 : 11)));
  const ctas = o.ctas ?? (o.rand() < 0.55 ? 1 : 2);
  const table = o.weekend ? WEEKEND : WEEKDAY;
  const kinds = clone(table[hash(o.day) % table.length]);
  if (!o.trades || o.weekend) replaceTrade(kinds);
  placeSecondCta(kinds, ctas);
  const quota: Quota = { weekend: o.weekend, trades: o.trades && !o.weekend, minCtas: ctas };
  const trimmed = shrinkTo(kinds, count, quota);
  swapOpen(trimmed, { ...quota, prevKind: o.prevKind ?? null });
  const wins = POST_WINDOWS[o.weekend ? 'weekend' : 'weekday'].slice(0, trimmed.length);
  return trimmed.map((kind, k) => ({
    slot: `p${k + 1}`,
    kind,
    at: pickMinute(o.day, wins[k], o.timeMs, o.rand),
  }));
}

const isShort = (k: string) => SHORT_KIND.has(k);

/** Quotas de kinds, sans les heures. Liste vide = la grille est bonne. */
export function quotaIssues(kinds: string[], o: Quota): string[] {
  const issues: string[] = [];
  if (kinds.length < WRITTEN_MIN || kinds.length > WRITTEN_MAX) issues.push('count');
  const ctas = kinds.filter((k) => k === 'cta').length;
  if (ctas < (o.minCtas ?? 1) || ctas > MAX_BUTTONS) issues.push('cta');
  if (kinds.some((k, i) => k === 'cta' && kinds[i + 1] === 'cta')) issues.push('cta-adj');
  if (kinds.some((k, i) => k === 'trade' && kinds[i + 1] === 'cta')) issues.push('trade-cta');
  if (kinds.some((k, i) => LONG_KIND.has(k) && LONG_KIND.has(kinds[i + 1] ?? ''))) issues.push('long-adj');
  const shortAt = kinds.map((k, i) => (isShort(k) ? i : -1)).filter((i) => i >= 0);
  if (shortAt.length < 3) issues.push('shorts');
  if (shortAt.length > 0 && shortAt.every((i) => i < 4)) issues.push('shorts-morning');
  if (!kinds.some((k) => k === 'short')) issues.push('short');
  if (!kinds.some((k) => k === 'dubai' || k === 'story')) issues.push('perso');
  if (!kinds.some((k) => k === 'backstage' || k === 'lesson')) issues.push('behind');
  if (!kinds.includes('vip_teaser')) issues.push('vip');
  if (!kinds.includes('qa')) issues.push('qa');
  if (o.weekend || !o.trades) { if (kinds.includes('trade')) issues.push('trade-off'); }
  else if (!kinds.includes('trade')) issues.push('trade-missing');
  if (o.weekend && (kinds.includes('news') || kinds.includes('gold') || kinds.includes('trade'))) issues.push('weekend-market');
  if (!o.weekend && !kinds.includes('news') && !kinds.includes('gold')) issues.push('market');
  if (o.prevKind && kinds[0] === o.prevKind) issues.push('prev');
  return issues;
}

/** Ce que la grille v3 exige d'un plan. Liste vide = le plan est bon. Sert aux tests. */
export function planIssues(plan: PlannedPost[], o: Quota): string[] {
  const issues = quotaIssues(plan.map((p) => p.kind), o);
  if (plan.length < WRITTEN_MIN || plan.length > WRITTEN_MAX) issues.push('count');
  for (let i = 1; i < plan.length; i++) if (plan[i].at - plan[i - 1].at < MIN_GAP_MIN * 60_000) issues.push('gap');
  return issues;
}

/** Vrai si deux posts consécutifs (veille comprise) ont le même format. */
export const hasConsecutiveRepeat = (kinds: string[], prevKind?: string | null) =>
  kinds.some((k, i) => k === (i === 0 ? prevKind ?? null : kinds[i - 1]));
