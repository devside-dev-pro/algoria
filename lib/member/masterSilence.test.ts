// Trades du maître avant « no clean setup » (lib/member/masterSilence.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SupabaseClient } from '@supabase/supabase-js';
import { FAQ_LINES } from './faqVoice';
import { replyTextIssue } from './replyDraft';
import {
  asksWhyNoTrade, claimsCopyWorked, claimsNoSetup, correctMissingTradeReply, copyCheckReply,
  judgeMasterRows, loadMasterSilence, masterActivityNote, notCopyingLine, silenceSinceMs, unreadReply,
  type MasterTradeRow, type SilenceLook,
} from './masterSilence';

const NOW = Date.parse('2026-12-02T12:00:00Z');
const LIE_EN = "Algoria didn't find a clean setup yet. Quiet days are normal.";
const LIE_FR = 'Algoria attend un setup, pas de trade pour le moment.';

function chain(result: { data: unknown[] | null; error: { message: string } | null }) {
  const c: Record<string, unknown> = {};
  const self = () => c;
  for (const m of ['select', 'gte', 'eq', 'not', 'order', 'limit']) c[m] = self;
  c.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(result).then(resolve, reject);
  return c;
}

function dbFor(o: { trades?: MasterTradeRow[]; tradeError?: boolean; goLive?: string | null; seen?: string[] }) {
  return {
    from(table: string) {
      o.seen?.push(table);
      if (table === 'member_actions') return chain({ data: o.goLive ? [{ done_at: o.goLive }] : [], error: null });
      if (o.tradeError) return chain({ data: null, error: { message: 'db down' } });
      return chain({ data: o.trades ?? [], error: null });
    },
  } as unknown as SupabaseClient;
}

function traded(times: string[]): SilenceLook {
  return { status: 'traded', strategy: 2, sinceIso: '2026-11-30T12:00:00.000Z', times };
}

const guardOpts = { biz: false, sys: 'FACTS', holdResults: true, knowledge: null, knownPct: [] as string[] };

test('fenêtre : 48 h, ou depuis le Go Live si le membre dit n’avoir jamais reçu de trade', () => {
  const recent = silenceSinceMs({ now: NOW, text: 'No trades yet on my MT5', goLive: '2026-11-01T00:00:00Z' });
  assert.equal(recent.never, false);
  assert.equal(recent.since, NOW - 48 * 60 * 60 * 1000);
  const never = silenceSinceMs({ now: NOW, text: 'I never received a trade', goLive: '2026-11-01T00:00:00Z' });
  assert.equal(never.never, true);
  assert.equal(never.missingGoLive, false);
  assert.equal(never.since, Date.parse('2026-11-01T00:00:00Z'));
  const missing = silenceSinceMs({ now: NOW, text: "je n'ai jamais reçu de trade", goLive: null });
  assert.equal(missing.missingGoLive, true);
});

test('trades S2 XAUUSD dans la fenêtre, un trade S1 ou hors or ne compte pas', () => {
  const rows: MasterTradeRow[] = [
    { opened_at: '2026-12-01T10:00:00Z', closed_at: '2026-12-01T11:00:00Z', strategy: 2, symbol: 'XAUUSD' },
    { opened_at: '2026-12-01T12:00:00Z', closed_at: null, strategy: null, symbol: 'XAUUSD.pro' },
    { opened_at: '2026-12-01T13:00:00Z', closed_at: '2026-12-01T14:00:00Z', strategy: 1, symbol: 'XAUUSD' },
    { opened_at: '2026-12-01T15:00:00Z', closed_at: '2026-12-01T16:00:00Z', strategy: 2, symbol: 'NAS100' },
    { opened_at: '2026-11-01T10:00:00Z', closed_at: '2026-11-01T11:00:00Z', strategy: 2, symbol: 'GOLD' },
  ];
  const look = judgeMasterRows(rows, { strategy: 2, sinceMs: NOW - 48 * 60 * 60 * 1000, untilMs: NOW, neverWithoutGoLive: false });
  assert.equal(look.status, 'traded');
  if (look.status !== 'traded') return;
  assert.deepEqual(look.times, ['2026-12-01 10:00 UTC', '2026-12-01 12:00 UTC']);
  const sinceGoLive = judgeMasterRows(rows, { strategy: 2, sinceMs: Date.parse('2026-11-01T00:00:00Z'), untilMs: NOW, neverWithoutGoLive: false });
  assert.equal(sinceGoLive.status, 'traded');
  if (sinceGoLive.status === 'traded') assert.ok(sinceGoLive.times.includes('2026-11-01 10:00 UTC'));
});

test('aucun trade du maître : le texte « no clean setup » reste (comportement actuel)', () => {
  const look = judgeMasterRows([], { strategy: 2, sinceMs: NOW - 48 * 60 * 60 * 1000, untilMs: NOW, neverWithoutGoLive: false });
  assert.equal(look.status, 'quiet');
  assert.equal(correctMissingTradeReply(LIE_EN, look, 'en'), LIE_EN);
  assert.equal(correctMissingTradeReply(FAQ_LINES.faq_not_copying_yet, look, 'en'), FAQ_LINES.faq_not_copying_yet);
});

const NO_REDIRECT = /@mathieu_algoria|contact Mathieu|\bMathieu\b|t\.me\//i;

function assertCopyQuestions(out: string) {
  assert.match(out, /Market Watch/);
  assert.match(out, /Standard/);
  assert.match(out, /Raw|ECN/);
  assert.match(out, /investor|investisseur/);
  assert.match(out, /KYC/);
  assert.match(out, /I['’]ll check (?:your|the) copy|je vais vérifier (?:ta|la) copie|controller[oò] la copia/i);
  assert.doesNotMatch(out, /send (?:me )?(?:your|the) password|envoie[- ]moi (?:ton|le) mot de passe|donne[- ]moi (?:ton|le) mot de passe/i);
}

test('trades récents : plus de « no clean setup », première personne, pas de redirection', () => {
  const look = traded(['2026-11-30 18:04 UTC', '2026-12-01 10:00 UTC']);
  for (const [lie, lang] of [[LIE_EN, 'en'], [LIE_FR, 'fr']] as const) {
    const out = correctMissingTradeReply(lie, look, lang);
    assert.equal(claimsNoSetup(out), false, out);
    assert.equal(claimsCopyWorked(out), false, out);
    assert.doesNotMatch(out, NO_REDIRECT);
    assert.doesNotMatch(out, /no clean setup|\$\d|you will (?:make|earn)|guaranteed|pnl/i);
    assert.match(out, /2026-11-30 18:04 UTC/);
    assertCopyQuestions(out);
    assert.equal(replyTextIssue(out, { ...guardOpts, userText: 'No trades yet on my account' }), null, out);
  }
  assert.match(correctMissingTradeReply(LIE_EN, look, 'en'), /did take trades on gold/);
  assert.match(correctMissingTradeReply(LIE_FR, look, 'fr'), /a bien pris des trades/);
  assert.match(correctMissingTradeReply(LIE_FR, look, 'fr'), /Je vais vérifier ta copie/);
  assert.doesNotMatch(correctMissingTradeReply(LIE_FR, look, 'fr'), /pas de trade|no trade|clean setup|attend un setup/i);
  const it = copyCheckReply('it', ['2026-12-01 10:00 UTC']);
  assert.equal(claimsNoSetup(it), false);
  assert.doesNotMatch(it, NO_REDIRECT);
  assert.equal(replyTextIssue(it, { ...guardOpts, userText: 'Non ho nessun trade' }), null, it);
});

test('lecture impossible : pas de « no setup », pas de redirection, mêmes questions', () => {
  const look: SilenceLook = { status: 'unread' };
  for (const [lie, lang] of [[LIE_EN, 'en'], [LIE_FR, 'fr']] as const) {
    const out = correctMissingTradeReply(lie, look, lang);
    assert.equal(out, unreadReply(lang));
    assert.equal(claimsNoSetup(out), false, out);
    assert.equal(claimsCopyWorked(out), false, out);
    assert.doesNotMatch(out, NO_REDIRECT);
    assertCopyQuestions(out);
    assert.equal(replyTextIssue(out, { ...guardOpts, userText: 'Why no trade on my MT5?' }), null, out);
  }
  assert.equal(claimsNoSetup(unreadReply('en')), false);
  assert.equal(claimsNoSetup(unreadReply('fr')), false);
});

test('une réponse complète est gardée, une redirection vers Mathieu est remplacée', () => {
  const look = traded(['2026-12-01 10:00 UTC']);
  const good = copyCheckReply('en', ['2026-12-01 10:00 UTC']);
  assert.equal(correctMissingTradeReply(good, look, 'en'), good);
  const redirected = `${good} Contact Mathieu @mathieu_algoria`;
  const fixed = correctMissingTradeReply(redirected, look, 'en');
  assert.equal(fixed, good);
  assert.doesNotMatch(fixed, NO_REDIRECT);
  assert.doesNotMatch(fixed, /no clean setup/i);
});

test('le fait injecté ne porte ni montant ni consigne que le modèle pourrait recopier comme « pas de trade » envoyable telle quelle', () => {
  const note = masterActivityNote(traded(['2026-12-01 10:00 UTC']));
  assert.match(note, /DID take trades/);
  assert.match(note, /I'll check your copy/);
  assert.doesNotMatch(note, /\$\d|\bpnl\b|@mathieu_algoria|contact Mathieu/i);
  const missed = masterActivityNote({ status: 'unread' });
  assert.match(missed, /could not be read/);
  assert.doesNotMatch(missed, /@mathieu_algoria|contact Mathieu/i);
  assert.match(masterActivityNote({ status: 'quiet', strategy: 2, sinceIso: '2026-11-30T12:00:00.000Z' }), /none in this window/);
});

test('lecture : trades récents, table vide, erreur, et silence hors sujet', async () => {
  const xau: MasterTradeRow = { opened_at: '2026-12-01T10:00:00Z', closed_at: '2026-12-01T11:00:00Z', strategy: 2, symbol: 'XAUUSD' };
  const hit = await loadMasterSilence({ db: dbFor({ trades: [xau] }), text: 'No trades yet on my account', strategy: 2, now: NOW });
  assert.equal(hit?.status, 'traded');
  const line = await notCopyingLine({ db: dbFor({ trades: [xau] }), text: 'No trades yet on my account', tgId: 2182, now: NOW });
  assert.equal(claimsNoSetup(line), false);
  assert.doesNotMatch(line, NO_REDIRECT);
  assert.doesNotMatch(line, /no clean setup|contact Mathieu/i);
  assert.match(line, /2026-12-01 10:00 UTC/);
  assertCopyQuestions(line);

  const quiet = await notCopyingLine({ db: dbFor({ trades: [] }), text: 'No trades yet on my account', now: NOW });
  assert.equal(quiet, FAQ_LINES.faq_not_copying_yet);

  const down = await notCopyingLine({ db: dbFor({ tradeError: true }), text: 'Je ne vois aucun trade', tgId: 2182, now: NOW });
  assert.equal(claimsNoSetup(down), false);
  assert.doesNotMatch(down, NO_REDIRECT);
  assert.match(down, /Je vais vérifier ta copie/);
  assertCopyQuestions(down);

  const seen: string[] = [];
  const skip = await loadMasterSilence({ db: dbFor({ seen, trades: [xau] }), text: "What's the minimum deposit?", now: NOW });
  assert.equal(skip, null);
  assert.deepEqual(seen, []);
  assert.equal(asksWhyNoTrade('How do I connect my MT5?'), false);
});

test('« jamais reçu » lit depuis le Go Live, et sans date ne dit pas qu’il n’y a pas eu de trade', async () => {
  const old: MasterTradeRow = { opened_at: '2026-11-20T10:00:00Z', closed_at: '2026-11-20T12:00:00Z', strategy: 2, symbol: 'XAUUSD' };
  const fromLive = await loadMasterSilence({
    db: dbFor({ trades: [old] }),
    text: 'I never received a trade',
    goLive: '2026-11-01T00:00:00Z',
    strategy: 2,
    now: NOW,
  });
  assert.equal(fromLive?.status, 'traded');
  const noDate = await loadMasterSilence({
    db: dbFor({ trades: [] }),
    text: 'I have never seen a trade',
    tgId: 2182,
    strategy: 2,
    now: NOW,
  });
  assert.equal(noDate?.status, 'unread');
  const asked = await loadMasterSilence({
    db: dbFor({ trades: [old], goLive: '2026-11-01T00:00:00Z' }),
    text: "je n'ai jamais reçu de trade",
    tgId: 2182,
    strategy: 2,
    now: NOW,
  });
  assert.equal(asked?.status, 'traded');
});
