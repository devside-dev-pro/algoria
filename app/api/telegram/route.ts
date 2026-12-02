import { NextResponse, after } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { JOIN_DM, JOIN_DM_BUTTONS, INBOX_ACK, INBOX_ACK_BTN, SUPPORT_TG_URL, SIGNED_IN, SIGNED_IN_BTN, SIGNED_IN_CODE_HINT, LOGIN_CODE_MSG, localeForChat, asLocale, type Locale } from '@/lib/member/i18n';
import { issueShortCode } from '@/lib/member/login';
import { translateToItalian, entitiesToHtml } from '@/lib/member/translate';
import { notifyOwner, adminTgIds } from '@/lib/member/notifyOwner';
import { draftReply, draftTraceDetail, AUTOREPLY_ON } from '@/lib/member/replyDraft';
import { handleBusinessConnection, handleBusinessMessage, handleBusinessCallback, handleBusinessCorrection } from '@/lib/member/businessInbox';
import { JOIN_SWITCH_CB, canToggleJoins, joinSwitch, joinSwitchMessage, noteJoinSwitch, parseJoinSwitch } from '@/lib/member/joinSwitch';
import { handleReplayAdmin, handleReplayUpload, isReplayRequest, replayLang, requestReplay, runReplaySoon } from '@/lib/member/replay';
import { handleSupportAssetCallback, handleSupportAssetReply, handleSupportLibrary, handleSupportVideo, handleSupportVideoRemove } from '@/lib/member/supportAuto';
import { handleVoiceRecorderCallback, handleVoiceRecorderCommand, handleVoiceRecorderVoice } from '@/lib/support/voiceRecorderHandlers';
import { handleDigestCallback, handleDigestReply } from '@/lib/member/supportDigest';
import { handleWebinarAdmin, handleWebinarCallback, isLiveKeyword, noteBotBlocked, notifyNoUpcomingWebinar, parseWebinarStart, registerForWebinar, upcomingSessions } from '@/lib/member/webinar';
import { logFunnelEvent } from '@/lib/member/funnel';
import { handleRecapCallback } from '@/lib/channel/recap';
import { handleCmCallback, handleCmPhoto, handleCmPhotoRemove, handleCmReply } from '@/lib/channel/cm';
import { handleBubbleCallback, noteChannelBubblePost } from '@/lib/channel/bubbles';
import { extraMirrors } from '@/lib/channel/mirrors';
import { recordMemberEvent } from '@/lib/channel/members';

// le brouillon de réponse (Haiku, ≤ 8 s) s'ajoute au traitement du message : marge au-dessus des 10 s par défaut
export const maxDuration = 60; // 25 s jusqu'au 15/10/2026 : la réécriture d'un post du canal (lib/channel/cm.ts) appelle le modèle après la réponse
/** Le temps laissé à quelqu'un qui écrit au bot en plusieurs messages avant de lui répondre (voir « UNE PHRASE EN
 *  PLUSIEURS MESSAGES ») : 20 s, la réponse et le brouillon restent bien sous les 60 s de la fonction. */
const BOT_BATCH_MS = 20_000;

// Webhook Telegram (bot admin du canal) → alimente la WAITLIST du widget /join.
// Flux : un viewer clique le lien d'invitation "demander à rejoindre" → Telegram POSTe un chat_join_request ici
// → insert dans telegram_joins (Supabase realtime → spotlight du widget en ~1 s). C'est TOUT :
// pas de DM (un autre bot du canal envoie déjà les instructions) et AUCUNE auto-approbation —
// l'acceptation se fait EN LIVE, à la main (c'est le show).
//
// Env Vercel (server-only) :
//   TELEGRAM_WEBHOOK_SECRET — chaîne aléatoire ; Telegram la renvoie en header X-Telegram-Bot-Api-Secret-Token
//   TELEGRAM_BOT_TOKEN      — sert à récupérer la photo de profil du demandeur (getUserProfilePhotos)
//   SUPABASE_SERVICE_KEY    — insert + upload Storage côté serveur (la table est en lecture seule pour anon)
// Enregistrement du webhook (navigateur, TOKEN = celui du bot @BotFather) — chat_member est indispensable
// pour capter les ACCEPTATIONS (Telegram ne l'envoie que s'il est explicitement listé) :
//   https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://www.getalgoria.com/api/telegram&secret_token=<SECRET>&allowed_updates=%5B%22chat_join_request%22%2C%22chat_member%22%5D

/**
 * Photo de profil du demandeur → copiée dans Supabase Storage (bucket public tg-avatars).
 * On ne stocke JAMAIS l'URL Telegram (elle contient le token du bot). Best effort avec timeouts courts :
 * null si l'utilisateur masque sa photo (réglage de confidentialité) ou au moindre pépin — l'insert n'attend pas plus de ~6 s.
 */
async function fetchAvatar(db: any, userId: number): Promise<string | null> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return null;
  try {
    const t = (ms: number) => AbortSignal.timeout(ms);
    const photos = await (await fetch(`https://api.telegram.org/bot${token}/getUserProfilePhotos?user_id=${userId}&limit=1`, { signal: t(2500) })).json();
    const sizes = photos?.result?.photos?.[0];
    if (!Array.isArray(sizes) || !sizes.length) return null; // pas de photo (ou masquée)
    const fileId = sizes[0].file_id; // la plus petite (~160px) suffit pour un avatar
    const file = await (await fetch(`https://api.telegram.org/bot${token}/getFile?file_id=${fileId}`, { signal: t(2500) })).json();
    const path = file?.result?.file_path;
    if (!path) return null;
    const img = await fetch(`https://api.telegram.org/file/bot${token}/${path}`, { signal: t(3000) });
    if (!img.ok) return null;
    const bytes = await img.arrayBuffer();
    const key = `${userId}.jpg`;
    const { error } = await db.storage.from('tg-avatars').upload(key, bytes, { contentType: 'image/jpeg', upsert: true });
    if (error) return null;
    return db.storage.from('tg-avatars').getPublicUrl(key).data.publicUrl;
  } catch {
    return null;
  }
}

/**
 * DM AUTOMATIQUE au demandeur d'adhésion (30/07 — le bot qui faisait ça sur l'ancien canal est mort).
 * Telegram AUTORISE un bot admin à écrire à quelqu'un qui vient d'envoyer une demande d'adhésion, même
 * sans conversation préalable (Bot API 5.4+) — c'est la SEULE fenêtre où c'est permis, d'où l'envoi ici,
 * tout de suite. Échoue si la personne a bloqué le bot ou a des réglages stricts → best effort, on note
 * juste le résultat (dm_status) pour mesurer le taux réel.
 * Le message ne fait PAS patienter les mains vides : il envoie sur l'APP (décision Mathieu 30/07 — « le
 * temps qu'ils soient acceptés ils installent l'appli, ils sont déjà à moitié closés »). Pas de canal de
 * secours ici : proposer un 2e canal à quelqu'un qui n'est pas encore entré dans le 1er n'a aucun sens —
 * et si le canal principal tombait, telegram_joins garde tous les user_id pour un broadcast.
 * Texte surchargeable sans redéploiement par l'env TELEGRAM_JOIN_DM.
 */
async function sendJoinDm(userId: number, locale: Locale): Promise<'sent' | 'failed' | 'skipped'> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return 'skipped';
  // 5/11/2026 (Mathieu) : un seul message anglais + bouton pour tous les canaux (y compris IT).
  // TELEGRAM_JOIN_DM surcharge le texte pour tout le monde — plus de variante italienne séparée.
  const text = process.env.TELEGRAM_JOIN_DM?.trim() || JOIN_DM[locale];
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(5000),
      body: JSON.stringify({ chat_id: userId, text, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: { inline_keyboard: JOIN_DM_BUTTONS } }),
    });
    const d = (await r.json().catch(() => ({}))) as { ok?: boolean; description?: string };
    if (!d.ok) console.error('[telegram] join DM refused:', d.description ?? 'unknown');
    return d.ok ? 'sent' : 'failed';
  } catch (e) {
    console.error('[telegram] join DM failed:', (e as { message?: string })?.message ?? e);
    return 'failed';
  }
}

/** Le post rejoué vient-il d'ailleurs (témoignage VIP transféré par Mathieu) ? */
function isForwarded(post: any): boolean {
  return !!(post?.forward_origin || post?.forward_from || post?.forward_from_chat || post?.forward_sender_name);
}

/**
 * MIROIR EN → EN (01/08) : un second canal anglais racheté avec sa communauté (2 300 membres déjà
 * qualifiés) rejoue à l'identique tout ce qui part du canal principal.
 *
 * DEUX RÉGIMES, et c'est le post qui décide :
 *  · POST NORMAL → copyMessage. Le forward afficherait « Transféré de Algoria » et trahirait le montage ;
 *    la copie republie comme un post natif. Gère aussi les BULLES VIDÉO, que la traduction ne sait pas
 *    traiter : ce canal-là reçoit donc 100 % du contenu, sans intervention humaine.
 *  · TÉMOIGNAGE (post déjà transféré : un VIP écrit à Mathieu, il le relaie sur le canal) → forwardMessage.
 *    Ici l'étiquette « Transféré de <VIP> » N'EST PAS un défaut, c'est TOUTE la preuve sociale : copier
 *    la retirerait et laisserait un screenshot anonyme. Telegram garde l'auteur D'ORIGINE quand on
 *    retransfère un transfert — le miroir affiche donc le VIP, jamais le canal principal.
 *    (VIP en profil privé → Telegram affiche son nom sans lien : c'est sa limite, pas la nôtre.)
 */
async function mirrorChannelPost(db: any, post: any, dst: string): Promise<void> {
  const src = (process.env.TELEGRAM_CHANNEL_EN ?? '').trim();
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!src || !dst || !token) return;
  const chatId = String(post?.chat?.id ?? '');
  const messageId = Number(post?.message_id) || 0;
  if (chatId !== src || !messageId) return;

  const testimonial = isForwarded(post);
  const { error: lockErr } = await db.from('channel_translations').insert({ src_chat_id: Number(chatId), src_message_id: messageId, dst_chat_id: Number(dst), kind: testimonial ? 'mirror_fwd' : 'mirror' });
  if (lockErr) return;
  const finish = (patch: Record<string, unknown>) =>
    db.from('channel_translations').update(patch).eq('src_chat_id', Number(chatId)).eq('src_message_id', messageId).eq('dst_chat_id', Number(dst));

  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/${testimonial ? 'forwardMessage' : 'copyMessage'}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
      // ⚠️ copyMessage N'EMPORTE PAS le clavier inline : sans reply_markup explicite, un post à bouton
      // arrive NU sur le miroir. On repasse donc celui de la source telle quelle — même libellé, même
      // URL. (forwardMessage, lui, conserve tout : le champ est ignoré dans ce cas.)
      body: JSON.stringify({ chat_id: dst, from_chat_id: chatId, message_id: messageId, ...(post?.reply_markup ? { reply_markup: post.reply_markup } : {}) }),
    });
    const d = (await r.json().catch(() => ({}))) as { ok?: boolean; description?: string; result?: { message_id?: number } };
    if (d.ok) await finish({ status: 'sent', dst_message_id: d.result?.message_id ?? null });
    else await finish({ status: 'failed', error: (d.description ?? 'unknown').slice(0, 200) });
  } catch (e) {
    await finish({ status: 'failed', error: String((e as { message?: string })?.message ?? e).slice(0, 200) });
  }
}

/**
 * PONT DE TRADUCTION EN → IT (01/08) : tout ce que Mathieu poste sur le canal anglais part traduit sur
 * le canal italien, sans intervention. La CM garde les bulles vidéo (non traduisibles) — le bot la
 * prévient au lieu de la laisser surveiller le canal.
 *
 * Trois pièges traités ici :
 *  · DOUBLON — Telegram retente un webhook lent, et traduire prend 1-3 s. La ligne channel_translations
 *    est insérée AVANT la traduction : si l'insert casse sur la contrainte d'unicité, un autre passage
 *    s'en occupe déjà, on sort.
 *  · BOUCLE — on ne traite QUE le canal source déclaré (TELEGRAM_CHANNEL_EN). Le bot étant admin du
 *    canal italien, ses propres posts lui reviennent : sans ce filtre, il se traduirait lui-même.
 *  · MESSAGE CASSÉ — traduction vide ou en échec → on ne poste RIEN. Un trou côté italien se rattrape
 *    à la main ; un post mutilé devant l'audience, non.
 */
async function bridgeChannelPost(db: any, post: any, dst: string): Promise<void> {
  const src = (process.env.TELEGRAM_CHANNEL_EN ?? '').trim();
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!src || !dst || !token) return; // pont non configuré → aucun effet
  const chatId = String(post?.chat?.id ?? '');
  const messageId = Number(post?.message_id) || 0;
  if (chatId !== src || !messageId) return;

  // verrou d'idempotence PAR DESTINATION : si la traduction échoue, le miroir ne doit pas être rejoué
  // (et inversement). C'est l'insert qui gagne la course, pas une lecture préalable.
  const { error: lockErr } = await db.from('channel_translations').insert({ src_chat_id: Number(chatId), src_message_id: messageId, dst_chat_id: Number(dst) });
  if (lockErr) return; // doublon (retry Telegram) ou base indisponible → on ne poste pas deux fois

  const finish = (patch: Record<string, unknown>) =>
    db.from('channel_translations').update(patch).eq('src_chat_id', Number(chatId)).eq('src_message_id', messageId).eq('dst_chat_id', Number(dst));

  // TÉMOIGNAGES : PAS DE RELAI AUTOMATIQUE VERS L'ITALIEN (décision Mathieu, 03/08).
  // Un message transféré ne peut pas être traduit — le modifier impose copyMessage, qui efface
  // « Transféré de <VIP> » et transforme la preuve en screenshot anonyme. Toutes les variantes
  // automatiques essayées butent sur ce mur : soit la langue, soit l'auteur.
  // Sur ce canal, c'est donc la CM qui recrée les témoignages en italien, à la main. Le relayer
  // quand même obligerait à supprimer le doublon à chaque fois — du travail en plus, pas en moins.
  // Le miroir ANGLAIS (canal principal → canal UK) garde le transfert : là, aucune traduction
  // n'est en jeu, l'attribution du VIP passe telle quelle.
  if (isForwarded(post)) {
    await finish({ status: 'skipped', kind: 'testimonial_manual' });
    const cm = (process.env.TELEGRAM_CM_IT_ID ?? '').trim();
    if (cm) {
      await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(5000),
        body: JSON.stringify({ chat_id: cm, text: "⭐️ Nuova testimonianza VIP sul canale EN — NON è stata inoltrata sul canale IT (scelta voluta). Ricreala tu in italiano quando puoi." }),
      }).catch(() => {});
    }
    return;
  }

  const text: string = typeof post.text === 'string' ? post.text : '';
  const caption: string = typeof post.caption === 'string' ? post.caption : '';
  const raw = text || caption;

  // Rien à traduire (bulle vidéo, média nu, sondage…) → on alerte la CM, qui reste maîtresse du format.
  if (!raw.trim()) {
    const cm = (process.env.TELEGRAM_CM_IT_ID ?? '').trim();
    if (cm) {
      await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(5000),
        body: JSON.stringify({ chat_id: cm, text: "🎥 Nuovo post senza testo sul canale EN (video bubble o media) — da tradurre e ripubblicare a mano sul canale IT." }),
      }).catch(() => {});
    }
    await finish({ status: 'skipped', kind: 'manual' });
    return;
  }

  const html = entitiesToHtml(raw, text ? post.entities : post.caption_entities);
  const translated = await translateToItalian(html);
  // Traduction vide OU refusée par le garde-fou de sortie (le modèle a bavardé au lieu de traduire —
  // incident du 11/08, voir lib/member/translate.ts). On ne poste RIEN, mais on ne perd pas le post
  // en silence : la CM est prévenue et republie à la main, comme pour les bulles vidéo.
  if (!translated) {
    await finish({ status: 'failed', error: 'translation rejected' });
    const cm = (process.env.TELEGRAM_CM_IT_ID ?? '').trim();
    if (cm) {
      await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(5000),
        body: JSON.stringify({ chat_id: cm, text: "⚠️ Traduzione NON riuscita per un post del canale EN — niente è stato pubblicato sul canale IT. Traducilo e pubblicalo a mano." }),
      }).catch(() => {});
    }
    return;
  }

  try {
    // média + légende → copyMessage rejoue le média avec la légende traduite (une seule requête).
    // texte pur → sendMessage.
    const endpoint = caption && !text ? 'copyMessage' : 'sendMessage';
    // BOUTON CONSERVÉ (16/08) : un CTA publié sur le canal source arrivait sans son bouton côté italien —
    // le message traduit est un message NEUF, il n'hérite de rien. On rattache le clavier de la source.
    // Le libellé reste dans la langue d'origine : le traduire demanderait un second appel au modèle pour
    // deux mots, avec le risque de bavardage qu'on connaît (incident du 11/08). Un CTA court passe très
    // bien tel quel ; si tu veux un libellé italien, publie ce post-là directement sur le canal IT.
    const kb = post?.reply_markup ? { reply_markup: post.reply_markup } : {};
    const body = caption && !text
      ? { chat_id: dst, from_chat_id: chatId, message_id: messageId, caption: translated, parse_mode: 'HTML', ...kb }
      : { chat_id: dst, text: translated, parse_mode: 'HTML', disable_web_page_preview: true, ...kb };
    const r = await fetch(`https://api.telegram.org/bot${token}/${endpoint}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
      body: JSON.stringify(body),
    });
    const d = (await r.json().catch(() => ({}))) as { ok?: boolean; description?: string; result?: { message_id?: number } };
    if (d.ok) await finish({ status: 'sent', kind: caption && !text ? 'caption' : 'text', dst_message_id: d.result?.message_id ?? null });
    else await finish({ status: 'failed', error: (d.description ?? 'unknown').slice(0, 200) });
  } catch (e) {
    await finish({ status: 'failed', error: String((e as { message?: string })?.message ?? e).slice(0, 200) });
  }
}

export async function POST(req: Request) {
  const t0 = Date.now(); // réception : le replay (lib/member/replay.ts) part avant la limite des 60 s, sinon la cron
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (secret && req.headers.get('x-telegram-bot-api-secret-token') !== secret) {
    return NextResponse.json({ ok: false }, { status: 401 });
  }

  let update: any;
  try {
    update = await req.json();
  } catch {
    return NextResponse.json({ ok: false }, { status: 400 });
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const service = process.env.SUPABASE_SERVICE_KEY;
  const db = url && service ? createClient(url, service, { auth: { persistSession: false } }) : null;
  if (!db) console.error('[telegram] SUPABASE_SERVICE_KEY / NEXT_PUBLIC_SUPABASE_URL manquants');

  // 💼 TELEGRAM BUSINESS (29/09/2026) — le compte support de Mathieu : brouillons à valider, envoyés en son nom.
  // Tout vit dans lib/member/businessInbox.ts ; rien ne part sans un geste de Mathieu.
  if (update?.business_connection) {
    await handleBusinessConnection(update.business_connection).catch((e) => console.error('[telegram] business connection failed:', (e as { message?: string })?.message ?? e));
    return NextResponse.json({ ok: true });
  }
  if (update?.business_message) {
    if (db) await handleBusinessMessage(db, update.business_message, { later: (fn) => after(() => fn().then(() => undefined).catch((e) => console.error('[telegram] business replay failed:', (e as { message?: string })?.message ?? e))), t0 }).catch((e) => console.error('[telegram] business message failed:', (e as { message?: string })?.message ?? e));
    return NextResponse.json({ ok: true });
  }

  // CARNET D'ADRESSES DES CANAUX (01/08) : un canal Telegram n'a pas de « lien » exploitable côté API,
  // il a un ID numérique (-100…) invisible dans l'interface. Dès que le bot est admin quelque part
  // (ajout = my_chat_member, ou premier post = channel_post), on note l'ID et le titre : l'admin lit la
  // liste et copie l'ID dans les variables d'environnement. Fini le passage par un bot tiers.
  // chat_member inclus : sur un canal vivant, une entrée ou une sortie de membre suffit à le révéler —
  // pas besoin d'attendre que Mathieu y publie. Un canal racheté avec sa communauté bouge tout seul.
  const seenChat = update?.channel_post?.chat ?? update?.my_chat_member?.chat ?? update?.chat_member?.chat ?? update?.chat_join_request?.chat ?? null;
  if (db && seenChat?.id && (seenChat.type === 'channel' || seenChat.type === 'supergroup')) {
    await db.from('telegram_chats').upsert(
      { chat_id: Number(seenChat.id), title: String(seenChat.title ?? '').slice(0, 120) || null, type: String(seenChat.type), username: seenChat.username ? String(seenChat.username) : null, last_seen_at: new Date().toISOString() },
      { onConflict: 'chat_id' },
    ).then(() => {}, () => {});
  }

  // 🎤 QUELQU'UN BLOQUE LE BOT (conversation privée) : noté sur ses invitations au webinaire récentes. Il n'en recevra
  // plus, et le coupe-circuit des invitations le compte (lib/member/webinar.ts, runWebinarInvites).
  const mcm = update?.my_chat_member;
  if (db && mcm?.chat?.type === 'private' && mcm.new_chat_member?.status === 'kicked' && mcm.from?.id) {
    await noteBotBlocked(db, Number(mcm.from.id)).catch(() => {});
    return NextResponse.json({ ok: true });
  }

  // POST DE CANAL → pont de traduction EN → IT (channel_post doit être dans allowed_updates du webhook).
  // edited_channel_post volontairement IGNORÉ : republier une correction créerait un second post italien
  // sans supprimer le premier — la CM corrige à la main les rares cas.
  // FAN-OUT du canal principal : miroir anglais (copie conforme) + canal italien (traduction).
  // Le miroir d'abord : il est instantané, alors que la traduction attend le modèle. Les deux ont leur
  // propre verrou, donc l'échec de l'un ne rejoue jamais l'autre.
  if (db && update?.channel_post) {
    // 🎥 BULLE POSTÉE (26/11/2026) : une video note sur le canal source marque le créneau.
    // Pas de setWebhook et pas de changement d'allowed_updates : channel_post est déjà traité ici
    // (miroir, pont italien) et déjà listé dans lib/member/tgWebhook.ts.
    await noteChannelBubblePost(db, update.channel_post, (process.env.TELEGRAM_CHANNEL_EN ?? '').trim())
      .catch((e) => console.error('[telegram] bubble posted:', (e as Error).message));
    const mirror = (process.env.TELEGRAM_CHANNEL_MIRROR ?? '').trim();
    const it = (process.env.TELEGRAM_CHANNEL_IT ?? '').trim();
    if (mirror) await mirrorChannelPost(db, update.channel_post, mirror);
    if (it) await bridgeChannelPost(db, update.channel_post, it);
    // MIROIRS SUPPLÉMENTAIRES (28/10/2026, Cashflow — lib/channel/mirrors.ts) : la même copie conforme que le miroir
    // UK, avec SON verrou (channel_translations est unique par src_chat_id, src_message_id, dst_chat_id). En dernier
    // et sous try/catch : une panne ici ne touche ni le miroir UK ni l'italien, déjà servis. Non posé → rien.
    for (const x of extraMirrors()) {
      try {
        await mirrorChannelPost(db, update.channel_post, x.chat);
      } catch (e) {
        console.error(`[telegram] ${x.label} failed:`, (e as { message?: string })?.message ?? e);
      }
    }
  }

  // DEMANDE d'adhésion → entre en waitlist (status 'waiting') + DM instantané au demandeur.
  // ATTRIBUTION : invite_link porte le lien exact utilisé — un lien nommé par campagne (« META-UK-JUL »)
  // relie enfin une pub à ses demandes, alors que les ads pointent vers le canal et pas vers l'app.
  const jr = update?.chat_join_request;
  if (db && jr?.from) {
    const userId = Number(jr.from.id) || null;
    // LANGUE = le canal qui a reçu la demande (01/08, ouverture Italie). Pas la langue Telegram du
    // compte : un Italien peut avoir Telegram en anglais, mais s'il rejoint le canal italien il veut
    // être servi en italien.
    const locale = localeForChat(jr.chat?.id);
    // UN SEUL MESSAGE DE BIENVENUE PAR PERSONNE (01/08). Trois canaux ouverts (principal, UK, IT) et une
    // demande d'adhésion peut être annulée puis refaite : sans garde, le prospect reçoit deux fois le même
    // accueil — l'impression d'un bot cassé, dès la première seconde. Fenêtre de 48 h : elle couvre le
    // multi-canal et le re-clic, sans museler celui qui revient une semaine plus tard.
    let dmStatus: string = 'skipped';
    if (userId) {
      const since = new Date(Date.now() - 48 * 3600_000).toISOString();
      const { data: already } = await (db as any).from('telegram_joins')
        .select('id').eq('user_id', userId).eq('dm_status', 'sent').gte('joined_at', since).limit(1) as { data: Array<{ id: number }> | null };
      // le DM part AVANT l'avatar : la fenêtre d'autorisation Telegram est liée à la demande en cours,
      // et 6 s de récupération de photo avant d'écrire, c'est 6 s d'attente pour le prospect.
      dmStatus = already?.length ? 'duplicate' : await sendJoinDm(userId, locale);
    }
    // si la personne a DÉJÀ un compte (re-demande, autre canal), on aligne sa langue sur ce canal
    if (userId && locale !== 'en') await (db as any).from('members').update({ locale }).eq('tg_id', userId);
    const photoUrl = userId ? await fetchAvatar(db, userId) : null; // avant l'insert → le spotlight arrive avec la photo
    const { error } = await (db as any).from('telegram_joins').insert({
      user_id: userId,
      username: jr.from.username ?? null,
      first_name: jr.from.first_name ?? null,
      photo_url: photoUrl,
      status: 'waiting',
      // chat_id : requis par approveChatJoinRequest — c'est lui qui rend l'auto-approbation possible
      chat_id: jr.chat?.id ?? null,
      invite_link: jr.invite_link?.invite_link ?? null,
      invite_name: jr.invite_link?.name ?? null,
      dm_status: dmStatus,
    });
    if (error) console.error('[telegram] insert failed:', error.message);
  }

  // ACCEPTATION (le streamer approuve en live) : chat_member left/kicked → member.
  // On passe la ligne en 'accepted' (spotlight doré "GOT IN") ; si la demande date d'avant le webhook
  // (backlog), on l'insère directement en 'accepted' — les drops du backlog s'affichent donc aussi.
  const cm = update?.chat_member;
  // 📊 MESURE DU CANAL (10/11/2026, lib/channel/members.ts) : entrées et départs des canaux publics, depuis ce même
  // update chat_member (déjà reçu : rien de changé dans allowed_updates). Sans effet tant que la migration 0043 manque.
  if (db && cm) await recordMemberEvent(db, cm).catch((e) => console.error('[telegram] member event:', (e as { message?: string })?.message ?? e));
  const becameMember = cm?.new_chat_member?.status === 'member' && ['left', 'kicked'].includes(cm?.old_chat_member?.status);
  if (db && becameMember && cm.new_chat_member.user) {
    const u = cm.new_chat_member.user;
    const acceptedAt = new Date().toISOString();
    try {
      const filter = u.username ? `user_id.eq.${u.id},username.eq.${u.username}` : `user_id.eq.${u.id}`;
      const { data: rows } = await (db as any)
        .from('telegram_joins').select('id').or(filter).eq('status', 'waiting')
        .order('joined_at', { ascending: false }).limit(1);
      if (rows?.length) {
        await (db as any).from('telegram_joins').update({ status: 'accepted', accepted_at: acceptedAt, user_id: u.id }).eq('id', rows[0].id);
      } else {
        const photoUrl = await fetchAvatar(db, u.id);
        await (db as any).from('telegram_joins').insert({
          user_id: u.id, username: u.username ?? null, first_name: u.first_name ?? null,
          photo_url: photoUrl, status: 'accepted', accepted_at: acceptedAt,
        });
      }
    } catch (e) {
      console.error('[telegram] accept handling failed:', (e as { message?: string })?.message ?? e);
    }
  }

  // CONNEXION NATIVE de l'app membre : /start lg_<code> (deep-link depuis app.getalgoria.com/member/login).
  // On confirme le code avec l'identité Telegram de l'expéditeur → la page de login (en polling) pose la session.
  // Nécessite "message" dans allowed_updates du webhook.
  // ⚠️ CE WEBHOOK EST LE SEUL DU BOT (Telegram n'en autorise qu'UN) : login + waitlist live + inbox vivent
  // ICI. Ne JAMAIS enregistrer une autre URL de webhook — vécu 26/07 : une route inbox séparée a écrasé
  // celle-ci et cassé la connexion de tous les membres pendant une soirée.
  // ===== BOUTONS DES DM D'ALERTE (03/09) — « ✅ Envoyer la réponse » / « 🗑 Écarter » sous un message reçu
  // par le bot. Le brouillon vit sur la ligne bot_reply (detail.draft) ; l'appui d'un ADMIN l'envoie au
  // membre par le bot, exactement comme une réponse tapée dans l'admin (tracée en nudge). Quelqu'un
  // d'autre qui appuie n'obtient rien : la liste des admins est celle de notifyOwner.
  const cq = update?.callback_query;
  // 🚪 l'interrupteur auto-accept du canal, par ses boutons (lib/member/joinSwitch.ts) : admins + JOIN_SWITCH_TG_IDS seulement
  if (cq && db && typeof cq.data === 'string' && cq.data.startsWith(JOIN_SWITCH_CB)) {
    await handleJoinSwitchCallback(db, cq).catch((e) => console.error('[telegram] join switch callback failed:', (e as { message?: string })?.message ?? e));
    return NextResponse.json({ ok: true });
  }
  if (cq && db) {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    const tg = async (method: string, payload: Record<string, unknown>) => token ? fetch(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(4000), body: JSON.stringify(payload) }).catch(() => null) : null;
    const answer = (text: string) => tg('answerCallbackQuery', { callback_query_id: cq.id, text: text.slice(0, 190) });
    const stamp = async (line: string) => {
      const orig = typeof cq.message?.text === 'string' ? cq.message.text : '';
      if (cq.message?.chat?.id && cq.message?.message_id) await tg('editMessageText', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, text: `${orig}\n\n${line}`.slice(0, 4000), disable_web_page_preview: true });
    };
    try {
      if (await handleBusinessCallback(db, cq)) return NextResponse.json({ ok: true });
      if (await handleRecapCallback(db, cq)) return NextResponse.json({ ok: true }); // 📣 récap du soir (lib/channel/recap.ts)
      if (await handleBubbleCallback(db, cq)) return NextResponse.json({ ok: true }); // 🎥 bulles : anciens boutons (horaire, Faite, Pas cette fois)
      if (await handleCmCallback(db, cq)) return NextResponse.json({ ok: true }); // 📣 posts du jour du canal (lib/channel/cm.ts)
      if (await handleSupportAssetCallback(db, cq)) return NextResponse.json({ ok: true }); // 🎥 bulles d'accueil (lib/member/supportAuto.ts)
      if (await handleVoiceRecorderCallback(db, cq)) return NextResponse.json({ ok: true }); // 🎙 enregistrement guidé des vocaux (SUPPORT_VOICE_RECORDER)
      if (await handleDigestCallback(db, cq)) return NextResponse.json({ ok: true }); // 🌙 règles du récap du soir (lib/member/supportDigest.ts)
      if (await handleWebinarCallback(db, cq)) return NextResponse.json({ ok: true }); // 🎤 « Save my seat » sous l'invitation (lib/member/webinar.ts)
      const m = /^r([dxu]):([0-9a-f-]{36})$/i.exec(String(cq.data ?? ''));
      if (!m) { await answer(''); return NextResponse.json({ ok: true }); }
      const admins = await adminTgIds();
      if (!admins.includes(Number(cq.from?.id))) { await answer('Réservé aux admins.'); return NextResponse.json({ ok: true }); }
      const { data: rows } = await (db as any).from('member_actions').select('id,tg_id,member_no,detail').eq('id', m[2]).eq('kind', 'bot_reply').limit(1);
      const row = rows?.[0] as { id: string; tg_id: number; member_no: number | null; detail: Record<string, unknown> | null } | undefined;
      const detail = row?.detail ?? {};
      const draft = String(detail.draft ?? '').trim();
      const by = cq.from?.username ? `@${cq.from.username}` : String(cq.from?.id ?? 'admin');
      if (!row) { await answer('Message introuvable.'); return NextResponse.json({ ok: true }); }
      if (m[1].toLowerCase() === 'u') {
        // ↩️ SUPPRIMER une réponse partie seule (mode autonome) : le bot efface son propre message chez le
        // membre (Telegram l'autorise 48 h), et la fiche garde la trace. C'est le filet du mode autonome.
        const mid = Number(detail.auto_message_id);
        if (!mid) { await answer('Rien à supprimer.'); return NextResponse.json({ ok: true }); }
        const r = await tg('deleteMessage', { chat_id: row.tg_id, message_id: mid });
        if (!r?.ok) { await answer('Suppression refusée par Telegram (plus de 48 h ?).'); return NextResponse.json({ ok: true }); }
        await (db as any).from('member_actions').update({ detail: { ...detail, auto_deleted_at: new Date().toISOString(), auto_deleted_by: by } }).eq('id', row.id);
        await (db as any).from('member_actions').insert({ tg_id: row.tg_id, member_no: row.member_no, kind: 'note', status: 'done', done_by: by, detail: { text: `↩️ auto-reply deleted by ${by}: “${draft.slice(0, 120)}”` } });
        await stamp(`↩️ Réponse automatique supprimée chez le membre par ${by}.`);
        await answer('Supprimée.');
        return NextResponse.json({ ok: true });
      }
      if (m[1].toLowerCase() === 'x') {
        await (db as any).from('member_actions').update({ detail: { ...detail, draft_dismissed_at: new Date().toISOString(), draft_dismissed_by: by } }).eq('id', row.id);
        await stamp('🗑 Brouillon écarté — réponds depuis l’admin.');
        await answer('Écarté.');
        return NextResponse.json({ ok: true });
      }
      if (!draft) { await answer('Pas de brouillon sur ce message.'); return NextResponse.json({ ok: true }); }
      if (detail.draft_sent_at) { await answer('Déjà envoyé.'); return NextResponse.json({ ok: true }); }
      const r = await tg('sendMessage', { chat_id: row.tg_id, text: draft, disable_web_page_preview: true });
      if (!r?.ok) {
        const err = (await r?.json().catch(() => ({}))) as { description?: string } | undefined;
        const why = err?.description ?? `HTTP ${r?.status ?? '?'}`;
        await (db as any).from('member_actions').insert({ tg_id: row.tg_id, member_no: row.member_no, kind: 'nudge', status: 'failed', done_by: by, detail: { via: 'draft', error: why, text: draft } });
        await answer(`Échec : ${why}`);
        await stamp(`⨯ Envoi refusé par Telegram : ${why}`);
        return NextResponse.json({ ok: true });
      }
      await (db as any).from('member_actions').insert({ tg_id: row.tg_id, member_no: row.member_no, kind: 'nudge', status: 'done', done_by: by, detail: { via: 'draft', note: `AI draft approved by ${by}`, text: draft } });
      await (db as any).from('member_actions').update({ detail: { ...detail, draft_sent_at: new Date().toISOString(), draft_sent_by: by } }).eq('id', row.id);
      await stamp(`✅ Envoyé au membre par ${by}.`);
      await answer('Envoyé ✓');
    } catch (e) {
      console.error('[telegram] draft callback failed:', (e as { message?: string })?.message ?? e);
      await answer('Erreur, réessaie depuis l’admin.');
    }
    return NextResponse.json({ ok: true });
  }

  const msg = update?.message;
  // 🚪 « autoaccept » / « autoaccept on|off » en privé (lib/member/joinSwitch.ts) : admins + JOIN_SWITCH_TG_IDS (Maria, échanges
  // de pubs) ; pour tout autre compte, rien : le message suit son chemin habituel.
  if (db && msg?.chat?.type === 'private' && typeof msg.text === 'string' && msg.from?.id && parseJoinSwitch(msg.text)
    && (await handleJoinSwitchText(db, msg).catch(() => false))) return NextResponse.json({ ok: true });
  // 📣 Mathieu corrige un post du canal en répondant au message du matin (lib/channel/cm.ts). AVANT la correction du
  // bot de support : un « # règle » en réponse au plan du canal va dans la mémoire du CM, pas dans celle du support.
  if (db && msg?.chat?.type === 'private' && typeof msg.text === 'string' && msg.reply_to_message
    && (await handleCmReply(db, msg, (fn) => after(fn)).catch(() => false))) return NextResponse.json({ ok: true });
  // 📸 la banque de photos du bonjour (lib/channel/cm.ts) : une photo envoyée au bot par un admin y entre ; « retire »
  // en réponse à l'une d'elles l'en sort. Avant tout le reste : sinon l'accusé « ce message n'est parti chez personne ».
  if (db && msg?.chat?.type === 'private' && (await handleCmPhoto(db, msg, (fn) => after(fn)).catch(() => false))) return NextResponse.json({ ok: true });
  if (db && msg?.chat?.type === 'private' && msg.reply_to_message && (await handleCmPhotoRemove(db, msg).catch(() => false))) return NextResponse.json({ ok: true });
  // 🎥🎙 la bibliothèque du support (lib/member/supportAuto.ts) : une bulle vidéo envoyée au bot par un admin devient
  // une bulle d'accueil, un vocal devient un vocal pays ; « retire » en réponse à l'un d'eux le sort ; un nom de pays en
  // réponse à la confirmation d'un vocal l'ajoute ; « bulles » montre la bibliothèque, « pays » le tableau par pays.
  // 🎙 mode guidé (SUPPORT_VOICE_RECORDER, coupé par défaut) : un vocal pendant la session est classé tout seul.
  // Avant la bibliothèque, sinon il serait tagué à la main comme vocal pays. Pas un second webhook.
  if (db && msg?.chat?.type === 'private' && msg.voice && (await handleVoiceRecorderVoice(db, msg).catch(() => false))) return NextResponse.json({ ok: true });
  if (db && msg?.chat?.type === 'private' && (msg.video_note || msg.voice) && (await handleSupportVideo(db, msg).catch(() => false))) return NextResponse.json({ ok: true });
  if (db && msg?.chat?.type === 'private' && (msg.reply_to_message?.video_note || msg.reply_to_message?.voice) && (await handleSupportVideoRemove(db, msg).catch(() => false))) return NextResponse.json({ ok: true });
  if (db && msg?.chat?.type === 'private' && typeof msg.text === 'string' && msg.reply_to_message?.reply_markup && (await handleSupportAssetReply(db, msg).catch(() => false))) return NextResponse.json({ ok: true });
  if (db && msg?.chat?.type === 'private' && typeof msg.text === 'string' && (await handleVoiceRecorderCommand(db, msg).catch(() => false))) return NextResponse.json({ ok: true });
  if (db && msg?.chat?.type === 'private' && typeof msg.text === 'string' && (await handleSupportLibrary(db, msg).catch(() => false))) return NextResponse.json({ ok: true });
  // 🎥 le replay du webinaire (lib/member/replay.ts) : une vidéo envoyée au bot par un admin devient LE replay (le bot
  // répond « Replay enregistré ✅ » et la renvoie en aperçu) ; « replay » montre l'état, « replay off » coupe.
  if (db && msg?.chat?.type === 'private' && (msg.video || msg.document) && (await handleReplayUpload(db, msg).catch(() => false))) return NextResponse.json({ ok: true });
  if (db && msg?.chat?.type === 'private' && typeof msg.text === 'string' && (await handleReplayAdmin(db, msg).catch(() => false))) return NextResponse.json({ ok: true });
  // 🎤 « webinar », « webinar off », « webinar invites on », « webinar skip »… : Mathieu pilote les webinaires (lib/member/webinar.ts)
  if (db && msg?.chat?.type === 'private' && typeof msg.text === 'string' && (await handleWebinarAdmin(db, msg).catch(() => false))) return NextResponse.json({ ok: true });
  // 🌙 le récap du soir (lib/member/supportDigest.ts) : « 3 sa version » / « 3 # remarque », ou sa version d'une règle.
  if (db && msg?.chat?.type === 'private' && typeof msg.text === 'string' && msg.reply_to_message && (await handleDigestReply(db, msg).catch(() => false))) return NextResponse.json({ ok: true });
  // 🧠 Mathieu forme l'agent : réponse à une carte de proposition (sa version ou « # remarque »), ou « # leçon » seule.
  if (db && msg?.chat?.type === 'private' && typeof msg.text === 'string' && (msg.reply_to_message || msg.text.trim().startsWith('#'))
    && (await handleBusinessCorrection(db, msg).catch(() => false))) return NextResponse.json({ ok: true });
  const startPayload = typeof msg?.text === 'string' ? msg.text.match(/^\/start\s+lg_([A-Za-z0-9]{16,64})$/) : null;
  if (db && startPayload && msg?.from?.id) {
    const code = startPayload[1];
    const u = msg.from;
    try {
      // code encore pendant et frais (< 10 min) uniquement — sinon on ignore (anti-rejeu)
      const cutoff = new Date(Date.now() - 10 * 60_000).toISOString();
      const { data: rows } = await (db as any)
        .from('member_login_codes').select('code').eq('code', code).eq('status', 'pending').gte('created_at', cutoff).limit(1);
      if (rows?.length) {
        const photoUrl = await fetchAvatar(db, u.id);
        await (db as any).from('member_login_codes').update({
          status: 'confirmed', tg_id: u.id, tg_username: u.username ?? null,
          tg_name: [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username || String(u.id),
          photo_url: photoUrl, confirmed_at: new Date().toISOString(),
        }).eq('code', code).eq('status', 'pending');
        // petit accusé dans Telegram (best effort) — l'utilisateur sait qu'il peut revenir sur l'app
        const { data: lrow } = await (db as any).from('members').select('locale').eq('tg_id', u.id).limit(1);
        const loginLocale = asLocale(lrow?.[0]?.locale);
        const token = process.env.TELEGRAM_BOT_TOKEN;
        if (token) {
          // BOUTON DE RETOUR — indispensable quand la personne est arrivée sur l'app depuis un lien
          // Telegram : le navigateur INTÉGRÉ de Telegram a emporté l'onglet qui interrogeait le serveur,
          // donc « reviens sur l'app » ne mène nulle part et la connexion, pourtant validée ici, reste
          // bloquée sur l'écran d'attente. Le bouton la termine en un tap, dans la conversation où la
          // personne se trouve déjà. (Forcer un navigateur externe n'est pas une option : impossible sur
          // iPhone, et intent:// ne couvrirait qu'Android.) Le polling de /member/login reste le chemin
          // normal quand l'onglet a survécu — /member/login/confirm accepte un code déjà consommé.
          // Le bouton ci-dessus n'atteint PAS une app ajoutée à l'écran d'accueil (stockage séparé de
          // Safari) : on joint donc un code à 6 chiffres, la seule forme qui traverse deux magasins de
          // cookies. Émission best effort — si elle échoue, le message part avec le seul bouton.
          const shortCode = await issueShortCode(db, u, photoUrl).catch(() => null);
          await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(4000),
            body: JSON.stringify({
              chat_id: u.id,
              text: SIGNED_IN[loginLocale] + (shortCode ? SIGNED_IN_CODE_HINT[loginLocale].replace('%s', shortCode) : ''),
              parse_mode: 'HTML',
              reply_markup: { inline_keyboard: [[{ text: SIGNED_IN_BTN[loginLocale], url: `https://app.getalgoria.com/member/login/confirm?c=${code}` }]] },
            }),
          }).catch(() => {});
        }
      }
    } catch (e) {
      console.error('[telegram] login code failed:', (e as { message?: string })?.message ?? e);
    }
  }

  // 🎤 INSCRIPTION AU WEBINAIRE : /start wb_<session> (bouton de la page /webinar, lib/member/webinar.ts).
  // Un suffixe « -ch » (clic du canal) est retiré avant la recherche : l'id inconnu retombe toujours sur la
  // prochaine session. Le bloc d'attribution juste en dessous enregistre l'origine si c'est son premier contact.
  const webinarStart = typeof msg?.text === 'string' && msg.chat?.type === 'private' ? parseWebinarStart(msg.text) : null;
  if (db && webinarStart && msg?.from?.id) {
    try {
      await registerForWebinar(db, msg.from, webinarStart.sessionId);
      if (webinarStart.via === 'channel') {
        await logFunnelEvent(db, Number(msg.from.id), 'webinar_seat', { via: 'channel', session: webinarStart.sessionId });
      }
    } catch (e) {
      console.error('[telegram] webinar registration failed:', (e as { message?: string })?.message ?? e);
    }
  }

  // 🎤 LE MOT « LIVE » SEUL, en privé au bot (pas un admin). Chemin déterministe, sans modèle : on inscrit à la
  // prochaine session (confirmation + .ics déjà envoyées par registerForWebinar) et on s'arrête. Pas de session :
  // une phrase neutre, puis la boîte de réception comme d'habitude. Jamais de setWebhook : cette route reçoit déjà tout.
  if (db && msg?.chat?.type === 'private' && msg.from?.id && !msg.from.is_bot && typeof msg.text === 'string' && isLiveKeyword(msg.text)) {
    const admin = (await adminTgIds()).includes(Number(msg.from.id));
    if (!admin) {
      let sessions: Awaited<ReturnType<typeof upcomingSessions>> | null = null;
      try { sessions = await upcomingSessions(db, 1); } catch (e) {
        console.error('[telegram] live keyword lookup failed:', (e as { message?: string })?.message ?? e);
      }
      if (sessions?.[0]) {
        try {
          await registerForWebinar(db, msg.from, sessions[0].id);
          await logFunnelEvent(db, Number(msg.from.id), 'webinar_seat', { via: 'keyword', session: sessions[0].id });
        } catch (e) {
          console.error('[telegram] live keyword registration failed:', (e as { message?: string })?.message ?? e);
        }
        return NextResponse.json({ ok: true });
      }
      if (sessions && !sessions.length) await notifyNoUpcomingWebinar(Number(msg.chat.id)).catch(() => {});
    }
  }

  // 🎥 LE MOT « REPLAY » SEUL, en privé au bot (pas un admin : lui voit l'état, plus haut). Chemin déterministe, sans
  // modèle : ~50 s plus tard le texte puis la vidéo du replay (lib/member/replay.ts), et on s'arrête : pas de réponse
  // de l'IA à ce message. Le même mot écrit à Mathieu sur son compte support passe par lib/member/businessInbox.ts.
  if (db && msg?.chat?.type === 'private' && msg.from?.id && !msg.from.is_bot && typeof msg.text === 'string' && isReplayRequest(msg.text)
    && !(await adminTgIds()).includes(Number(msg.from.id))) {
    try {
      const tgId = Number(msg.from.id);
      const { data: mrow } = await db.from('members').select('member_no,locale').eq('tg_id', tgId).limit(1);
      const who = msg.from.username ? `@${msg.from.username}` : ([msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ') || String(tgId));
      await db.from('member_actions').insert({ tg_id: tgId, member_no: mrow?.[0]?.member_no ?? null, kind: 'webinar_replay', status: 'done', done_by: 'telegram', detail: { via: 'bot', step: 'request', text: msg.text.slice(0, 200) } });
      const out = await requestReplay(db, { tgId, conn: null, lang: replayLang({ locale: mrow?.[0]?.locale ?? null, languageCode: msg.from.language_code ?? null, text: msg.text }), who, memberNo: mrow?.[0]?.member_no ?? null });
      const { jobId, dueMs } = out;
      if (jobId && dueMs) after(() => runReplaySoon(db, jobId, dueMs, t0).then(() => undefined).catch((e) => console.error('[telegram] replay failed:', (e as { message?: string })?.message ?? e)));
    } catch (e) {
      console.error('[telegram] replay request failed:', (e as { message?: string })?.message ?? e);
    }
    return NextResponse.json({ ok: true });
  }

  // ATTRIBUTION PUBLICITAIRE : /start <tag> (deep-link de pub, ex. t.me/<bot>?start=ad_sa).
  //
  // POURQUOI ICI ET PAS PAR COOKIE : le cookie alg_src du middleware ne se pose que sur un clic UTM vers
  // getalgoria.com, or les pubs pointent vers le CANAL Telegram — le prospect ne touche jamais notre site
  // avant d'être inscrit. Résultat mesuré le 17/08 : members.source vide sur les 516 fiches, alors que
  // 1 231 $/semaine étaient répartis sur cinq sets de pub sans savoir lequel produit des membres financés.
  //
  // ⚠️ CE BLOC NE TOUCHE PAS AU LOGIN. Le login est /start lg_<code> et vit dans son propre bloc au-dessus,
  // avec sa propre expression régulière, inchangée. Ici on EXCLUT explicitement le préfixe lg_ : même si
  // les deux motifs ne peuvent pas se recouper (lg_ exige 16 à 64 caractères), l'exclusion est écrite en
  // clair pour que personne — moi compris — ne puisse élargir ce motif un jour et avaler un code de
  // connexion. Aucune écriture, aucune lecture, aucun message partagé avec le chemin de connexion.
  //
  // PREMIER CONTACT GAGNE : la clé primaire sur tg_id sert de verrou. On ignore l'erreur de doublon —
  // quelqu'un qui reclique une autre pub garde son origine d'origine, comme referred_by.
  // SILENCIEUX : aucun message envoyé. Un capteur d'attribution n'a rien à dire au prospect, et le DM
  // d'accueil part déjà sur la demande d'adhésion au canal (sendJoinDm).
  const adPayload = typeof msg?.text === 'string' ? msg.text.trim().match(/^\/start\s+(?!lg_)([a-z0-9][a-z0-9_:-]{1,39})$/i) : null;
  if (db && adPayload && msg?.from?.id) {
    try {
      // wb_<id>-ch (clic du canal) se range comme « channel », pas comme le tag brut : mesurable dans
      // acquisition_sources puis sur la fiche membre. Les autres /start gardent leur tag.
      const source = webinarStart?.via === 'channel' ? 'channel' : adPayload[1].toLowerCase();
      await (db as any).from('acquisition_sources')
        .insert({ tg_id: Number(msg.from.id), source });
    } catch { /* doublon = premier contact déjà enregistré : c'est le comportement voulu */ }
  }

  // /code — DONNER UN CODE À 6 CHIFFRES à la demande. Indispensable pour l'app ajoutée à l'écran d'accueil :
  // son stockage est séparé de celui du navigateur, donc ni le polling ni le bouton ne l'atteignent, et la
  // personne tourne en boucle entre l'app et Telegram (signalé par un prospect le 13/08). Six chiffres se
  // recopient là où la session est voulue. L'identité est celle de l'expéditeur, authentifiée par Telegram.
  const wantsCode = typeof msg?.text === 'string' && /^\/(code|login)\b/i.test(msg.text.trim());
  if (db && wantsCode && msg?.from?.id && msg.chat?.type === 'private') {
    const u = msg.from;
    try {
      const photoUrl = await fetchAvatar(db, u.id);
      const short = await issueShortCode(db, u, photoUrl);
      const { data: lrow } = await (db as any).from('members').select('locale').eq('tg_id', u.id).limit(1);
      const loc = asLocale(lrow?.[0]?.locale);
      const token = process.env.TELEGRAM_BOT_TOKEN;
      if (token && short) {
        await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(4000),
          body: JSON.stringify({ chat_id: u.id, text: LOGIN_CODE_MSG[loc].replace('%s', short), parse_mode: 'HTML' }),
        }).catch(() => {});
      }
    } catch (e) {
      console.error('[telegram] short login code failed:', (e as { message?: string })?.message ?? e);
    }
  }

  // 🤖 BOÎTE DE RÉCEPTION DU BOT — tout DM privé qui n'est PAS un /start de login : enregistré
  // (member_actions kind='bot_reply' → fil BOT ACTIVITY de l'admin, réponse via le bot possible)
  // + UN accusé de réception routant vers l'humain, dédupliqué 6 h (anti-spam).
  // `wantsCode` exclu comme les /start : une demande de code est une commande, pas un message pour le
  // support — sans ça chaque /code déclencherait un accusé de réception et une carte dans BOT ACTIVITY.
  // UN ADMIN QUI ÉCRIT AU BOT n'est pas un client (30/09/2026, vécu : Mathieu a tapé sa réponse à un prospect dans
  // la conversation du bot sans « Répondre » sur la carte → le bot lui a renvoyé « this bot doesn't answer
  // questions » et s'est créé une carte à lui-même, et le prospect n'a rien reçu). Les gestes d'admin reconnus
  // (réponse à une carte, « # … ») sont traités plus haut ; ici on rappelle juste le mode d'emploi.
  const adminSender = db && msg?.from && msg.chat?.type === 'private' && !startPayload && !wantsCode && !(typeof msg.text === 'string' && msg.text.startsWith('/'))
    ? (await adminTgIds()).includes(Number(msg.from.id)) : false;
  if (adminSender) {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (token) {
      await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(4000),
        body: JSON.stringify({ chat_id: msg.chat.id, reply_to_message_id: msg.message_id, text: 'ℹ️ Ce message n’est parti chez personne.\n\nPour l’envoyer à un client : appui long sur SA carte → Répondre, puis ta version.\nPour m’apprendre une règle : commence par #.' }),
      }).catch(() => {});
    }
    return NextResponse.json({ ok: true });
  }

  if (db && msg?.from && !msg.from.is_bot && msg.chat?.type === 'private' && !startPayload && !wantsCode && !(typeof msg.text === 'string' && msg.text.startsWith('/start'))) {
    try {
      const text = (typeof msg.text === 'string' ? msg.text : typeof msg.caption === 'string' ? msg.caption : '').slice(0, 1500) || '[media]';
      const tgId = Number(msg.from.id);
      const from = msg.from;
      const { data: mrow } = await (db as any).from('members').select('member_no,locale,status,strategy,broker,tg_name,tg_username').eq('tg_id', tgId).limit(1);
      const baseDetail = { text, username: from.username ?? null, name: [from.first_name, from.last_name].filter(Boolean).join(' ') || null };
      const { data: inserted } = await (db as any).from('member_actions').insert({
        tg_id: tgId, member_no: mrow?.[0]?.member_no ?? null, kind: 'bot_reply', status: 'done', done_by: 'telegram', detail: baseDetail,
      }).select('id,created_at');
      const rowId = String((inserted as Array<{ id: string }> | null)?.[0]?.id ?? '');
      const rowAt = String((inserted as Array<{ created_at: string }> | null)?.[0]?.created_at ?? new Date().toISOString());
      // 🧩 UNE PHRASE EN PLUSIEURS MESSAGES (24/10/2026, Mathieu : « si une personne envoie "how" puis "are" puis "you?",
      // il va répondre "me what ?" ») : on laisse la personne finir. La réponse se prépare BOT_BATCH_MS après son
      // message ; si elle a réécrit entre-temps, c'est le traitement de son dernier message qui répond, à tout le paquet.
      after(async () => {
        try {
          await new Promise((r) => setTimeout(r, BOT_BATCH_MS));
          const { data: newer } = await (db as any).from('member_actions').select('id').eq('tg_id', tgId).eq('kind', 'bot_reply').gt('created_at', rowAt).limit(1);
          if (newer?.length) return;
          // le paquet : ses messages depuis notre dernière réponse (10 min au plus), lus ensemble
          const { data: ours } = await (db as any).from('member_actions').select('created_at').eq('tg_id', tgId).eq('kind', 'nudge').eq('status', 'done').order('created_at', { ascending: false }).limit(1);
          const since = new Date(Math.max(Date.parse(String(ours?.[0]?.created_at ?? '1970-01-01')), Date.now() - 10 * 60_000)).toISOString();
          const { data: pack } = await (db as any).from('member_actions').select('id,detail,created_at').eq('tg_id', tgId).eq('kind', 'bot_reply').gt('created_at', since).lte('created_at', rowAt).order('created_at', { ascending: true }).limit(10);
          const packRows = ((pack ?? []) as Array<{ id: string; created_at: string; detail: Record<string, unknown> | null }>);
          const packIds = new Set(packRows.map((r) => String(r.id)));
          const parts = packRows.map((r) => String(r.detail?.text ?? '')).filter((t) => t && t !== '[media]');
          const said = parts.length ? parts.join('\n') : text;
          // ANTI-SPAM ramené de 6 h à 2 h (14/08) : à 6 h, quelqu'un qui repose une question deux heures plus
          // tard n'avait plus RIEN en retour — donc exactement le silence qu'on cherche à supprimer. Deux
          // heures suffisent à ne pas répéter le message dans un même échange, sans laisser une question
          // ultérieure sans réponse. (Compté AVANT le paquet : sinon le 2e message d'une rafale l'annulerait.)
          const firstAt = packRows[0]?.created_at ?? rowAt;
          const { data: recent } = await (db as any).from('member_actions').select('id').eq('tg_id', tgId).eq('kind', 'bot_reply')
            .gte('created_at', new Date(Date.now() - 2 * 3_600_000).toISOString()).lt('created_at', firstAt).limit(1);
          // LES DERNIERS ÉCHANGES (contexte du brouillon) : ceux d'AVANT le paquet.
          const { data: past } = await (db as any).from('member_actions').select('id,kind,detail,created_at').eq('tg_id', tgId).in('kind', ['bot_reply', 'nudge']).eq('status', 'done')
            .lte('created_at', rowAt).order('created_at', { ascending: false }).limit(16);
          const token = process.env.TELEGRAM_BOT_TOKEN;
          const loc = asLocale((mrow?.[0] as { locale?: string } | undefined)?.locale);
          const tgSend = async (payload: Record<string, unknown>) => token ? fetch(`https://api.telegram.org/bot${token}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(4000), body: JSON.stringify({ chat_id: tgId, disable_web_page_preview: true, ...payload }) }).catch(() => null) : null;
          // RÉPONSE (03/09 brouillon, 06/09 autonomie sur les questions simples) — voir lib/member/replyDraft.ts.
          const member = (mrow?.[0] as { member_no?: number | null; locale?: string | null; status?: string | null; strategy?: number | null; broker?: string | null; tg_name?: string | null; tg_username?: string | null } | undefined) ?? null;
          const history = ((past ?? []) as Array<{ id: string; kind: string; detail: Record<string, unknown> | null }>).filter((h) => !packIds.has(String(h.id))).slice(0, 6).reverse()
            .map((h) => ({ from: h.kind === 'bot_reply' ? 'member' as const : 'algoria' as const, text: String(h.detail?.text ?? h.detail?.note ?? '') }))
            .filter((h) => h.text);
          const outcome = said === '[media]' ? null : await draftReply({ text: said, locale: member?.locale, member, history, tgId });
          const draft = outcome?.draft ?? null;
          // GARDE-FOUS DU MODE AUTONOME : question jugée simple, mode ON, et pas plus d'UNE réponse automatique
          // par 10 min ni de TROIS par 24 h pour la même personne — au-delà, c'est une conversation, donc Mathieu.
          let autoOk = Boolean(draft?.auto) && AUTOREPLY_ON && !!token;
          if (autoOk) {
            const day = new Date(Date.now() - 24 * 3_600_000).toISOString();
            const { data: autos } = await (db as any).from('member_actions').select('created_at').eq('tg_id', tgId).eq('kind', 'nudge').eq('status', 'done').eq('detail->>via' as never, 'auto-reply' as never).gte('created_at', day);
            const list = (autos ?? []) as Array<{ created_at: string }>;
            if (list.length >= 3 || list.some((a) => Date.now() - Date.parse(a.created_at) < 10 * 60_000)) autoOk = false;
          }
          let autoMessageId: number | null = null;
          if (autoOk && draft) {
            const r = await tgSend({ text: draft.text });
            const j = r?.ok ? ((await r.json().catch(() => ({}))) as { result?: { message_id?: number } }) : null;
            autoMessageId = Number(j?.result?.message_id) || null;
            if (autoMessageId) {
              await (db as any).from('member_actions').insert({ tg_id: tgId, member_no: member?.member_no ?? null, kind: 'nudge', status: 'done', done_by: 'bot', detail: { via: 'auto-reply', note: 'AI auto-reply (simple question)', text: draft.text } });
            } else autoOk = false; // Telegram a refusé → on retombe sur le brouillon à valider
          }
          if (!autoOk && token && !recent?.length && !draft?.spam) {
            // ACCUSÉ DE RÉCEPTION (route vers l'humain) — seulement quand la réponse n'est pas partie seule
            await tgSend({ text: INBOX_ACK[loc], reply_markup: { inline_keyboard: [[{ text: INBOX_ACK_BTN[loc], url: SUPPORT_TG_URL }]] } });
          }
          if (draft?.spam) {
            // SPAM (29/09/2026, décision Mathieu : « on ignore ») : ni accusé de réception, ni notification ; la ligne
            // reste en base, marquée, pour que Mathieu puisse vérifier qu'aucun vrai message n'y est tombé.
            if (rowId) await (db as any).from('member_actions').update({ detail: { ...baseDetail, ...(outcome ? draftTraceDetail(outcome.trace) : {}), draft_intent: 'spam' } }).eq('id', rowId);
            return;
          }
          // 27/10/2026 : le modèle réellement renvoyé par l'API (plus l'étiquette « haiku »), et la trace même
          // quand il n'y a pas de brouillon envoyable. Un média seul n'a pas appelé le modèle : rien à tracer.
          if (rowId && outcome) {
            await (db as any).from('member_actions').update({ detail: { ...baseDetail, ...draftTraceDetail(outcome.trace), ...(draft ? { draft: draft.text, draft_intent: draft.auto ? 'simple' : 'human', ...(autoOk && autoMessageId ? { auto_sent_at: new Date().toISOString(), auto_message_id: autoMessageId } : {}) } : {}) } }).eq('id', rowId);
          }
          // Le propriétaire voit tout : le message (tout le paquet), et soit la réponse partie (avec « Supprimer »),
          // soit le brouillon à valider (« Envoyer » / « Écarter »).
          const who = from.username ? `@${from.username}` : from.first_name ?? 'quelqu’un';
          if (autoOk && draft) {
            await notifyOwner({
              title: `🤖 Réponse automatique à ${who}`,
              lines: [said.slice(0, 300), '', '↳ ' + draft.text],
              path: '/', tag: 'owner-inbox',
              ...(rowId ? { buttons: [{ text: '↩️ Supprimer la réponse', data: `ru:${rowId}` }] } : {}),
            });
          } else {
            await notifyOwner({
              title: `💬 ${who} a écrit au bot`,
              lines: [said.slice(0, 300), ...(draft ? ['', '✍️ Réponse proposée :', draft.text] : [])],
              path: '/', tag: 'owner-inbox',
              ...(draft && rowId ? { buttons: [{ text: '✅ Envoyer la réponse', data: `rd:${rowId}` }, { text: '🗑 Écarter', data: `rx:${rowId}` }] } : {}),
            });
          }
        } catch (e) {
          console.error('[telegram] bot inbox reply failed:', (e as { message?: string })?.message ?? e);
        }
      });
    } catch (e) {
      console.error('[telegram] bot inbox failed:', (e as { message?: string })?.message ?? e);
    }
  }

  // Toujours 200 : Telegram retente sinon, et on ne veut pas de boucle de retry sur un update qu'on ignore.
  return NextResponse.json({ ok: true });
}

/** Health check (GET) — vérifie le déploiement + la présence des env, sans rien divulguer. */
export async function GET() {
  return NextResponse.json({
    ok: true,
    env: {
      webhook_secret: !!process.env.TELEGRAM_WEBHOOK_SECRET,
      service_key: !!process.env.SUPABASE_SERVICE_KEY,
      bot_token: !!process.env.TELEGRAM_BOT_TOKEN, // requis pour les photos de profil
    },
  });
}

// ── 🚪 l'interrupteur auto-accept depuis le bot (29/10/2026, lib/member/joinSwitch.ts) ──
async function tgCall(method: string, payload: Record<string, unknown>): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return;
  await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(5000), body: JSON.stringify(payload) }).catch(() => null);
}
const whoOf = (u: { id?: number; username?: string; first_name?: string } | undefined) => (u?.username ? `@${u.username}` : u?.first_name || String(u?.id ?? '?'));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function handleJoinSwitchText(db: any, msg: any): Promise<boolean> {
  const action = parseJoinSwitch(msg.text);
  if (!action) return false;
  const who = await canToggleJoins(Number(msg.from.id));
  if (!who.ok) return false; // pas autorisé : le message suit son chemin habituel, rien n'est révélé
  const by = `${whoOf(msg.from)} (bot)`;
  const s = await joinSwitch(db, action, by);
  if (action !== 'get' && !who.admin) await noteJoinSwitch(whoOf(msg.from), s, action);
  await tgCall('sendMessage', { chat_id: msg.chat.id, ...joinSwitchMessage(s, action === 'get' ? undefined : action) });
  return true;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function handleJoinSwitchCallback(db: any, cq: any): Promise<void> {
  const action = String(cq.data).slice(JOIN_SWITCH_CB.length);
  if (action !== 'on' && action !== 'off' && action !== 'get') return;
  const who = await canToggleJoins(Number(cq.from?.id));
  if (!who.ok || cq.message?.chat?.type !== 'private') { await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'Not allowed.' }); return; }
  const s = await joinSwitch(db, action, `${whoOf(cq.from)} (bot)`);
  if (action !== 'get' && !who.admin) await noteJoinSwitch(whoOf(cq.from), s, action);
  await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: action === 'get' ? 'Updated' : action === 'on' ? 'Auto-accept ON' : 'Auto-accept OFF' });
  await tgCall('editMessageText', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, ...joinSwitchMessage(s, action === 'get' ? undefined : action) });
}
