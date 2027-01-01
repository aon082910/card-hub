const express = require('express');
const multer = require('multer');
const ExcelJS = require('exceljs');
const { db } = require('../db');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

// Maps the exported column headers back to card fields, so a file exported from
// Card-Hub (or edited in Excel and re-saved) can be re-imported.
const HEADER_TO_FIELD = {
  'Category': 'category', 'Sport/Game': 'sport_or_game', 'Player/Character': 'player_or_character',
  'Team/Set': 'team_or_set', 'Set Name': 'set_name', 'Year': 'year', 'Manufacturer': 'manufacturer',
  'Card #': 'card_number', 'Parallel/Variant': 'parallel_variant', 'Rarity': 'rarity',
  'Graded': 'is_graded', 'Grading Co.': 'grading_company', 'Grade': 'grade', 'Cert #': 'cert_number',
  'Condition': 'raw_condition', 'Serial #': 'serial_number', 'Qty': 'quantity',
  'Location': 'storage_location', 'Tags': 'tags', 'Cost Basis': 'cost_basis',
  'Purchase Date': 'purchase_date', 'Purchase Source': 'purchase_source',
  'Current Value': 'current_value', 'Status': 'status', 'Notes': 'notes',
};

// Columns the database never leaves empty, with the defaults of schema.sql. A sheet without the column,
// or with an empty cell, gets the default.
const REQUIRED_DEFAULTS = { category: 'sports', is_graded: 0, quantity: 1, status: 'owned' };

const NUMERIC_FIELDS = new Set(['quantity', 'cost_basis', 'current_value', 'print_run']);
const PRICE_HEADERS = { cost_basis: 'Cost Basis', current_value: 'Current Value' };

// A number as people write it in a sheet: "5", "$5.00", "1,234.50", "-$3". NaN when it is not certain what is
// meant, such as "5,00" (5 or 500?).
function toNumber(val) {
  if (typeof val === 'number') return val;
  let text = String(val).trim().replace(/^(-?)\s*[$€£¥]\s*/, '$1');
  if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(text)) text = text.replace(/,/g, '');
  return text === '' ? NaN : Number(text);
}

// warn(field, value) is called for a price that cannot be read; the card is imported without it.
function coerceRow(row, warn) {
  const out = {};
  for (const [key, val] of Object.entries(row)) {
    if (val === undefined || val === null || val === '') continue;
    if (key === 'is_graded') out[key] = /^(1|true|yes|y)$/i.test(String(val)) ? 1 : 0;
    else if (NUMERIC_FIELDS.has(key)) {
      out[key] = toNumber(val);
      if (PRICE_HEADERS[key] && !Number.isFinite(out[key])) {
        if (String(val).trim()) warn(key, val);
        delete out[key];
      }
    }
    else out[key] = String(val).trim();
  }
  return out;
}

// Collects the warnings of one import. forRow(n) makes the warn function of row n of the file.
function newWarnings() {
  const list = [];
  return {
    forRow: (row) => (field, value) => list.push(`Row ${row}, ${PRICE_HEADERS[field]}: "${String(value).trim().slice(0, 40)}" is not a number, left empty.`),
    // Part of the answer only when there is something to report.
    result: () => (list.length ? { warnings: list } : {}),
  };
}

// One card to insert: every listed field with its value from the row, its default, or null.
function cardValues(row, fields, userId, warn) {
  const data = coerceRow(row, warn);
  const card = { user_id: userId };
  for (const f of fields) card[f] = data[f] ?? REQUIRED_DEFAULTS[f] ?? null;
  return card;
}

// Which column each card field is read from; of two columns for the same field the last one counts. Made once per
// file: going through every column again for every row would stop the server on a file with many of both.
function columnsOfHeaders(headers) {
  const columns = new Map();
  headers.forEach((h, i) => {
    const field = HEADER_TO_FIELD[h.trim()];
    if (field) columns.set(field, i);
  });
  return columns;
}

// The mapped cells of one row, by card field.
function pickCells(columns, values) {
  const row = {};
  for (const [field, i] of columns) row[field] = values[i];
  return row;
}

router.post('/excel', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'no file' });

  // Express 4 does not catch errors in async routes: one that gets out of here stops the server.
  const rows = [];
  const rowNumbers = [];
  try {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(req.file.buffer);
    const ws = wb.worksheets[0];
    const columns = columnsOfHeaders(ws.getRow(1).values.slice(1).map(String));
    ws.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      rows.push(pickCells(columns, row.values.slice(1)));
      rowNumbers.push(rowNumber);
    });
  } catch {
    return res.status(400).json({ error: 'This file cannot be read as an Excel file (.xlsx).' });
  }

  let inserted = 0;
  const importFields = Object.values(HEADER_TO_FIELD).filter((v, i, a) => a.indexOf(v) === i);
  const insertStmt = db.prepare(`
    INSERT INTO cards (user_id, ${importFields.join(',')})
    VALUES (@user_id, ${importFields.map(f => '@' + f).join(',')})
  `);

  const warnings = newWarnings();
  const tx = db.transaction((rows) => {
    for (const [i, row] of rows.entries()) {
      const fields = cardValues(row, importFields, req.session.userId, warnings.forRow(rowNumbers[i]));
      if (!fields.player_or_character && !fields.set_name) continue;
      insertStmt.run(fields);
      inserted++;
    }
  });

  try {
    tx(rows);
  } catch (e) {
    return res.status(400).json({ error: `Nothing was imported: ${e.message}` });
  }
  res.json({ inserted, totalRows: rows.length, ...warnings.result() });
});

router.post('/csv', express.text({ type: '*/*', limit: '10mb' }), (req, res) => {
  const text = req.body;
  // A JSON body arrives here already parsed, as an object: only plain text is a CSV file.
  if (typeof text !== 'string' || !text) return res.status(400).json({ error: 'no csv body' });
  let parsed;
  try { parsed = parseCsv(text); } catch (e) { return res.status(400).json({ error: `Nothing was imported: ${e.message}` }); }
  const { headers, rows, rowNumbers } = parsed;
  const fieldNames = Object.values(HEADER_TO_FIELD).filter((v, i, a) => a.indexOf(v) === i);
  const insertStmt = db.prepare(`
    INSERT INTO cards (user_id, ${fieldNames.join(',')}) VALUES (@user_id, ${fieldNames.map(f => '@' + f).join(',')})
  `);

  let inserted = 0;
  const columns = columnsOfHeaders(headers);
  const warnings = newWarnings();
  const tx = db.transaction(() => {
    for (const [i, values] of rows.entries()) {
      const fields = cardValues(pickCells(columns, values), fieldNames, req.session.userId, warnings.forRow(rowNumbers[i]));
      if (!fields.player_or_character && !fields.set_name) continue;
      insertStmt.run(fields);
      inserted++;
    }
  });
  try {
    tx();
  } catch (e) {
    return res.status(400).json({ error: `Nothing was imported: ${e.message}` });
  }
  res.json({ inserted, totalRows: rows.length, ...warnings.result() });
});

const CARD_FIELD_OPTIONS = [
  'category', 'sport_or_game', 'player_or_character', 'team_or_set', 'set_name',
  'year', 'manufacturer', 'card_number', 'parallel_variant', 'rarity',
  'grading_company', 'grade', 'cert_number', 'raw_condition', 'serial_number',
  'quantity', 'storage_location', 'tags', 'notes', 'cost_basis', 'purchase_date',
  'purchase_source', 'current_value', 'status',
];

async function parseAnySpreadsheet(file) {
  const isCsv = /\.csv$/i.test(file.originalname) || file.mimetype === 'text/csv';
  if (isCsv) return parseCsv(file.buffer.toString('utf8'));
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(file.buffer);
  const ws = wb.worksheets[0];
  const headers = ws.getRow(1).values.slice(1).map((h) => String(h ?? '').trim());
  const rows = [];
  const rowNumbers = [];
  ws.eachRow((row, rowNumber) => {
    if (rowNumber === 1) return;
    rowNumbers.push(rowNumber);
    rows.push(row.values.slice(1).map((v) => (v == null ? '' : String(v))));
  });
  return { headers, rows, rowNumbers };
}

// Generic importer for files exported from other apps (TCDB, CollX, Slabfy, ManaBox,
// Eyevo, etc.) that don't publish an API - the user maps their own column headers to
// Card-Hub fields instead of us guessing a fixed format. Two-step: preview, then import.
router.post('/preview', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'no file' });
  try {
    const { headers, rows } = await parseAnySpreadsheet(req.file);
    res.json({ headers, sampleRows: rows.slice(0, 5), totalRows: rows.length, targetFields: CARD_FIELD_OPTIONS });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.post('/custom', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'no file' });
  let mapping;
  try { mapping = JSON.parse(req.body.mapping || '{}'); } catch { return res.status(400).json({ error: 'invalid mapping' }); }
  const columnToField = mapping; // { columnIndex: fieldName }

  try {
    const { headers, rows, rowNumbers } = await parseAnySpreadsheet(req.file);
    const usedFields = [...new Set(Object.values(columnToField).filter(Boolean))];
    if (!usedFields.length) return res.status(400).json({ error: 'map at least one column' });
    // These names become part of the SQL text below, so only the names on the list may pass.
    if (!usedFields.every((f) => CARD_FIELD_OPTIONS.includes(f))) return res.status(400).json({ error: 'unknown card field in the column mapping' });
    const insertStmt = db.prepare(`INSERT INTO cards (user_id, ${usedFields.join(',')}) VALUES (@user_id, ${usedFields.map((f) => '@' + f).join(',')})`);

    const columns = new Map();
    for (const [colIndex, field] of Object.entries(columnToField)) if (field) columns.set(field, Number(colIndex));

    let inserted = 0;
    const warnings = newWarnings();
    const tx = db.transaction(() => {
      for (const [i, row] of rows.entries()) {
        const fields = cardValues(pickCells(columns, row), usedFields, req.session.userId, warnings.forRow(rowNumbers[i]));
        if (!fields.player_or_character && !fields.set_name) continue;
        insertStmt.run(fields);
        inserted++;
      }
    });
    tx();
    res.json({ inserted, totalRows: rows.length, headers, ...warnings.result() });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Reads a whole CSV file: a quoted cell may hold commas, doubled quotes and line breaks. A quote counts only at the
// start of a cell, so a note such as 6" tall is plain text. Blank lines are skipped. rowNumbers are the records of
// the file as a spreadsheet numbers them: the header is row 1, a multi-line cell does not start a new row.
function parseCsv(text) {
  const records = [];
  const numbers = [];
  let number = 1;
  let record = [];
  let cur = '';
  // True while the cell has only white space. Kept as we go: reading the whole cell again at every quote would
  // make a long cell full of quotes take minutes.
  let blank = true;
  let inQuotes = false;
  const add = (ch) => { cur += ch; if (blank && ch.trim() !== '') blank = false; };
  const endCell = () => { record.push(cur); cur = ''; blank = true; };
  const endRecord = () => {
    endCell();
    if (record.length > 1 || record[0] !== '') { records.push(record); numbers.push(number); }
    record = [];
    number++;
  };
  for (let i = text.charCodeAt(0) === 0xfeff ? 1 : 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') { add('"'); i++; }
      else if (ch === '"') inQuotes = false;
      else add(ch);
    } else if (ch === '"' && blank) { inQuotes = true; cur = ''; }
    else if (ch === ',') endCell();
    else if (ch === '\n' || (ch === '\r' && text[i + 1] === '\n')) {
      if (ch === '\r') i++;
      endRecord();
    } else add(ch);
  }
  if (inQuotes) throw new Error(`the CSV file has a quote in row ${number} that is never closed.`);
  if (cur !== '' || record.length) endRecord();
  if (!records.length) throw new Error('the CSV file is empty.');
  return { headers: records[0], rows: records.slice(1), rowNumbers: numbers.slice(1) };
}

module.exports = router;
