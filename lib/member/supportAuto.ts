// 🤖 LE SUPPORT EN PILOTE AUTOMATIQUE (16/10/2026, décision Mathieu). Server-only.
//
// LE CONSTAT (399 conversations depuis le 29/09) : 62 % des gens qui écrivent à Mathieu ont DÉJÀ un compte dans l'app,
// et on leur posait quand même 3 questions, puis un long pavé, puis on leur « offrait » l'accès à l'app : trois
// allers-retours avant d'ouvrir l'app. Délai médian de la première réponse : 23 min ; 1 personne sur 10 attendait
// plus de 6 h. Décisions de Mathieu : « Auto s'il est sûr » et « un accueil adapté à sa situation ».
//
// LE NOUVEAU PROCESS, depuis le compte de Mathieu (Telegram Business), sans rien d'autre à faire pour lui :
//   1. ACCUEIL, 3 à 4 min après le premier message : sa bulle vidéo (support_assets, il les envoie au bot) puis UNE
//      question, « Where are you from ? ». Jamais ce qu'on sait déjà de lui (16/10, Mathieu : « on sait que tu as
//      installé l'app, que tu es du UK, que tu es bloqué au broker… ça fait un peu peur ») : on lui demande, comme
//      Mathieu le faisait. Un compte déjà en copie ou en vérification n'a pas d'accueil : on lui répond directement.
//      Plus de 3 questions, plus de pavé, le budget n'est plus demandé.
//      Il dit son pays → le VOCAL de Mathieu pour ce pays (support_assets kind='country_voice', « 🌍 autres pays » à
//      défaut), puis la suite. Pas de réponse en 2 h et pas de compte → le lien de l'app part quand même.
//   2. RÉPONSES : ~75 s après le DERNIER message (on attend qu'il ait fini d'écrire), Claude rédige. Il LIT les
//      captures d'écran (jamais conservées). 🔥 Lead chaud (1 000 $ ou plus, trader expérimenté) → alerte à Mathieu
//      pour un vocal de lui. Le pays dit est gardé (fiche membre, tableau « pays » au bot). S'il est sûr
//      (question de routine couverte par le knowledge) et que rien n'est sensible, la réponse part seule. Sinon, la
//      carte « ⏳ À toi » arrive chez Mathieu comme avant : il envoie d'un tap, corrige en répondant (le bot retient), ou
//      répond lui-même dans la conversation.
//   3. MATHIEU REPREND LA MAIN quand il écrit lui-même : les envois prévus de la conversation sont annulés, et le bot
//      n'y envoie plus rien seul pendant 2 h (il propose seulement).
//
// Coupe-circuits (env Vercel, sans redéploiement de code) : SUPPORT_WELCOME=off (plus d'accueil auto),
// SUPPORT_AUTOPILOT=off (plus d'envoi seul : toutes les réponses redeviennent des cartes à valider).
// SUPPORT_AUTO_WINDOW=off (défaut) : pas de réponse FAQ seule ni d'accusé d'attente entre 05:00 et 09:00
//   Asia/Dubai. « on » n'active la fenêtre qu'après que Mathieu a posé la variable lui-même (lib/member/supportWindow.ts).
import { notCopyingLine, unreadReply } from './masterSilence';
import { draftReply, draftTraceDetail } from './replyDraft';
import { adminTgIds } from './notifyOwner';
import { batchPromptText, splitBatch } from './supportBatch';
import { runUnansweredAlert } from './supportUnanswered';
import { REPLAY_KIND, REPLAY_STALE_RUNNING_MS, runReplayJob } from './replay';
import { APP_URL } from './i18n';
import { detectCountry } from './countries';
import { HISTORY_LOSS_NOTE, INCIDENT, INCIDENT_ESCALATE, INCIDENT_OTHER_NOTE, INCIDENT_PARAGRAPH, INCIDENT_TALK, INCIDENT_TOPIC, RESULTS_REPLY_NOTE, incidentActive, incidentReplyNote, resultsPolicy, wasAffected } from './incident';
import { isLiveKeyword, liveSeatReply, upcomingSessions } from './webinar';
import type { Conn } from './businessInbox';
import { FAQ_KIND, FAQ_LABELS, FAQ_LINES, FAQ_MIN_CONFIDENCE, FAQ_TOPICS, FAQ_WAIT_LABEL, FAQ_WAIT_TOPIC, canSendFaqVoiceToProspect, classifyFaq, faqAutoVoiceBlocked, faqCardButton, faqKeyboard, faqRecentlySent, faqSentTo, faqSituationLabel, faqVoiceDecision, isFaqSituation, isFaqTopic, isFaqWaitTopic, parseAssetCallback, pickFaqVoice, tagFaqVoice, type FaqDecision, type FaqTopic } from './faqVoice';
import { FAQ_WAIT_KIND, REVIEW_HOLD_TEXT, WINDOW_AUTO_VIA, WINDOW_TOPIC_ALLOWLIST, WINDOW_WAIT_TEXT, WINDOW_WAIT_VIA, chooseAutoBody, clearIntentBypass, clearIntentsEnabled, decideSupportWindow, faqSheetFallbackEnabled, faqVoiceSingleTopicEnabled, howItWorksAfterWelcomeEnabled, howItWorksChain, howItWorksVoiceAllowed, isInSupportAutoWindow, isWindowTopic, parseSheetFlags, parseSupportAutoWindow, parseWindowTopics, reviewHoldSend, reviewHoldingEnabled, sheetKnownPct, supportAutoWindowBounds, waitSentInWindow, type SheetMap, type WindowConfig } from './supportWindow';
import { hardRuleIssue, replyTextIssue } from './replyDraft';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

// LES INTERRUPTEURS (19/10/2026, migration 0033) : table support_settings ('welcome', 'autopilot' : 'on' | 'off'),
// relue toutes les 30 s ; ligne absente = coupé. La variable Vercel à 'off' coupe quoi qu'il y ait en base.
const settingsCache = new Map<string, { at: number; on: boolean }>();
async function flag(db: Db, key: 'welcome' | 'autopilot'): Promise<boolean> {
  const env = process.env[key === 'welcome' ? 'SUPPORT_WELCOME' : 'SUPPORT_AUTOPILOT'];
  if ((env ?? '').trim().toLowerCase() === 'off') return false;
  const hit = settingsCache.get(key);
  if (hit && Date.now() - hit.at < 30_000) return hit.on;
  const { data } = await db.from('support_settings').select('value').eq('key', key).limit(1);
  const on = String(data?.[0]?.value ?? 'off').trim().toLowerCase() === 'on';
  settingsCache.set(key, { at: Date.now(), on });
  return on;
}
const DEBOUNCE_MS = 75_000;
const WELCOME_MIN_MS = 180_000;
const WELCOME_SPREAD_MS = 60_000;
const HUMAN_HOLD_MS = 2 * 3_600_000;
const MAX_AUTO_PER_HOUR = 6;
const BIZ_KIND = 'biz_msg';
const STALE_RUNNING_MS = 5 * 60_000;
// déjà clients : pas d'accueil (ni bulle ni message), la réponse part directement
const NO_WELCOME = new Set(['live', 'paused', 'pending_copier']);
// ce que le bot envoie de lui-même et qui ne RÉPOND à rien : l'accueil, le vocal du pays, le lien différé
const NOT_AN_ANSWER = new Set(['welcome', 'country_voice', 'intro', 'link', 'live_welcome', 'followup', WINDOW_WAIT_VIA]);
const LINK_AFTER_MS = 2 * 3_600_000;
// LES CONVERSATIONS DU COMPTE SUPPORT NE SONT ENREGISTRÉES QUE DEPUIS LE 29/09/2026 (10 h 47 UTC). 19/10/2026 : Ben (compte
// de l'app depuis le 12/08, bulle et questions de Mathieu le 05/09) a reçu la bulle d'accueil « welcome to Algoria » comme
// un inconnu. Un compte de l'app créé avant cette date sans aucun message enregistré = peut-être un ancien contact : pas
// d'accueil, on lui répond comme à quelqu'un qu'on connaît.
const LOGGED_SINCE = Date.parse('2026-09-29T10:47:00Z');
// 19/10/2026, Nkosinathi (compte du 29/09 au matin) : le message du bouton de l'app (« book a quick call… », « skip the
// waiting list… ») est un PREMIER contact qui vient de l'app, il a toujours la bulle. L'exception « ancien contact » ne
// vaut que pour un message écrit à la main (Ben : « whats the minimum to start ? »).
// (19/10/2026 : le bouton devient « Contact Mathieu », « I already have the app, how do I get connected now ? » ; les anciens
// messages restent reconnus, des liens publiés avant circulent encore)
const APP_BUTTON = /book a quick call to activate|quick call to set up my algoria|skip the waiting list|already have the app, how do i get connected/i;
// 23/10/2026 (Mathieu : « oui fais-le ») : le 21/10, 4 comptes de l'app du début septembre ont reçu « welcome to Algoria, where
// are you from ? » en passant par le bouton « Contact Mathieu ». On ne sait pas s'ils lui avaient parlé avant le 29/09 ; un
// compte de PLUS DE 14 JOURS n'a donc plus d'accueil, même par le bouton : on répond directement à sa question. Les vrais
// nouveaux (pas de compte, ou compte récent) gardent la bulle.
const OLD_ACCOUNT_MS = 14 * 86_400_000;
const legacyContact = (m: { created_at?: string | null } | null, firstText: string) => {
  if (!m?.created_at) return false;
  const created = Date.parse(m.created_at);
  return Date.now() - created > OLD_ACCOUNT_MS || (created < LOGGED_SINCE && !APP_BUTTON.test(firstText));
};
// 🔥 un montant de 1 000 ou plus en $, £, € (pas en rands : 1 000 ZAR ≈ 50 $)
const AMOUNT = /(?:[$£€]\s?(\d{1,3}(?:[,.\s]\d{3})+|\d{4,7}|\d{1,3}\s?k)|(\d{1,3}(?:[,.\s]\d{3})+|\d{4,7}|\d{1,3}\s?k)\s?(?:[$£€]|usd|usdt|eur|euros?|gbp|pounds?|dollars?|aud|nzd|chf)(?![a-z]))/gi;
export function hotAmount(text: string): boolean {
  for (const m of text.matchAll(AMOUNT)) {
    const raw = (m[1] ?? m[2] ?? '').toLowerCase().replace(/\s/g, '');
    const n = raw.endsWith('k') ? Number(raw.slice(0, -1)) * 1000 : Number(raw.replace(/[,.]/g, ''));
    if (n >= 1000 && n < 10_000_000) return true;
  }
  return false;
}

// Ce qui ne part JAMAIS seul, quoi qu'en pense le modèle : l'argent, les plaintes, les doutes, ce que Mathieu doit
// vérifier lui-même (un dépôt annoncé), quelqu'un prêt à PAYER la licence, les partenariats.
// 19/10/2026 (benchmark : 8 cartes sur 28 avaient une bonne réponse bloquée) : la demande d'appel (« book a quick call »
// préremplie par l'app), la QUESTION sur la licence ou la prop firm, et « partner broker » partent seules.
const SENSITIVE = /\b(withdraw\w*|refund\w*|money back|lost|losing|loss(es)?|scam\w*|fraud\w*|fake|stolen|hack\w*|police|lawyer|complain\w*|angry|disappointed|cheat\w*|liar|chargeback|partnership|collab\w*|deposited|funded|paid|payment|invoice|purchase\w*|(?:want|ready|like|how) to (?:pay|buy)|ritir\w*|truffa|rimbors\w*|pers[oi])\b/i;

/** 27/10/2026 : le modèle renvoie parfois un JSON valide avec reply vide juste après l'accueil (la consigne dit
 *  déjà « skip » pour un bonjour, le bouton de l'app, ou une question d'étapes). On ne fait pas de carte vide pour
 *  ça. La politesse (« how are you ? ») et un sujet sensible restent une carte : le modèle aurait dû répondre. */
function welcomeEmptyIsSkip(text: string, skipHowItWorks = true): boolean {
  const t = text.trim();
  if (!t || t.length > 180 || SENSITIVE.test(t)) return false;
  if (APP_BUTTON.test(t)) return true;
  if (/\b(how are you|how r you|how're you|ça va|ca va|come stai)\b/i.test(t)) return false;
  const words = t.split(/\s+/).filter(Boolean);
  if (/^(hi+|hello+|hey+|yo|hola|ciao|salve|bonjour|good\s+(?:morning|afternoon|evening))\b/i.test(t) && words.length <= 4) return true;
  // (d) SUPPORT_HOWIT_AFTER_WELCOME coupé : « how does it work ? » reste un skip, comme avant.
  if (skipHowItWorks && /\b(how (?:does |do )?it works?|what is algoria)\b/i.test(t)) return true;
  if (/\b(the steps|guide me|(?:create|open) an account|which broker|what broker|the minimum|how much does it cost|what(?:'s| is) the price)\b/i.test(t)) return true;
  return false;
}
// 🔁 UNE RELANCE (« Hi », « any update ? », « Mathieu ? ») : rien de nouveau à répondre, la question d'avant attend
const PING_WORDS = new Set(['hi', 'hii', 'hiii', 'hello', 'helo', 'hey', 'yo', 'bro', 'brother', 'mate', 'dear', 'mathieu', 'sir', 'any', 'update', 'updates', 'news', 'answer', 'reply', 'still', 'waiting', 'wait', 'i', 'im', "i'm", 'am', 'are', 'you', 'u', 'there', 'please', 'pls', 'plz', 'again', 'did', 'check', 'checked', 'it', 'so', 'what', 'about', 'good', 'morning', 'afternoon', 'evening', 'ciao', 'buongiorno']);
export function isPing(text: string): boolean {
  const words = text.toLowerCase().replace(/[’]/g, "'").replace(/[^\p{L}\p{N}'\s]/gu, ' ').split(/\s+/).filter(Boolean);
  if (!words.length) return /\?/.test(text);
  return words.length <= 6 && words.every((w) => PING_WORDS.has(w));
}
const HOLDING = /\b(let me check|i'?ll check|come back to you|get back to you|i'?ll look|look into it|i'?ll ask)\b/i;
// un lien broker ou un montant de dépôt : jamais avant l'intro de Mathieu (20/10/2026)
const BEFORE_INTRO = /partners\.raisefx|vtaffiliates|puprime\.partners|tradingsphere|xlence|\bdeposit\b|\$\s?\d{3}|\d{3}\s?\$/i;
// 🔗 IL DEMANDE LE LIEN OU LE CODE D'UN BROKER (24/10/2026, Mathieu : Victor, inscrit dans l'app, écrit « what is the
// referral code for VT markets » et reçoit la bulle d'accueil puis « where are you from ? » ; « il doit juste lui répondre :
// oui, voici le lien »). Quelqu'un qui sait déjà ce qu'il veut reçoit ce qu'il demande : pas d'accueil, pas de question
// sur son pays, le lien exact du broker, et la réponse peut partir seule.
const BROKER_NAME = /\b(vt\s?markets?|vt|raise\s?fx|pu\s?prime|xlence|trading\s?sphere|broker)\b/i;
const LINK_ASK = /\b(ref+er+al+|affiliate|partner|promo|bonus|invite|invitation|ib|cpa|link|code)\b/i;
export const brokerLinkAsk = (t: string) => BROKER_NAME.test(t) && LINK_ASK.test(t);
const DIRECT_NOTE = 'They ask for a partner broker\'s link or code: they already know what they want, so give it straight away, the way Mathieu would ("Yes, here\'s the link: …"). Copy the exact link from BROKER LINKS for the broker they name (the recommended one if they just say "the broker"). The CPA or affiliate code only if they say they already have an account at that broker; the bonus code if they ask for a bonus or promo code. One or two short lines. No welcome, never ask where they are from, no deposit amount. You may add that the app walks them through the rest.';
// 🎤 LE MOT DU WEBINAIRE (24/10/2026) : sur la dernière slide du webinaire, Mathieu demande d'envoyer WEBINAR sur
// Telegram pour une des 10 places du pack. Ces conversations sont les siennes, il prend chacun en privé : pas
// d'accueil, de vocal ni d'intro du bot, jamais d'envoi seul, une alerte tout de suite (avec le rang) et une carte à
// chaque message, pendant 3 jours.
export const WEBINAR_WORD = /\bwebina(?:rs?|ire)\b/i;
export const WEBINAR_HOLD_MS = 3 * 86_400_000;
const WEBINAR_WHY = '🎤 vient du webinaire : à toi de le prendre en privé';
const WEBINAR_NOTE = 'This person just watched Mathieu’s live webinar and sent the word WEBINAR on Telegram to claim one of the 10 spots of the webinar pack (Algoria free with a partner broker, a 100% deposit bonus that is trading credit and not cash, a private 1-to-1 call with Mathieu, the VIP Welcome Guide). Mathieu takes each of them personally. Write a short, warm reply as Mathieu: thank them for coming to the webinar and tell them he will set everything up with them personally in a moment. Do not welcome them as a stranger, do not ask where they are from, no broker link, no deposit amount, and never say that their spot is confirmed.';
const iso = (ms: number) => new Date(ms).toISOString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── PLANIFIER (appelé par le webhook, lib/member/businessInbox.ts) ─────────────────────────────────────

/** Un client vient d'écrire : accueil (premier contact) et réponse, repoussée à ~75 s après son dernier message. */
export async function scheduleOnClientMessage(db: Db, o: { tgId: number; conn: string; firstContact: boolean; firstName: string | null; status: string | null; webinar?: boolean }): Promise<void> {
  const now = Date.now();
  // 🎤 WEBINAR : ni accueil ni lien de l'app, même déjà prévus (« hi » puis « WEBINAR » dans la foulée)
  if (o.webinar) await db.from('support_jobs').update({ status: 'canceled', result: { reason: 'webinar' }, updated_at: iso(now) }).eq('tg_id', o.tgId).in('kind', ['welcome', 'link']).eq('status', 'pending');
  if (o.firstContact && !o.webinar && (await flag(db, 'welcome')) && !NO_WELCOME.has(o.status ?? '')) {
    const { data: w } = await db.from('support_jobs').select('id').eq('tg_id', o.tgId).eq('kind', 'welcome').limit(1);
    if (!w?.length) await db.from('support_jobs').insert({ tg_id: o.tgId, conn: o.conn, kind: 'welcome', due_at: iso(now + WELCOME_MIN_MS + Math.floor(Math.random() * WELCOME_SPREAD_MS)), payload: { firstName: o.firstName } });
  }
  const { data: wp } = await db.from('support_jobs').select('due_at').eq('tg_id', o.tgId).eq('kind', 'welcome').eq('status', 'pending').limit(1);
  const due = Math.max(now + DEBOUNCE_MS, wp?.[0] ? Date.parse(wp[0].due_at) + 60_000 : 0);
  const { data: rp } = await db.from('support_jobs').select('id').eq('tg_id', o.tgId).eq('kind', 'reply').eq('status', 'pending').limit(1);
  if (rp?.length) await db.from('support_jobs').update({ due_at: iso(due), updated_at: iso(now) }).eq('id', rp[0].id);
  else await db.from('support_jobs').insert({ tg_id: o.tgId, conn: o.conn, kind: 'reply', due_at: iso(due) });
}

/** Mathieu a écrit lui-même dans la conversation : plus rien de prévu n'y part. */
// Le replay promis (kind 'replay', lib/member/replay.ts) n'est jamais annulé ici : la personne l'attend.
export async function cancelPendingJobs(db: Db, tgId: number, reason: string): Promise<void> {
  await db.from('support_jobs').update({ status: 'canceled', result: { reason }, updated_at: iso(Date.now()) }).eq('tg_id', tgId).eq('status', 'pending').neq('kind', REPLAY_KIND);
}

// ── L'ACCUEIL ──────────────────────────────────────────────────────────────────────────────────────────

// Le prénom Telegram de la personne (« Hey Paul »). Ce qu'elle a mis n'est pas toujours un prénom : emojis, pseudo
// (« Crypto King »), civilité (« Mr Smith »). Dans ces cas, juste « Hey ». « PAUL » ou « paul » deviennent « Paul ».
const NOT_A_NAME = /^(mr|mrs|ms|miss|dr|sir|mister|the|crypto|trader|trading|forex|fx|gold|btc|bitcoin|money|rich|king|queen|boss|official|admin|investor|invest|bot|vip|signal|signals|team|support|user|deleted|account|business)$/i;
export const cleanName = (n: unknown) => {
  const s = String(n ?? '').replace(/[^\p{L}\p{M}' -]/gu, ' ').trim().split(/\s+/)[0] ?? '';
  if (s.length < 2 || s.length > 20 || NOT_A_NAME.test(s)) return '';
  const fix = s === s.toUpperCase() || s === s.toLowerCase() ? s.toLowerCase().replace(/(^|[-'])(\p{L})/gu, (_m, a, b) => a + b.toUpperCase()) : s;
  return fix[0].toUpperCase() + fix.slice(1);
};

// La langue d'un prospect sans compte (on n'a pas encore sa langue dans l'app) : ses premiers messages.
const ITALIAN = /\b(ciao|salve|buongiorno|buonasera|grazie|vorrei|voglio|posso|sono|come funziona|informazioni|quanto|conto|ho visto|perch[eé])\b/i;

type MemberRow = { member_no: number | null; status: string | null; broker: string | null; locale: string | null; strategy?: number | null; tg_name?: string | null; tg_username?: string | null; country?: string | null; connected_at?: string | null; created_at?: string | null };

/** Le message d'accueil : bonjour et UNE question, d'où il vient. Le même pour tous : on ne lui montre jamais ce qu'on
 *  sait déjà (app, broker, étape). Le style de Mathieu : une espace avant ? et !, pas de tiret long, un emoji.
 *  En italien : formules neutres (« piacere »), pas « benvenuto/a ». */
// 19/10/2026, Mathieu : « une bulle avec juste "Where are you from ?" derrière, c'est vraiment pas super… je demande
// moi directement dans la bulle, et en dessous on écrit : au cas où tu ne puisses pas regarder la vidéo, je voulais
// simplement te souhaiter la bienvenue et savoir d'où tu viens ». Le texte anglais est modifiable dans l'admin
// (TOOLS → 👋 SUPPORT WELCOME, agent_docs 'support_welcome', {name} = prénom) ; l'italien reste ici.
export const WELCOME_EN = "Hey {name}, welcome to Algoria ! 🙏🏼\nIn case you can't watch the video right now: I just wanted to welcome you personally and ask you where you're from ?";
const WELCOME_IT = 'Ciao {name}, piacere ! 🙏🏼\nSe non puoi guardare il video adesso: volevo solo darti il benvenuto di persona e chiederti di dove sei ?';
export function welcomeText(member: MemberRow | null, firstName: string | null, lang?: 'en' | 'it', doc?: string | null): string {
  const name = cleanName(firstName);
  const it = (lang ?? member?.locale) === 'it';
  const tpl = it ? WELCOME_IT : (doc?.trim() || WELCOME_EN);
  return tpl.replace(/\{name\}/g, name).replace(/ +,/g, ',').replace(/ {2,}/g, ' ');
}

// LE MESSAGE APRÈS LE PAYS (19/10/2026) : celui que Mathieu envoyait à la main (118 fois depuis le 29/09), juste après son
// vocal, avec la fin qui donne directement le lien de l'app au lieu de « Can I give you an access ? ». Modifiable dans
// l'admin (TOOLS → 💬 SUPPORT INTRO, agent_docs 'support_intro') ; l'italien reste ici.
// 19/10/2026, Mathieu : « le plus important de ce message : que la personne comprenne qu'elle a 400 $ de valeur aujourd'hui
// qu'elle peut avoir gratuitement… la façon dont je l'expliquais était un peu trop compliquée, simplifie ».
export const INTRO_EN = `So Algoria in a few words : it's an AI that trades gold for you. You connect your own trading account once, and every trade the AI takes is copied on it automatically. You don't touch anything, and your money stays on your account.

The Algoria access is normally $400 (lifetime). Today you can have it completely free 🆓 The only condition : open your trading account with one of our partner brokers. They pay for your access, so you never pay me a cent.

Here's your access to the app : ${APP_URL}/member
You log in with your Telegram in one tap. Inside, the app shows you step by step : pick the partner broker, open your account (5 min), fund it (minimum $200), and connect it to Algoria.

Any question, I'm here 🙏🏼`;
const INTRO_IT = `Allora, Algoria in poche parole : è un'IA che fa trading sull'oro per te. Colleghi una volta il tuo conto di trading, e ogni trade dell'IA viene copiato sul tuo conto in automatico. Tu non tocchi niente, e i tuoi soldi restano sul tuo conto.

L'accesso ad Algoria costa normalmente 400$ (a vita). Oggi puoi averlo completamente gratis 🆓 L'unica condizione : aprire il tuo conto di trading con uno dei nostri broker partner. Sono loro a pagare il tuo accesso, quindi non mi paghi mai niente.

Ecco il tuo accesso all'app : ${APP_URL}/member
Accedi con il tuo Telegram in un tocco. Dentro, l'app ti guida passo dopo passo : scegli il broker partner, apri il conto (5 minuti), alimentalo (minimo 200$) e collegalo ad Algoria.

Per qualsiasi domanda sono qui 🙏🏼`;

// ── LA BIBLIOTHÈQUE DE BULLES ──────────────────────────────────────────────────────────────────────────
// Chaque bulle a un public (situation) et une langue, choisis par Mathieu avec les boutons sous la bulle. À l'accueil,
// on prend la bulle de sa situation et de sa langue ; à défaut une bulle « tout le monde » ; à défaut l'autre langue.
// Parmi les bulles qui conviennent, la moins récemment envoyée (au hasard entre les 2 plus anciennes) : pas toujours la même.
export const SITUATIONS = { new: '🆕 Pas encore l’app', app: '📲 Déjà dans l’app', all: '🌍 Tout le monde' } as const;
export const LANGS = { en: '🇬🇧 Anglais', it: '🇮🇹 Italien' } as const;
type Situation = keyof typeof SITUATIONS;
type Lang = keyof typeof LANGS;
type Asset = { id: number; file_id: string; situation: string | null; lang: string | null; uses: number | null; last_used_at: string | null };

/** La situation de la personne pour le choix de la bulle (null = pas de bulle). */
export function situationOf(member: MemberRow | null): Situation | null {
  if (!member) return 'new';
  if (member.status === 'pending_copier' || NO_WELCOME.has(member.status ?? '')) return null;
  return 'app';
}

async function pickAsset(db: Db, situation: Situation, lang: Lang): Promise<Asset | null> {
  const { data } = await db.from('support_assets').select('id,file_id,situation,lang,uses,last_used_at').eq('kind', 'welcome_video').eq('active', true).limit(200);
  const all = (data ?? []) as Asset[];
  const sit = (a: Asset) => a.situation ?? 'all';
  const lg = (a: Asset) => a.lang ?? 'en';
  const tiers = [
    all.filter((a) => sit(a) === situation && lg(a) === lang),
    all.filter((a) => sit(a) === 'all' && lg(a) === lang),
    all.filter((a) => (sit(a) === situation || sit(a) === 'all') && lg(a) !== lang),
  ];
  const pool = (tiers.find((t) => t.length) ?? []).sort((a, b) => (a.last_used_at ? Date.parse(a.last_used_at) : 0) - (b.last_used_at ? Date.parse(b.last_used_at) : 0));
  if (!pool.length) return null;
  const pick = pool[Math.floor(Math.random() * Math.min(2, pool.length))];
  await db.from('support_assets').update({ last_used_at: iso(Date.now()), uses: Number(pick.uses ?? 0) + 1 }).eq('id', pick.id);
  return pick;
}

// ── LE PASSAGE DE LA CRON ──────────────────────────────────────────────────────────────────────────────

type Job = { id: number; tg_id: number; conn: string; kind: string; due_at: string; payload: Record<string, unknown> | null };
type BizRow = { id: string; tg_id: number; member_no: number | null; done_by: string | null; created_at: string; detail: Record<string, unknown> };

/** Traite les envois arrivés à échéance. Appelé chaque minute par pg_cron (/api/cron/support-jobs). */
export async function runSupportJobs(db: Db): Promise<{ done: number; review: number; auto: number; welcome: number; link: number; replay: number; failed: number }> {
  const out = { done: 0, review: 0, auto: 0, welcome: 0, link: 0, replay: 0, failed: 0 };
  // un passage coupé net (timeout Vercel) laisse des lignes « running » : on les reprend. Sans risque de doublon : la
  // réponse ne repart pas si une réponse a déjà été enregistrée depuis, l'accueil vérifie ce qui est déjà parti.
  await db.from('support_jobs').update({ status: 'pending', updated_at: iso(Date.now()) }).eq('status', 'running').lte('updated_at', iso(Date.now() - STALE_RUNNING_MS));
  // 🎥 un replay coupé (after() du webhook arrêté à 60 s) est repris plus vite : la personne attend la vidéo. L'accusé
  // déjà parti est noté sur la ligne (payload.ack_sent_at) : seule la vidéo repart (lib/member/replay.ts).
  await db.from('support_jobs').update({ status: 'pending', updated_at: iso(Date.now()) }).eq('status', 'running').eq('kind', REPLAY_KIND).lte('updated_at', iso(Date.now() - REPLAY_STALE_RUNNING_MS));
  const { data } = await db.from('support_jobs').select('*').eq('status', 'pending').lte('due_at', iso(Date.now())).order('due_at', { ascending: true }).limit(12);
  // les conversations en parallèle (un jour de pub, 20 contacts arrivent en 10 min) ; dans une même conversation,
  // la réponse attend l'accueil (« later » tant qu'il est en cours)
  // 🔁 les relances (24 h), toutes les 5 minutes
  if (new Date().getUTCMinutes() % 5 === 0) await runFollowups(db).catch((e) => console.error('[support] relances :', (e as Error).message));
  // ⏰ un message qui attend depuis plus de N h (support_settings 'unanswered_alert_hours', 3 par défaut) : alerte
  // admin, toutes les 15 minutes (28/10/2026, voir supportUnanswered.ts)
  if (new Date().getUTCMinutes() % 15 === 1) await runUnansweredAlert(db).catch((e) => console.error('[support] sans réponse :', (e as Error).message));
  await Promise.all(((data ?? []) as Job[]).map(async (job) => {
    // verrou : un seul passage traite une ligne donnée
    const { data: locked } = await db.from('support_jobs').update({ status: 'running', updated_at: iso(Date.now()) }).eq('id', job.id).eq('status', 'pending').select('id');
    if (!locked?.length) return;
    try {
      const r = job.kind === REPLAY_KIND ? await runReplayJob(db, job) : job.kind === 'welcome' ? await doWelcome(db, job) : job.kind === 'link' ? await doLink(db, job) : await doReply(db, job);
      if (r.status === 'later') { await db.from('support_jobs').update({ status: 'pending', due_at: iso(Date.now() + 60_000), updated_at: iso(Date.now()) }).eq('id', job.id); return; }
      await db.from('support_jobs').update({ status: r.status, result: r.result, updated_at: iso(Date.now()) }).eq('id', job.id);
      if (r.status === 'done') out.done++;
      if (r.status === 'failed') out.failed++;
      if (r.result?.outcome === 'review') out.review++;
      if (r.result?.outcome === 'auto') out.auto++;
      if (r.result?.outcome === 'welcome') out.welcome++;
      if (r.result?.outcome === 'link') out.link++;
      if (r.result?.outcome === 'replay') out.replay++;
    } catch (e) {
      out.failed++;
      await db.from('support_jobs').update({ status: 'failed', result: { error: String((e as Error).message).slice(0, 300) }, updated_at: iso(Date.now()) }).eq('id', job.id);
    }
  }));
  return out;
}

type JobResult = { status: 'done' | 'failed' | 'canceled' | 'later'; result?: Record<string, unknown> };

async function doWelcome(db: Db, job: Job): Promise<JobResult> {
  const { connection, tg } = await import('./businessInbox');
  if (!(await flag(db, 'welcome'))) return { status: 'canceled', result: { reason: 'accueil coupé' } };
  const conn = await connection(job.conn);
  if (!conn || !conn.enabled) return { status: 'failed', result: { error: 'connexion Business absente ou coupée' } };
  if (!conn.canReply) return { status: 'failed', result: { error: 'droit « Reply to messages » coupé dans Telegram Business' } };
  const { data: mrow } = await db.from('members').select('member_no,status,broker,locale,created_at').eq('tg_id', job.tg_id).limit(1);
  const member = (mrow?.[0] ?? null) as MemberRow | null;
  if (NO_WELCOME.has(member?.status ?? '')) return { status: 'done', result: { outcome: 'skip', reason: `déjà client (${member?.status})` } };
  // déjà parti (passage repris après une coupure) : on ne renvoie rien deux fois
  const { data: sent } = await db.from('member_actions').select('detail').eq('tg_id', job.tg_id).eq('kind', BIZ_KIND).eq('detail->>via', 'welcome').limit(5);
  const already = ((sent ?? []) as Array<{ detail: Record<string, unknown> }>).map((r) => String(r.detail?.text ?? ''));
  if (already.some((t) => t !== '[video bubble]')) return { status: 'done', result: { outcome: 'welcome', resumed: true } };
  // sa langue : celle de l'app s'il a un compte, sinon celle de ses premiers messages
  let lang: Lang = member?.locale === 'it' ? 'it' : 'en';
  const { data: first } = await db.from('member_actions').select('detail').eq('tg_id', job.tg_id).eq('kind', BIZ_KIND).eq('detail->>from', 'client').order('created_at', { ascending: true }).limit(5);
  const firstTexts = ((first ?? []) as Array<{ detail: Record<string, unknown> }>).map((r) => String(r.detail?.text ?? ''));
  if (legacyContact(member, firstTexts[0] ?? '')) return { status: 'done', result: { outcome: 'skip', reason: 'ancien contact (compte de l’app de plus de 14 jours, ou d’avant le 29/09 et message écrit à la main)' } };
  if (!member?.locale && firstTexts.some((t) => ITALIAN.test(t))) lang = 'it';
  // il a déjà dit d'où il vient (« I'm from UK… ») : pas de bulle qui le lui redemande, on passe à son vocal et au
  // message d'après (c'est la réponse qui s'en charge)
  const said = firstTexts.map(detectCountry).find(Boolean) ?? null;
  if (said) return { status: 'done', result: { outcome: 'skip', reason: 'pays déjà dit', country_said: said } };
  // il demande le lien d'un broker : la réponse le lui donne directement, sans accueil
  if (firstTexts.some(brokerLinkAsk)) return { status: 'done', result: { outcome: 'skip', reason: 'il demande un lien de broker : la réponse le lui donne' } };
  // JAMAIS D'ACCUEIL EN TEXTE SEUL (19/10/2026, Mathieu) : pas de bulle enregistrée, ou Telegram la refuse → rien ne
  // part, la réponse arrive chez Mathieu en carte
  const situation = situationOf(member);
  const video = !situation ? null : await pickAsset(db, situation, lang);
  if (!video) return { status: 'done', result: { outcome: 'skip', reason: 'aucune bulle d’accueil enregistrée' } };
  const base = { business_connection_id: job.conn, chat_id: job.tg_id };
  if (!already.includes('[video bubble]')) {
    await tg('sendChatAction', { ...base, action: 'record_video_note' });
    const v = await tg('sendVideoNote', { ...base, video_note: video.file_id });
    if (!v.ok) return { status: 'failed', result: { error: `bulle refusée par Telegram : ${v.description ?? '?'}` } };
    await db.from('member_actions').insert({ tg_id: job.tg_id, member_no: member?.member_no ?? null, kind: BIZ_KIND, status: 'done', done_by: 'algoria-ai', detail: { from: 'owner', via: 'welcome', text: '[video bubble]', conn: job.conn } });
    await sleep(2500);
  }
  const { getAgentDoc } = await import('./agentDocs');
  const text = welcomeText(member, String(job.payload?.firstName ?? '') || null, lang, await getAgentDoc('support_welcome'));
  await tg('sendChatAction', { ...base, action: 'typing' });
  await sleep(2000);
  const r = await tg('sendMessage', { ...base, text, disable_web_page_preview: true });
  if (!r.ok) return { status: 'failed', result: { error: r.description ?? 'refusé', video: video.id } };
  await db.from('member_actions').insert({ tg_id: job.tg_id, member_no: member?.member_no ?? null, kind: BIZ_KIND, status: 'done', done_by: 'algoria-ai', detail: { from: 'owner', via: 'welcome', text, conn: job.conn } });
  // pas de compte : s'il ne répond pas en 2 h, le lien de l'app part quand même
  if (!member) await db.from('support_jobs').insert({ tg_id: job.tg_id, conn: job.conn, kind: 'link', due_at: iso(Date.now() + LINK_AFTER_MS), payload: { lang } });
  return { status: 'done', result: { outcome: 'welcome', video: video.id, situation, lang, state: member?.status ?? 'no account' } };
}

/** « LIVE » seul, session à venir : pas de brouillon du modèle. On envoie la phrase et le bouton START, ou une carte
 *  « À toi » si un garde-fou l'interdit (pilote coupé, Mathieu a écrit depuis moins de 2 h, hold WEBINAR, plafond,
 *  droit de réponse coupé). Le texte n'est jamais un lien Zoom. null = ce n'est pas ce cas, le brouillon suit. */
async function answerLiveKeyword(
  db: Db,
  job: Job,
  conn: Conn,
  last: BizRow,
  base: Record<string, unknown>,
  member: MemberRow | null,
  autopilot: boolean,
  manual: boolean,
  webinarLead: boolean,
): Promise<JobResult | null> {
  const session = (await upcomingSessions(db, 1).catch(() => []))[0];
  if (!session) return null;
  const { reviewCard, tg } = await import('./businessInbox');
  const seat = liveSeatReply(session);
  const since = iso(Date.now() - 3_600_000);
  const countVia = async (via: string) => ((await db.from('member_actions').select('id').eq('tg_id', job.tg_id).eq('kind', BIZ_KIND).eq('detail->>via', via).gte('created_at', since).limit(MAX_AUTO_PER_HOUR + 1)).data ?? []).length;
  const capped = (await countVia('auto')) + (await countVia('live_keyword')) >= MAX_AUTO_PER_HOUR;
  // la carte doit pouvoir partir telle quelle (le bouton Envoyer n'ajoute pas de clavier) : le lien t.me y est, pas Zoom
  const suggestion = `${seat.text}\n${seat.button.url}`;
  const why = !autopilot ? 'pilote automatique coupé'
    : manual ? 'tu as écrit dans cette conversation il y a moins de 2 h'
    : webinarLead ? WEBINAR_WHY
    : !conn.canReply ? 'droit « Reply to messages » coupé dans Telegram Business'
    : capped ? 'beaucoup de réponses automatiques dans l’heure'
    : null;
  if (why) {
    await reviewCard(db, conn, last.id, base, member, suggestion, why);
    return { status: 'done', result: { outcome: 'review', reason: why, via: 'live_keyword' } };
  }
  const r = await tg('sendMessage', {
    business_connection_id: job.conn,
    chat_id: job.tg_id,
    text: seat.text,
    disable_web_page_preview: true,
    reply_markup: { inline_keyboard: [[{ text: seat.button.text, url: seat.button.url }]] },
  });
  if (!r.ok) {
    await reviewCard(db, conn, last.id, base, member, suggestion, `envoi refusé par Telegram : ${r.description ?? 'refusé'}`);
    return { status: 'done', result: { outcome: 'review', reason: r.description ?? 'refusé', via: 'live_keyword' } };
  }
  const now = iso(Date.now());
  await db.from('member_actions').insert({
    tg_id: job.tg_id, member_no: member?.member_no ?? null, kind: BIZ_KIND, status: 'done', done_by: 'algoria-ai',
    detail: { from: 'owner', via: 'live_keyword', text: seat.text, conn: job.conn },
  });
  await db.from('member_actions').update({ detail: { ...base, answered_at: now, owner_reply: seat.text, draft_intent: 'live' } }).eq('id', last.id);
  await markRead(conn, job.conn, job.tg_id, last);
  return { status: 'done', result: { outcome: 'auto', via: 'live_keyword' } };
}

async function doReply(db: Db, job: Job): Promise<JobResult> {
  const { connection, reviewCard, sendAsOwner, stamp, tg } = await import('./businessInbox');
  // l'accueil d'abord
  const { data: wp } = await db.from('support_jobs').select('id').eq('tg_id', job.tg_id).eq('kind', 'welcome').in('status', ['pending', 'running']).limit(1);
  if (wp?.length) return { status: 'later' };
  const conn = await connection(job.conn);
  if (!conn || !conn.enabled) return { status: 'failed', result: { error: 'connexion Business absente ou coupée' } };

  const { data } = await db.from('member_actions').select('id,tg_id,member_no,done_by,created_at,detail').eq('tg_id', job.tg_id).eq('kind', BIZ_KIND).order('created_at', { ascending: false }).limit(30);
  const rows = ((data ?? []) as BizRow[]).reverse();
  // les messages du client depuis la dernière VRAIE réponse (l'accueil, le vocal du pays, le lien ne répondent à rien)
  let cut = -1;
  rows.forEach((r, k) => { if (r.detail?.from === 'owner' && !NOT_AN_ANSWER.has(String(r.detail?.via ?? ''))) cut = k; });
  // 28/10/2026 : un message écrit plus de 12 h avant le dernier passe en historique (« Uk » de la veille ne doit plus
  // ouvrir la réponse à « Why I can't log in ? », tg 8036168859, 22/10). Voir supportBatch.ts.
  const { fresh: batch } = splitBatch(rows.slice(cut + 1).filter((r) => r.detail?.from === 'client'));
  if (!batch.length) return { status: 'done', result: { outcome: 'answered' } };
  const last = batch[batch.length - 1];
  const inBatch = new Set(batch.map((b) => b.id));
  const history = rows.filter((r) => !inBatch.has(r.id)).slice(-10)
    .map((h) => ({ from: h.detail?.from === 'owner' ? 'algoria' as const : 'member' as const, text: String(h.detail?.text ?? '') })).filter((h) => h.text);
  const texts = batch.map((b) => String(b.detail?.text ?? '')).filter((t) => t && !t.startsWith('['));
  // 📸 les captures d'écran : lues par le modèle (les 3 dernières), jamais conservées
  const photoIds = batch.map((b) => String(b.detail?.photo ?? '')).filter(Boolean).slice(-3);
  const images = (await Promise.all(photoIds.map(downloadPhoto))).filter((x): x is Img => !!x);
  const media = batch.map((b) => String(b.detail?.text ?? '')).filter((t) => t.startsWith('[') && !t.startsWith('[sticker') && !(t === '[photo]' && images.length));

  const { data: mrow } = await db.from('members').select('member_no,locale,status,strategy,broker,tg_name,tg_username,country,created_at').eq('tg_id', job.tg_id).limit(1);
  const member = (mrow?.[0] ?? null) as MemberRow | null;
  // « je suis connecté ? » : le modèle répond depuis le statut, avec la date de mise en copie (19/10/2026)
  if (member && NO_WELCOME.has(member.status ?? '')) {
    const { data: c } = await db.from('member_actions').select('done_at').eq('tg_id', job.tg_id).eq('kind', 'connect').eq('status', 'done').order('done_at', { ascending: true }).limit(1);
    member.connected_at = (c?.[0] as { done_at?: string } | undefined)?.done_at ?? null;
  }
  let base: Record<string, unknown> = { ...(last.detail ?? {}) };

  // 🔁 IL RELANCE (19/10/2026 : 4 cartes sur 28 étaient des « Hi », « Hello!!! », « Mathieu ? » de gens qui attendaient
  // déjà Mathieu) : sa carte ouverte de cette conversation redescend en bas de son fil, avec la relance, au lieu d'une
  // nouvelle proposition. La conversation reste non lue chez lui.
  const open = [...batch].reverse().find((r) => r.detail?.draft_msg_id && !r.detail.answered_at && !r.detail.draft_dismissed_at && !r.detail.draft_superseded_at);
  if (open && open.id !== last.id && !images.length && !media.length) {
    const after = batch.filter((b) => Date.parse(b.created_at) > Date.parse(open.created_at)).map((b) => String(b.detail?.text ?? '').trim()).filter(Boolean);
    if (after.length && after.every(isPing)) {
      const od = open.detail;
      const del = await tg('deleteMessage', { chat_id: Number(od.draft_chat_id), message_id: Number(od.draft_msg_id) });
      if (!del.ok) await stamp(od, '🔁 Il relance : carte redescendue plus bas.');
      const was = String(od.review_reason ?? 'à toi').replace(/^il relance .*?, toujours : /, '');
      await reviewCard(db, conn, open.id, od, member, od.draft ? String(od.draft) : null, `il relance (« ${after.join(' / ').slice(0, 60)} »), toujours : ${was}`);
      return { status: 'done', result: { outcome: 'review', reason: 'relance' } };
    }
  }

  if (!texts.length && !images.length) {
    if (!media.length) return { status: 'done', result: { outcome: 'skip', reason: 'sticker' } };
    await reviewCard(db, conn, last.id, base, member, null, `il a envoyé ${media.join(', ')}`);
    return { status: 'done', result: { outcome: 'review', reason: 'media' } };
  }
  const joined = texts.join('\n');
  // Mathieu a écrit lui-même ici il y a moins de 2 h : c'est sa conversation
  const manual = rows.some((r) => r.detail?.from === 'owner' && r.done_by === 'mathieu' && Date.now() - Date.parse(r.created_at) < HUMAN_HOLD_MS);
  const autopilot = await flag(db, 'autopilot');
  const canSend = autopilot && !manual && conn.canReply;
  const newbie = !NO_WELCOME.has(member?.status ?? '');
  const ownerSpoke = rows.some((r) => r.detail?.from === 'owner');
  const welcomed = rows.some((r) => r.detail?.via === 'welcome' && r.detail?.text !== '[video bubble]');
  // rien d'enregistré de Mathieu, mais un compte de l'app de plus de 14 jours (ou d'avant le 29/09) : sans doute un ancien contact
  const legacy = !ownerSpoke && !welcomed && legacyContact(member, String(rows.find((r) => r.detail?.from === 'client')?.detail?.text ?? ''));
  // 🎤 il a envoyé WEBINAR il y a moins de 3 jours : la conversation est à Mathieu
  const webinarLead = rows.some((r) => r.detail?.webinar_at && Date.now() - Date.parse(String(r.detail.webinar_at)) < WEBINAR_HOLD_MS);
  // 🎤 « LIVE » seul : inscription déjà faite à la réception si la personne a un compte (businessInbox). Ici, la
  // réponse dans le chat de Mathieu, sans brouillon. Pas de session → le brouillon habituel. L'accueil ne change pas.
  const bareLive = batch.length > 0 && batch.every((b) => isLiveKeyword(String(b.detail?.text ?? '')) && !b.detail?.photo);
  if (bareLive) {
    const live = await answerLiveKeyword(db, job, conn, last, base, member, autopilot, manual, webinarLead);
    if (live) return live;
  }
  // 🔗 il demande le lien ou le code d'un broker : on le lui donne (voir brokerLinkAsk)
  const directAsk = newbie && !webinarLead && brokerLinkAsk(joined);
  // 🚨 un membre touché par la nuit du 21-22/10, ou un message sur la nuit : la réponse d'attente de Mathieu, proposée
  // (24/10/2026, voir INCIDENT_REPLY_NOTE et incidentHold plus bas)
  // 28/10/2026 (audit) : le paragraphe d'incident partait sur un « 👋 », une question sur les pubs Telegram, une photo,
  // parce qu'un membre touché recevait la note à CHAQUE message. La carte reste (la garde ne bouge pas), mais la note
  // d'incident ne part que si son message en parle ; sinon on répond à sa question, sans parler de l'incident.
  const incidentAffected = incidentActive() && !webinarLead && (await wasAffected(db, job.tg_id));
  const incidentTalk = incidentActive() && !webinarLead && INCIDENT_TALK.test(joined);
  const aboutIncident = incidentAffected || incidentTalk;
  // ce qui lui a déjà été envoyé depuis la nuit du 21-22/10 (au-delà des 10 derniers messages) : jamais deux fois
  const { data: sentRows } = await db.from('member_actions').select('detail').eq('tg_id', job.tg_id).eq('kind', BIZ_KIND).eq('detail->>from', 'owner').gte('created_at', INCIDENT.start).order('created_at', { ascending: false }).limit(80);
  const sentBefore = ((sentRows ?? []) as Array<{ detail: Record<string, unknown> }>).map((r) => String(r.detail?.text ?? '')).filter((t) => t && !t.startsWith('['));
  const incidentAlreadySent = sentBefore.some((t) => INCIDENT_PARAGRAPH.test(t));
  // 📊 un PROSPECT qui demande les résultats (26/10, puis 27/10 : le Myfxbook remplace « à venir »). Tant que la
  // politique n'est pas ouverte (incident, ou historique en maintenance après le 05/11), la note part. Un membre
  // live ou en pause, lui, reste à Mathieu quand l'incident est encore chaud.
  const resultsPolicyNow = resultsPolicy({ status: member?.status });
  const resultsAsk = resultsPolicyNow !== 'open' && newbie && !webinarLead && !aboutIncident && INCIDENT_TOPIC.test(joined);

  // 🌍 IL DIT D'OÙ IL VIENT : le vocal de Mathieu pour son pays, puis son message d'après (ce qu'est Algoria, gratuit, le
  // broker, le lien de l'app), une seule fois par conversation. Après l'accueil (bulle), ou dès son premier message
  // s'il l'y a dit — mais alors seulement si un vocal existe : jamais de premier contact en texte seul (Mathieu, 19/10).
  const said = detectCountry(joined);
  let note: string | null = null;
  let voiced = false;
  let introduced = false;
  const stepDone = rows.some((r) => r.detail?.via === 'country_voice' || r.detail?.via === 'intro');
  if (said && canSend && newbie && !stepDone && !webinarLead && (welcomed || (!ownerSpoke && !legacy))) {
    const v = await pickVoice(db, said);
    if (v || welcomed) {
      const biz = { business_connection_id: job.conn, chat_id: job.tg_id };
      if (v) {
        await tg('sendChatAction', { ...biz, action: 'record_voice' });
        await sleep(3000);
        const r = await tg('sendVoice', { ...biz, voice: v.file_id });
        if (r.ok) {
          voiced = true;
          await db.from('member_actions').insert({ tg_id: job.tg_id, member_no: member?.member_no ?? null, kind: BIZ_KIND, status: 'done', done_by: 'algoria-ai', detail: { from: 'owner', via: 'country_voice', text: '[voice note about their country]', country: said, voice: v.id, conn: job.conn } });
          await sleep(2000);
        }
      }
      if (voiced || welcomed) {
        const { getAgentDoc } = await import('./agentDocs');
        const it = member?.locale === 'it' || ITALIAN.test(joined);
        const intro = it ? INTRO_IT : ((await getAgentDoc('support_intro'))?.trim() || INTRO_EN);
        await tg('sendChatAction', { ...biz, action: 'typing' });
        await sleep(4000);
        const r = await tg('sendMessage', { ...biz, text: intro, disable_web_page_preview: true });
        if (r.ok) {
          introduced = true;
          await db.from('member_actions').insert({ tg_id: job.tg_id, member_no: member?.member_no ?? null, kind: BIZ_KIND, status: 'done', done_by: 'algoria-ai', detail: { from: 'owner', via: 'intro', text: intro, conn: job.conn } });
        }
      }
      if (voiced || introduced) note = `Mathieu's ${voiced ? `personal voice note about their country (${countryName(said, 'en')}) and his ` : ''}intro message (what Algoria is, free access, the partner broker, the app link) were just sent from his account. Do not repeat any of it: it already answers how it works, how to start and the steps (the app walks them through the broker, the deposit and the connection), so no broker link and no deposit amount on top of it. If their message asks nothing else, intent "skip"; otherwise answer only what is left.`;
    }
  }

  // L'ACCUEIL VIENT DE PARTIR, EN RÉPONSE À SES PREMIERS MESSAGES. Un simple bonjour ou le message du bouton de l'app :
  // rien de plus, on attend qu'il dise d'où il vient (19/10/2026, Rahma : la 2e réponse redemandait son pays). Seule la
  // politesse a sa réponse sous l'accueil (« how are you ? » → « all good, and you ? », Mathieu 19/10). Tout ce qui
  // touche au fonctionnement, au broker, au dépôt, aux étapes attend son pays : c'est son intro qui y répond (20/10,
  // Riyaz : « guide me through the steps » → lien RaiseFX et « deposit $500 » juste sous la bulle, « en pleine figure »).
  const welcomeAt = rows.filter((r) => r.detail?.via === 'welcome' && r.detail?.text !== '[video bubble]').map((r) => Date.parse(r.created_at)).pop();
  const justWelcomed = welcomeAt != null && newbie && !stepDone && !introduced && batch.every((b) => Date.parse(b.created_at) < welcomeAt);
  // (d) coupé : la consigne et le skip « how does it work ? » ne bougent pas.
  const howitOn = howItWorksAfterWelcomeEnabled();
  const chainHow = howitOn && justWelcomed && howItWorksChain(joined, true) && !webinarLead && images.length === 0 && media.length === 0 && !SENSITIVE.test(joined);
  if (justWelcomed && !chainHow) note = 'Mathieu\'s welcome (his video bubble + "Hey <name>, welcome to Algoria ! … ask you where you\'re from ?") was JUST sent in answer to these first messages. Only a plain hello ("hi", "hello") or the app\'s ready-made message ("I already have the app, how do I get connected now ?", "book a quick call…", "skip the waiting list…") → intent "skip". Small talk only ("how are you ?", "how is work ?") → a short friendly answer ("All good thanks, and you ? 🙏🏼"), WITHOUT asking where they are from again and without welcoming them again. ANY question about how it works, the steps, creating an account, the broker, depositing, the minimum, the price → intent "skip": Mathieu\'s intro (what Algoria is, free with a partner broker, the app) goes out as soon as they say where they are from, and it answers that. Never a broker link, a deposit amount or the setup steps now.';
  if (chainHow) note = 'Mathieu\'s welcome was JUST sent. Their message asks how Algoria works. Do not use intent "skip". One or two short sentences on what Algoria is (an AI that trades gold). No broker link, no deposit amount, no setup steps.';

  // PREMIER CONTACT SANS ACCUEIL (pas de bulle enregistrée, ou l'accueil coupé) : pas de réponse en texte seul à un
  // nouveau venu, la carte va à Mathieu (19/10/2026)
  const firstNoWelcome = newbie && !ownerSpoke && !introduced && !legacy && !directAsk;
  if (legacy) note = 'This person probably already talked with Mathieu before (those older messages are not in the Recent exchange): never welcome them as a newcomer and never ask where they are from, answer their message directly.';
  if (directAsk && !introduced) note = DIRECT_NOTE;
  if (resultsAsk) {
    // Après le 05/11, une question sur octobre ne doit pas être recouverte par « nouvelle version » seule :
    // on dit la perte (la phrase unique, sans chiffre depuis le 28/10), puis le Myfxbook. Pendant l'incident, aboutIncident a déjà pris ce cas.
    const resultsNote = resultsPolicyNow === 'maintenance' && INCIDENT_TALK.test(joined) ? HISTORY_LOSS_NOTE : RESULTS_REPLY_NOTE;
    note = note ? `${note}\n${resultsNote}` : resultsNote;
  }
  if (incidentTalk) note = incidentReplyNote(incidentAffected);
  else if (incidentAffected) note = INCIDENT_OTHER_NOTE;
  if (aboutIncident && incidentAlreadySent) note = `${note ?? ''}\nThe incident message (sorry, safeguards, broker contact) was ALREADY sent to this person: never repeat any of it. Answer only what is new in their message.`.trim();
  if (webinarLead) note = WEBINAR_NOTE;

  // le dernier message d'abord (LATEST), le reste en contexte (EARLIER) quand le lot s'étale ; les tests (pays,
  // incident, lien broker…) restent sur `joined`
  const promptText = batchPromptText(batch.map((b) => ({ created_at: b.created_at, text: String(b.detail?.text ?? '') })).filter((l) => l.text && !l.text.startsWith('[')));
  const outcome = await draftReply({ text: promptText || joined || '(no text, only the screenshot)', locale: member?.locale ?? null, member, history, mode: 'business', timeoutMs: 30_000, images, note, sentBefore, tgId: job.tg_id });
  const draft = outcome.draft;
  // La trace (modèle réel, stop, brut, version du cerveau) est sur la ligne quoi qu'il arrive ensuite : carte,
  // envoi, ou rien. Un texte refusé par un garde-fou n'est pas mis dans `draft` (le bouton Envoyer l'enverrait).
  base = { ...base, ...draftTraceDetail(outcome.trace) };
  // le pays (stats, fiche) et le lead chaud
  const country = said ?? draft?.country ?? null;
  if (country) {
    base = { ...base, country };
    if (member?.member_no != null && !member.country) await db.from('members').update({ country: countryLabel(country) }).eq('tg_id', job.tg_id);
  }
  // 🔥 un PROSPECT qui n'a pas encore commencé, jamais un membre déjà en copie ni une plainte (19/10/2026 : Chris,
  // membre live, « my balance on the app is 1061 but on my MT5 it's 978 » était sorti en lead chaud)
  const hot = newbie && !webinarLead && !SENSITIVE.test(joined) && (hotAmount(joined) || !!draft?.hot);
  if (hot && !rows.some((r) => r.detail?.hot_at)) {
    base = { ...base, hot_at: iso(Date.now()) };
    await hotAlert(conn.userChatId, base, member, joined, country);
  }
  if (country || base.hot_at) await db.from('member_actions').update({ detail: base }).eq('id', last.id);
  const extra = { country, voiced, introduced, hot, images: images.length };
  // 🎙 LE THÈME FAQ (10/11/2026, lib/member/faqVoice.ts) : noté sur son message dès qu'il est reconnu avec une confiance
  // haute, vocal envoyé ou non (la mesure compare « vocal » et « texte seul » sur le même thème, migration 0042)
  const faqClass = classifyFaq(joined);
  const faqTopic = faqClass.topic && isFaqTopic(faqClass.topic) && faqClass.confidence >= FAQ_MIN_CONFIDENCE ? faqClass.topic : null;
  // (d) après l'accueil : vocal faq_how_it_works (ligne fixe comprise) ou fiche officielle. Jamais le brouillon
  // du modèle (pas de lien broker ni de montant sous la bulle). Les autres questions restent en skip.
  if (faqTopic) base = { ...base, faq_topic: faqTopic, faq_conf: faqClass.confidence };
  if (chainHow && canSend) {
    const chained = await chainHowItWorks(db, { job, conn, last, base, member, joined });
    return chained;
  }

  if (!draft) {
    // Reply vide après l'accueil, sur un bonjour ou une question que l'intro couvrira : on n'envoie rien et on ne
    // laisse pas une carte « réponse vide ». Un JSON cassé ou un garde-fou, lui, reste une carte.
    if (outcome.trace.issue === 'réponse vide du modèle' && justWelcomed && !images.length && !SENSITIVE.test(joined) && welcomeEmptyIsSkip(joined, !howitOn)) {
      await db.from('member_actions').update({ detail: { ...base, draft_intent: 'skip' } }).eq('id', last.id);
      await markRead(conn, job.conn, job.tg_id, last);
      return { status: 'done', result: { outcome: 'skip', reason: 'accueil : rien à ajouter', ...extra } };
    }
    await reviewCard(db, conn, last.id, base, member, null, webinarLead ? WEBINAR_WHY : `pas de proposition (${outcome.trace.issue ?? 'modèle indisponible ou réponse refusée'})`);
    if (!webinarLead) await maybeReviewHold(db, job, member, manual);
    return { status: 'done', result: { outcome: 'review', reason: 'no draft', ...extra } };
  }
  // 🎤 « WEBINAR » tout seul n'appelle pas de réponse du modèle, mais il appelle Mathieu
  if (webinarLead && (draft.skip || draft.spam)) {
    await reviewCard(db, conn, last.id, base, member, null, WEBINAR_WHY);
    return { status: 'done', result: { outcome: 'review', reason: 'webinar', ...extra } };
  }
  // un nouveau venu qui n'a reçu AUCUN accueil ne reste jamais sans rien, même pour un simple « hello »
  if (draft.skip && legacy) {
    await reviewCard(db, conn, last.id, base, member, null, 'ancien contact (compte de l’app de plus de 14 jours ou d’avant le 29/09), rien d’enregistré avec toi : à toi de voir');
    return { status: 'done', result: { outcome: 'review', reason: 'ancien contact', ...extra } };
  }
  if (draft.skip && firstNoWelcome) {
    await reviewCard(db, conn, last.id, base, member, null, 'premier contact : pas encore de bulle d’accueil, à toi de l’accueillir');
    return { status: 'done', result: { outcome: 'review', reason: 'premier contact sans accueil', ...extra } };
  }
  if ((draft.spam || draft.skip) && !chainHow) {
    await db.from('member_actions').update({ detail: { ...base, draft_intent: draft.spam ? 'spam' : 'skip' } }).eq('id', last.id);
    await markRead(conn, job.conn, job.tg_id, last);
    return { status: 'done', result: { outcome: draft.spam ? 'spam' : 'skip', ...extra } };
  }

  const { data: recentAuto } = await db.from('member_actions').select('id').eq('tg_id', job.tg_id).eq('kind', BIZ_KIND).eq('detail->>via', 'auto').gte('created_at', iso(Date.now() - 3_600_000)).limit(MAX_AUTO_PER_HOUR + 1);
  // le plafond horaire compte aussi les vocaux FAQ partis seuls (requête à part : celle d'au-dessus ne change pas)
  const { data: recentFaq } = await db.from('member_actions').select('id').eq('tg_id', job.tg_id).eq('kind', BIZ_KIND).eq('detail->>via', FAQ_KIND).gte('created_at', iso(Date.now() - 3_600_000)).limit(MAX_AUTO_PER_HOUR + 1);
  // 🚨 INCIDENT DU 21-22/10 (lib/member/incident.ts). Depuis le 24/10, la nuit a sa réponse d'attente, rédigée avec les
  // mots de Mathieu ; elle arrive chez lui en PROPOSITION (Mathieu : « au moins qu'il m'envoie les propositions de
  // réponses »), un tap pour l'envoyer. Un retrait, une arnaque, un avocat : à lui, sans proposition imposée.
  const incidentHold = !incidentActive() ? null
    : aboutIncident && INCIDENT_ESCALATE.test(joined) ? 'incident : retrait, arnaque, avocat ou plainte : à toi de répondre'
    : incidentTalk ? 'incident : réponse d’attente proposée, à toi de valider'
    : aboutIncident ? 'membre touché par l’incident (message sur autre chose) : à toi de valider'
    : INCIDENT_TOPIC.test(joined) && !resultsAsk ? 'il parle des résultats : à toi de répondre'
    : null;
  const why = !autopilot ? 'pilote automatique coupé'
    : webinarLead ? WEBINAR_WHY
    : incidentHold ? incidentHold
    : manual ? 'tu as écrit dans cette conversation il y a moins de 2 h'
    : firstNoWelcome ? 'premier contact : pas encore de bulle d’accueil, à toi de l’accueillir'
    : (!draft.auto && !clearIntentBypass(joined, faqClass, clearIntentsEnabled())) ? 'Claude n’est pas sûr'
    : SENSITIVE.test(joined) ? 'sujet sensible (argent, plainte, paiement…)'
    : HOLDING.test(draft.text) ? 'réponse d’attente'
    : justWelcomed && /where (are|r) (you|u) from|which country|what country/i.test(draft.text) ? 'redemande son pays juste après l’accueil'
    // entre l'accueil et son intro : jamais de lien broker ni de montant de dépôt (20/10/2026, Riyaz)
    : welcomed && !stepDone && !introduced && !directAsk && BEFORE_INTRO.test(draft.text) ? 'lien broker ou dépôt avant son intro (il n’a pas encore dit d’où il vient)'
    : media.length ? `il a aussi envoyé ${media.join(', ')}`
    : (recentAuto ?? []).length + (recentFaq ?? []).length >= MAX_AUTO_PER_HOUR ? 'beaucoup de réponses automatiques dans l’heure'
    : !conn.canReply ? 'droit « Reply to messages » coupé dans Telegram Business'
    : null;
  // 🎙 LE VOCAL FAQ : seulement si le thème est sûr ET que la réponse serait de toute façon partie seule (aucun garde-fou
  // ci-dessus n'est relâché : une carte reste une carte, avec un bouton « 🎙 Envoyer le vocal » pour Mathieu)
  let faq: FaqDecision = { mode: 'none', topic: faqTopic, reason: faqClass.reason ?? '' };
  const faqAsset = faqTopic ? await pickFaqVoice(db, faqTopic).catch(() => null) : null;
  // Vocal auto plus strict si SUPPORT_FAQ_VOICE_SINGLE_TOPIC est allumé. Le bouton manuel ne passe pas par ici.
  const strictVoice = faqVoiceSingleTopicEnabled();
  if (faqTopic) {
    const sentFaq = faqAsset ? await faqSentTo(db, job.tg_id).catch(() => []) : [];
    faq = faqVoiceDecision(faqClass, {
      modelSure: draft.auto || clearIntentBypass(joined, faqClass, clearIntentsEnabled()), reviewReason: why, webinarLead, beforeIntro: welcomed && !stepDone && !introduced, introJustSent: voiced || introduced,
      brokerLinkAsk: directAsk, hasMedia: images.length > 0 || media.length > 0, assetExists: !!faqAsset, recentlySent: faqRecentlySent(sentFaq, faqTopic),
      strictSingleTopic: strictVoice,
    });
  }
  const faqExtra = faqTopic ? { faq_topic: faqTopic, faq_mode: faq.mode, faq_reason: faq.reason } : {};
  // 🌙 FENÊTRE 05:00–09:00 Asia/Dubai : seulement si SUPPORT_AUTO_WINDOW est allumé. Sinon le chemin ci-dessous
  // est strictement le même qu'avant (aucun garde-fou relâché).
  const windowHandled = await handleAutoWindow(db, { job, conn, last, base, member, joined, draft, faqClass, faq, faqAsset, faqExtra, extra, why, manual, images, media, recentAuto: recentAuto ?? [], recentFaq: recentFaq ?? [] });
  if (windowHandled) return windowHandled;
  // (a) hors fenêtre (la fenêtre a déjà renvoyé si elle traitait le message) : fiche officielle à la place
  // du brouillon quand il n'y a pas de vocal. Jamais vocal + texte. Drapeau coupé : le brouillon part comme avant.
  if (!why && canSend && faqSheetFallbackEnabled()) {
    const sheetTopic = faqClass.topic;
    // Pas de vocal (asset absent, ou message pas un seul sujet clair) : la fiche peut partir, jamais les deux.
    const voiceExists = !!(faqTopic && faqAsset) && !faqAutoVoiceBlocked(faqClass, strictVoice);
    if (sheetTopic && isWindowTopic(sheetTopic) && faqClass.confidence >= FAQ_MIN_CONFIDENCE) {
      const sheets = await loadSheetFlags(db).catch(() => parseSheetFlags({}));
      const sheet = sheets[sheetTopic];
      const choice = chooseAutoBody({ sheetFallback: true, autoOk: !!sheet?.autoOk, body: sheet?.body ?? null, voiceExists, eligible: true });
      if (choice === 'sheet' && sheet?.body) {
        const issue = windowTextIssue(sheet.body, joined, sheetTopic === 'faq_results_myfxbook', sheetKnownPct(sheet.body));
        if (!issue) {
          const { data: newerS } = await db.from('member_actions').select('id').eq('tg_id', job.tg_id).eq('kind', BIZ_KIND).eq('detail->>from', 'client').gt('created_at', last.created_at).limit(1);
          if (newerS?.length) return { status: 'done', result: { outcome: 'skip', reason: 'nouveau message pendant la rédaction : la réponse suivante reprend tout', ...extra, ...faqExtra } };
          const detail = { ...base, draft: sheet.body, draft_intent: 'faq_sheet', faq_topic: sheetTopic, faq_arm: 'text' };
          await db.from('member_actions').update({ detail }).eq('id', last.id);
          const err = await sendAsOwner(db, { id: last.id, tg_id: job.tg_id, member_no: member?.member_no ?? null, detail }, sheet.body, 'faq_sheet', 'algoria-ai');
          if (err) {
            await reviewCard(db, conn, last.id, base, member, sheet.body, `fiche FAQ refusée à l’envoi (${err})`);
            await maybeReviewHold(db, job, member, manual || webinarLead);
            return { status: 'done', result: { outcome: 'review', reason: err, ...extra, ...faqExtra } };
          }
          await markRead(conn, job.conn, job.tg_id, last);
          return { status: 'done', result: { outcome: 'auto', via: 'faq_sheet', topic: sheetTopic, chars: sheet.body.length, ...extra, ...faqExtra } };
        }
      }
    }
  }
  if (why || faq.mode === 'card') {
    await reviewCard(db, conn, last.id, base, member, draft.text, why ?? `🎙 vocal FAQ à valider (${faq.reason})`);
    await maybeReviewHold(db, job, member, manual || webinarLead);
    if (faq.mode === 'card' && faqAsset && faq.topic) {
      const faqLine = faq.topic === 'faq_not_copying_yet'
        ? await notCopyingLine({ db, text: joined, tgId: job.tg_id, strategy: member?.strategy, locale: member?.locale, goLive: member?.connected_at ?? null }).catch(() => unreadReply('en'))
        : FAQ_LINES[faq.topic];
      await tg('sendMessage', { chat_id: conn.userChatId, text: `🎙 Ton vocal FAQ « ${FAQ_LABELS[faq.topic]} » colle à sa question. Un tap l’envoie dans sa conversation, avec la ligne :\n« ${faqLine} »`, disable_web_page_preview: true, reply_markup: faqCardButton(faqAsset.id, last.id, faq.topic) }).catch(() => null);
    }
    return { status: 'done', result: { outcome: 'review', reason: why ?? faq.reason, ...extra, ...faqExtra } };
  }
  if (faq.mode === 'auto' && faqAsset && faq.topic && canSendFaqVoiceToProspect(faq.topic) && !faqAutoVoiceBlocked(faqClass, strictVoice)) {
    // il a réécrit pendant la rédaction : la réponse suivante reprend tout (comme pour le texte)
    const { data: newerF } = await db.from('member_actions').select('id').eq('tg_id', job.tg_id).eq('kind', BIZ_KIND).eq('detail->>from', 'client').gt('created_at', last.created_at).limit(1);
    if (newerF?.length) return { status: 'done', result: { outcome: 'skip', reason: 'nouveau message pendant la rédaction : la réponse suivante reprend tout', ...extra, ...faqExtra } };
    const sent = await sendFaqVoice(db, { id: last.id, tg_id: job.tg_id, member_no: member?.member_no ?? null, detail: { ...base, conn: job.conn } }, faq.topic, faqAsset, 'algoria-ai', draft.text);
    if (sent === null) {
      await markRead(conn, job.conn, job.tg_id, last);
      return { status: 'done', result: { outcome: 'auto', via: FAQ_KIND, topic: faq.topic, asset_id: faqAsset.id, ...extra, ...faqExtra } };
    }
    // vocal refusé par Telegram : la réponse écrite habituelle part à la place
    base = { ...base, faq_error: sent };
  }
  // part seule, depuis le compte de Mathieu, après un « en train d'écrire… » réaliste
  await tg('sendChatAction', { business_connection_id: job.conn, chat_id: job.tg_id, action: 'typing' });
  await sleep(Math.min(6000, 1500 + draft.text.length * 25));
  // IL A RÉÉCRIT PENDANT QU'ON RÉDIGEAIT (20/10/2026, Riyaz : « I am from UK » arrivé 6 s avant l'envoi, la réponse est
  // partie sans en tenir compte, et son pays est passé pour « répondu » : ni vocal ni intro). On n'envoie pas : son
  // nouveau message a déjà programmé la réponse suivante, qui reprend tout le fil.
  const { data: newer } = await db.from('member_actions').select('id').eq('tg_id', job.tg_id).eq('kind', BIZ_KIND).eq('detail->>from', 'client').gt('created_at', last.created_at).limit(1);
  if (newer?.length) return { status: 'done', result: { outcome: 'skip', reason: 'nouveau message pendant la rédaction : la réponse suivante reprend tout', ...extra } };
  const detail = { ...base, draft: draft.text, draft_intent: 'auto' };
  await db.from('member_actions').update({ detail }).eq('id', last.id);
  const err = await sendAsOwner(db, { id: last.id, tg_id: job.tg_id, member_no: member?.member_no ?? null, detail }, draft.text, 'auto', 'algoria-ai');
  if (err) {
    await reviewCard(db, conn, last.id, base, member, draft.text, `envoi refusé par Telegram : ${err}`);
    return { status: 'done', result: { outcome: 'review', reason: err, ...extra } };
  }
  await markRead(conn, job.conn, job.tg_id, last);
  return { status: 'done', result: { outcome: 'auto', chars: draft.text.length, ...extra, ...faqExtra } };
}

/** Les mêmes garde-fous que le support, sans en relâcher aucun. null = le texte peut partir. */
function windowTextIssue(text: string, userText: string, holdResults = false, knownPct: string[] = []): string | null {
  return replyTextIssue(text, { biz: true, sys: '', userText, holdResults, knowledge: null, knownPct })
    ?? hardRuleIssue(text);
}

/** Charge les drapeaux auto_ok et les textes de fiches (support_settings), sans rien créer. */
async function loadSheetFlags(db: Db): Promise<SheetMap> {
  const { data } = await db.from('support_settings').select('key,value').or('key.eq.faq_auto_ok,key.like.faq_sheet_%');
  const map: Record<string, string> = {};
  for (const r of (data ?? []) as Array<{ key: string; value: string | null }>) if (r.key) map[r.key] = String(r.value ?? '');
  return parseSheetFlags(map);
}

async function windowWaitAlreadySent(db: Db, tgId: number, cfg: WindowConfig, now: number): Promise<boolean> {
  const { startMs } = supportAutoWindowBounds(now, cfg);
  const { data } = await db.from('member_actions').select('created_at').eq('tg_id', tgId).eq('kind', BIZ_KIND).eq('detail->>via', WINDOW_WAIT_VIA).gte('created_at', iso(startMs)).limit(8);
  return waitSentInWindow(((data ?? []) as Array<{ created_at: string }>).map((r) => r.created_at), now, cfg);
}

/** (d) Après l'accueil, enchaîne faq_how_it_works. Vocal + ligne fixe s'il est actif, sinon la fiche si elle est branchée.
 *  Pas le brouillon du modèle. Sinon la carte reste, le fond n'est pas inventé sous la bulle. */
async function chainHowItWorks(
  db: Db,
  c: { job: Job; conn: Conn; last: BizRow; base: Record<string, unknown>; member: MemberRow | null; joined: string },
): Promise<JobResult> {
  const { reviewCard, sendAsOwner } = await import('./businessInbox');
  const topic = 'faq_how_it_works' as const;
  const mark = { chained: 'faq_how_it_works' };
  const asset = await pickFaqVoice(db, topic).catch(() => null);
  const voiceOk = howItWorksVoiceAllowed(c.joined) && canSendFaqVoiceToProspect(topic);
  if (asset && voiceOk) {
    const { data: newerF } = await db.from('member_actions').select('id').eq('tg_id', c.job.tg_id).eq('kind', BIZ_KIND).eq('detail->>from', 'client').gt('created_at', c.last.created_at).limit(1);
    if (newerF?.length) return { status: 'done', result: { outcome: 'skip', reason: 'nouveau message pendant la rédaction : la réponse suivante reprend tout', ...mark } };
    const sent = await sendFaqVoice(db, { id: c.last.id, tg_id: c.job.tg_id, member_no: c.member?.member_no ?? null, detail: { ...c.base, conn: c.job.conn } }, topic, asset, 'algoria-ai', null);
    if (sent === null) {
      await markRead(c.conn, c.job.conn, c.job.tg_id, c.last);
      return { status: 'done', result: { outcome: 'auto', via: FAQ_KIND, topic, ...mark } };
    }
  }
  const sheets = await loadSheetFlags(db).catch(() => parseSheetFlags({}));
  const sheet = sheets.faq_how_it_works;
  if (sheet?.autoOk && sheet.body) {
    const issue = windowTextIssue(sheet.body, c.joined, false, sheetKnownPct(sheet.body));
    if (!issue) {
      const detail = { ...c.base, draft: sheet.body, draft_intent: 'faq_sheet', faq_topic: topic, faq_arm: 'text' };
      await db.from('member_actions').update({ detail }).eq('id', c.last.id);
      const err = await sendAsOwner(db, { id: c.last.id, tg_id: c.job.tg_id, member_no: c.member?.member_no ?? null, detail }, sheet.body, 'faq_sheet', 'algoria-ai');
      if (!err) {
        await markRead(c.conn, c.job.conn, c.job.tg_id, c.last);
        return { status: 'done', result: { outcome: 'auto', via: 'faq_sheet', topic, ...mark } };
      }
      await reviewCard(db, c.conn, c.last.id, c.base, c.member, sheet.body, `how it works après l’accueil : envoi refusé (${err})`);
      await maybeReviewHold(db, c.job, c.member, false);
      return { status: 'done', result: { outcome: 'review', reason: err, ...mark } };
    }
  }
  await reviewCard(db, c.conn, c.last.id, c.base, c.member, null, voiceOk ? 'how it works après l’accueil : pas de vocal actif ni de fiche branchée' : 'how it works après l’accueil : plusieurs sujets ou message ambigu, pas de vocal');
  await maybeReviewHold(db, c.job, c.member, false);
  return { status: 'done', result: { outcome: 'review', reason: 'how it works après l’accueil', ...mark } };
}

/** Ancien accusé (vocal 19 ou texte « je reviens »). 18/11/2026 : no-op. Le drapeau et l'heure restent lus par l'appelant.
 *  Rien n'est envoyé au prospect, même si une ligne support_assets existe. */
async function sendWindowWait(_db: Db, _job: Job, _member: MemberRow | null, _text = WINDOW_WAIT_TEXT): Promise<{ ok: boolean; how: 'voice' | 'text'; error?: string }> {
  const blocked = reviewHoldSend();
  return { ok: false, how: 'text', error: blocked.reason };
}

/** (e) Le drapeau SUPPORT_REVIEW_HOLDING est toujours consulté. L'envoi qui suivait (vocal 19 ou texte) est vide. */
async function maybeReviewHold(db: Db, job: Job, member: MemberRow | null, manual: boolean): Promise<void> {
  if (!reviewHoldingEnabled() || manual) return;
  const cfg: WindowConfig = { enabled: true, start: '05:00', end: '09:00' };
  const now = Date.now();
  if (!isInSupportAutoWindow(now, cfg)) return;
  if (await windowWaitAlreadySent(db, job.tg_id, cfg, now).catch(() => true)) return;
  await sendWindowWait(db, job, member, REVIEW_HOLD_TEXT).catch(() => null);
}

type WindowJobCtx = {
  job: Job; conn: Conn; last: BizRow; base: Record<string, unknown>; member: MemberRow | null;
  joined: string; draft: { text: string; auto: boolean }; faqClass: ReturnType<typeof classifyFaq>;
  faq: FaqDecision; faqAsset: { id: number; file_id: string; uses: number | null } | null;
  faqExtra: Record<string, unknown>; extra: Record<string, unknown>; why: string | null;
  manual: boolean; images: unknown[]; media: string[];
  recentAuto: unknown[]; recentFaq: unknown[];
};

/** null = hors fenêtre (le chemin habituel continue). Sinon le résultat à renvoyer, la fenêtre a tout traité. */
async function handleAutoWindow(db: Db, c: WindowJobCtx): Promise<JobResult | null> {
  const { reviewCard, sendAsOwner, tg } = await import('./businessInbox');
  const cfg = parseSupportAutoWindow(process.env.SUPPORT_AUTO_WINDOW);
  const now = Date.now();
  if (!cfg.enabled || !isInSupportAutoWindow(now, cfg)) return null;
  const topics = parseWindowTopics(process.env.SUPPORT_AUTO_WINDOW_TOPICS);
  const sheets = await loadSheetFlags(db).catch(() => parseSheetFlags({}));
  // Les thèmes sans vocal (compte déjà ouvert, activation) n'entrent dans la fenêtre que si (b) est allumé.
  // Drapeau coupé : la fenêtre les voit comme « aucun thème », comme avant ces règles.
  const clearOn = clearIntentsEnabled();
  const faqForWindow = c.faqClass.topic && !isFaqTopic(c.faqClass.topic) && !clearOn
    ? { ...c.faqClass, topic: null, confidence: 0, reason: 'thème sans vocal, SUPPORT_AUTO_CLEAR_INTENTS coupé' }
    : c.faqClass;
  const topic = faqForWindow.topic;
  const strictVoice = faqVoiceSingleTopicEnabled();
  const voiceAllowed = !!topic && canSendFaqVoiceToProspect(topic) && !faqAutoVoiceBlocked(faqForWindow, strictVoice);
  const voiceExists = !!(voiceAllowed && isFaqTopic(topic) && isWindowTopic(topic) && (c.faqAsset || await pickFaqVoice(db, topic).catch(() => null)));
  const waitAlreadySent = await windowWaitAlreadySent(db, c.job.tg_id, cfg, now).catch(() => false);
  const decision = decideSupportWindow({
    cfg, now, text: c.joined, faq: faqForWindow, modelSure: c.draft.auto, topics, sheets,
    voiceExists, waitAlreadySent, hasMedia: c.images.length > 0 || c.media.length > 0, manualHold: c.manual,
    clearIntents: clearOn, strictSingleTopic: strictVoice,
  });
  const mark = { window: '5h9h', window_action: decision.action, window_topic: decision.topic, window_reason: decision.reason };
  const faqExtra = { ...c.faqExtra, ...mark };
  if (decision.action === 'auto_voice' || decision.action === 'auto_text') {
    if ((c.recentAuto.length + c.recentFaq.length) >= MAX_AUTO_PER_HOUR) {
      // plafond horaire : on ne force pas un 7e envoi, la carte reste à Mathieu
      Object.assign(decision, { action: waitAlreadySent || c.manual ? 'review_silent' : 'review_wait', reason: 'beaucoup de réponses automatiques dans l’heure' });
    }
  }
  if (decision.action === 'auto_voice' && voiceAllowed && topic && c.faqAsset && isFaqTopic(topic) && canSendFaqVoiceToProspect(topic) && !faqAutoVoiceBlocked(faqForWindow, strictVoice)) {
    const { data: newerF } = await db.from('member_actions').select('id').eq('tg_id', c.job.tg_id).eq('kind', BIZ_KIND).eq('detail->>from', 'client').gt('created_at', c.last.created_at).limit(1);
    if (newerF?.length) return { status: 'done', result: { outcome: 'skip', reason: 'nouveau message pendant la rédaction : la réponse suivante reprend tout', ...c.extra, ...faqExtra } };
    const sent = await sendFaqVoice(db, { id: c.last.id, tg_id: c.job.tg_id, member_no: c.member?.member_no ?? null, detail: { ...c.base, conn: c.job.conn, ...mark, window_action: 'auto_voice' } }, topic, c.faqAsset, 'algoria-ai', null);
    if (sent === null) {
      await markRead(c.conn, c.job.conn, c.job.tg_id, c.last);
      return { status: 'done', result: { outcome: 'auto', via: FAQ_KIND, topic, window_auto: true, ...c.extra, ...faqExtra } };
    }
    await reviewCard(db, c.conn, c.last.id, { ...c.base, ...mark }, c.member, c.draft.text, `fenêtre 5h–9h Dubaï : vocal refusé par Telegram (${sent})`);
    return { status: 'done', result: { outcome: 'review', reason: sent, ...c.extra, ...faqExtra } };
  }
  if (decision.action === 'auto_text' && decision.body && topic) {
    const holdResults = topic === 'faq_results_myfxbook';
    const issue = windowTextIssue(decision.body, c.joined, holdResults, sheetKnownPct(decision.body));
    if (issue) {
      await reviewCard(db, c.conn, c.last.id, { ...c.base, ...mark }, c.member, c.draft.text, `fenêtre 5h–9h Dubaï : fiche refusée par un garde-fou (${issue})`);
      if (!waitAlreadySent && !c.manual) {
        const w = await sendWindowWait(db, c.job, c.member, reviewHoldingEnabled() ? REVIEW_HOLD_TEXT : WINDOW_WAIT_TEXT);
        if (w.ok) await db.from('member_actions').update({ detail: { ...c.base, ...mark, window_wait_at: new Date().toISOString(), window_wait_how: w.how, draft_intent: 'review', review_reason: issue } }).eq('id', c.last.id);
      }
      return { status: 'done', result: { outcome: 'review', reason: issue, ...c.extra, ...faqExtra } };
    }
    const { data: newer } = await db.from('member_actions').select('id').eq('tg_id', c.job.tg_id).eq('kind', BIZ_KIND).eq('detail->>from', 'client').gt('created_at', c.last.created_at).limit(1);
    if (newer?.length) return { status: 'done', result: { outcome: 'skip', reason: 'nouveau message pendant la rédaction : la réponse suivante reprend tout', ...c.extra, ...faqExtra } };
    const detail = { ...c.base, ...mark, window_action: 'auto_text', draft: decision.body, draft_intent: WINDOW_AUTO_VIA };
    await db.from('member_actions').update({ detail }).eq('id', c.last.id);
    const err = await sendAsOwner(db, { id: c.last.id, tg_id: c.job.tg_id, member_no: c.member?.member_no ?? null, detail }, decision.body, WINDOW_AUTO_VIA, 'algoria-ai');
    if (err) {
      await reviewCard(db, c.conn, c.last.id, c.base, c.member, decision.body, `fenêtre 5h–9h Dubaï : envoi refusé par Telegram (${err})`);
      return { status: 'done', result: { outcome: 'review', reason: err, ...c.extra, ...faqExtra } };
    }
    await markRead(c.conn, c.job.conn, c.job.tg_id, c.last);
    return { status: 'done', result: { outcome: 'auto', via: WINDOW_AUTO_VIA, topic, chars: decision.body.length, ...c.extra, ...faqExtra } };
  }
  // Relecture : la carte reste chez Mathieu. Accusé d'attente une fois par prospect et par fenêtre, rien sur le fond.
  const why = `fenêtre 5h–9h Dubaï : ${decision.reason}`;
  await reviewCard(db, c.conn, c.last.id, { ...c.base, ...mark }, c.member, c.draft.text, why);
  if (decision.action === 'review_wait') {
    const w = await sendWindowWait(db, c.job, c.member, reviewHoldingEnabled() ? REVIEW_HOLD_TEXT : WINDOW_WAIT_TEXT);
    const { data: row } = await db.from('member_actions').select('detail').eq('id', c.last.id).limit(1);
    const d = ((row?.[0] as { detail?: Record<string, unknown> } | undefined)?.detail) ?? { ...c.base, ...mark, draft_intent: 'review', review_reason: why };
    if (w.ok) await db.from('member_actions').update({ detail: { ...d, ...mark, window_wait_at: new Date().toISOString(), window_wait_how: w.how, window_action: 'wait' } }).eq('id', c.last.id);
    else await db.from('member_actions').update({ detail: { ...d, ...mark, window_wait_error: w.error } }).eq('id', c.last.id);
    return { status: 'done', result: { outcome: 'review', reason: decision.reason, wait: w.ok, wait_how: w.how, ...c.extra, ...faqExtra } };
  }
  return { status: 'done', result: { outcome: 'review', reason: decision.reason, ...c.extra, ...faqExtra } };
}

/** 🎙 Envoie le vocal FAQ puis sa ligne fixe, DEPUIS le compte de Mathieu, et l'enregistre : une ligne via='faq_voice'
 *  (topic, asset_id) pour la mesure et l'anti-spam, une ligne via='faq_voice_line' pour le texte. null = parti. */
async function sendFaqVoice(
  db: Db,
  row: { id: string; tg_id: number; member_no: number | null; detail: Record<string, unknown> },
  topic: FaqTopic,
  asset: { id: number; file_id: string; uses: number | null },
  by: string,
  draftText: string | null,
): Promise<string | null> {
  if (!canSendFaqVoiceToProspect(topic)) return 'vocal d’attente non envoyé';
  const { tg } = await import('./businessInbox');
  const d = row.detail ?? {};
  const biz = { business_connection_id: String(d.conn ?? ''), chat_id: row.tg_id };
  await tg('sendChatAction', { ...biz, action: 'record_voice' });
  await sleep(3000);
  const v = await tg('sendVoice', { ...biz, voice: asset.file_id });
  if (!v.ok) return v.description ?? 'vocal refusé';
  const now = iso(Date.now());
  await db.from('member_actions').insert({ tg_id: row.tg_id, member_no: row.member_no, kind: BIZ_KIND, status: 'done', done_by: by, detail: { from: 'owner', via: FAQ_KIND, text: `[faq voice note: ${topic}]`, topic, asset_id: asset.id, voice: asset.id, conn: biz.business_connection_id } });
  await db.from('support_assets').update({ last_used_at: now, uses: Number(asset.uses ?? 0) + 1 }).eq('id', asset.id);
  await sleep(2000);
  await tg('sendChatAction', { ...biz, action: 'typing' });
  await sleep(1500);
  // « pas encore de trades » : la ligne figée disait « clean gold setup » sans lire `trades`.
  const line = topic === 'faq_not_copying_yet'
    ? await notCopyingLine({ db, text: String(row.detail?.text ?? ''), tgId: row.tg_id })
    : FAQ_LINES[topic];
  const r = await tg('sendMessage', { ...biz, text: line, disable_web_page_preview: true });
  if (r.ok) await db.from('member_actions').insert({ tg_id: row.tg_id, member_no: row.member_no, kind: BIZ_KIND, status: 'done', done_by: by, detail: { from: 'owner', via: 'faq_voice_line', text: line, topic, asset_id: asset.id, conn: biz.business_connection_id } });
  await db.from('member_actions').update({ detail: {
    ...d, answered_at: now, owner_reply: r.ok ? line : `[faq voice note: ${topic}]`, draft_intent: FAQ_KIND,
    faq_topic: topic, faq_arm: 'voice', faq_asset: asset.id, ...(draftText ? { draft: draftText } : {}),
    ...(by !== 'algoria-ai' ? { draft_sent_at: now, draft_sent_by: by } : {}), ...(r.ok ? {} : { faq_line_error: r.description ?? 'refusé' }),
  } }).eq('id', row.id);
  return null;
}

/** Pas de réponse 2 h après l'accueil et pas de compte : le lien de l'app part quand même (une fois). */
async function doLink(db: Db, job: Job): Promise<JobResult> {
  const { connection, tg } = await import('./businessInbox');
  if (!(await flag(db, 'welcome')) || !(await flag(db, 'autopilot'))) return { status: 'canceled', result: { reason: 'coupé' } };
  const { data: mrow } = await db.from('members').select('member_no').eq('tg_id', job.tg_id).limit(1);
  if (mrow?.length) return { status: 'done', result: { outcome: 'skip', reason: 'a un compte' } };
  const { data } = await db.from('member_actions').select('created_at,detail').eq('tg_id', job.tg_id).eq('kind', BIZ_KIND).order('created_at', { ascending: true }).limit(60);
  const rows = (data ?? []) as Array<{ created_at: string; detail: Record<string, unknown> }>;
  const w = rows.findIndex((r) => r.detail?.via === 'welcome' && r.detail?.text !== '[video bubble]');
  const after = w < 0 ? rows : rows.slice(w + 1);
  if (after.some((r) => r.detail?.from === 'client' || (r.detail?.from === 'owner' && !NOT_AN_ANSWER.has(String(r.detail?.via ?? ''))))) return { status: 'done', result: { outcome: 'skip', reason: 'conversation en cours' } };
  if (after.some((r) => r.detail?.via === 'link')) return { status: 'done', result: { outcome: 'skip', reason: 'déjà envoyé' } };
  const conn = await connection(job.conn);
  if (!conn || !conn.enabled || !conn.canReply) return { status: 'failed', result: { error: 'connexion Business absente, coupée ou sans droit de réponse' } };
  const it = job.payload?.lang === 'it';
  const text = it
    ? `Intanto, ecco il tuo accesso all'app: ${APP_URL}/member\nAccedi con il tuo Telegram, un tocco, nessuna password 🙏🏼`
    : `In the meantime, here's your access to the app: ${APP_URL}/member\nYou log in with your Telegram, one tap, no password 🙏🏼`;
  await tg('sendChatAction', { business_connection_id: job.conn, chat_id: job.tg_id, action: 'typing' });
  await sleep(2000);
  const r = await tg('sendMessage', { business_connection_id: job.conn, chat_id: job.tg_id, text, disable_web_page_preview: true });
  if (!r.ok) return { status: 'failed', result: { error: r.description ?? 'refusé' } };
  await db.from('member_actions').insert({ tg_id: job.tg_id, member_no: null, kind: BIZ_KIND, status: 'done', done_by: 'algoria-ai', detail: { from: 'owner', via: 'link', text, conn: job.conn } });
  return { status: 'done', result: { outcome: 'link' } };
}

// ── LA RELANCE ─────────────────────────────────────────────────────────────────────────────────────────
// 20/10/2026, Mathieu : « peu importe notre dernier message, s'il attend une réponse et n'en a pas eu, on le relance 24 h
// après ». Telegram ne laisse le bot écrire depuis son compte que dans les 24 h qui suivent le dernier message du client :
// la relance part entre 23 h et 23 h 50 après ce message, une seule fois par silence. « Attend une réponse » : notre
// dernier message est l'accueil, l'intro, le lien de l'app, un vocal ou une bulle de Mathieu, ou contient « ? ». Pas de
// relance quand c'est lui qui attend (sa carte est chez Mathieu) ni quand le pilote est coupé. Le texte anglais est
// modifiable dans l'admin (TOOLS → 🔁 SUPPORT FOLLOW-UP, agent_docs 'support_followup', trois textes séparés par « --- ») ;
// l'italien reste ici.
const FOLLOW_AFTER_MS = 23 * 3_600_000;
const FOLLOW_UNTIL_MS = 23 * 3_600_000 + 50 * 60_000;
export const FOLLOWUP_EN = [
  "Hey {name}, did you get a chance to watch my video ? Where are you from ? 🙏🏼",
  "Hey {name}, did you get a chance to check the app ? Any question, I'm here 🙏🏼",
  "Hey {name}, did you see my last message ? 🙏🏼",
];
const FOLLOWUP_IT = [
  'Ciao {name}, hai avuto modo di guardare il mio video ? Di dove sei ? 🙏🏼',
  "Ciao {name}, hai avuto modo di dare un'occhiata all'app ? Per qualsiasi domanda sono qui 🙏🏼",
  'Ciao {name}, hai visto il mio ultimo messaggio ? 🙏🏼',
];
/** stage 0 = après l'accueil, 1 = après l'intro ou le lien de l'app, 2 = après autre chose. */
export function followupText(stage: 0 | 1 | 2, firstName: string | null, it: boolean, doc?: string | null): string {
  const parts = (doc ?? '').split(/^\s*---\s*$/m).map((p) => p.trim());
  const tpl = it ? FOLLOWUP_IT[stage] : (parts[stage] || FOLLOWUP_EN[stage]);
  return tpl.replace(/\{name\}/g, cleanName(firstName)).replace(/ +,/g, ',').replace(/ {2,}/g, ' ');
}
const WAITS_VIA = new Set(['welcome', 'intro', 'link', 'country_voice']);

export async function runFollowups(db: Db): Promise<number> {
  if (!(await flag(db, 'autopilot'))) return 0;
  const now = Date.now();
  const { data } = await db.from('member_actions').select('tg_id,created_at,detail').eq('kind', BIZ_KIND).gte('created_at', iso(now - 24 * 3_600_000)).order('created_at', { ascending: true }).limit(3000);
  const chats = new Map<number, Array<{ created_at: string; detail: Record<string, unknown> }>>();
  for (const r of (data ?? []) as Array<{ tg_id: number; created_at: string; detail: Record<string, unknown> }>) {
    const k = Number(r.tg_id);
    if (!chats.has(k)) chats.set(k, []);
    chats.get(k)!.push(r);
  }
  const { connection, tg } = await import('./businessInbox');
  const { getAgentDoc } = await import('./agentDocs');
  let sent = 0;
  for (const [tgId, rows] of chats) {
    const clients = rows.filter((r) => r.detail?.from === 'client');
    const lastClient = clients[clients.length - 1];
    if (!lastClient) continue;
    const tc = Date.parse(lastClient.created_at);
    if (now - tc < FOLLOW_AFTER_MS || now - tc > FOLLOW_UNTIL_MS) continue;
    const owners = rows.filter((r) => r.detail?.from === 'owner' && Date.parse(r.created_at) > tc);
    const lastOwner = owners[owners.length - 1];
    if (!lastOwner) continue; // c'est lui qui attend : sa carte est chez Mathieu
    const via = String(lastOwner.detail?.via ?? '');
    const text = String(lastOwner.detail?.text ?? '');
    if (!(WAITS_VIA.has(via) || text.startsWith('[') || text.includes('?'))) continue;
    // une seule relance par silence (réussie ou refusée par Telegram)
    const { data: done } = await db.from('support_jobs').select('id').eq('tg_id', tgId).eq('kind', 'followup').gte('created_at', iso(tc)).limit(1);
    if (done?.length) continue;
    const connId = String(lastClient.detail?.conn ?? lastOwner.detail?.conn ?? '');
    const conn = await connection(connId);
    if (!conn || !conn.enabled || !conn.canReply) continue;
    const { data: mrow } = await db.from('members').select('member_no,locale,banned_at').eq('tg_id', tgId).limit(1);
    const member = (mrow?.[0] ?? null) as { member_no?: number | null; locale?: string | null; banned_at?: string | null } | null;
    if (member?.banned_at) continue;
    const it = member?.locale === 'it' || clients.some((c) => ITALIAN.test(String(c.detail?.text ?? '')));
    const stage: 0 | 1 | 2 = via === 'welcome' ? 0 : WAITS_VIA.has(via) ? 1 : 2;
    const msg = followupText(stage, String(lastClient.detail?.name ?? '') || null, it, it ? null : await getAgentDoc('support_followup'));
    await tg('sendChatAction', { business_connection_id: connId, chat_id: tgId, action: 'typing' });
    await sleep(2000);
    const r = await tg('sendMessage', { business_connection_id: connId, chat_id: tgId, text: msg, disable_web_page_preview: true });
    await db.from('support_jobs').insert({ tg_id: tgId, conn: connId, kind: 'followup', due_at: iso(now), status: r.ok ? 'done' : 'failed', payload: { stage, after: via || 'mathieu' }, result: r.ok ? { outcome: 'followup' } : { error: r.description ?? 'refusé' } });
    if (!r.ok) continue;
    await db.from('member_actions').insert({ tg_id: tgId, member_no: member?.member_no ?? null, kind: BIZ_KIND, status: 'done', done_by: 'algoria-ai', detail: { from: 'owner', via: 'followup', text: msg, conn: connId } });
    sent++;
  }
  return sent;
}

// ── « LU » CHEZ MATHIEU ────────────────────────────────────────────────────────────────────────────────
// 19/10/2026, Mathieu : « le bot est actif mais j'ai encore plus de 20 messages non lus ». Telegram laissait en « non lu »
// les conversations auxquelles le bot avait répondu seul. On marque lu ce que le bot a traité SANS lui (réponse partie
// seule, rien à répondre, spam) : ses non-lus = ce qui a besoin de lui. Les cartes, elles, restent non lues.
// Il faut le droit « can_read_messages » du bot dans Telegram Business ; sans lui, rien ne se passe.
async function markRead(conn: { canRead?: boolean } | null, connId: string, tgId: number, row: { detail?: Record<string, unknown> } | undefined): Promise<void> {
  const msgId = Number(row?.detail?.msg_id ?? 0);
  if (!conn?.canRead || !msgId) return;
  const { tg } = await import('./businessInbox');
  await tg('readBusinessMessage', { business_connection_id: connId, chat_id: tgId, message_id: msgId }).catch(() => null);
}

// ── LES CAPTURES, LE PAYS, LE LEAD CHAUD ───────────────────────────────────────────────────────────────

type Img = { media_type: 'image/jpeg' | 'image/png' | 'image/webp'; data: string };

/** Télécharge une capture envoyée par le client (5 Mo max). null si Telegram refuse : la carte part alors sans lecture. */
async function downloadPhoto(fileId: string): Promise<Img | null> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return null;
  try {
    const { tg } = await import('./businessInbox');
    const f = await tg('getFile', { file_id: fileId });
    const path = String(f.result?.file_path ?? '');
    if (!f.ok || !path || Number(f.result?.file_size ?? 0) > 5_000_000) return null;
    const r = await fetch(`https://api.telegram.org/file/bot${token}/${path}`, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    if (!buf.length || buf.length > 5_000_000) return null;
    const media_type = /\.png$/i.test(path) ? 'image/png' : /\.webp$/i.test(path) ? 'image/webp' : 'image/jpeg';
    return { media_type, data: buf.toString('base64') };
  } catch {
    return null;
  }
}

export const flagOf = (cc: string) => /^[A-Z]{2}$/.test(cc) && cc !== 'XX' ? String.fromCodePoint(...[...cc].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65)) : '🌍';
export function countryName(cc: string, lang: 'en' | 'fr'): string {
  if (cc === 'XX') return lang === 'fr' ? 'Autres pays' : 'other countries';
  try { return new Intl.DisplayNames([lang], { type: 'region' }).of(cc) ?? cc; } catch { return cc; }
}
/** Le pays tel qu'on l'écrit sur la fiche membre (comme l'admin le saisit au passage en copie : « UK », « UAE »). */
export const countryLabel = (cc: string) => ({ GB: 'UK', AE: 'UAE', US: 'USA' } as Record<string, string>)[cc] ?? countryName(cc, 'en');

/** Le vocal de Mathieu pour ce pays (sinon celui des « autres pays »), le moins récemment envoyé. */
async function pickVoice(db: Db, cc: string): Promise<{ id: number; file_id: string } | null> {
  const { data } = await db.from('support_assets').select('id,file_id,countries,uses,last_used_at').eq('kind', 'country_voice').eq('active', true).limit(100);
  const all = (data ?? []) as Array<{ id: number; file_id: string; countries: string[] | null; uses: number | null; last_used_at: string | null }>;
  const has = (code: string) => all.filter((a) => (a.countries ?? []).includes(code));
  const pool = (has(cc).length ? has(cc) : has('XX')).sort((a, b) => (a.last_used_at ? Date.parse(a.last_used_at) : 0) - (b.last_used_at ? Date.parse(b.last_used_at) : 0));
  if (!pool.length) return null;
  const pick = pool[Math.floor(Math.random() * Math.min(2, pool.length))];
  await db.from('support_assets').update({ last_used_at: iso(Date.now()), uses: Number(pick.uses ?? 0) + 1 }).eq('id', pick.id);
  return pick;
}

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** 🔥 Lead chaud : Mathieu est prévenu une fois par conversation, pour lui faire un vocal lui-même. */
async function hotAlert(chatId: number, base: Record<string, unknown>, member: MemberRow | null, text: string, country: string | null): Promise<void> {
  const { tg } = await import('./businessInbox');
  const username = base.username ? String(base.username) : '';
  const who = username ? `@${username}` : String(base.name ?? 'Client');
  const tag = member?.member_no != null ? ` · #${member.member_no} ${member.status ?? ''}`.trimEnd() : ' · prospect';
  await tg('sendMessage', {
    chat_id: chatId, parse_mode: 'HTML', disable_web_page_preview: true,
    text: `🔥 <b>Lead chaud</b> · ${esc(who)}${country ? ` ${flagOf(country)}` : ''}${esc(tag)}\n« ${esc(text.slice(0, 400))} »\n\nUn vocal de toi dans sa conversation ? Le bot continue de lui répondre normalement.`,
    ...(username ? { reply_markup: { inline_keyboard: [[{ text: '💬 Ouvrir la conversation', url: `https://t.me/${username}` }]] } } : {}),
  });
}

/** 🎤 Il a envoyé WEBINAR : Mathieu est prévenu tout de suite, une fois par conversation, avec son rang sur 12 h
 *  (les 10 places partent dans l'ordre où il les prend en privé, après le Zoom). */
export async function webinarAlert(db: Db, chatId: number, base: Record<string, unknown>, member: { member_no?: number | null; status?: string | null } | null): Promise<void> {
  const { tg } = await import('./businessInbox');
  const { count } = await db.from('member_actions').select('id', { count: 'exact', head: true }).eq('kind', BIZ_KIND)
    .not('detail->>webinar_at', 'is', null).gte('created_at', iso(Date.now() - 12 * 3_600_000));
  const username = base.username ? String(base.username) : '';
  const who = username ? `@${username}` : String(base.name ?? 'Client');
  const tag = member?.member_no != null ? ` · #${member.member_no} ${member.status ?? ''}`.trimEnd() : ' · prospect';
  await tg('sendMessage', {
    chat_id: chatId, parse_mode: 'HTML', disable_web_page_preview: true,
    text: `🎤 <b>WEBINAR</b> · demande n° ${count ?? 1} sur 12 h\n💬 <b>${esc(who)}</b>${esc(tag)}\n« ${esc(String(base.text ?? '').slice(0, 300))} »\n\nIl veut une des 10 places : le bot ne lui envoie rien, à toi de le prendre en privé.`,
    ...(username ? { reply_markup: { inline_keyboard: [[{ text: '💬 Ouvrir la conversation', url: `https://t.me/${username}` }]] } } : {}),
  });
}

// ── LA BIBLIOTHÈQUE DE MATHIEU : BULLES D'ACCUEIL ET VOCAUX PAR PAYS ─────────────────────────────────────
// Il les envoie au bot en privé : une bulle vidéo = une bulle d'accueil ; un vocal = un vocal pays. Les boutons sous
// chacun disent à qui il va. « bulles » au bot : toute la bibliothèque ; « pays » : le tableau par pays.

// les pays des boutons (les plus fréquents chez nous) ; un autre : répondre au message avec son nom ou son drapeau
export const VOICE_COUNTRIES: Array<[string, string]> = [
  ['GB', 'UK'], ['ZA', 'Af. du Sud'], ['AU', 'Australie'], ['NZ', 'N.-Zélande'], ['NL', 'Pays-Bas'], ['BE', 'Belgique'],
  ['IT', 'Italie'], ['IE', 'Irlande'], ['AE', 'Émirats'], ['NG', 'Nigeria'], ['DE', 'Allemagne'], ['XX', 'Autres pays'],
];

type AssetRow = { id: number; kind?: string | null; situation?: string | null; lang?: string | null; countries?: string[] | null; active?: boolean | null };

/** Les boutons sous une bulle (public, langue) ou sous un vocal (ses pays, plusieurs possibles). ✓ = choix actuel. */
export function assetKeyboard(a: AssetRow) {
  if (a.kind === FAQ_KIND) return faqKeyboard(a);
  if (a.active === false) return { inline_keyboard: [[{ text: '↩️ Remettre dans la bibliothèque', callback_data: `sa:${a.id}:on` }]] };
  if (a.kind === 'country_voice') {
    const on = new Set(a.countries ?? []);
    const btns = VOICE_COUNTRIES.map(([cc, label]) => ({ text: `${on.has(cc) ? '✓ ' : ''}${flagOf(cc)} ${label}`, callback_data: `sa:${a.id}:c:${cc}` }));
    const rows: Array<Array<{ text: string; callback_data: string }>> = [];
    for (let k = 0; k < btns.length; k += 3) rows.push(btns.slice(k, k + 3));
    // 🎙 un vocal peut aussi être une réponse FAQ (10/11/2026) : ce bouton bascule vers les thèmes
    rows.push([{ text: '❓ C’est un vocal FAQ', callback_data: `sa:${a.id}:faq` }, { text: '🗑 Retirer', callback_data: `sa:${a.id}:x` }]);
    return { inline_keyboard: rows };
  }
  const sit = a.situation ?? 'all', lg = a.lang ?? 'en';
  return {
    inline_keyboard: [
      (Object.keys(SITUATIONS) as Situation[]).map((k) => ({ text: `${sit === k ? '✓ ' : ''}${SITUATIONS[k]}`, callback_data: `sa:${a.id}:s:${k}` })),
      [...(Object.keys(LANGS) as Lang[]).map((k) => ({ text: `${lg === k ? '✓ ' : ''}${LANGS[k]}`, callback_data: `sa:${a.id}:l:${k}` })), { text: '🗑 Retirer', callback_data: `sa:${a.id}:x` }],
    ],
  };
}

const countriesLine = (cs: string[] | null | undefined) => (cs ?? []).length ? (cs ?? []).map((c) => `${flagOf(c)} ${countryName(c, 'fr')}`).join(', ') : 'aucun pays choisi';

async function libraryLine(db: Db): Promise<string> {
  const { data } = await db.from('support_assets').select('kind,situation,lang,countries').eq('active', true).limit(300);
  const all = (data ?? []) as Array<{ kind: string; situation: string | null; lang: string | null; countries: string[] | null }>;
  const videos = all.filter((a) => a.kind === 'welcome_video');
  const voices = all.filter((a) => a.kind === 'country_voice');
  const faqs = all.filter((a) => a.kind === FAQ_KIND && isFaqTopic(a.situation));
  const faqCovered = new Set(faqs.map((a) => a.situation));
  const waitReady = all.some((a) => a.kind === FAQ_KIND && a.situation === FAQ_WAIT_TOPIC);
  const by = (Object.keys(SITUATIONS) as Situation[]).map((k) => {
    const n = videos.filter((a) => (a.situation ?? 'all') === k);
    return n.length ? `${SITUATIONS[k]} : ${n.length}${n.some((a) => a.lang === 'it') ? ` (dont ${n.filter((a) => a.lang === 'it').length} 🇮🇹)` : ''}` : null;
  }).filter(Boolean);
  const covered = [...new Set(voices.flatMap((v) => v.countries ?? []))];
  return [
    videos.length ? `🎥 ${videos.length} bulle${videos.length > 1 ? 's' : ''} d’accueil · ${by.join(' · ')}` : '🎥 Aucune bulle d’accueil.',
    voices.length ? `🎙 ${voices.length} ${voices.length > 1 ? 'vocaux' : 'vocal'} pays · ${covered.length ? covered.map(flagOf).join(' ') : 'aucun pays choisi'}` : '🎙 Aucun vocal pays.',
    `❓ Vocaux FAQ : ${faqCovered.size}/${FAQ_TOPICS.length} thèmes${faqCovered.size < FAQ_TOPICS.length ? ` · manquent : ${FAQ_TOPICS.filter((t) => !faqCovered.has(t)).map((t) => FAQ_LABELS[t]).join(', ')}` : ''}`,
    `⏳ Vocal d’attente (situation ${FAQ_WAIT_TOPIC}) : ${waitReady ? 'en base, jamais envoyé' : 'non utilisé'} — le support reste continu`,
  ].join('\n');
}

/** Une bulle vidéo (→ accueil) ou un vocal (→ vocal pays) envoyé au bot en privé par un admin. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function handleSupportVideo(db: Db, msg: any): Promise<boolean> {
  if (msg?.chat?.type !== 'private' || !(msg?.video_note || msg?.voice) || msg.reply_to_message || msg.business_connection_id) return false;
  if (!(await adminTgIds()).includes(Number(msg.from?.id))) return false;
  const { tg } = await import('./businessInbox');
  const voice = !!msg.voice;
  const v = (msg.video_note ?? msg.voice) as { file_id: string; file_unique_id: string };
  const kind = voice ? 'country_voice' : 'welcome_video';
  const { error } = await db.from('support_assets').insert({ kind, file_id: v.file_id, file_unique_id: v.file_unique_id, chat_id: Number(msg.chat.id), message_id: Number(msg.message_id) });
  const dup = error && /duplicate|unique/i.test(error.message);
  // renvoyé après un « retire » : il revient dans la rotation
  if (dup) {
    // un vocal FAQ renvoyé reprend son thème : l'autre vocal actif du même thème est désactivé d'abord (un seul par thème)
    const { data: prev } = await db.from('support_assets').select('id,kind,situation').eq('file_unique_id', v.file_unique_id).limit(1);
    const p = prev?.[0] as { id: number; kind: string; situation: string | null } | undefined;
    if (p?.kind === FAQ_KIND && isFaqTopic(p.situation)) await db.from('support_assets').update({ active: false }).eq('kind', FAQ_KIND).eq('situation', p.situation).eq('active', true).neq('id', p.id);
    await db.from('support_assets').update({ active: true }).eq('file_unique_id', v.file_unique_id);
  }
  if (error && !dup) {
    await tg('sendMessage', { chat_id: msg.chat.id, reply_to_message_id: msg.message_id, text: `⨯ Pas enregistré (${error.message.slice(0, 80)}), renvoie-le.` });
    return true;
  }
  const { data: row } = await db.from('support_assets').select('id,kind,situation,lang,countries,active').eq('file_unique_id', v.file_unique_id).limit(1);
  const a = row?.[0] as AssetRow | undefined;
  const head = voice && a?.kind === FAQ_KIND
    ? `🎙 Déjà dans ta bibliothèque, en vocal FAQ${isFaqSituation(a.situation) ? ` « ${faqSituationLabel(a.situation)} »` : ''} (remis dans la rotation si tu l’avais retiré). Change le thème en dessous si besoin.`
    : voice
    ? `🎙 ${dup ? 'Déjà dans ta bibliothèque (remis dans la rotation si tu l’avais retiré).' : 'Vocal enregistré.'}\nVocal PAYS : touche le(s) pays en dessous (plusieurs possibles ; un autre pays : réponds à ce message avec son nom ou son drapeau). Il part quand la personne dit qu’elle vient de ce pays.\nVocal FAQ : touche « ❓ C’est un vocal FAQ », puis le thème. Il part quand un prospect pose cette question (et remplace l’ancien vocal du thème).\nTant que tu n’as rien touché, il ne part chez personne.`
    : `🎥 ${dup ? 'Déjà dans tes bulles (remise dans la rotation si tu l’avais retirée).' : 'Bulle d’accueil enregistrée.'}\nPour qui ? Touche en dessous (sinon : tout le monde, en anglais).`;
  await tg('sendMessage', {
    chat_id: msg.chat.id, reply_to_message_id: msg.message_id,
    text: `${head}\n\n${await libraryLine(db)}\nÉcris « bulles » pour revoir toute ta bibliothèque, « pays » pour le tableau par pays.`,
    ...(a ? { reply_markup: assetKeyboard(a) } : {}),
  });
  return true;
}

/** Réponse (nom ou drapeau d'un pays) au message de confirmation d'un vocal : ce pays est ajouté au vocal. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function handleSupportAssetReply(db: Db, msg: any): Promise<boolean> {
  const text = typeof msg?.text === 'string' ? msg.text.trim() : '';
  const kb = msg?.reply_to_message?.reply_markup?.inline_keyboard as Array<Array<{ callback_data?: string }>> | undefined;
  const m = /^sa:(\d+):c:/.exec(String(kb?.flat().find((b) => /^sa:\d+:c:/.test(String(b.callback_data ?? '')))?.callback_data ?? ''));
  if (msg?.chat?.type !== 'private' || !text || !m) return false;
  if (!(await adminTgIds()).includes(Number(msg.from?.id))) return false;
  const { tg } = await import('./businessInbox');
  const cc = detectCountry(text);
  if (!cc) {
    await tg('sendMessage', { chat_id: msg.chat.id, reply_to_message_id: msg.message_id, text: 'Je ne reconnais pas ce pays : envoie son drapeau (ex. 🇨🇦), c’est le plus sûr.' });
    return true;
  }
  const id = Number(m[1]);
  const { data } = await db.from('support_assets').select('id,kind,countries,active').eq('id', id).limit(1);
  const a = data?.[0] as AssetRow | undefined;
  if (!a) return false;
  const countries = [...new Set([...(a.countries ?? []), cc])];
  await db.from('support_assets').update({ countries }).eq('id', id);
  await tg('editMessageReplyMarkup', { chat_id: msg.chat.id, message_id: msg.reply_to_message.message_id, reply_markup: assetKeyboard({ ...a, countries }) });
  await tg('sendMessage', { chat_id: msg.chat.id, reply_to_message_id: msg.message_id, text: `✓ ${flagOf(cc)} ${countryName(cc, 'fr')} ajouté. Ce vocal part pour : ${countriesLine(countries)}.` });
  return true;
}

/** « bulles » écrit au bot par un admin : la bibliothèque, chaque bulle et chaque vocal avec ses boutons.
 *  « pays » : le tableau par pays (contacts → app → broker → copie). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function handleSupportLibrary(db: Db, msg: any): Promise<boolean> {
  const text = typeof msg?.text === 'string' ? msg.text.trim() : '';
  const lib = /^\/?(bulles?|biblioth[eè]que|vocaux)$/i.test(text);
  const stats = /^\/?(pays|stats? pays)$/i.test(text);
  const faqCmd = /^\/?(faq|vocaux faq|faq stats?)$/i.test(text);
  if (msg?.chat?.type !== 'private' || msg.reply_to_message || !(lib || stats || faqCmd)) return false;
  if (!(await adminTgIds()).includes(Number(msg.from?.id))) return false;
  const { tg } = await import('./businessInbox');
  if (stats) {
    await tg('sendMessage', { chat_id: msg.chat.id, parse_mode: 'HTML', text: await countryStatsText(db) });
    return true;
  }
  if (faqCmd) {
    await tg('sendMessage', { chat_id: msg.chat.id, parse_mode: 'HTML', disable_web_page_preview: true, text: await faqStatsText(db) });
    return true;
  }
  const { data } = await db.from('support_assets').select('id,kind,file_id,situation,lang,countries,active,uses').eq('active', true).order('id', { ascending: true }).limit(40);
  const all = (data ?? []) as Array<AssetRow & { file_id: string; uses: number | null }>;
  await tg('sendMessage', {
    chat_id: msg.chat.id,
    text: `${await libraryLine(db)}\n\n🎥 À l’accueil : une bulle de sa situation et de sa langue, sinon une « tout le monde », en rotation.\n🎙 Quand il dit son pays : le vocal de ce pays, sinon celui des « autres pays ».\n❓ Quand un prospect pose une question FAQ (thème sûr) : le vocal de ce thème + une ligne fixe. « faq » : la couverture et la mesure.\nSous chacun : à qui il va, 🗑 pour le retirer. Pour en ajouter : envoie-le-moi.`,
  });
  for (const a of all) {
    if (a.kind === FAQ_KIND) await tg('sendVoice', { chat_id: msg.chat.id, voice: a.file_id, caption: `❓ ${faqSituationLabel(a.situation)} · envoyé ${a.uses ?? 0} fois`, reply_markup: assetKeyboard(a) });
    else if (a.kind === 'country_voice') await tg('sendVoice', { chat_id: msg.chat.id, voice: a.file_id, caption: `🎙 ${countriesLine(a.countries)} · envoyé ${a.uses ?? 0} fois`, reply_markup: assetKeyboard(a) });
    else await tg('sendVideoNote', { chat_id: msg.chat.id, video_note: a.file_id, reply_markup: assetKeyboard(a) });
  }
  return true;
}

/** Le tableau par pays, depuis le 29/09 (support_country_stats, migration 0030). */
async function countryStatsText(db: Db): Promise<string> {
  const { data, error } = await db.rpc('support_country_stats');
  if (error) return `⨯ Tableau indisponible (${esc(String(error.message).slice(0, 80))}).`;
  const rows = (data ?? []) as Array<{ country: string; contacts: number; app: number; broker: number; live: number }>;
  if (!rows.length) return 'Pas encore de contacts.';
  const pct = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)}%` : '–');
  const known = rows.filter((r) => r.country !== '??');
  const unknown = rows.find((r) => r.country === '??');
  const tot = rows.reduce((t, r) => ({ c: t.c + Number(r.contacts), a: t.a + Number(r.app), b: t.b + Number(r.broker), l: t.l + Number(r.live) }), { c: 0, a: 0, b: 0, l: 0 });
  const line = (label: string, c: number, a: number, b: number, l: number) => `${label.padEnd(5)}${String(c).padStart(5)}${String(a).padStart(5)}${String(b).padStart(5)}${String(l).padStart(4)}  ${pct(l, c).padStart(4)}`;
  const body = known.slice(0, 14).map((r) => line(`${flagOf(r.country)}${r.country}`, Number(r.contacts), Number(r.app), Number(r.broker), Number(r.live)));
  return [
    '🌍 <b>Tunnel par pays</b> · contacts sur ton compte support depuis le 29/09',
    '<pre>',
    `${'Pays'.padEnd(5)}${'Cont'.padStart(5)}${' App'.padStart(5)}${'Brok'.padStart(5)}${'Cop'.padStart(4)}  ${'Conv'.padStart(4)}`,
    ...body,
    ...(unknown ? [line('❔ ?', Number(unknown.contacts), Number(unknown.app), Number(unknown.broker), Number(unknown.live))] : []),
    line('Total', tot.c, tot.a, tot.b, tot.l),
    '</pre>',
    '<i>Pays : celui qu’il a dit, sinon sa fiche, sinon son pays de connexion à l’app (un VPN peut tromper). Conv = en copie / contacts.</i>',
  ].join('\n');
}

/** « faq » au bot : les thèmes couverts, et la mesure vocal vs texte seul (support_faq_voice_stats, migration 0042). */
async function faqStatsText(db: Db): Promise<string> {
  const { data: assets } = await db.from('support_assets').select('situation,uses').eq('kind', FAQ_KIND).eq('active', true).limit(100);
  const by = new Map(((assets ?? []) as Array<{ situation: string | null; uses: number | null }>).map((a) => [a.situation, Number(a.uses ?? 0)]));
  const cover = FAQ_TOPICS.map((t) => `${by.has(t) ? '✅' : '▫️'} ${esc(FAQ_LABELS[t])}${by.has(t) ? ` · ${by.get(t)}×` : ''}`).join('\n');
  const { data, error } = await db.rpc('support_faq_voice_stats');
  const rows = (data ?? []) as Array<{ topic: string; arm: string; people: number; mature: number; connect_7d: number; deposit_7d: number }>;
  const pct = (a: number, b: number) => (b ? `${Math.round((1000 * a) / b) / 10}%` : '–');
  const table = error ? `⨯ Mesure indisponible (${esc(String(error.message).slice(0, 80))}) : la migration 0042 est-elle appliquée ?`
    : !rows.length ? 'Pas encore de mesure.'
    : ['<pre>', `${'Thème'.padEnd(16)}${'Bras'.padEnd(6)}${'n'.padStart(4)}${'7j+'.padStart(5)}${'Con7'.padStart(7)}${'Dep7'.padStart(7)}`,
      ...rows.map((r) => `${r.topic.replace(/^faq_/, '').slice(0, 15).padEnd(16)}${r.arm.padEnd(6)}${String(r.people).padStart(4)}${String(r.mature).padStart(5)}${pct(Number(r.connect_7d), Number(r.mature)).padStart(7)}${pct(Number(r.deposit_7d), Number(r.mature)).padStart(7)}`), '</pre>'].join('\n');
  return `❓ <b>Vocaux FAQ</b>\n${cover}\n\n📈 <b>Connexion et dépôt à 7 jours</b>, vocal vs texte seul, même thème :\n${table}\n<i>Taux sur les expositions de plus de 7 jours (7j+), prospects pas encore connectés. Petits nombres = à lire avec prudence ; les gens qui reçoivent un vocal ne sont pas tirés au hasard.</i>\n\nPour ajouter ou remplacer un vocal : envoie-le-moi, touche « ❓ C’est un vocal FAQ », puis le thème.`;
}

/** Les boutons sous une bulle ou un vocal (sa:<id>:s:<situation> · sa:<id>:l:<langue> · sa:<id>:c:<pays> · sa:<id>:x · sa:<id>:on). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function handleSupportAssetCallback(db: Db, cq: any): Promise<boolean> {
  const c = parseAssetCallback(cq?.data);
  if (!c) return false;
  const { tg } = await import('./businessInbox');
  const answer = (text: string) => tg('answerCallbackQuery', { callback_query_id: cq.id, text: text.slice(0, 190) });
  if (!(await adminTgIds()).includes(Number(cq.from?.id))) { await answer('Réservé aux admins.'); return true; }
  const id = c.id;
  if (c.op === 'send') return sendFaqFromCard(db, cq, id, c.rowId, answer);
  const { data: cur } = await db.from('support_assets').select('id,kind,situation,lang,countries,active').eq('id', id).limit(1);
  const before = cur?.[0] as AssetRow | undefined;
  if (!before) { await answer('Introuvable.'); return true; }
  let toggledOn = false;
  let toast = '';
  let a: AssetRow;
  if (c.op === 'topic') {
    // 🎙 REMPLACEMENT : l'ancien vocal actif de ce thème est désactivé (pas supprimé), puis celui-ci prend le thème
    const r = await tagFaqVoice(db, id, c.value);
    if (r.error) { await answer(`⨯ Pas enregistré (${r.error.slice(0, 80)})`); return true; }
    a = { ...before, kind: FAQ_KIND, situation: c.value, lang: 'en', active: true };
    toast = `✓ ${faqSituationLabel(c.value)}${r.replaced ? ' · l’ancien vocal de ce thème est désactivé' : ''}`;
    const copyingNote = c.value === 'faq_not_copying_yet'
      ? `\n\nCette ligne ne part que s’il n’y a aucun trade du maître sur la fenêtre. S’il a tradé, on le dit à la première personne et on demande la capture Market Watch, Standard ou Raw/ECN, le mot de passe principal (jamais le mot de passe lui-même) et le KYC. Si la lecture échoue, on ne dit pas « no setup » : on dit qu’on vérifie et on demande les mêmes éléments.`
      : '';
    const waitNote = c.value === FAQ_WAIT_TOPIC
      ? `⏳ Vocal gardé en base.${r.replaced ? ` L’ancien est désactivé (toujours dans la base).` : ''}\nIl ne part chez personne : pas de message d’absence. Le support reste disponible.`
      : `❓ Vocal FAQ « ${faqSituationLabel(c.value)} » actif.${r.replaced ? ` L’ancien vocal de ce thème est désactivé (toujours dans la base : « bulles » puis ↩️ pour le remettre).` : ''}\nIl part quand un prospect pose cette question (thème sûr), suivi de :\n« ${isFaqTopic(c.value) ? FAQ_LINES[c.value] : ''} »${copyingNote}`;
    await tg('sendMessage', { chat_id: cq.message?.chat?.id, reply_to_message_id: cq.message?.message_id, text: waitNote, disable_web_page_preview: true });
  } else if (c.op === 'faq') {
    // vocal pays → vocal FAQ, thème à choisir (tant qu'il n'est pas choisi, il ne part chez personne)
    await db.from('support_assets').update({ kind: FAQ_KIND, situation: 'all', countries: [] }).eq('id', id);
    a = { ...before, kind: FAQ_KIND, situation: 'all', countries: [] };
    toast = '❓ Vocal FAQ : choisis le thème en dessous';
  } else if (c.op === 'country_voice') {
    await db.from('support_assets').update({ kind: 'country_voice', situation: 'all' }).eq('id', id);
    a = { ...before, kind: 'country_voice', situation: 'all' };
    toast = '🌍 Vocal pays : choisis le(s) pays en dessous';
  } else {
    // remis dans la bibliothèque, un vocal FAQ reprend son thème : l'autre vocal actif du thème est désactivé
    if (c.op === 'active' && c.value && before.kind === FAQ_KIND && isFaqSituation(before.situation)) {
      await db.from('support_assets').update({ active: false }).eq('kind', FAQ_KIND).eq('situation', before.situation).eq('active', true).neq('id', id);
    }
    const patch = c.op === 'situation' ? { situation: c.value } : c.op === 'lang' ? { lang: c.value } : c.op === 'country'
      ? (() => { const set = new Set(before.countries ?? []); toggledOn = !set.has(c.value); if (toggledOn) set.add(c.value); else set.delete(c.value); return { countries: [...set] }; })()
      : { active: c.value };
    const { data } = await db.from('support_assets').update(patch).eq('id', id).select('id,kind,situation,lang,countries,active');
    a = (data?.[0] ?? { ...before, ...patch }) as AssetRow;
    toast = c.op === 'situation' ? `✓ ${SITUATIONS[c.value]}` : c.op === 'lang' ? `✓ ${LANGS[c.value]}`
      : c.op === 'country' ? `${toggledOn ? '✓' : '✗'} ${flagOf(c.value)} ${countryName(c.value, 'fr')}`
      : a.active ? '↩️ Remis dans la bibliothèque' : '🗑 Retiré';
  }
  await tg('editMessageReplyMarkup', { chat_id: cq.message?.chat?.id, message_id: cq.message?.message_id, reply_markup: assetKeyboard(a) });
  await answer(toast);
  return true;
}

/** 🎙 « Envoyer le vocal » sous une carte « À toi » : Mathieu valide d'un tap, le vocal FAQ et sa ligne partent dans la
 *  conversation depuis son compte. La carte est alors répondue (✅ Envoyer dira « Déjà répondu »). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function sendFaqFromCard(db: Db, cq: any, assetId: number, rowId: string, answer: (t: string) => Promise<unknown>): Promise<boolean> {
  const { tg } = await import('./businessInbox');
  const { data: rows } = await db.from('member_actions').select('id,tg_id,member_no,detail').eq('kind', BIZ_KIND).eq('id', rowId).limit(1);
  const row = rows?.[0] as { id: string; tg_id: number; member_no: number | null; detail: Record<string, unknown> } | undefined;
  if (!row) { await answer('Message introuvable.'); return true; }
  if (row.detail?.answered_at || row.detail?.draft_sent_at) { await answer('Déjà répondu.'); return true; }
  const { data: as } = await db.from('support_assets').select('id,file_id,uses,kind,situation,active').eq('id', assetId).limit(1);
  const asset = as?.[0] as { id: number; file_id: string; uses: number | null; kind: string; situation: string | null; active: boolean } | undefined;
  if (!asset || asset.kind !== FAQ_KIND || !asset.active || !isFaqTopic(asset.situation) || isFaqWaitTopic(asset.situation) || !canSendFaqVoiceToProspect(asset.situation)) { await answer('Ce vocal n’est plus actif.'); return true; }
  const topic = asset.situation;
  if (faqRecentlySent(await faqSentTo(db, row.tg_id), topic)) { await answer('Déjà envoyé à cette personne récemment.'); return true; }
  const by = cq.from?.username ? `@${cq.from.username}` : String(cq.from?.id ?? 'admin');
  const err = await sendFaqVoice(db, row, topic, asset, by, row.detail?.draft ? String(row.detail.draft) : null);
  if (err) { await answer(`⨯ Telegram refuse : ${err}`); return true; }
  await tg('editMessageText', { chat_id: cq.message?.chat?.id, message_id: cq.message?.message_id, text: `✓ Vocal FAQ « ${FAQ_LABELS[topic]} » et sa ligne envoyés.` });
  await answer('🎙 Envoyé');
  return true;
}

/** « retire » en réponse à une bulle d'accueil : elle n'est plus envoyée. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function handleSupportVideoRemove(db: Db, msg: any): Promise<boolean> {
  const text = typeof msg?.text === 'string' ? msg.text.trim() : '';
  if (msg?.chat?.type !== 'private' || !(msg?.reply_to_message?.video_note || msg?.reply_to_message?.voice) || !/^(retire|supprime|enl[eè]ve|remove|delete)\b/i.test(text)) return false;
  if (!(await adminTgIds()).includes(Number(msg.from?.id))) return false;
  const { tg } = await import('./businessInbox');
  const { data } = await db.from('support_assets').update({ active: false }).eq('chat_id', Number(msg.chat.id)).eq('message_id', Number(msg.reply_to_message.message_id)).select('id');
  await tg('sendMessage', { chat_id: msg.chat.id, reply_to_message_id: msg.message_id, text: (data ?? []).length ? '🗑 Retiré de la bibliothèque.' : 'Pas dans ta bibliothèque (sous ceux de « bulles », utilise 🗑).' });
  return true;
}
