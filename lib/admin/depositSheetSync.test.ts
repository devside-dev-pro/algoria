// Ajout seul vers le Sheet « Dépôts Algoria ». Aucun appel Google : le client Sheets est en mémoire.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { SHEET_HEADER, type SheetRow } from './depositSheet';
import { APPEND_NOTE, lastNonEmptyRow, normalizeAccountId, planDepositAppend } from './depositSheetAppend';
import {
  applyDepositAppend,
  missingDepositSheetConfigError,
  readDepositSheetEnv,
  syncDepositsYmLoose,
  type SheetsGateway,
} from './depositSheetSync';

const TAB = 'Dépôts Novembre 2026';
const ENV_KEYS = ['DEPOSITS_SHEET_ID', 'GOOGLE_SERVICE_ACCOUNT_EMAIL', 'GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY', 'DEPOSITS_SHEET_TAB_PREFIX'] as const;
const READY = {
  DEPOSITS_SHEET_ID: 'sheet-test',
  GOOGLE_SERVICE_ACCOUNT_EMAIL: 'sheet-sync@test.invalid',
  GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY: 'not-a-real-private-key',
};

function sheetRow(over: Partial<SheetRow>): SheetRow {
  const row: SheetRow = {
    name: 'Nouveau', account: '0', broker: 'RaiseFX', date: '02/11/2026', deposit: '200$', country: 'FR',
    commission: 'NE_PAS_COPIER', note: 'NE_PAS_COPIER', cpa: true, sortKey: '2026-11-02',
  };
  return { ...row, ...over };
}

type Write =
  | { op: 'addSheet'; tab: string }
  | { op: 'write'; tab: string; startRow: number; rows: string[][] }
  | { op: 'cpa'; tab: string; startRow: number; endRow: number; column: number };

function memorySheets(initial: Record<string, string[][]>, opts?: { checkbox?: boolean }) {
  const tabs = new Map<string, string[][]>(Object.entries(initial).map(([title, rows]) => [title, rows.map((row) => row.map((cell) => String(cell)))]));
  const writes: Write[] = [];
  const appended = new Map<string, { start: number; end: number }>();
  let seq = 10;
  const sheets: SheetsGateway = {
    async listTabs() {
      return [...tabs.keys()].map((title, i) => ({ title, sheetId: i + 1 }));
    },
    async addSheet(title) {
      if (tabs.has(title)) throw new Error(`addSheet sur un onglet déjà présent : ${title}`);
      tabs.set(title, []);
      writes.push({ op: 'addSheet', tab: title });
      return ++seq;
    },
    async getValues(tab) {
      const grid = tabs.get(tab);
      if (!grid) throw new Error(`getValues onglet absent : ${tab}`);
      return grid.map((row) => row.slice());
    },
    async cpaIsCheckbox() { return opts?.checkbox === true; },
    async writeRows(tab, startRow, rows) {
      const grid = tabs.get(tab);
      if (!grid) throw new Error(`writeRows onglet absent : ${tab}`);
      const next = lastNonEmptyRow(grid) + 1;
      if (startRow !== next) throw new Error(`écriture ligne ${startRow}, prochaine ligne vide ${next}`);
      for (let i = 0; i < rows.length; i++) {
        const idx = startRow - 1 + i;
        const prev = grid[idx];
        if (prev && prev.some((cell) => cell.trim() !== '')) throw new Error(`écrasement ligne ${idx + 1}`);
        grid[idx] = rows[i].slice();
      }
      writes.push({ op: 'write', tab, startRow, rows: rows.map((row) => row.slice()) });
      appended.set(tab, { start: startRow, end: startRow + rows.length - 1 });
    },
    async setCpaUnchecked(tab, startRow, endRow, column) {
      const grid = tabs.get(tab);
      const span = appended.get(tab);
      if (!grid || !span || startRow < span.start || endRow > span.end) {
        throw new Error(`CPA hors des lignes ajoutées (${startRow}-${endRow})`);
      }
      for (let row = startRow; row <= endRow; row++) grid[row - 1][column] = 'FALSE';
      writes.push({ op: 'cpa', tab, startRow, endRow, column });
    },
  };
  return { sheets, writes, tabs };
}

function fakeDb(tables: Record<string, Array<Record<string, unknown>>>) {
  return {
    from(table: string) {
      let rows = (tables[table] ?? []).map((row) => ({ ...row }));
      const api = {
        select() { return api; },
        eq(col: string, val: unknown) {
          rows = rows.filter((row) => row[col] === val);
          return api;
        },
        in(col: string, vals: readonly unknown[]) {
          const allowed = new Set(vals.map((v) => Number(v)));
          rows = rows.filter((row) => allowed.has(Number(row[col])));
          return api;
        },
        order(col: string, opts?: { ascending?: boolean }) {
          const dir = opts?.ascending === false ? -1 : 1;
          rows = [...rows].sort((a, b) => dir * String(a[col] ?? '').localeCompare(String(b[col] ?? '')));
          return api;
        },
        limit(n: number) {
          rows = rows.slice(0, n);
          return api;
        },
        then(onFulfilled?: (value: { data: Array<Record<string, unknown>> }) => unknown, onRejected?: (reason: unknown) => unknown) {
          return Promise.resolve({ data: rows }).then(onFulfilled, onRejected);
        },
      };
      return api;
    },
  };
}

async function withSheetEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string>>, fn: () => Promise<void>): Promise<void> {
  const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) {
    const value = values[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try { await fn(); }
  finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function captureError(fn: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const prev = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.map((a) => String(a)).join(' ')); };
  try { await fn(); }
  finally { console.error = prev; }
  return lines.join('\n');
}

const line = (name: string, account: string, broker: string, date: string, deposit: string, country: string) =>
  [name, account, broker, date, deposit, country, '', APPEND_NOTE, ''];

describe('sync Sheet dépôts en ajout seul', { concurrency: false }, () => {
  test('normalise l’ID Account et ne garde que les comptes absents', () => {
    assert.equal(normalizeAccountId(' 111 222 '), '111222');
    assert.equal(normalizeAccountId(333444), '333444');
    const header = ['Note', 'CPA', 'Name', 'ID Account', 'Broker', 'Date', 'Dépôt', 'Pays', 'Commission'];
    const kept = ['Introuvable', 'TRUE', 'Déjà là', '111 222', 'RaiseFX', '01/11/2026', '100$', 'FR', '40'];
    const plan = planDepositAppend({
      rows: [
        sheetRow({ account: '   ', name: 'Sans' }),
        sheetRow({ account: '111222', name: 'Doublon feuille' }),
        sheetRow({ account: '999 000', name: 'Nouveau' }),
        sheetRow({ account: '999000', name: 'Doublon lot' }),
      ],
      existing: [header, kept],
    });
    assert.equal(plan.ok, true);
    if (!plan.ok) return;
    assert.equal(plan.skippedNoLogin, 1);
    assert.equal(plan.already, 2);
    assert.equal(plan.added, 1);
    assert.equal(plan.createTab, false);
    assert.equal(plan.startRow, 3);
    assert.deepEqual(plan.rows, [[APPEND_NOTE, '', 'Nouveau', '999 000', 'RaiseFX', '02/11/2026', '200$', 'FR', '']]);
    assert.equal(plan.rows[0].includes('NE_PAS_COPIER'), false);
    assert.equal(plan.rows[0].includes('Introuvable'), false);

    const numeric = planDepositAppend({
      rows: [sheetRow({ account: '333444' })],
      existing: [[...SHEET_HEADER], ['N', 333444, 'PU Prime', '03/11/2026', '300$', 'AE', '1', 'ok', 'TRUE']],
    });
    assert.equal(numeric.ok && numeric.added, 0);
    assert.equal(numeric.ok && numeric.already, 1);

    const missingHeader = planDepositAppend({ rows: [sheetRow({ account: '1' })], existing: [['foo', 'bar']] });
    assert.equal(missingHeader.ok, false);

    const created = planDepositAppend({ rows: [sheetRow({ account: '1' })], existing: null });
    assert.equal(created.ok && created.createTab, true);
    assert.equal(created.ok && created.startRow, 1);
    assert.deepEqual(created.ok && created.rows[0], [...SHEET_HEADER]);

    const empty = planDepositAppend({ rows: [], existing: null });
    assert.equal(empty.ok && empty.createTab, false);
    assert.deepEqual(empty.ok && empty.rows, []);
  });

  test('deux lancements n’écrivent que les lignes manquantes, puis plus rien', async () => {
    const existing = ['Hind Client', '111 222', 'RaiseFX', '01/11/2026', '200$', 'FR', '50', 'Introuvable', 'TRUE'];
    const mem = memorySheets({ [TAB]: [[...SHEET_HEADER], existing] });
    const before = mem.tabs.get(TAB)!.map((row) => row.slice());
    const db = fakeDb({
      member_actions: [
        { id: 'a', tg_id: 1, kind: 'deposit', status: 'done', created_at: '2026-11-02T08:00:00Z', detail: { broker: 'raisefx', amount_usd: 200, deposited_at: '2026-11-02T08:00:00Z', nature: 'broker' } },
        { id: 'b', tg_id: 2, kind: 'deposit', status: 'done', created_at: '2026-11-03T10:00:00Z', detail: { broker: 'puprime', amount_usd: 300, deposited_at: '2026-11-03T10:00:00Z', nature: 'broker' } },
        { id: 'c', tg_id: 3, kind: 'deposit', status: 'done', created_at: '2026-11-04T10:00:00Z', detail: { broker: 'vtmarkets', amount_usd: 400, deposited_at: '2026-11-04T10:00:00Z', nature: 'broker', commission_status: 'canceled' } },
        { id: 'd', tg_id: 4, kind: 'deposit', status: 'pending', created_at: '2026-11-05T10:00:00Z', detail: { broker: 'raisefx', amount_usd: 999, deposited_at: '2026-11-05T10:00:00Z', nature: 'broker' } },
        { id: 'e', tg_id: 5, kind: 'deposit', status: 'done', created_at: '2026-11-06T10:00:00Z', detail: { nature: 'direct', broker: 'raisefx', amount_usd: 50, deposited_at: '2026-11-06T10:00:00Z' } },
        { id: 'f', tg_id: 6, kind: 'deposit', status: 'done', created_at: '2026-11-01T10:00:00Z', detail: { broker: 'xlence', amount_usd: 150, deposited_at: '2026-11-01T10:00:00Z', nature: 'broker' } },
        { id: 'g', tg_id: 8, kind: 'deposit', status: 'done', created_at: '2026-10-15T10:00:00Z', detail: { broker: 'raisefx', amount_usd: 210, deposited_at: '2026-10-15T10:00:00Z', nature: 'broker', booked_ym: '2026-11' } },
        { id: 'h', tg_id: 9, kind: 'deposit', status: 'done', created_at: '2026-11-10T10:00:00Z', detail: { broker: 'raisefx', amount_usd: 80, deposited_at: '2026-11-10T10:00:00Z', nature: 'broker', booked_ym: '2026-12' } },
        { tg_id: 1, kind: 'connect', status: 'done', created_at: '2026-11-02T07:00:00Z', detail: { broker: 'raisefx', login: '111222' } },
        { tg_id: 2, kind: 'connect', status: 'done', created_at: '2026-11-03T09:00:00Z', detail: { broker: 'puprime', login: '333444' } },
        { tg_id: 3, kind: 'connect', status: 'done', created_at: '2026-11-04T09:00:00Z', detail: { broker: 'vtmarkets', login: '555666' } },
        { tg_id: 4, kind: 'connect', status: 'done', created_at: '2026-11-05T09:00:00Z', detail: { broker: 'raisefx', login: '777888' } },
        { tg_id: 5, kind: 'connect', status: 'done', created_at: '2026-11-06T09:00:00Z', detail: { broker: 'raisefx', login: 'DIRECT1' } },
        { tg_id: 8, kind: 'connect', status: 'done', created_at: '2026-10-15T09:00:00Z', detail: { broker: 'raisefx', login: '424242' } },
        { tg_id: 9, kind: 'connect', status: 'done', created_at: '2026-11-10T09:00:00Z', detail: { broker: 'raisefx', login: '999000' } },
        { tg_id: 2, kind: 'kyc', status: 'done', created_at: '2026-10-01T00:00:00Z', detail: { broker_name: 'Ancien' } },
        { tg_id: 2, kind: 'kyc', status: 'done', created_at: '2026-11-01T00:00:00Z', detail: { broker_name: 'Autre' } },
        { tg_id: 3, kind: 'kyc', status: 'done', created_at: '2026-11-01T00:00:00Z', detail: { broker_name: 'Trois' } },
        { tg_id: 8, kind: 'kyc', status: 'done', created_at: '2026-10-01T00:00:00Z', detail: { broker_name: 'Report Novembre' } },
      ],
      members: [
        { tg_id: 1, tg_name: 'TG One', country: 'FR' },
        { tg_id: 2, tg_name: 'TG Two', country: 'AE' },
        { tg_id: 3, tg_name: 'TG Three', country: 'MA' },
        { tg_id: 6, tg_name: 'Sans Login', country: 'UK' },
        { tg_id: 8, tg_name: 'TG Huit', country: 'BE' },
        { tg_id: 9, tg_name: 'TG Neuf', country: 'QA' },
      ],
    });

    await withSheetEnv(READY, async () => {
      const first = await syncDepositsYmLoose({ db, ym: '2026-11', sheets: mem.sheets });
      assert.equal(first.ok, true);
      if (!first.ok) return;
      assert.equal(first.added, 3);
      assert.equal(first.already, 1);
      assert.equal(first.skippedNoLogin, 1);
      assert.equal(first.created, false);
      assert.deepEqual(mem.writes.map((w) => w.op), ['write']);
      const write = mem.writes[0];
      assert.equal(write.op, 'write');
      assert.equal(write.startRow, 3);
      assert.deepEqual(write.rows, [
        line('Report Novembre', '424242', 'RaiseFX', '15/10/2026', '210$', 'BE'),
        line('Autre', '333444', 'PU Prime', '03/11/2026', '300$', 'AE'),
        line('Trois', '555666', 'VT Markets', '04/11/2026', '400$', 'MA'),
      ]);
      const grid = mem.tabs.get(TAB)!;
      assert.deepEqual(grid.slice(0, before.length), before);
      assert.equal(grid[1][7], 'Introuvable');
      assert.equal(grid[1][8], 'TRUE');
      assert.equal(JSON.stringify(grid).includes('777888'), false);
      assert.equal(JSON.stringify(grid).includes('DIRECT1'), false);
      assert.equal(JSON.stringify(grid).includes('999000'), false);
      assert.equal(JSON.stringify(grid).includes('ANNULÉ'), false);
      assert.equal(JSON.stringify(grid).includes('Reporté'), false);
      assert.equal(JSON.stringify(write.rows).includes('TG Two'), false);

      const second = await syncDepositsYmLoose({ db, ym: '2026-11', sheets: mem.sheets });
      assert.equal(second.ok, true);
      if (!second.ok) return;
      assert.equal(second.added, 0);
      assert.equal(second.already, 4);
      assert.equal(second.skippedNoLogin, 1);
      assert.equal(mem.writes.length, 1);
      assert.deepEqual(mem.tabs.get(TAB)!.slice(0, before.length), before);
    });
  });

  test('un onglet absent reçoit l’en-tête une seule fois', async () => {
    const mem = memorySheets({});
    const row = sheetRow({ account: '42', name: 'Seul' });
    const first = await applyDepositAppend({ tab: TAB, rows: [row], sheets: mem.sheets });
    assert.equal(first.ok && first.created, true);
    assert.equal(first.ok && first.added, 1);
    const grid = mem.tabs.get(TAB)!;
    assert.deepEqual(grid[0], [...SHEET_HEADER]);
    assert.equal(grid[1][1], '42');
    assert.equal(grid[1][7], APPEND_NOTE);
    const parked = mem.writes.length;
    const second = await applyDepositAppend({ tab: TAB, rows: [row], sheets: mem.sheets });
    assert.equal(second.ok && second.added, 0);
    assert.equal(second.ok && second.already, 1);
    assert.equal(second.ok && second.created, false);
    assert.equal(mem.writes.length, parked);
    assert.deepEqual(mem.tabs.get(TAB)![0], [...SHEET_HEADER]);
  });

  test('la case CPA n’est décochée que sur les lignes ajoutées', async () => {
    const existing = ['Hind Client', '111222', 'RaiseFX', '01/11/2026', '200$', 'FR', '50', 'Introuvable', 'TRUE'];
    const mem = memorySheets({ [TAB]: [[...SHEET_HEADER], existing] }, { checkbox: true });
    const result = await applyDepositAppend({ tab: TAB, rows: [sheetRow({ account: '42', name: 'Seul' })], sheets: mem.sheets });
    assert.equal(result.ok && result.added, 1);
    const grid = mem.tabs.get(TAB)!;
    assert.equal(grid[0][8], 'CPA');
    assert.equal(grid[1][8], 'TRUE');
    assert.equal(grid[1][7], 'Introuvable');
    assert.equal(grid[2][8], 'FALSE');
    const write = mem.writes.find((w) => w.op === 'write');
    assert.ok(write && write.op === 'write');
    assert.equal(write.startRow, 3);
    assert.equal(write.rows[0][8], '');
    assert.deepEqual(mem.writes.filter((w) => w.op === 'cpa'), [{ op: 'cpa', tab: TAB, startRow: 3, endRow: 3, column: 8 }]);
  });

  test('un en-tête illisible bloque toute écriture', async () => {
    const mem = memorySheets({ [TAB]: [['foo', 'bar']] });
    const result = await applyDepositAppend({ tab: TAB, rows: [sheetRow({ account: '1' })], sheets: mem.sheets });
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /ID Account/);
    assert.deepEqual(mem.writes, []);
    assert.deepEqual(mem.tabs.get(TAB), [['foo', 'bar']]);
  });

  test('sans configuration : erreur explicite, journalisée, aucune lecture ni écriture', async () => {
    await withSheetEnv({}, async () => {
      assert.equal(readDepositSheetEnv(), null);
      assert.match(missingDepositSheetConfigError(), /DEPOSITS_SHEET_ID/);
      assert.match(missingDepositSheetConfigError(), /GOOGLE_SERVICE_ACCOUNT_EMAIL/);
      assert.match(missingDepositSheetConfigError(), /GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY/);
      let calls = 0;
      const db = { from() { calls += 1; throw new Error('db'); } };
      const sheets: SheetsGateway = {
        async listTabs() { calls += 1; return []; },
        async addSheet() { calls += 1; return 1; },
        async getValues() { calls += 1; return []; },
        async cpaIsCheckbox() { calls += 1; return false; },
        async writeRows() { calls += 1; },
        async setCpaUnchecked() { calls += 1; },
      };
      const logs = await captureError(async () => {
        const result = await syncDepositsYmLoose({ db, ym: '2026-11', sheets });
        assert.equal(result.ok, false);
        if (!result.ok) {
          assert.match(result.error, /DEPOSITS_SHEET_ID/);
          assert.match(result.error, /GOOGLE_SERVICE_ACCOUNT_EMAIL/);
          assert.match(result.error, /GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY/);
          assert.match(result.error, /Aucune ligne/);
        }
      });
      assert.match(logs, /DEPOSITS_SHEET_ID/);
      assert.equal(calls, 0);
    });
  });

  test('une clé de compte de service manquante suffit à refuser l’écriture', async () => {
    await withSheetEnv({
      DEPOSITS_SHEET_ID: 'sheet-test',
      GOOGLE_SERVICE_ACCOUNT_EMAIL: 'sheet-sync@test.invalid',
    }, async () => {
      let calls = 0;
      const db = { from() { calls += 1; throw new Error('db'); } };
      const logs = await captureError(async () => {
        const result = await syncDepositsYmLoose({ db, ym: '2026-11', sheets: memorySheets({}).sheets });
        assert.equal(result.ok, false);
        if (!result.ok) {
          assert.match(result.error, /GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY/);
          assert.equal(result.error.includes('DEPOSITS_SHEET_ID'), false);
        }
      });
      assert.match(logs, /GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY/);
      assert.equal(calls, 0);
    });
  });
});
