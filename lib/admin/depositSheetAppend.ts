// Ajout seul vers l'onglet du mois. Le calcul des lignes manquantes est pur :
// aucune lecture Google, aucun effacement, aucun réordonnancement.
import { SHEET_HEADER, type SheetRow } from './depositSheet';

/** Note écrite sur chaque ligne ajoutée. Les notes déjà présentes dans l'onglet ne sont pas touchées. */
export const APPEND_NOTE = 'commission à vérifier côté broker';

type HeaderField = 'name' | 'account' | 'broker' | 'date' | 'deposit' | 'country' | 'commission' | 'note' | 'cpa';

export type AppendPlan = {
  ok: true;
  /** true seulement si l'onglet n'existe pas ET qu'il y a au moins une ligne à ajouter. */
  createTab: boolean;
  /** Première ligne 1-based à écrire. 0 s'il n'y a rien à écrire. */
  startRow: number;
  /** Lignes à écrire, en-tête inclus seulement si l'onglet est absent ou vide. */
  rows: string[][];
  added: number;
  already: number;
  skippedNoLogin: number;
  /** Colonne CPA (0-based) dans l'en-tête cible, -1 si absente. */
  cpaIndex: number;
};

export type AppendPlanFailure = { ok: false; error: string };

/** trim, chaîne, sans aucun whitespace. « 111 222 » et 111222 désignent le même compte. */
export function normalizeAccountId(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, '');
}

export function lastNonEmptyRow(values: unknown[][]): number {
  for (let i = values.length - 1; i >= 0; i--) {
    if ((values[i] ?? []).some((cell) => String(cell ?? '').trim() !== '')) return i + 1;
  }
  return 0;
}

function normHeader(value: unknown): string {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/\s+/g, ' ');
}

function fieldOf(header: unknown): HeaderField | null {
  switch (normHeader(header)) {
    case 'name': return 'name';
    case 'id account': return 'account';
    case 'broker': return 'broker';
    case 'date': return 'date';
    case 'depot': return 'deposit';
    case 'pays': return 'country';
    case 'commission': return 'commission';
    case 'note': return 'note';
    case 'cpa': return 'cpa';
    default: return null;
  }
}

function valueFor(field: HeaderField, row: SheetRow): string {
  switch (field) {
    case 'name': return row.name;
    case 'account': return row.account;
    case 'broker': return row.broker;
    case 'date': return row.date;
    case 'deposit': return row.deposit;
    case 'country': return row.country;
    case 'commission': return '';
    case 'note': return APPEND_NOTE;
    case 'cpa': return '';
    default: {
      const neverField: never = field;
      return neverField;
    }
  }
}

function trimHeader(row: unknown[]): unknown[] {
  let end = row.length;
  while (end > 0 && String(row[end - 1] ?? '').trim() === '') end--;
  return row.slice(0, end);
}

function findHeader(values: unknown[][]): { index: number; cells: unknown[] } | null {
  for (let i = 0; i < values.length; i++) {
    const cells = trimHeader(values[i] ?? []);
    if (cells.some((cell) => fieldOf(cell) === 'account')) return { index: i, cells };
  }
  return null;
}

function cellsFor(row: SheetRow, header: readonly unknown[]): string[] {
  return header.map((cell) => {
    const field = fieldOf(cell);
    return field ? valueFor(field, row) : '';
  });
}

/**
 * Lignes à ajouter à la suite de la dernière ligne non vide.
 * `existing === null` : l'onglet n'existe pas. Un tableau vide : l'onglet existe mais n'a aucune valeur.
 */
export function planDepositAppend(input: {
  rows: SheetRow[];
  existing: unknown[][] | null;
}): AppendPlan | AppendPlanFailure {
  const blank: AppendPlan = {
    ok: true, createTab: false, startRow: 0, rows: [], added: 0, already: 0, skippedNoLogin: 0, cpaIndex: SHEET_HEADER.indexOf('CPA'),
  };
  const existing = input.existing;
  const tabMissing = existing === null;
  const grid = existing ?? [];
  const last = lastNonEmptyRow(grid);

  let header: readonly unknown[];
  let headerRow = -1;
  let accountIndex: number;
  if (last === 0) {
    header = SHEET_HEADER;
    accountIndex = SHEET_HEADER.indexOf('ID Account');
  } else {
    const found = findHeader(grid);
    if (!found) {
      return { ok: false, error: 'En-tête « ID Account » introuvable. Aucune ligne écrite.' };
    }
    header = found.cells;
    headerRow = found.index;
    accountIndex = found.cells.findIndex((cell) => fieldOf(cell) === 'account');
  }

  const seen = new Set<string>();
  if (headerRow >= 0) {
    for (let i = 0; i < grid.length; i++) {
      if (i === headerRow) continue;
      const id = normalizeAccountId(grid[i]?.[accountIndex]);
      if (id) seen.add(id);
    }
  }

  const data: string[][] = [];
  let already = 0;
  let skippedNoLogin = 0;
  for (const row of input.rows) {
    const id = normalizeAccountId(row.account);
    if (!id) { skippedNoLogin++; continue; }
    if (seen.has(id)) { already++; continue; }
    seen.add(id);
    data.push(cellsFor(row, header));
  }

  if (data.length === 0) {
    return { ...blank, already, skippedNoLogin, cpaIndex: header.findIndex((cell) => fieldOf(cell) === 'cpa') };
  }

  const includeHeader = last === 0;
  const rows = includeHeader ? [SHEET_HEADER.slice(), ...data] : data;
  return {
    ok: true,
    createTab: tabMissing,
    startRow: last + 1,
    rows,
    added: data.length,
    already,
    skippedNoLogin,
    cpaIndex: header.findIndex((cell) => fieldOf(cell) === 'cpa'),
  };
}
