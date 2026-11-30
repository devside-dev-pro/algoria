'use client';
// DEPOSITS — le registre des dépôts broker : la source du bilan de fin de mois
// Découpé depuis app/admin/page.tsx (03/09/2026) : un fichier par onglet, l’état et les handlers restent
// dans useAdminState (app/admin/_state.tsx) et arrivent ici par contexte.
import { useEffect, useState } from 'react';
import { toast } from '@/components/admin/Dialog';
import { BROKERS } from '@/lib/member/brokers';
import { useAdmin } from '../_state';
import { Kpi, dangerBtn, dimP, goldBtn, inp, miniBtn, okBtn, secH } from '../_shared';

export function DepositsTab() {
  const { exportSheetCsv, copySheet, addDeposit, busy, copyBrokerLink, countrySelect, deleteDeposit, depAmount, depBroker, depCom, depComAuto, depDate, depDateOf, depNote, depTg, depNature, setDepNature, depTotals, deposits, editDepositAmount, editDepositCom, exportCsv, input, legalOf, liveNoDeposit, monthDeps, monthLabel, nameOf, nextYm, planAmount, planCopied, planExcluded, planRanking, planTg, post, rows, setDeposits, setDepAmount, setDepBroker, setDepCom, setDepDate, setDepNote, setDepTg, setPlanAmount, setPlanTg, shiftMonth, ym } = useAdmin();
  // POINTAGE DES COMMISSIONS (01/10/2026, demande Mathieu : « quand je clique sur received ça charge longtemps »).
  // L'ancien bouton passait par post() : tous les boutons de l'admin grisés, puis rechargement COMPLET de
  // l'admin (membres, actions, relances…) après chaque clic — insupportable sur 50 lignes à pointer.
  // Ici : la ligne change d'état TOUT DE SUITE à l'écran, l'enregistrement part en arrière-plan, et seule une
  // erreur la remet comme avant (avec un message). Rien d'autre n'est rechargé.
  const [onlyTodo, setOnlyTodo] = useState(false);
  const [sheetAppend, setSheetAppend] = useState<{ running: boolean; text: string | null; error: boolean }>({ running: false, text: null, error: false });
  useEffect(() => { setSheetAppend((s) => (s.text || s.error ? { running: false, text: null, error: false } : s)); }, [ym]);
  const appendMissingRows = () => {
    setSheetAppend({ running: true, text: null, error: false });
    void fetch('/api/member/admin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ appendDepositSheet: { ym } }) })
      .then(async (r) => {
        const j = (await r.json().catch(() => ({}))) as { error?: string; ok?: boolean; added?: number; already?: number; skippedNoLogin?: number; created?: boolean };
        if (!r.ok || j.ok === false || j.error) throw new Error(j.error ?? `HTTP ${r.status}`);
        const created = j.created ? 'Onglet créé. ' : '';
        setSheetAppend({
          running: false,
          error: false,
          text: `${created}${ym} — ${j.added ?? 0} lignes ajoutées, ${j.already ?? 0} déjà présentes, ${j.skippedNoLogin ?? 0} ignorées : sans login`,
        });
      })
      .catch((e) => {
        const text = (e as Error).message || 'erreur';
        setSheetAppend({ running: false, error: true, text });
        toast(`⚠ ${text}`, 'error');
      });
  };
  const [saving, setSaving] = useState<Record<string, boolean>>({});
  const setComStatus = (d: (typeof deposits)[number], comStatus: 'pending' | 'received' | 'canceled') => {
    const prev = d.detail;
    const patch = (det: typeof prev) => ({ ...(det ?? {}), commission_status: comStatus });
    setDeposits((list) => list.map((x) => (x.id === d.id ? { ...x, detail: patch(x.detail) } : x)));
    setSaving((m) => ({ ...m, [d.id]: true }));
    void fetch('/api/member/admin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ updateDeposit: { id: d.id, comStatus } }) })
      .then(async (r) => {
        const j = (await r.json().catch(() => ({}))) as { error?: string };
        if (!r.ok || j.error) throw new Error(j.error ?? `HTTP ${r.status}`);
      })
      .catch((e) => {
        setDeposits((list) => list.map((x) => (x.id === d.id ? { ...x, detail: prev } : x)));
        toast(`⚠ not saved: ${(e as Error).message}`, 'error');
      })
      .finally(() => setSaving((m) => { const n = { ...m }; delete n[d.id]; return n; }));
  };
  const comSt = (d: (typeof deposits)[number]) => String(d.detail?.commission_status ?? 'pending');
  const todoCount = monthDeps.filter((d) => d.detail?.nature !== 'direct' && comSt(d) === 'pending').length;
  const checkedCount = monthDeps.filter((d) => d.detail?.nature !== 'direct' && comSt(d) !== 'pending').length;
  const shownDeps = onlyTodo ? monthDeps.filter((d) => comSt(d) === 'pending') : monthDeps;
  return (
          <>
            {/* filet de sécurité : LIVE sans ligne de dépôt — cliquer pré-remplit le formulaire ci-dessous */}
            {liveNoDeposit.length > 0 && (
              <section className="panel" style={{ padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 8, border: '1px solid rgba(255,138,92,.45)' }}>
                <h2 style={{ ...secH, color: '#ff8a5c' }}>⚠ LIVE, NO DEPOSIT LOGGED · {liveNoDeposit.length}</h2>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {liveNoDeposit.map((r) => (
                    <button
                      key={r.tg_id}
                      onClick={() => { setDepTg(String(r.tg_id)); if (r.broker) setDepBroker(r.broker); depComAuto.current = true; }}
                      title="prefills the form below — enter the validated amount and hit + ADD"
                      className="mono"
                      style={{ fontSize: 11, padding: '5px 10px', borderRadius: 8, border: '1px solid var(--border)', background: 'rgba(10,17,31,.7)', color: 'var(--text)', cursor: 'pointer' }}
                    >
                      #{r.member_no} {r.tg_username ? '@' + r.tg_username : (r.tg_name ?? '')}{r.broker ? ` · ${r.broker.toUpperCase()}` : ''}
                    </button>
                  ))}
                </div>
              </section>
            )}
            {/* saisie : une ligne dès qu'un dépôt est constaté chez le broker partenaire */}
            <section className="panel" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
              <h2 style={secH}>LOG A DEPOSIT</h2>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <select
                  value={depTg}
                  onChange={(e) => {
                    setDepTg(e.target.value);
                    const m = rows.find((r) => String(r.tg_id) === e.target.value);
                    if (m?.broker) setDepBroker(m.broker);
                  }}
                  style={{ ...inp, width: 210 }}
                >
                  <option value="">member…</option>
                  {[...rows].sort((a, b) => a.member_no - b.member_no).map((r) => (
                    <option key={r.tg_id} value={String(r.tg_id)}>#{r.member_no} {r.tg_username ? '@' + r.tg_username : (r.tg_name ?? '')}</option>
                  ))}
                </select>
                {/* liste déroulante des 5 brokers partenaires (fini la saisie à la main) — pré-remplie avec le
                    broker principal du membre au choix du membre ; PENSER à la changer pour le dépôt d'un
                    2e compte (multi-stratégies). Valeur legacy hors liste conservée en option pour l'édition. */}
                {/* LA NATURE D'ABORD : elle change ce que les champs suivants VEULENT DIRE, donc elle doit
                    se choisir avant de les remplir. En accès direct, le dépôt et le broker n'existent pas
                    — les afficher inviterait à inventer un montant, ce qui était exactement l'ancien
                    contournement (faux dépôt de 50 $ pour pouvoir noter un paiement de 200 $). */}
                <div style={{ display: 'inline-flex', gap: 2, padding: 2, borderRadius: 9, border: '1px solid var(--border)', background: 'rgba(10,17,31,.6)' }}>
                  {([['broker', '💼 BROKER DEPOSIT'], ['direct', '💳 DIRECT ACCESS']] as const).map(([k, label]) => (
                    <button key={k} type="button" onClick={() => setDepNature(k)} className="mono"
                      style={{ padding: '7px 10px', borderRadius: 7, border: 'none', cursor: 'pointer', fontSize: 10, fontWeight: 800, letterSpacing: 0.4,
                        background: depNature === k ? 'rgba(43,227,245,.14)' : 'transparent', color: depNature === k ? 'var(--cyan)' : 'var(--dim)' }}>
                      {label}
                    </button>
                  ))}
                </div>
                {depNature === 'broker' && (
                  <select value={depBroker} onChange={(e) => setDepBroker(e.target.value)} style={{ ...inp, width: 160 }}>
                    <option value="">broker…</option>
                    {BROKERS.map((b) => <option key={b.key} value={b.key}>{b.name}</option>)}
                    {depBroker && !BROKERS.some((b) => b.key === depBroker) && <option value={depBroker}>{depBroker}</option>}
                  </select>
                )}
                {depNature === 'broker' && <input value={depAmount} onChange={(e) => setDepAmount(e.target.value)} placeholder="deposit $" inputMode="decimal" style={{ ...inp, width: 110 }} />}
                <input value={depCom} onChange={(e) => { setDepCom(e.target.value); depComAuto.current = e.target.value === ''; }}
                  placeholder={depNature === 'direct' ? 'amount received $' : 'expected com $'}
                  title={depNature === 'direct' ? 'ce que le client t\u2019a réellement payé (remise comprise) — encaissé, rien à réclamer' : 'pré-rempli depuis le barème du broker — modifiable, vider le champ pour réactiver l\u2019auto'}
                  inputMode="decimal" style={{ ...inp, width: depNature === 'direct' ? 170 : 140, ...(depNature === 'direct' ? { borderColor: 'rgba(43,227,245,.5)' } : {}) }} />
                <input type="date" value={depDate} onChange={(e) => setDepDate(e.target.value)} style={{ ...inp, width: 150 }} />
                <input value={depNote} onChange={(e) => setDepNote(e.target.value)} placeholder="note (optional)" style={{ ...inp, flex: 1, minWidth: 160 }} />
                {(() => {
                  const missing = !depTg || (depNature === 'direct' ? !Number(depCom) : !Number(depAmount));
                  return <button disabled={busy || missing} onClick={addDeposit} style={{ padding: '10px 18px', borderRadius: 9, border: 'none', fontWeight: 800, cursor: 'pointer', color: '#0b0e14', background: 'linear-gradient(90deg,#2be3f5,#2e8bf0)', opacity: missing ? 0.5 : 1 }}>+ ADD</button>;
                })()}
              </div>
            </section>

            {/* ===== BEST LINK — le tunnel optimisé : budget annoncé → broker le plus rémunérateur.
                Demander au prospect combien il compte investir AVANT de lui envoyer un lien, saisir le
                montant ici, envoyer le lien du haut du classement. Prospect sélectionné → ses brokers
                existants sont retirés du classement (jamais renvoyer quelqu'un là où il a déjà un compte). */}
            <section className="panel" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
              <h2 style={secH}>BEST LINK — WHERE TO SEND A DEPOSIT</h2>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <input value={planAmount} onChange={(e) => setPlanAmount(e.target.value)} placeholder="planned deposit $" inputMode="decimal" style={{ ...inp, width: 150 }} />
                <select value={planTg} onChange={(e) => setPlanTg(e.target.value)} title="optional — removes the brokers this member already uses" style={{ ...inp, width: 210 }}>
                  <option value="">prospect (optional)…</option>
                  {[...rows].sort((a, b) => a.member_no - b.member_no).map((r) => (
                    <option key={r.tg_id} value={String(r.tg_id)}>#{r.member_no} {r.tg_username ? '@' + r.tg_username : (r.tg_name ?? '')}</option>
                  ))}
                </select>
                {planExcluded.size > 0 && <span className="mono" style={{ fontSize: 10.5, color: 'var(--dim)' }}>already at: {[...planExcluded].map((k) => (BROKERS.find((b) => b.key === k)?.name ?? k)).join(', ')}</span>}
              </div>
              {!Number(planAmount) && <p style={dimP}>Ask the prospect how much he plans to invest, type it above — the ranking tells you which broker link pays the most for that budget.</p>}
              {Number(planAmount) > 0 && planRanking.length === 0 && <p style={dimP}>No commission at this amount on any available broker{Number(planAmount) < 200 ? ' — only RaiseFX pays under $200 (from $100)' : ''}.</p>}
              {planRanking.map(({ key, usd }, i) => {
                const b = BROKERS.find((x) => x.key === key);
                if (!b) return null;
                const top = i === 0;
                const bonus = b.bonus; // capturé : le narrowing TS ne traverse pas les callbacks onClick
                return (
                  <div key={key} style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', padding: '8px 12px', borderRadius: 10, border: `1px solid ${top ? 'color-mix(in srgb, var(--gold) 45%, transparent)' : 'var(--border)'}`, background: top ? 'rgba(240,200,80,.06)' : 'rgba(10,17,31,.55)' }}>
                    <span className="mono" style={{ fontSize: 11, color: top ? 'var(--gold)' : 'var(--dim)', minWidth: 18, fontWeight: 800 }}>{i + 1}.</span>
                    <span style={{ fontSize: 12.5, fontWeight: top ? 800 : 600, color: 'var(--text)' }}>{b.name}</span>
                    {top && <span style={{ fontSize: 9.5, fontWeight: 800, letterSpacing: 0.8, color: 'var(--gold)', border: '1px solid color-mix(in srgb, var(--gold) 40%, transparent)', borderRadius: 6, padding: '2px 7px' }}>BEST</span>}
                    <span className="mono" style={{ fontSize: 12.5, fontWeight: 800, color: 'var(--up)' }}>${usd}</span>
                    {/* code bonus (closing manuel) — clic = copie du CODE seul, à coller dans le DM avec le lien */}
                    {bonus && (
                      <button onClick={() => copyBrokerLink(key + ':code', bonus.code)} title={`${bonus.pct}% deposit bonus — click to copy the code`} className="mono" style={{ ...miniBtn, fontWeight: 800, color: 'var(--gold)' }}>
                        {planCopied === key + ':code' ? '✓ code copied' : `🎁 ${bonus.code}`}
                      </button>
                    )}
                    <span style={{ flex: 1 }} />
                    <button onClick={() => copyBrokerLink(key, b.url)} style={miniBtn}>{planCopied === key ? '✓ copied' : '⧉ copy link'}</button>
                  </div>
                );
              })}
            </section>

            {/* le bilan du mois : navigation ‹ › + totaux + export CSV (Google Sheets / Excel) */}
            <section className="panel" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <button onClick={() => shiftMonth(-1)} style={miniBtn}>‹</button>
                <h2 style={{ ...secH, minWidth: 150, textAlign: 'center' }}>{monthLabel}</h2>
                <button onClick={() => shiftMonth(1)} style={miniBtn}>›</button>
                <span style={{ flex: 1 }} />
                {/* compta : une ligne par compte broker, ressaisies fusionnées — format du Sheet « Dépôts Algoria » */}
                <button disabled={monthDeps.length === 0} onClick={copySheet} style={{ ...goldBtn, opacity: monthDeps.length === 0 ? 0.5 : 1 }}>📋 COPIER POUR LE SHEET COMPTA</button>
                <button disabled={monthDeps.length === 0} onClick={exportSheetCsv} style={{ ...goldBtn, opacity: monthDeps.length === 0 ? 0.5 : 1 }}>⬇ CSV COMPTA</button>
                <button disabled={monthDeps.length === 0} onClick={exportCsv} title="registre brut : une ligne par saisie, ressaisies comprises" style={{ ...goldBtn, background: 'transparent', color: 'var(--dim)', opacity: monthDeps.length === 0 ? 0.5 : 1 }}>⬇ registre brut</button>
                <button disabled={sheetAppend.running} onClick={appendMissingRows} title={`Ajoute au Sheet les dépôts ${ym} dont l'ID Account n'est pas encore dans l'onglet. Ne modifie aucune ligne déjà pointée.`} style={{ ...goldBtn, opacity: sheetAppend.running ? 0.5 : 1 }}>{sheetAppend.running ? 'Ajout…' : 'Ajouter les lignes manquantes'}</button>
              </div>
              {sheetAppend.text && <p className="mono" style={{ ...dimP, color: sheetAppend.error ? '#ff6b8a' : 'var(--text)' }}>{sheetAppend.text}</p>}
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10 }}>
                <Kpi label="DEPOSITS" value={String(monthDeps.length)} accent="var(--cyan)" />
                <Kpi label="DEPOSITED" value={`$${Math.floor(depTotals.deposited)}`} accent="var(--cyan)" />
                <Kpi label="COM RECEIVED" value={`$${Math.floor(depTotals.received)}`} accent="var(--up)" />
                <Kpi label="COM PENDING" value={`$${Math.floor(depTotals.pending)}`} accent="var(--gold)" hot={depTotals.pending > 0} />
                <Kpi label="COM LOST" value={`$${Math.floor(depTotals.lost)}`} accent="#ff6b8a" />
                {/* séparé des commissions broker : encaissé, prix fixe, personne à relancer */}
                <Kpi label="DIRECT ACCESS" value={`$${Math.floor(depTotals.direct)}`} accent="var(--cyan)" />
              </div>
              {monthDeps.length === 0 && <p style={dimP}>No deposits logged for this month yet — add one above as soon as a member funds his broker account.</p>}
              {/* PROGRESSION DU POINTAGE — combien il en reste, et un filtre pour ne voir que ceux-là */}
              {monthDeps.length > 0 && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', padding: '10px 12px', borderRadius: 10, border: '1px solid var(--border)', background: 'rgba(10,17,31,.55)' }}>
                  <span className="mono" style={{ fontSize: 13, fontWeight: 800, color: todoCount ? 'var(--gold)' : 'var(--up)' }}>
                    {todoCount ? `⏳ ${todoCount} to check` : '✓ all checked'}
                  </span>
                  <span className="mono" style={{ fontSize: 11.5, color: 'var(--muted)' }}>✓ {checkedCount} done</span>
                  <div style={{ flex: 1, minWidth: 120, height: 6, borderRadius: 4, background: 'rgba(130,152,190,.18)', overflow: 'hidden' }}>
                    <div style={{ width: `${todoCount + checkedCount ? (checkedCount / (todoCount + checkedCount)) * 100 : 0}%`, height: '100%', background: 'var(--up)', transition: 'width .3s' }} />
                  </div>
                  <button onClick={() => setOnlyTodo((v) => !v)} style={{ ...miniBtn, fontSize: 11, padding: '4px 10px', color: onlyTodo ? 'var(--gold)' : 'var(--muted)', borderColor: onlyTodo ? 'rgba(245,194,74,.5)' : 'var(--border)' }}>
                    {onlyTodo ? '👁 show all' : '⏳ show only to check'}
                  </button>
                </div>
              )}
              {shownDeps.map((d) => {
                const st = comSt(d);
                const stC = st === 'received' ? 'var(--up)' : st === 'canceled' ? '#ff6b8a' : 'var(--gold)';
                // REPÈRE VISUEL : à pointer = liseré doré ; reçue = carte verte ; perdue = carte rouge, estompée
                const card = st === 'received'
                  ? { border: '1px solid rgba(31,216,176,.45)', borderLeft: '5px solid var(--up)', background: 'rgba(31,216,176,.08)' }
                  : st === 'canceled'
                    ? { border: '1px solid rgba(255,107,138,.35)', borderLeft: '5px solid #ff6b8a', background: 'rgba(255,107,138,.06)', opacity: 0.7 }
                    : { border: '1px solid var(--border)', borderLeft: '5px solid var(--gold)', background: 'rgba(10,17,31,.55)' };
                return (
                  <div key={d.id} style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '9px 12px', borderRadius: 10, transition: 'background .2s, opacity .2s', ...card }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                      <span className="mono" style={{ fontSize: 10.5, color: 'var(--dim)', minWidth: 70 }}>{depDateOf(d).slice(0, 10)}</span>
                      {/* la ligne vient d'un mois précédent : sans ce repère, un dépôt de juillet reporté
                          en août ressemble à un dépôt d'août et le bilan devient illisible à la relecture */}
                      {d.detail?.booked_ym && depDateOf(d).slice(0, 7) !== String(d.detail.booked_ym) && (
                        <span className="mono" title={`deposited in ${depDateOf(d).slice(0, 7)}, booked here because the commission was not validated yet`}
                          style={{ fontSize: 9.5, fontWeight: 800, letterSpacing: 0.6, color: 'var(--cyan)', border: '1px solid rgba(43,227,245,.4)', borderRadius: 6, padding: '2px 6px' }}>
                          ↪ FROM {depDateOf(d).slice(0, 7)}
                        </span>
                      )}
                      <span className="mono goldText" style={{ fontWeight: 800, fontSize: 12 }}>#{d.member_no ?? '—'}</span>
                      {/* re-dépôt chez un broker qui a déjà payé sa commission pour ce membre : l'argent
                          compte comme déposé, la com vaut 0 et il n'y a rien à réclamer */}
                      {d.detail?.redeposit === true && (
                        <span className="mono" title="same member, same broker as an earlier deposit — the broker pays its commission once, so this line carries $0 commission"
                          style={{ fontSize: 9.5, fontWeight: 800, letterSpacing: 0.6, color: 'var(--cyan)', border: '1px solid rgba(43,227,245,.4)', borderRadius: 6, padding: '2px 6px' }}>
                          ↻ RE-DEPOSIT
                        </span>
                      )}
                      {/* pas nameOf : sans @username il renvoie #no, déjà affiché juste avant → doublon */}
                      <span style={{ fontSize: 12, color: 'var(--text)' }}>{(() => { const m = rows.find((r) => Number(r.tg_id) === Number(d.tg_id)); return m?.tg_username ? '@' + m.tg_username : (m?.tg_name ?? '—'); })()}</span>
                      {legalOf(d.tg_id) && <span className="mono" style={{ fontSize: 10.5, color: 'var(--gold)' }} title="name on the broker account">🏦 {legalOf(d.tg_id)}</span>}
                      {/* pays : hérité du membre — éditable ICI pour rattraper les dépôts déjà saisis en 2 clics */}
                      {countrySelect(d.tg_id, rows.find((r) => Number(r.tg_id) === Number(d.tg_id))?.country ?? null, rows.find((r) => Number(r.tg_id) === Number(d.tg_id))?.source ?? null)}
                      <span className="mono" style={{ fontSize: 11, color: 'var(--muted)' }}>{(d.detail?.broker ?? '—').toUpperCase()}</span>
                      <button onClick={() => editDepositAmount(d)} title="edit deposit amount (e.g. member deposited in several chunks)" className="mono" style={{ ...miniBtn, fontSize: 12.5, fontWeight: 800, color: 'var(--cyan)' }}>${Number(d.detail?.amount_usd ?? 0)} ✎</button>
                      <span style={{ color: 'var(--dim)', fontSize: 11 }}>→ com</span>
                      <button onClick={() => editDepositCom(d)} title="edit expected commission" className="mono" style={{ ...miniBtn, fontSize: 12, fontWeight: 800, color: 'var(--gold)' }}>${Number(d.detail?.commission_usd ?? 0)} ✎</button>
                      <span style={{ fontSize: 12, fontWeight: 800, letterSpacing: 0.8, color: st === 'pending' ? 'var(--gold)' : '#0b0e14', background: st === 'pending' ? 'transparent' : stC, border: `1px solid color-mix(in srgb, ${stC} 55%, transparent)`, borderRadius: 7, padding: '3px 9px' }}>
                        {st === 'canceled' ? '✗ LOST' : st === 'received' ? '✓ RECEIVED' : '⏳ TO CHECK'}{saving[d.id] ? ' …' : ''}
                      </span>
                      <span style={{ flex: 1 }} />
                      {st !== 'received' && <button disabled={saving[d.id]} onClick={() => setComStatus(d, 'received')} style={okBtn}>✓ RECEIVED</button>}
                      {st !== 'canceled' && <button disabled={saving[d.id]} onClick={() => setComStatus(d, 'canceled')} title="commission fell through (flash withdrawal, broker refusal…)" style={dangerBtn}>✗ LOST</button>}
                      {st !== 'pending' && <button disabled={saving[d.id]} onClick={() => setComStatus(d, 'pending')} title="back to « to check »" style={miniBtn}>↺</button>}
                      {/* REPORT AU MOIS SUIVANT — pour les dépôts dont la com n'est pas encore validée (lot
                          minimum pas atteint). La ligne quitte le bilan de ce mois et réapparaît au suivant,
                          SANS que la date du dépôt soit modifiée. Réversible : le bouton ↩ la ramène. */}
                      {d.detail?.booked_ym ? (
                        <button disabled={busy} onClick={() => post({ updateDeposit: { id: d.id, bookedYm: null } })}
                          title={`reported to ${String(d.detail.booked_ym)} — click to put it back in its real month (${depDateOf(d).slice(0, 7)})`}
                          style={{ ...miniBtn, color: 'var(--gold)' }}>↩ UNDO MOVE</button>
                      ) : (
                        <button disabled={busy} onClick={() => post({ updateDeposit: { id: d.id, bookedYm: nextYm(ym) } })}
                          title={`commission not validated yet (lot not traded) → move this line to ${nextYm(ym)}. The deposit date is NOT changed.`}
                          style={{ ...miniBtn, color: 'var(--cyan)' }}>→ {nextYm(ym)}</button>
                      )}
                      <button disabled={busy} onClick={() => deleteDeposit(d)} title="delete this line (typo)" style={miniBtn}>🗑</button>
                    </div>
                    {d.detail?.note && <div style={{ fontSize: 11, color: 'var(--dim)', paddingLeft: 80 }}>{String(d.detail.note)}</div>}
                  </div>
                );
              })}
            </section>
          </>
  );
}
