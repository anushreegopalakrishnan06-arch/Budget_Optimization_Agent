'use strict';

/**
 * Minimal RFC 4180 CSV reader/writer. The supplied files use quoted cells with
 * embedded commas and newlines, so a character scanner is used instead of split().
 */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch !== '\r') {
      cell += ch;
    }
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.length > 1 || (r.length === 1 && r[0] !== ''));
}

function parseCsvObjects(text) {
  const rows = parseCsv(text);
  if (!rows.length) return [];
  const header = rows[0];
  return rows.slice(1).map((r) => {
    const out = {};
    header.forEach((h, i) => {
      out[h] = r[i] === undefined ? '' : r[i];
    });
    return out;
  });
}

function escapeCell(value) {
  const s = value === null || value === undefined ? '' : String(value);
  if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

function writeCsv(header, records) {
  const lines = [header.map(escapeCell).join(',')];
  for (const rec of records) {
    lines.push(header.map((h) => escapeCell(rec[h])).join(','));
  }
  return lines.join('\n') + '\n';
}

module.exports = { parseCsv, parseCsvObjects, writeCsv, escapeCell };
