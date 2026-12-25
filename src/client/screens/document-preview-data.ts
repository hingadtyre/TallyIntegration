import { officeArchive } from './document-preview-archive.js';

const rowLimit = 150;
const columnLimit = 26;
const cellLimit = 2048;

export interface Grid {
  rows: { label: string; cells: string[] }[];
  partial: boolean;
}

export interface Sheet {
  name: string;
  read: (signal: AbortSignal) => Promise<Grid>;
}

export function csvGrid(text: string, partial: boolean, delimiter = ','): Grid {
  const rows: Grid['rows'] = [];
  let cells: string[] = [];
  let value = '';
  let quoted = false;
  for (let i = 0; i <= text.length; i++) {
    const char = text[i];
    if (char === undefined && !value && !cells.length && (!text || /[\r\n]$/.test(text))) break;
    if (rows.length >= rowLimit) return { rows, partial: true };
    if (char === '"' && quoted && text[i + 1] === '"') {
      value += '"';
      i++;
    } else if (char === '"' && (quoted || value === '')) {
      quoted = !quoted;
    } else if (char === undefined || (!quoted && [delimiter, '\r', '\n'].includes(char))) {
      if (value.length > cellLimit || cells.length >= columnLimit || quoted) partial = true;
      if (cells.length < columnLimit) cells.push(value.slice(0, cellLimit));
      value = '';
      if (char !== delimiter) {
        rows.push({ label: String(rows.length + 1), cells });
        cells = [];
        if (char === '\r' && text[i + 1] === '\n') i++;
      }
    } else value += char;
  }
  return { rows, partial };
}

export async function wordText(blob: Blob, signal: AbortSignal) {
  const archive = await officeArchive(blob);
  const document = await archive.xml('word/document.xml', 'document', signal);
  const pieces: string[] = [];
  for (const element of document.getElementsByTagName('*')) {
    if (element.localName === 'p' && pieces.length) pieces.push('\n');
    if (element.localName === 'br') pieces.push('\n');
    if (element.localName === 'tab') pieces.push('\t');
    if (element.localName === 't' && !element.childElementCount)
      pieces.push(element.textContent ?? '');
  }
  const text = pieces.join('');
  return { text: text.slice(0, 200_000), partial: text.length > 200_000 };
}

function stringsIn(cell: Element) {
  const parts: string[] = [];
  for (const run of cell.getElementsByTagNameNS('*', 't')) {
    if (!run.childElementCount) parts.push(run.textContent ?? '');
  }
  return parts.join('');
}

function cellText(cell: Element, shared: string[]) {
  const type = cell.getAttribute('t');
  if (type === 'inlineStr') return stringsIn(cell);
  const value = cell.getElementsByTagNameNS('*', 'v')[0]?.textContent;
  if (!value) {
    const formula = cell.getElementsByTagNameNS('*', 'f')[0]?.textContent;
    return formula ? '=' + formula : '';
  }
  if (type === 's') return shared[Number(value)] ?? '';
  if (type === 'b') return value === '1' ? 'TRUE' : 'FALSE';
  return value;
}

function sheetGrid(sheet: Element, shared: string[]): Grid {
  const data = sheet.getElementsByTagNameNS('*', 'sheetData')[0];
  const rows: Grid['rows'] = [];
  let partial = false;
  for (const row of data?.children ?? []) {
    if (row.localName !== 'row') continue;
    if (rows.length >= rowLimit) return { rows, partial: true };
    const cells: string[] = [];
    for (const cell of row.children) {
      if (cell.localName !== 'c') continue;
      const ref = cell.getAttribute('r');
      // Preserve sparse cell positions (B4 must stay under heading B).
      const index = ref
        ? /^[A-Z]\d+$/.test(ref)
          ? ref.charCodeAt(0) - 65
          : columnLimit
        : cells.length;
      if (index >= columnLimit) {
        partial = true;
        continue;
      }
      const value = cellText(cell, shared);
      if (value.length > cellLimit) partial = true;
      cells[index] = value.slice(0, cellLimit);
    }
    rows.push({ label: row.getAttribute('r')?.slice(0, 8) || String(rows.length + 1), cells });
  }
  return { rows, partial };
}

export async function workbook(blob: Blob, signal: AbortSignal): Promise<Sheet[]> {
  const archive = await officeArchive(blob);
  const book = await archive.xml('xl/workbook.xml', 'workbook', signal);
  const rels = await archive.xml('xl/_rels/workbook.xml.rels', 'Relationships', signal);
  const paths = new Map<string, string>();
  for (const rel of rels.children) {
    const target = rel.getAttribute('Target') ?? '';
    const id = rel.getAttribute('Id');
    if (
      id &&
      (!rel.hasAttribute('TargetMode') || rel.getAttribute('TargetMode') === 'Internal') &&
      /^(?:\/xl\/)?worksheets\/[\w.-]+\.xml$/.test(target)
    )
      paths.set(id, target.startsWith('/') ? target.slice(1) : 'xl/' + target);
  }
  const shared: string[] = [];
  if (archive.has('xl/sharedStrings.xml')) {
    const table = await archive.xml('xl/sharedStrings.xml', 'sst', signal);
    for (const item of table.children) if (item.localName === 'si') shared.push(stringsIn(item));
  }
  const sheets: Sheet[] = [];
  for (const sheet of book.getElementsByTagNameNS('*', 'sheet')) {
    const id = Array.from(sheet.attributes).find((attr) => attr.localName === 'id')?.value;
    const path = id && paths.get(id);
    if (!path || !archive.has(path)) continue;
    sheets.push({
      name: sheet.getAttribute('name')?.slice(0, 64) || 'Sheet ' + (sheets.length + 1),
      read: async (abort) => sheetGrid(await archive.xml(path, 'worksheet', abort), shared),
    });
    if (sheets.length > 256) throw new Error('Too many worksheets for preview.');
  }
  if (!sheets.length) throw new Error('No worksheets to preview.');
  return sheets;
}
