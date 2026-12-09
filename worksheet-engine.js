/*
 * Aculife-IB Portal – Working Sheets engine (shared by the server, the browser and the preview).
 * Keeps the Excel formulas of an uploaded sheet: every formula cell is stored with its original
 * row, calculated live in the portal where possible, and written back as a real formula on download.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WSE = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const colN = s => { let n = 0; for (const ch of String(s).toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };
  const colL = n => { let s = ''; n++; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; };
  const filled = v => v !== '' && v !== null && v !== undefined;
  // A1 references outside string literals. m: [full, sheetPrefix, $col, col, $row, row]
  const REF = /((?:'[^']+'|[A-Za-z_][A-Za-z0-9_. ]*)!)?(\$?)([A-Z]{1,3})(\$?)(\d{1,7})(?![A-Za-z0-9_(])/g;
  function mapRefs(f, fn) { // apply fn to refs outside "strings"
    return String(f).split(/("(?:[^"]|"")*")/).map((part, i) => (i % 2 ? part : part.replace(REF, (m, sh, dc, c, dr, r, off, str) => {
      const prev = off > 0 ? str[off - 1] : ''; if (/[A-Za-z0-9_]/.test(prev) && !sh) return m; return fn({ m, sh, dc, c, dr, r: +r }); }))).join('');
  }
  // Rewrite a formula from its original row to a new row (relative rows move, $rows stay). Ranges reaching
  // the data area (rows >= dataStart) are stretched to the new data area when `range` is given.
  function shift(f, delta, range) {
    let s = String(f).replace(/^=/, '');
    if (range) { // ranges that start at / just below the header and run down the data are re-pointed to the new data area
      return s.replace(/(\$?[A-Z]{1,3}\$?)(\d{1,7}):(\$?[A-Z]{1,3}\$?)(\d{1,7})/g, (m, a, r1, b, r2) =>
        (+r1 >= range.hdr && +r1 <= range.hdr + 2 && +r2 > +r1 ? `${a}${+r1 <= range.hdr ? r1 : range.first}:${b}${range.last}` : m));
    }
    return mapRefs(s, x => (x.sh || x.dr ? x.m : `${x.dc}${x.c}${x.r + delta}`));
  }
  // same-row template for live calculation: refs on `row` -> [[col]]; anything else -> null (not calculable)
  const TPL = new Map();
  function template(f, row) {
    const key = f + '@' + row; if (TPL.has(key)) return TPL.get(key);
    let ok = true;
    const t = mapRefs(String(f).replace(/^=/, ''), x => { if (x.sh || x.r !== row) ok = false; return `[[${colN(x.c)}]]`; });
    const out = ok && !/[:!]/.test(t.replace(/"(?:[^"]|"")*"/g, '')) && compile(t) ? t : null;
    TPL.set(key, out); return out;
  }
  const FN = new Map();
  const FNS = 'IFERROR|IF|AND|OR|ROUND|ROUNDUP|ROUNDDOWN|ABS|SUM|MIN|MAX|NOT|AVERAGE';
  function compile(t) {
    if (FN.has(t)) return FN.get(t);
    let fn = null;
    try {
      const strs = []; let e = t.replace(/"((?:[^"]|"")*)"/g, (m, x) => { strs.push(x.replace(/""/g, '"')); return `\u0001${strs.length - 1}\u0001`; });
      e = e.replace(/\[\[(\d+)\]\]/g, '__v($1)').replace(/<>/g, '!=').replace(/([^<>!=])=(?!=)/g, '$1==').replace(/\^/g, '**').replace(/&/g, '+')
        .replace(/(\d+(?:\.\d+)?)%/g, '($1/100)').replace(new RegExp(`\\b(${FNS})\\s*\\(`, 'gi'), (m, n) => `__${n.toUpperCase()}(`);
      const chk = e.replace(/__v\(\d+\)/g, '').replace(new RegExp(`__(${FNS})\\(`, 'g'), '(').replace(/\u0001\d+\u0001/g, '').replace(/\b(TRUE|FALSE)\b/g, '');
      if (/[^0-9.+\-*\/()<>=!, ]/.test(chk)) throw new Error('unsupported');
      e = e.replace(/\u0001(\d+)\u0001/g, (m, i) => JSON.stringify(strs[+i])).replace(/\bTRUE\b/g, 'true').replace(/\bFALSE\b/g, 'false');
      fn = new Function('__v', '__IF', '__IFERROR', '__AND', '__OR', '__ROUND', '__ROUNDUP', '__ROUNDDOWN', '__ABS', '__SUM', '__MIN', '__MAX', '__NOT', '__AVERAGE', `return (${e});`);
    } catch (err) { fn = null; }
    FN.set(t, fn); return fn;
  }
  const num = a => [].concat(...a).map(Number).filter(x => !isNaN(x));
  const rnd = (x, n, m) => { const p = 10 ** (n || 0); return Math[m](x * p) / p; };
  function evalT(t, d) {
    const fn = compile(t); if (!fn) return undefined;
    const v = i => { const x = d[i]; if (x === '' || x === null || x === undefined) return 0; if (typeof x === 'number') return x; const n = Number(x); return isNaN(n) ? x : n; };
    try {
      const r = fn(v, (c, a, b) => (c ? a : b === undefined ? false : b), (a, b) => (typeof a === 'number' && !isFinite(a) ? b : a), (...a) => a.every(Boolean), (...a) => a.some(Boolean),
        (x, n) => rnd(x, n, 'round'), (x, n) => rnd(x, n, 'ceil'), (x, n) => rnd(x, n, 'floor'), Math.abs, (...a) => num(a).reduce((p, q) => p + q, 0),
        (...a) => Math.min(...num(a)), (...a) => Math.max(...num(a)), x => !x, (...a) => { const z = num(a); return z.length ? z.reduce((p, q) => p + q, 0) / z.length : 0; });
      if (typeof r === 'number') return isFinite(r) ? Math.round(r * 1e9) / 1e9 : '';
      return r === true ? 'TRUE' : r === false ? 'FALSE' : r;
    } catch (e) { return undefined; }
  }
  // full row values with formula cells recalculated (formulas may use other formula cells)
  function rowFull(cols, row, vals) {
    const d = (vals || row.d).slice(); const fx = row.fx || {};
    for (let p = 0; p < 3; p++) for (const k of Object.keys(fx)) { const i = +k; if (cols[i] && cols[i].e) continue; const t = template(fx[k], row.or); if (!t) continue; const r = evalT(t, d); if (r !== undefined) d[i] = r; }
    return d;
  }
  const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
  const excelVal = v => { if (typeof v === 'number') return v; if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) && v.length < 16) return +v; if (isDate(v)) return new Date(v + 'T00:00:00Z'); return v; };
  const done = (cols, d) => cols.every((c, i) => !c.e || filled(d[i]));
  /* Excel download in the uploaded layout: rows above the header (e.g. SUBTOTAL totals), header, data with live formulas */
  async function toXlsx(ExcelJS, w, rows, opt) {
    opt = opt || {}; const meta = w.meta; const cols = meta.cols;
    const wb = new ExcelJS.Workbook(); wb.creator = 'Aculife-IB Portal'; wb.calcProperties.fullCalcOnLoad = true;
    const top = meta.top || []; const T = top.length; const hdrRow = T + 1, first = T + 2, last = Math.max(first, T + 1 + rows.length);
    const ws = wb.addWorksheet((meta.sheet || 'Sheet1').slice(0, 31).replace(/[\\\/\?\*\[\]:]/g, '-'), { views: [{ state: 'frozen', ySplit: hdrRow }] });
    const extra = ['Region (portal)', 'Last updated by', 'Last updated on', 'Complete?'];
    const nC = cols.length;
    // rows above the header
    top.forEach((tr, k) => { const r = ws.getRow(k + 1);
      for (const [ci, cell] of Object.entries(tr.cells || {})) {
        const c = r.getCell(+ci + 1);
        if (cell.f) c.value = { formula: shift(cell.f, 0, { hdr: hdrRow, first, last }), result: cell.v === '' ? undefined : excelVal(cell.v) };
        else c.value = excelVal(cell.v);
        c.font = { bold: true };
      } });
    const hr = ws.getRow(hdrRow);
    [...cols.map(c => c.n), ...extra].forEach((h, i) => { const c = hr.getCell(i + 1); c.value = h; const col = cols[i];
      c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.alignment = { wrapText: true, vertical: 'middle' };
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: col && col.e ? 'FF0F8B8D' : 'FF0B2A4A' } }; });
    hr.height = 30;
    let lost = 0;
    rows.forEach((r, k) => {
      const xr = first + k; const full = rowFull(cols, r); const fx = r.fx || {};
      const row = ws.getRow(xr);
      cols.forEach((c, i) => {
        const cell = row.getCell(i + 1); const f = fx[i];
        if (f && !c.e) {
          if (/!/.test(String(f).replace(/"(?:[^"]|"")*"/g, ''))) { lost++; cell.value = excelVal(full[i]); }
          else cell.value = { formula: shift(f, xr - r.or), result: full[i] === '' ? undefined : excelVal(full[i]) };
        } else cell.value = excelVal(full[i]);
        if (cell.value instanceof Date) cell.numFmt = 'dd-mmm-yyyy';
        if (c.fmt && !(cell.value instanceof Date)) cell.numFmt = c.fmt;
        if (c.e) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEAF6F4' } };
      });
      row.getCell(nC + 1).value = r.region; row.getCell(nC + 2).value = r.by || '';
      if (r.at) { row.getCell(nC + 3).value = new Date(r.at); row.getCell(nC + 3).numFmt = 'dd-mmm-yyyy hh:mm'; }
      row.getCell(nC + 4).value = done(cols, full) ? 'Yes' : 'No';
    });
    [...cols.map(c => c.n), ...extra].forEach((h, i) => { ws.getColumn(i + 1).width = (cols[i] && cols[i].w) || Math.min(40, Math.max(10, String(h).length + 2)); });
    ws.autoFilter = { from: { row: hdrRow, column: 1 }, to: { row: hdrRow, column: nC + extra.length } };
    // progress sheet
    const s = wb.addWorksheet('Progress'); s.addRow([w.title]).font = { bold: true, size: 13 };
    if (meta.due) s.addRow(['Due date', meta.due]); s.addRow([]);
    const ph = s.addRow(['Region', 'Rows', 'Complete', 'Pending', '% complete']); ph.eachCell(c => { c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0B2A4A' } }; });
    const by = {}; for (const r of rows) { by[r.region] = by[r.region] || [0, 0]; by[r.region][0]++; if (done(cols, rowFull(cols, r))) by[r.region][1]++; }
    for (const [k, [n, dn]] of Object.entries(by).sort()) { const x = s.addRow([k, n, dn, n - dn, n ? dn / n : 0]); x.getCell(5).numFmt = '0%'; }
    if (lost) { s.addRow([]); s.addRow([`${lost} cell(s) had formulas pointing to other sheets of the original file – shown as values.`]).font = { italic: true, color: { argb: 'FF888888' } }; }
    s.getColumn(1).width = 24;
    return wb;
  }
  // header row guess: first row with 2+ cells where most filled cells are text (not numbers)
  function guessHeader(rows) {
    for (let i = 0; i < Math.min(rows.length, 15); i++) { const r = (rows[i] || []).filter(filled); if (r.length >= 2 && r.filter(x => typeof x === 'string' && isNaN(Number(x))).length >= r.length * 0.6) return i; }
    for (let i = 0; i < Math.min(rows.length, 15); i++) if ((rows[i] || []).filter(filled).length >= 2) return i;
    return 0;
  }
  return { colN, colL, shift, template, compile, evalT, rowFull, toXlsx, guessHeader, filled, done };
});
