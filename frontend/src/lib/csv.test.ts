import { describe, expect, it } from 'vitest'
import { CsvError, parseCsv, parseCsvRecords } from './csv'

describe('parseCsv', () => {
  it('reads a simple table', () => {
    const table = parseCsv('a,b\n1,2\n3,4\n')
    expect(table.header).toEqual(['a', 'b'])
    expect(table.rows).toEqual([
      ['1', '2'],
      ['3', '4'],
    ])
  })

  it('keeps commas inside quoted fields', () => {
    const table = parseCsv('a,b\n"x,y",z\n')
    expect(table.rows).toEqual([['x,y', 'z']])
  })

  it('unescapes doubled quotes', () => {
    const table = parseCsv('a\n"he said ""hi"""\n')
    expect(table.rows).toEqual([['he said "hi"']])
  })

  it('keeps JSON documents intact, including embedded quotes', () => {
    const json = '[{"ad_variant_id":"ad_09","scope":{"scope_id":"scope_1379"},"allocation_usd":125.0}]'
    const table = parseCsv(`case_id,allocations_json\ncase_36,"${json.replace(/"/g, '""')}"\n`)
    expect(table.rows[0]?.[1]).toBe(json)
  })

  it('supports newlines inside quoted fields', () => {
    const table = parseCsv('a,b\n"line one\nline two",z\n')
    expect(table.rows).toEqual([['line one\nline two', 'z']])
  })

  it('handles CRLF line endings and a byte order mark', () => {
    const table = parseCsv('\ufeffa,b\r\n1,2\r\n')
    expect(table.header).toEqual(['a', 'b'])
    expect(table.rows).toEqual([['1', '2']])
  })

  it('keeps empty fields and a missing trailing newline', () => {
    const table = parseCsv('a,b,c\n1,,3')
    expect(table.rows).toEqual([['1', '', '3']])
  })

  it('rejects a truncated quoted field instead of silently truncating data', () => {
    expect(() => parseCsv('a,b\n"unterminated,2\n')).toThrow(CsvError)
  })

  it('rejects an empty document', () => {
    expect(() => parseCsv('')).toThrow(CsvError)
  })
})

describe('parseCsvRecords', () => {
  it('maps cells onto header names and pads short rows', () => {
    const { records } = parseCsvRecords('a,b\n1\n')
    expect(records).toEqual([{ a: '1', b: '' }])
  })
})
