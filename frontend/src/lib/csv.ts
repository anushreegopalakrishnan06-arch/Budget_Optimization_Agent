/**
 * Minimal RFC 4180 CSV reader.
 *
 * The scored artifacts are machine-written CSVs that embed whole JSON
 * documents, so fields routinely contain double quotes, commas and currency
 * separators. Splitting on commas would corrupt them; this parser tracks
 * quoting state instead. No third-party parser is required, which keeps the
 * read path auditable and dependency-free.
 */

export interface CsvTable {
  header: string[]
  rows: string[][]
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

export function parseCsv(input: string): CsvTable {
  const text = stripBom(input)
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  let fieldStarted = false

  const endField = () => {
    row.push(field)
    field = ''
    fieldStarted = false
  }
  const endRow = () => {
    endField()
    rows.push(row)
    row = []
  }

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }

    if (ch === '"' && !fieldStarted) {
      inQuotes = true
      fieldStarted = true
      continue
    }
    if (ch === ',') {
      endField()
      continue
    }
    if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1
      endRow()
      continue
    }
    if (ch === '\n') {
      endRow()
      continue
    }
    field += ch
    fieldStarted = true
  }

  const unterminatedQuote = inQuotes

  // A file that ends without a trailing newline still has a final field/row.
  if (field.length > 0 || fieldStarted || row.length > 0) {
    endRow()
  }

  // Drop a single trailing empty row produced by a final newline.
  while (rows.length > 0) {
    const last = rows[rows.length - 1]!
    if (last.length === 1 && last[0] === '') rows.pop()
    else break
  }

  if (unterminatedQuote) {
    throw new CsvError('CSV ends inside a quoted field; the file looks truncated.')
  }
  if (rows.length === 0) {
    throw new CsvError('CSV is empty.')
  }

  return { header: rows[0]!, rows: rows.slice(1) }
}

export class CsvError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CsvError'
  }
}

/** Maps rows onto their header names. Extra cells are kept, short rows are padded. */
export function parseCsvRecords(input: string): { header: string[]; records: Record<string, string>[] } {
  const { header, rows } = parseCsv(input)
  const records = rows.map((cells) => {
    const record: Record<string, string> = {}
    header.forEach((key, index) => {
      record[key] = cells[index] ?? ''
    })
    return record
  })
  return { header, records }
}
