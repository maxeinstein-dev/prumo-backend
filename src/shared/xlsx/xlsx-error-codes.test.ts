import { describe, expect, it } from 'vitest';

import { buildXlsx, buildZip, worksheetXml } from './__fixtures__/build-xlsx.js';
import { MAX_CELL_TEXT, readWorkbookSheets } from './workbook.js';
import { XmlScanner } from './xml-scanner.js';

/**
 * P49 ticket 18: every refusal of the .xlsx reader carries its own code, with the same English sentence and status as
 * before (400). The app reads the code (and `params`), never the sentence. Invented workbooks only.
 */

const MAIN_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const SST_HEAD = `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="${MAIN_NS}">`;
const STYLES_HEAD = `<?xml version="1.0" encoding="UTF-8"?><styleSheet xmlns="${MAIN_NS}">`;

/** AppError resets its prototype: the refusal is recognised by its status, code, sentence and params. */
function refusal(code: string, message: string, params?: Record<string, unknown>) {
  return expect.objectContaining({ statusCode: 400, code, message, ...(params === undefined ? {} : { params }) });
}

async function outcomeOf(read: Promise<unknown>): Promise<unknown> {
  return read.then(
    () => {
      throw new Error('expected a refusal');
    },
    (error: unknown) => error,
  );
}

const tab = (name: string) => ({ name, rows: [['a']] });

describe('P49 18: the .xlsx reader refuses with its own code', () => {
  it('a file that is not a zip: XLSX_NOT_A_WORKBOOK', async () => {
    expect(await outcomeOf(readWorkbookSheets(Buffer.from('a;b\n1;2\n')))).toEqual(
      refusal('XLSX_NOT_A_WORKBOOK', 'The file is not an .xlsx workbook (expected a zip archive).'),
    );
  });

  it('a zip that is not a workbook: XLSX_NOT_A_WORKBOOK', async () => {
    const document = buildZip([{ name: 'word/document.xml', data: '<w:document/>' }]);

    expect(await outcomeOf(readWorkbookSheets(document))).toMatchObject({ statusCode: 400, code: 'XLSX_NOT_A_WORKBOOK' });
  });

  it('a damaged archive: XLSX_CORRUPT', async () => {
    const valid = buildXlsx({ sheets: [tab('TESTE')] });

    expect(await outcomeOf(readWorkbookSheets(valid.subarray(0, valid.length - 30)))).toEqual(
      refusal('XLSX_CORRUPT', 'Could not read the .xlsx file.'),
    );
  });

  it('a damaged XML part: XLSX_CORRUPT (the same code as a damaged archive)', async () => {
    const xml = worksheetXml('').replace('</sheetData>', '<row r="1"><c r="A1"><v>1');

    expect(await outcomeOf(readWorkbookSheets(buildXlsx({ sheets: [{ name: 'TESTE', xml }] })))).toEqual(
      refusal('XLSX_CORRUPT', 'Could not read the .xlsx file (damaged XML in xl/worksheets/sheet1.xml).'),
    );
    const scanner = new XmlScanner('<c r=A1>', 'teste.xml');
    expect(() => {
      while (scanner.next()) scanner.attributes(['r']);
    }).toThrow(refusal('XLSX_CORRUPT', 'Could not read the .xlsx file (damaged XML in teste.xml).'));
  });

  it('too large once uncompressed, ZIP64, or too many entries: XLSX_TOO_LARGE', async () => {
    const big = buildXlsx({ sheets: [{ name: 'TESTE', rows: [['a'.repeat(200_000)]] }] });
    expect(await outcomeOf(readWorkbookSheets(big, { maxUncompressedBytes: 100_000 }))).toEqual(
      refusal('XLSX_TOO_LARGE', 'The .xlsx file is too large once uncompressed (limit 0.1 MB).'),
    );

    const zip64 = buildXlsx({
      sheets: [tab('TESTE')],
      files: [{ name: 'xl/worksheets/sheet1.xml', data: worksheetXml(''), declaredSize: 0xffffffff }],
    });
    expect(await outcomeOf(readWorkbookSheets(zip64))).toMatchObject({ statusCode: 400, code: 'XLSX_TOO_LARGE' });

    expect(await outcomeOf(readWorkbookSheets(buildXlsx({ sheets: [tab('TESTE')] }), { maxEntries: 5 }))).toEqual(
      refusal('XLSX_TOO_LARGE', 'The .xlsx file has too many entries (limit 5).'),
    );
  });

  it('too many internal pieces (number formats): XLSX_TOO_LARGE', async () => {
    const formats = '<numFmt numFmtId="200" formatCode="0"/>'.repeat(4_097);
    const buffer = buildXlsx({
      sheets: [tab('TESTE')],
      files: [{ name: 'xl/styles.xml', data: `${STYLES_HEAD}<numFmts>${formats}</numFmts></styleSheet>` }],
    });

    expect(await outcomeOf(readWorkbookSheets(buffer))).toEqual(
      refusal('XLSX_TOO_LARGE', 'The .xlsx file has too many number formats (limit 4,096).'),
    );
  });

  it('more sheets than allowed: XLSX_TOO_MANY_SHEETS with params.max', async () => {
    const sheets = ['AAA', 'BBB', 'CCC'].map(tab);

    expect(await outcomeOf(readWorkbookSheets(buildXlsx({ sheets }), { maxSheets: 2 }))).toEqual(
      refusal('XLSX_TOO_MANY_SHEETS', 'The workbook has more than 2 sheets.', { max: 2 }),
    );
  });

  it('a cell with too much text: XLSX_CELL_TOO_LONG with the sheet, the cell and the limit', async () => {
    const buffer = buildXlsx({
      sheets: [{ name: 'Aba Teste', xml: worksheetXml('<row r="3"><c r="B3" t="s"><v>0</v></c></row>') }],
      files: [{ name: 'xl/sharedStrings.xml', data: `${SST_HEAD}<si><t>${'a'.repeat(MAX_CELL_TEXT + 1)}</t></si></sst>` }],
    });

    expect(await outcomeOf(readWorkbookSheets(buffer))).toEqual(
      refusal('XLSX_CELL_TOO_LONG', 'Cell B3 of sheet "Aba Teste" has more than 50,000 characters.', {
        sheet: 'Aba Teste',
        cell: 'B3',
        max: MAX_CELL_TEXT,
      }),
    );
  });

  it('more text than the importer reads: XLSX_TOO_MUCH_TEXT with params.max', async () => {
    const sheet = { name: 'S', rows: [['abcd'], ['efgh']] };

    expect(await outcomeOf(readWorkbookSheets(buildXlsx({ sheets: [sheet, { ...sheet, name: 'T' }] }), { maxCharacters: 15 }))).toEqual(
      refusal(
        'XLSX_TOO_MUCH_TEXT',
        'The workbook has more text than the importer reads (limit 15 characters); remove the tabs it does not need.',
        { max: 15 },
      ),
    );
  });
});
