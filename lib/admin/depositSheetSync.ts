/**
 * Sync « Dépôts Algoria » → Google Sheet, en AJOUT SEUL.
 *
 * On lit l'onglet du mois, et on ajoute après la dernière ligne non vide les dépôts
 * dont l'ID Account n'y est pas encore. Jamais de clear, jamais de réécriture d'une
 * ligne déjà présente, jamais de réordonnancement : les pointages de Hind et Sonia
 * (Commission, CPA, Note, « Introuvable ») restent en place.
 *
 * Env requis — sans eux, erreur explicite journalisée, aucune écriture :
 *   DEPOSITS_SHEET_ID
 *   GOOGLE_SERVICE_ACCOUNT_EMAIL
 *   GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY  (PEM ; \n échappés OK)
 * Optionnel :
 *   DEPOSITS_SHEET_TAB_PREFIX (défaut "Dépôts") — onglet = `${prefix} ${Mois} ${YYYY}`
 *
 * Déclenchement auto (après dépôt, cron) : mois courant Dubai seulement.
 * Le cron des 3 premiers jours ajoute aussi les manquants du mois précédent.
 * L'action admin peut viser le mois affiché.
 */
import { createSign } from 'crypto';
import { buildDepositSheet, type SheetConnect, type SheetDeposit, type SheetRow } from './depositSheet';
import { planDepositAppend, type AppendPlan } from './depositSheetAppend';

const SCOPE = 'https://www.googleapis.com/auth/spreadsheets';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

const MONTH_FR = ['Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin', 'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'];

export type SyncEnv = { sheetId: string; email: string; privateKey: string };

export type SheetTab = { title: string; sheetId: number };

/** Client Sheets injectable (tests). Le client réel n'efface rien et n'écrit qu'une plage vide. */
export type SheetsGateway = {
  listTabs(): Promise<SheetTab[]>;
  addSheet(title: string): Promise<number>;
  getValues(tab: string): Promise<unknown[][]>;
  cpaIsCheckbox(tab: string, columnIndex: number): Promise<boolean>;
  /** Écrit `rows` à partir de la ligne 1-based `startRow`, colonne A. Refuse une plage déjà remplie. */
  writeRows(tab: string, startRow: number, rows: string[][]): Promise<void>;
  /** Case CPA décochée sur les seules lignes [startRow, endRow] (1-based). */
  setCpaUnchecked(tab: string, startRow: number, endRow: number, columnIndex: number): Promise<void>;
};

export type SyncResult =
  | { ok: true; tab: string; ym: string; added: number; already: number; skippedNoLogin: number; created: boolean }
  | { ok: false; error: string };

export function missingDepositSheetConfigError(): string {
  const missing = [
    ['DEPOSITS_SHEET_ID', process.env.DEPOSITS_SHEET_ID],
    ['GOOGLE_SERVICE_ACCOUNT_EMAIL', process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL],
    ['GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY', process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY],
  ].filter(([, value]) => !String(value ?? '').trim()).map(([name]) => name);
  const list = missing.length
    ? missing.join(', ')
    : 'DEPOSITS_SHEET_ID, GOOGLE_SERVICE_ACCOUNT_EMAIL, GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY';
  return `Configuration Google Sheet manquante (${list}). Aucune ligne n'a été écrite.`;
}

export function readDepositSheetEnv(): SyncEnv | null {
  const sheetId = String(process.env.DEPOSITS_SHEET_ID ?? '').trim();
  const email = String(process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL ?? '').trim();
  let privateKey = String(process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY ?? '').trim();
  if (!sheetId || !email || !privateKey) return null;
  privateKey = privateKey.replace(/\\n/g, '\n');
  return { sheetId, email, privateKey };
}

export function dubaiYm(d = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d);
  const y = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  return `${y}-${m}`;
}

export function dubaiDay(d = new Date()): number {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai', day: '2-digit' }).formatToParts(d);
  return Number(parts.find((p) => p.type === 'day')?.value ?? 1);
}

export function tabTitleForYm(ym: string): string {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(ym)) return ym;
  const [y, m] = ym.split('-');
  const prefix = String(process.env.DEPOSITS_SHEET_TAB_PREFIX ?? 'Dépôts').trim() || 'Dépôts';
  return `${prefix} ${MONTH_FR[Number(m) - 1]} ${y}`;
}

function prevYm(ym: string): string {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function b64url(buf: Buffer | string): string {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return b.toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function accessToken(env: SyncEnv): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(JSON.stringify({ iss: env.email, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 }));
  const unsigned = `${header}.${claim}`;
  const sign = createSign('RSA-SHA256');
  sign.update(unsigned);
  sign.end();
  const jwt = `${unsigned}.${b64url(sign.sign(env.privateKey))}`;
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
  });
  if (!res.ok) throw new Error(`google token ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j = (await res.json()) as { access_token?: string };
  if (!j.access_token) throw new Error('google token missing access_token');
  return j.access_token;
}

function quotedRange(tab: string, a1: string): string {
  return `'${tab.replace(/'/g, "''")}'!${a1}`;
}

function columnLetter(index1: number): string {
  let n = index1;
  let s = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function fail(error: string): SyncResult {
  console.error('[deposit-sheet-sync]', error);
  return { ok: false, error };
}

/** Dépôts du mois, avec la même feuille que l'export compta (login, fusion, booked_ym, hors accès direct). */
export async function loadDepositSheetRows(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any,
  ym: string,
): Promise<SheetRow[]> {
  const [{ data: depRows }, { data: connRows }, { data: kycRows }] = await Promise.all([
    db.from('member_actions').select('id,tg_id,detail,created_at').eq('kind', 'deposit').eq('status', 'done').limit(5000),
    db.from('member_actions').select('tg_id,detail,created_at').eq('kind', 'connect').eq('status', 'done').order('created_at', { ascending: true }).limit(5000),
    db.from('member_actions').select('tg_id,detail,created_at').eq('kind', 'kyc').order('created_at', { ascending: false }).limit(5000),
  ]);
  const deposits = (depRows ?? []) as SheetDeposit[];
  const connects = (connRows ?? []) as SheetConnect[];
  const legal = new Map<number, string>();
  for (const k of (kycRows ?? []) as Array<{ tg_id: number; detail?: { broker_name?: string } | null }>) {
    const tg = Number(k.tg_id);
    if (!Number.isFinite(tg) || legal.has(tg)) continue;
    const name = String(k.detail?.broker_name ?? '').trim();
    if (name) legal.set(tg, name);
  }
  const tgIds = [...new Set(deposits.map((d) => Number(d.tg_id)).filter((n) => Number.isFinite(n)))];
  const { data: mems } = tgIds.length
    ? await db.from('members').select('tg_id,tg_name,tg_username,country').in('tg_id', tgIds)
    : { data: [] as unknown[] };
  type Mem = { tg_id: number; tg_name?: string | null; tg_username?: string | null; country?: string | null };
  const byTg = new Map(((mems ?? []) as Mem[]).map((m) => [Number(m.tg_id), m]));
  const nameOf = (tg: number) => {
    const fromKyc = legal.get(Number(tg));
    if (fromKyc) return fromKyc;
    const m = byTg.get(Number(tg));
    if (!m) return `#${tg}`;
    return String(m.tg_name || (m.tg_username ? `@${m.tg_username}` : '') || `#${tg}`).trim() || `#${tg}`;
  };
  const countryOf = (tg: number) => String(byTg.get(Number(tg))?.country ?? '').trim();
  return buildDepositSheet({ deposits, connects, ym, nameOf, countryOf });
}

type ApplyResult =
  | { ok: true; added: number; already: number; skippedNoLogin: number; created: boolean }
  | { ok: false; error: string };

/** Applique un plan d'ajout. N'écrit rien d'autre que les lignes nouvelles (et l'en-tête si l'onglet naît vide). */
export async function applyDepositAppend(input: {
  tab: string;
  rows: SheetRow[];
  sheets: SheetsGateway;
}): Promise<ApplyResult> {
  if (isProtectedHistoricalTab(input.tab)) {
    return { ok: false, error: `Onglet protégé « ${input.tab} » : aucune écriture.` };
  }
  const tabs = await input.sheets.listTabs();
  const known = tabs.some((t) => t.title === input.tab);
  const existing = known ? await input.sheets.getValues(input.tab) : null;
  const plan = planDepositAppend({ rows: input.rows, existing });
  if (!plan.ok) return plan;
  if (plan.rows.length === 0) {
    return { ok: true, added: plan.added, already: plan.already, skippedNoLogin: plan.skippedNoLogin, created: false };
  }
  let created = false;
  if (plan.createTab) {
    await input.sheets.addSheet(input.tab);
    created = true;
  } else {
    const fresh = await input.sheets.getValues(input.tab);
    const again = planDepositAppend({ rows: input.rows, existing: fresh });
    if (!again.ok) return again;
    if (again.startRow !== plan.startRow || JSON.stringify(again.rows) !== JSON.stringify(plan.rows)) {
      return { ok: false, error: 'La feuille a changé pendant la lecture. Aucune ligne écrite, relancez.' };
    }
  }
  await input.sheets.writeRows(input.tab, plan.startRow, plan.rows);
  await patchCpa(input.sheets, input.tab, plan);
  return { ok: true, added: plan.added, already: plan.already, skippedNoLogin: plan.skippedNoLogin, created };
}

async function patchCpa(sheets: SheetsGateway, tab: string, plan: AppendPlan): Promise<void> {
  if (plan.cpaIndex < 0 || plan.added === 0) return;
  let checkbox = false;
  try {
    checkbox = await sheets.cpaIsCheckbox(tab, plan.cpaIndex);
  } catch (e) {
    console.error('[deposit-sheet-sync] lecture CPA', e instanceof Error ? e.message : e);
    return;
  }
  if (!checkbox) return;
  const headerRows = plan.rows.length - plan.added;
  const start = plan.startRow + headerRows;
  const end = start + plan.added - 1;
  try {
    await sheets.setCpaUnchecked(tab, start, end, plan.cpaIndex);
  } catch (e) {
    console.error('[deposit-sheet-sync] CPA non coché non posé', e instanceof Error ? e.message : e);
  }
}

export type SyncLooseInput = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any;
  ym: string;
  sheets?: SheetsGateway;
};

export async function syncDepositsYmLoose(input: SyncLooseInput): Promise<SyncResult> {
  const env = readDepositSheetEnv();
  if (!env) return fail(missingDepositSheetConfigError());
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(input.ym)) return fail(`mois invalide : ${input.ym}`);
  const tab = tabTitleForYm(input.ym);
  if (isProtectedHistoricalTab(tab)) return fail(`Onglet protégé « ${tab} » : aucune écriture.`);
  try {
    const rows = await loadDepositSheetRows(input.db, input.ym);
    const sheets = input.sheets ?? await googleSheets(env);
    const applied = await applyDepositAppend({ tab, rows, sheets });
    if (!applied.ok) return fail(applied.error);
    return {
      ok: true, tab, ym: input.ym,
      added: applied.added, already: applied.already, skippedNoLogin: applied.skippedNoLogin, created: applied.created,
    };
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
}

/** Après addDeposit / updateDeposit — mois courant seulement, pour ne pas verser l'historique dans un onglet clos. */
export function scheduleDepositSheetSync(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any,
  ym: string,
): void {
  const cur = dubaiYm();
  if (ym !== cur) {
    console.log('[deposit-sheet-sync] skip non-current ym', ym, 'cur', cur);
    return;
  }
  void syncDepositsYmLoose({ db, ym }).then((r) => {
    if (r.ok) console.log('[deposit-sheet-sync]', r);
  }).catch((e) => console.error('[deposit-sheet-sync]', e));
}

/** Cron quotidien : mois courant ; J1–J3 aussi les manquants du mois précédent. Ajout seul dans les deux cas. */
export async function syncDepositsCatchUp(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any,
): Promise<{ current: SyncResult; previous?: SyncResult }> {
  const cur = dubaiYm();
  if (!readDepositSheetEnv()) return { current: await syncDepositsYmLoose({ db, ym: cur }) };
  const current = await syncDepositsYmLoose({ db, ym: cur });
  let previous: SyncResult | undefined;
  if (dubaiDay() <= 3) previous = await syncDepositsYmLoose({ db, ym: prevYm(cur) });
  return { current, previous };
}

/** Onglets de travail manuels : on n'y ajoute rien. Le titre standard « Dépôts {Mois} {Année} » n'est pas concerné. */
export function isProtectedHistoricalTab(title: string): boolean {
  const t = title.toLowerCase();
  if (/\bhind\b/.test(t)) return true;
  if (/mathieu/.test(t) && /octobre/.test(t)) return true;
  return false;
}

function valuesUrl(sheetId: string, range: string): string {
  return `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/${encodeURIComponent(range)}`;
}

function hasContent(values: unknown[][] | undefined): boolean {
  return (values ?? []).some((row) => (row ?? []).some((cell) => String(cell ?? '').trim() !== ''));
}

async function googleSheets(env: SyncEnv): Promise<SheetsGateway> {
  const token = await accessToken(env);
  const headers = { Authorization: `Bearer ${token}` };
  const idOf = new Map<string, number>();
  const remember = (tabs: SheetTab[]) => {
    idOf.clear();
    for (const t of tabs) idOf.set(t.title, t.sheetId);
    return tabs;
  };
  const list = async () => {
    const meta = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${env.sheetId}?fields=sheets.properties`, { headers });
    if (!meta.ok) throw new Error(`meta ${meta.status}: ${(await meta.text()).slice(0, 200)}`);
    const j = (await meta.json()) as { sheets?: Array<{ properties?: { title?: string; sheetId?: number } }> };
    return remember((j.sheets ?? []).map((s) => ({ title: String(s.properties?.title ?? ''), sheetId: Number(s.properties?.sheetId ?? 0) })));
  };
  return {
    listTabs: list,
    async addSheet(title) {
      const add = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${env.sheetId}:batchUpdate`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requests: [{ addSheet: { properties: { title } } }] }),
      });
      if (!add.ok) throw new Error(`addSheet ${add.status}: ${(await add.text()).slice(0, 200)}`);
      const j = (await add.json()) as { replies?: Array<{ addSheet?: { properties?: { sheetId?: number } } }> };
      const sheetId = j.replies?.[0]?.addSheet?.properties?.sheetId;
      if (sheetId == null) throw new Error('addSheet sans sheetId');
      idOf.set(title, Number(sheetId));
      return Number(sheetId);
    },
    async getValues(tab) {
      const range = quotedRange(tab, 'A:ZZ');
      const res = await fetch(`${valuesUrl(env.sheetId, range)}?valueRenderOption=FORMATTED_VALUE`, { headers });
      if (!res.ok) throw new Error(`values ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const j = (await res.json()) as { values?: unknown[][] };
      return j.values ?? [];
    },
    async cpaIsCheckbox(tab, columnIndex) {
      if (columnIndex < 0) return false;
      const col = columnLetter(columnIndex + 1);
      const range = quotedRange(tab, `${col}1:${col}25`);
      const fields = 'sheets.data.rowData.values.dataValidation.condition.type';
      const url = `https://sheets.googleapis.com/v4/spreadsheets/${env.sheetId}?includeGridData=true&ranges=${encodeURIComponent(range)}&fields=${encodeURIComponent(fields)}`;
      const res = await fetch(url, { headers });
      if (!res.ok) throw new Error(`dataValidation ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const j = (await res.json()) as {
        sheets?: Array<{ data?: Array<{ rowData?: Array<{ values?: Array<{ dataValidation?: { condition?: { type?: string } } }> }> }> }>;
      };
      for (const sheet of j.sheets ?? []) {
        for (const block of sheet.data ?? []) {
          for (const row of block.rowData ?? []) {
            for (const cell of row.values ?? []) {
              if (cell.dataValidation?.condition?.type === 'BOOLEAN') return true;
            }
          }
        }
      }
      return false;
    },
    async writeRows(tab, startRow, rows) {
      // OVERWRITE borné à la plage vide sous la dernière ligne non vide.
      // Pas de clear. Pas d'INSERT_ROWS : un insert au milieu décalerait les pointages.
      if (rows.length === 0) return;
      const width = Math.max(...rows.map((r) => r.length));
      const endRow = startRow + rows.length - 1;
      const range = quotedRange(tab, `A${startRow}:${columnLetter(width)}${endRow}`);
      const probe = await fetch(`${valuesUrl(env.sheetId, range)}?valueRenderOption=FORMATTED_VALUE`, { headers });
      if (!probe.ok) throw new Error(`probe ${probe.status}: ${(await probe.text()).slice(0, 200)}`);
      const probed = (await probe.json()) as { values?: unknown[][] };
      if (hasContent(probed.values)) throw new Error(`plage ${range} non vide, écriture annulée`);
      const put = await fetch(`${valuesUrl(env.sheetId, range)}?valueInputOption=RAW`, {
        method: 'PUT',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ values: rows }),
      });
      if (!put.ok) throw new Error(`write ${put.status}: ${(await put.text()).slice(0, 200)}`);
    },
    async setCpaUnchecked(tab, startRow, endRow, columnIndex) {
      const sheetId = idOf.get(tab);
      if (sheetId == null) throw new Error(`onglet introuvable pour CPA : ${tab}`);
      const count = endRow - startRow + 1;
      const values = Array.from({ length: count }, () => ({
        values: [{
          userEnteredValue: { boolValue: false },
          dataValidation: { condition: { type: 'BOOLEAN' }, strict: true, showCustomUi: true },
        }],
      }));
      const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${env.sheetId}:batchUpdate`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requests: [{
            updateCells: {
              range: {
                sheetId,
                startRowIndex: startRow - 1,
                endRowIndex: endRow,
                startColumnIndex: columnIndex,
                endColumnIndex: columnIndex + 1,
              },
              rows: values,
              fields: 'userEnteredValue,dataValidation',
            },
          }],
        }),
      });
      if (!res.ok) throw new Error(`cpa ${res.status}: ${(await res.text()).slice(0, 200)}`);
    },
  };
}
