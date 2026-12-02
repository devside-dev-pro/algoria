// TRADES DU MAÎTRE AVANT « PAS DE SETUP » (02/12/2026).
//
// Le bot disait « Algoria didn't find a clean setup yet » / « Algoria attend un setup » à un membre
// qui ne voyait rien sur son MT5, même quand la table `trades` du maître (en général S2, XAUUSD)
// avait des lignes. Cette phrase vient du modèle (knowledge : les jours calmes sont normaux) et de
// la ligne FAQ figée `faq_not_copying_yet`. On lit la table AVANT de l'affirmer.
//
// On ne voit pas les deals des copieurs : on ne dit jamais que le membre a reçu le trade, ni que sa
// copie fonctionne. Le bot parle déjà comme Mathieu : pas de redirection vers lui. On ne demande
// jamais le mot de passe, seulement s'il faut refaire la connexion dans l'app. Pas de gain.
import type { SupabaseClient } from '@supabase/supabase-js';
import { FAQ_LINES } from './faqVoice';
import { LIVE_STRATEGY } from './maintenance';
import { sdb } from './server';

export const RECENT_MS = 48 * 60 * 60 * 1000;

export type ReplyLang = 'en' | 'fr' | 'it';

export interface MasterTradeRow {
  opened_at?: string | null;
  closed_at?: string | null;
  strategy?: number | string | null;
  symbol?: string | null;
}

export type SilenceLook =
  | { status: 'traded'; strategy: number; sinceIso: string; times: string[] }
  | { status: 'quiet'; strategy: number; sinceIso: string }
  | { status: 'unread' };

export function memberStrategy(strategy: number | string | null | undefined): number {
  const n = Number(strategy);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : LIVE_STRATEGY;
}

/** La langue du message, puis la fiche. Anglais si rien ne tranche. */
export function replyLang(text: string, locale?: string | null): ReplyLang {
  if (/\b(?:je|j['’]|pas de|aucun|pourquoi|jamais|rien|depuis|mon compte|ma copie|reçu|n['’]ai|écris)\b/i.test(text)) return 'fr';
  if (/\b(?:non ho|nessun|perch[eé]|conto|ricevut|niente|copia|sul mio)\b/i.test(text)) return 'it';
  if (/\b(?:the|my|why|no|not|trade|account|haven|didn|isn|see)\b/i.test(text)) return 'en';
  if (locale === 'it') return 'it';
  if (locale === 'fr') return 'fr';
  return 'en';
}

/** « Je n'ai jamais reçu de trade » : la fenêtre part du Go Live, pas des 48 h. */
export function neverReceived(text: string): boolean {
  return /\b(?:never|jamais)\b|\bnon ho mai\b|\bn['’]ai jamais\b|\b(?:since I (?:started|joined|connected|went live)|depuis (?:le début|le go live|que)|da quando|not a single trade)\b/i.test(text);
}

/** Le membre parle de trades absents sur son compte. Pas une question de dépôt ou de branchement. */
export function asksWhyNoTrade(text: string): boolean {
  return /\bno\s+trades?\b|\bnot\s+copying\b|\b(?:don['’]?t|do not|cannot|can['’]?t)\s+see\s+(?:any\s+)?trades?\b|\bnothing\s+on\s+(?:my\s+)?(?:account|mt5)\b|\bwhere\s+(?:are|is)\s+(?:the\s+|my\s+)?trades?\b|\bwhy\s+(?:no|aren['’]t there|is there no)\s+trades?\b|\bnot\s+trading\b|\bwaiting\s+for\s+(?:a\s+)?(?:clean\s+)?(?:gold\s+)?(?:trade|setup)\b|\bnever\s+(?:received|got|had|seen)\b|\bpas\s+(?:encore\s+)?de\s+trades?\b|\baucun\s+trade\b|\brien\s+sur\s+(?:mon\s+)?(?:compte|mt5)\b|\bne\s+(?:copie|trade)\s+pas\b|\bn['’]ai\s+(?:pas|jamais)\b|\bpas\s+reçu\b|\battend\s+un\s+setup\b|\bnessun\s+trade\b|\bnon\s+ho\s+(?:trade|mai|ricevut)/i.test(text);
}

export function silenceSinceMs(o: { now: number; text: string; goLive: string | null }): { since: number; never: boolean; missingGoLive: boolean } {
  const never = neverReceived(o.text);
  const go = o.goLive ? Date.parse(o.goLive) : NaN;
  const goOk = Number.isFinite(go) && go <= o.now;
  if (never && goOk) return { since: go, never: true, missingGoLive: false };
  if (never) return { since: o.now - RECENT_MS, never: true, missingGoLive: true };
  return { since: o.now - RECENT_MS, never: false, missingGoLive: false };
}

/** Affirmation « Algoria n'a pas tradé / attend un setup ». Les réponses corrigées ne doivent pas matcher. */
export function claimsNoSetup(text: string): boolean {
  return /clean\s+(?:gold\s+)?setup|\bno\s+setup\b|\bpas\s+de\s+setup\b|\baucun\s+setup\b|\bsans\s+setup\b|\battend(?:re)?\s+un\s+setup|\ben\s+attente\s+d['’]un\s+setup|\bwaiting\s+for\s+(?:a\s+)?(?:clean\s+)?(?:gold\s+)?setup|\baspetta(?:ndo)?\s+un\s+setup|\bhasn['’]?t\s+(?:found|taken|placed|opened|started|traded)\b|\bhas\s+not\s+traded\b|\bdidn['’]?t\s+(?:find|take|place|open|trade)\b|\bdid\s+not\s+(?:find|take|place|open|trade)\b|\bn['’]a\s+pas\s+(?:tradé|trade|pris|trouvé|encore)\b|\bpas\s+(?:encore\s+)?de\s+trades?\b|\baucun\s+trade\b|\bno\s+trades?\b|\bnot\s+any\s+trades?\b|\bzero\s+trades?\b|\bnessun\s+trade\b|\bnon\s+ha\s+(?:ancora\s+)?(?:preso|trovato|operato)\b|\bquiet\s+days?\b|journ[ée]e\s+calme|giornat[ae]\s+tranquill/i.test(text);
}

/** On ne voit pas le compte du copieur : ni « tu l'as reçu », ni « ta copie fonctionne ». */
export function claimsCopyWorked(text: string): boolean {
  return /\bcopied (?:on|to) your\b|\byour copy (?:is|works|worked|is working)\b|\byou(?:['’]ve| have) (?:received|got) (?:the |a |that )?trade\b|\b(?:the |that )?trade (?:is |was |arrived )on your\b|\bta copie (?:fonctionne|marche|a marché)\b|\btu (?:l['’]as|as) re[çc]u\b|\ble trade est (?:bien )?arrivé\b|\bla copie fonctionne\b/i.test(text);
}

export function formatTradeTime(iso: string): string | null {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} UTC`;
}

function rowStrategy(row: MasterTradeRow): number | null {
  if (row.strategy == null || String(row.strategy).trim() === '') return LIVE_STRATEGY;
  const n = Number(row.strategy);
  return Number.isFinite(n) ? n : null;
}

function isGold(symbol: string | null | undefined): boolean {
  if (symbol == null || String(symbol).trim() === '') return true;
  return /xau|gold/i.test(String(symbol));
}

function inWindow(ms: number, since: number, until: number): boolean {
  return Number.isFinite(ms) && ms >= since && ms <= until;
}

/** Filtre stratégie (null = S2) et or. Aucun montant : seulement des heures UTC. */
export function judgeMasterRows(rows: MasterTradeRow[], o: { strategy: number; sinceMs: number; untilMs: number; neverWithoutGoLive: boolean }): SilenceLook {
  const strategy = memberStrategy(o.strategy);
  const hits: number[] = [];
  for (const row of rows) {
    const s = rowStrategy(row);
    if (s !== strategy || !isGold(row.symbol)) continue;
    const opened = row.opened_at ? Date.parse(row.opened_at) : NaN;
    const closed = row.closed_at ? Date.parse(row.closed_at) : NaN;
    const openedIn = inWindow(opened, o.sinceMs, o.untilMs);
    const closedIn = inWindow(closed, o.sinceMs, o.untilMs);
    if (!openedIn && !closedIn) continue;
    const stamp = openedIn ? opened : closed;
    if (Number.isFinite(stamp)) hits.push(stamp);
  }
  const times = [...new Set(hits)].sort((a, b) => b - a).slice(0, 4).reverse()
    .map((ms) => formatTradeTime(new Date(ms).toISOString()))
    .filter((x): x is string => !!x);
  const sinceIso = new Date(o.sinceMs).toISOString();
  if (times.length) return { status: 'traded', strategy, sinceIso, times };
  if (o.neverWithoutGoLive) return { status: 'unread' };
  return { status: 'quiet', strategy, sinceIso };
}

/** Le bot est déjà Mathieu : aucune redirection vers lui, ni vers un autre humain. */
export function redirectsAway(text: string): boolean {
  return /mathieu/i.test(text) || /t\.me\//i.test(text) || /\bcontact(?:er)?\s+(?:me|us|support)\b/i.test(text);
}

/** Capture, type de compte, mot de passe principal (jamais le secret), KYC. Première personne. */
function hasCopyChecklist(text: string): boolean {
  const shot = /market\s*watch/i.test(text) && /screenshot|capture/i.test(text);
  const kind = /standard/i.test(text) && /raw|ecn/i.test(text);
  const pwd = /investor|investisseur/i.test(text) && /main password|mot de passe principal|password principale/i.test(text);
  const app = /\bin the app\b|dans l['’]app|nell['’]app/i.test(text);
  const kyc = /\bkyc\b/i.test(text);
  const check = /I['’]ll check (?:your|the) copy|je vais vérifier (?:ta|la) copie|controller[oò] la (?:tua )?copia/i.test(text);
  return shot && kind && pwd && app && kyc && check;
}

function acknowledgesMaster(text: string): boolean {
  if (claimsNoSetup(text) || claimsCopyWorked(text) || redirectsAway(text)) return false;
  const hasTrades = /\b(?:did take|has taken|took|a bien pris|a pris des|ha preso)\b/i.test(text);
  return hasTrades && hasCopyChecklist(text);
}

/** Les questions, à la première personne. Pas de délai, pas de « je suis en train de vérifier ». */
function copyQuestions(lang: ReplyLang): string {
  switch (lang) {
    case 'fr':
      return `Je vais vérifier ta copie. Envoie-moi une capture de ton Market Watch MT5, et dis-moi si le compte est Standard ou Raw/ECN. Confirme que la connexion a utilisé ton mot de passe principal, pas le mot de passe investisseur. Si c'était l'accès investisseur, refais la connexion dans l'app avec le mot de passe principal. Vérifie aussi que le KYC est validé chez ton broker.`;
    case 'it':
      return `Controllerò la copia. Mandami uno screenshot del Market Watch MT5 e dimmi se il conto è Standard o Raw/ECN. Conferma che la connessione ha usato la password principale, non quella investor. Se era l'accesso investor, rifai la connessione nell'app con la password principale. Controlla anche che il KYC sia validato dal broker.`;
    case 'en':
      return `I'll check your copy. Send me a screenshot of your MT5 Market Watch, and tell me if the account is Standard or Raw/ECN. Confirm the connection used your main password, not the investor one. If it was the investor access, reconnect in the app with the main password. Also check that KYC is approved at your broker.`;
    default: {
      const _n: never = lang;
      return _n;
    }
  }
}

export function copyCheckReply(lang: ReplyLang, times: string[]): string {
  const when = times.length ? ` (${times.join(', ')})` : '';
  switch (lang) {
    case 'fr':
      return `Algoria a bien pris des trades sur l'or${when}. ${copyQuestions('fr')}`;
    case 'it':
      return `Algoria ha preso dei trade sull'oro${when}. ${copyQuestions('it')}`;
    case 'en':
      return `Algoria did take trades on gold${when}. ${copyQuestions('en')}`;
    default: {
      const _n: never = lang;
      return _n;
    }
  }
}

export function unreadReply(lang: ReplyLang): string {
  return copyQuestions(lang);
}

/** Réponse qui part vraiment. `null` n'arrive pas : le texte d'origine est renvoyé tel quel quand il est honnête. */
export function correctMissingTradeReply(text: string, look: SilenceLook, lang: ReplyLang): string {
  switch (look.status) {
    case 'quiet':
      return claimsCopyWorked(text) ? FAQ_LINES.faq_not_copying_yet : text;
    case 'traded':
      return acknowledgesMaster(text) ? text : copyCheckReply(lang, look.times);
    case 'unread':
      return hasCopyChecklist(text) && !claimsNoSetup(text) && !claimsCopyWorked(text) && !redirectsAway(text) ? text : unreadReply(lang);
    default: {
      const _n: never = look;
      return _n;
    }
  }
}

/** Fait injecté dans le message au modèle. Pas de PnL, pas de lot, pas de promesse. */
export function masterActivityNote(look: SilenceLook): string {
  switch (look.status) {
    case 'traded':
      return `MASTER TRADES (table trades, strategy S${look.strategy}, since ${look.sinceIso}, gold): Algoria DID take trades. UTC times: ${look.times.join(', ')}. You already speak as the person they are talking to, first person. Acknowledge these trades. Times are allowed. Never a profit, a loss, or a lot result. Say you will check their copy ("I'll check your copy"). Ask for a screenshot of their MT5 Market Watch and whether the account is Standard or Raw/ECN. Ask them to confirm the connection used the main password, not the investor one. If it was the investor access, they reconnect in the app with the main password. Never ask them to send, type or give the password. Ask them to check that KYC is approved at their broker. Do NOT say there was no trade, no setup, a quiet day, or that Algoria is waiting for a setup. Never say the trade arrived on their account or that their copy works. Never name yourself and never send them to another person. Reply in the member's language.`;
    case 'quiet':
      return `MASTER TRADES (table trades, strategy S${look.strategy}, since ${look.sinceIso}, gold): none in this window. You may say honestly that Algoria has not taken a trade in this window. Do not invent a profit or a future result. Never say the member received a trade or that their copy works. Never ask them to send a password.`;
    case 'unread':
      return `MASTER TRADES: the trades table could not be read. You already speak as the person they are talking to, first person. Say you will check their copy and ask for the same details: a screenshot of their MT5 Market Watch, Standard or Raw/ECN, confirm the main password was used and not the investor one (if it was the investor access, they reconnect in the app with the main password; never ask them to send the password), and that KYC is approved at their broker. Do NOT say there was no setup, no trade, or that Algoria is waiting for a setup. Never say the trade arrived on their account or that their copy works. Never name yourself and never send them to another person. Reply in the member's language.`;
    default: {
      const _n: never = look;
      return _n;
    }
  }
}

type ListResult = { data: MasterTradeRow[] | null; error: { message?: string } | null };

async function listSince(db: SupabaseClient, column: 'opened_at' | 'closed_at', sinceIso: string): Promise<ListResult> {
  const { data, error } = await db.from('trades').select('opened_at,closed_at,strategy,symbol').gte(column, sinceIso).order(column, { ascending: false }).limit(40);
  return { data: (data ?? null) as MasterTradeRow[] | null, error };
}

/** null = la question ne porte pas sur des trades absents, on ne lit pas la table. */
export async function loadMasterSilence(o: {
  db?: SupabaseClient;
  text: string;
  strategy?: number | string | null;
  goLive?: string | null;
  tgId?: number | null;
  now?: number;
}): Promise<SilenceLook | null> {
  if (!asksWhyNoTrade(o.text)) return null;
  const db = o.db ?? sdb();
  const now = o.now ?? Date.now();
  let goLive = o.goLive ?? null;
  if (!goLive && o.tgId && neverReceived(o.text)) {
    try {
      const { data, error } = await db.from('member_actions').select('done_at').eq('tg_id', o.tgId).eq('kind', 'connect').eq('status', 'done').not('done_at', 'is', null).order('done_at', { ascending: true }).limit(1);
      if (!error) goLive = (data?.[0] as { done_at?: string | null } | undefined)?.done_at ?? null;
    } catch { /* Go Live inconnu : on ne dira pas « jamais de trade » */ }
  }
  const win = silenceSinceMs({ now, text: o.text, goLive });
  const sinceIso = new Date(win.since).toISOString();
  try {
    const [opened, closed] = await Promise.all([
      listSince(db, 'opened_at', sinceIso),
      listSince(db, 'closed_at', sinceIso),
    ]);
    if (opened.error || closed.error) return { status: 'unread' };
    const rows = [...(opened.data ?? []), ...(closed.data ?? [])];
    return judgeMasterRows(rows, {
      strategy: memberStrategy(o.strategy),
      sinceMs: win.since,
      untilMs: now,
      neverWithoutGoLive: win.never && win.missingGoLive,
    });
  } catch {
    return { status: 'unread' };
  }
}

/** Ligne qui part avec le vocal « pas encore de trades », ou le texte corrigé du brouillon. */
export async function notCopyingLine(o: {
  db?: SupabaseClient;
  text: string;
  tgId?: number | null;
  strategy?: number | string | null;
  locale?: string | null;
  goLive?: string | null;
  now?: number;
}): Promise<string> {
  const asked = asksWhyNoTrade(o.text) ? o.text : 'no trades yet on my account';
  const look = await loadMasterSilence({
    db: o.db,
    text: asked,
    strategy: o.strategy,
    goLive: o.goLive,
    tgId: o.tgId,
    now: o.now,
  }).catch(() => ({ status: 'unread' as const }));
  const lang = replyLang(o.text, o.locale);
  if (!look || look.status === 'quiet') return FAQ_LINES.faq_not_copying_yet;
  switch (look.status) {
    case 'traded':
      return copyCheckReply(lang, look.times);
    case 'unread':
      return unreadReply(lang);
    default: {
      const _n: never = look;
      return _n;
    }
  }
}
