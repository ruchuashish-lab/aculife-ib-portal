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
  /* Small Excel formula interpreter (no eval / new Function, so it also runs under the portal's strict
     Content-Security-Policy). Supports + - * / ^ & % comparisons, numbers, "text", TRUE/FALSE, [[col]]
     and IFERROR IF AND OR ROUND ROUNDUP ROUNDDOWN ABS SUM MIN MAX NOT AVERAGE. */
  const FN = new Map();
  const FUNCS = new Set(['IFERROR', 'IF', 'AND', 'OR', 'ROUND', 'ROUNDUP', 'ROUNDDOWN', 'ABS', 'SUM', 'MIN', 'MAX', 'NOT', 'AVERAGE']);
  function tokenize(t) {
    const out = []; let i = 0;
    while (i < t.length) {
      const ch = t[i];
      if (/\s/.test(ch)) { i++; continue; }
      let m;
      if ((m = /^\[\[(\d+)\]\]/.exec(t.slice(i)))) { out.push({ k: 'ref', v: +m[1] }); i += m[0].length; continue; }
      if ((m = /^(\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(t.slice(i)))) { out.push({ k: 'num', v: Number(m[0]) }); i += m[0].length; continue; }
      if (ch === '"') { let j = i + 1, str = ''; for (;;) { if (j >= t.length) throw new Error('quote'); if (t[j] === '"') { if (t[j + 1] === '"') { str += '"'; j += 2; continue; } break; } str += t[j++]; } out.push({ k: 'str', v: str }); i = j + 1; continue; }
      if ((m = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(t.slice(i)))) { const w = m[0].toUpperCase(); i += m[0].length;
        if (w === 'TRUE' || w === 'FALSE') out.push({ k: 'bool', v: w === 'TRUE' }); else if (FUNCS.has(w)) out.push({ k: 'fn', v: w }); else throw new Error('name ' + w); continue; }
      if ((m = /^(<>|<=|>=|[-+*\/^&%=<>(),])/.exec(t.slice(i)))) { out.push({ k: 'op', v: m[0] }); i += m[0].length; continue; }
      throw new Error('char ' + ch);
    }
    return out;
  }
  function parse(t) {
    const tk = tokenize(t); let p = 0;
    const peek = () => tk[p]; const isOp = v => tk[p] && tk[p].k === 'op' && tk[p].v === v;
    const eat = v => { if (!isOp(v)) throw new Error('expected ' + v); p++; };
    function cmp() { let a = cat(); while (tk[p] && tk[p].k === 'op' && ['=', '<>', '<', '>', '<=', '>='].includes(tk[p].v)) { const o = tk[p++].v; const b = cat(); a = { t: 'bin', o, a, b }; } return a; }
    function cat() { let a = add(); while (isOp('&')) { p++; a = { t: 'bin', o: '&', a, b: add() }; } return a; }
    function add() { let a = mul(); while (isOp('+') || isOp('-')) { const o = tk[p++].v; a = { t: 'bin', o, a, b: mul() }; } return a; }
    function mul() { let a = pw(); while (isOp('*') || isOp('/')) { const o = tk[p++].v; a = { t: 'bin', o, a, b: pw() }; } return a; }
    function pw() { let a = un(); while (isOp('^')) { p++; a = { t: 'bin', o: '^', a, b: un() }; } return a; }
    function un() { if (isOp('-')) { p++; return { t: 'neg', a: un() }; } if (isOp('+')) { p++; return un(); } return post(); }
    function post() { let a = prim(); while (isOp('%')) { p++; a = { t: 'bin', o: '/', a, b: { t: 'lit', v: 100 } }; } return a; }
    function prim() {
      const x = peek(); if (!x) throw new Error('end');
      if (x.k === 'num' || x.k === 'str' || x.k === 'bool') { p++; return { t: 'lit', v: x.v }; }
      if (x.k === 'ref') { p++; return { t: 'ref', i: x.v }; }
      if (x.k === 'fn') { p++; eat('('); const args = []; if (!isOp(')')) { args.push(cmp()); while (isOp(',')) { p++; args.push(isOp(',') || isOp(')') ? { t: 'lit', v: '' } : cmp()); } } eat(')'); return { t: 'fn', f: x.v, args }; }
      if (isOp('(')) { p++; const e = cmp(); eat(')'); return e; }
      throw new Error('unexpected ' + x.v);
    }
    const e = cmp(); if (p !== tk.length) throw new Error('trailing'); return e;
  }
  const bad = x => typeof x === 'number' && !isFinite(x);
  const toN = x => (typeof x === 'number' ? x : typeof x === 'boolean' ? +x : x === '' ? 0 : isNaN(Number(x)) ? NaN : Number(x));
  const num = a => [].concat(...a).filter(x => x !== '' && typeof x !== 'boolean').map(Number).filter(x => !isNaN(x));
  const rnd = (x, n, m) => { const p = 10 ** (n || 0); return Math[m](x * p) / p; };
  function ev(n, v) {
    switch (n.t) {
      case 'lit': return n.v;
      case 'ref': return v(n.i);
      case 'neg': return -toN(ev(n.a, v));
      case 'bin': {
        const a = ev(n.a, v), b = ev(n.b, v);
        if (n.o === '&') return String(a === true ? 'TRUE' : a === false ? 'FALSE' : a) + String(b === true ? 'TRUE' : b === false ? 'FALSE' : b);
        if (['=', '<>', '<', '>', '<=', '>='].includes(n.o)) {
          let x = a, y = b; if (typeof x === 'string' && typeof y === 'string') { x = x.toLowerCase(); y = y.toLowerCase(); }
          else if (typeof x !== typeof y) { const nx = toN(x), ny = toN(y); if (!isNaN(nx) && !isNaN(ny)) { x = nx; y = ny; } }
          return n.o === '=' ? x === y : n.o === '<>' ? x !== y : n.o === '<' ? x < y : n.o === '>' ? x > y : n.o === '<=' ? x <= y : x >= y;
        }
        const x = toN(a), y = toN(b);
        return n.o === '+' ? x + y : n.o === '-' ? x - y : n.o === '*' ? x * y : n.o === '/' ? (y === 0 ? Infinity : x / y) : Math.pow(x, y);
      }
      case 'fn': {
        const A = n.args; const e = i => (A[i] ? ev(A[i], v) : undefined);
        switch (n.f) {
          case 'IF': { const c = e(0); const ok = typeof c === 'string' ? c !== '' : !!c && !(typeof c === 'number' && isNaN(c)); return ok ? (A[1] ? e(1) : true) : (A[2] ? e(2) : false); }
          case 'IFERROR': { let r; try { r = e(0); } catch (x) { r = NaN; } return bad(r) || (typeof r === 'number' && isNaN(r)) ? e(1) : r; }
          case 'AND': return A.map((_, i) => e(i)).every(Boolean);
          case 'OR': return A.map((_, i) => e(i)).some(Boolean);
          case 'NOT': return !e(0);
          case 'ROUND': return rnd(toN(e(0)), toN(e(1) || 0), 'round');
          case 'ROUNDUP': { const x = toN(e(0)); return Math.sign(x) * rnd(Math.abs(x), toN(e(1) || 0), 'ceil'); }
          case 'ROUNDDOWN': { const x = toN(e(0)); return Math.sign(x) * rnd(Math.abs(x), toN(e(1) || 0), 'floor'); }
          case 'ABS': return Math.abs(toN(e(0)));
          case 'SUM': return num(A.map((_, i) => e(i))).reduce((p, q) => p + q, 0);
          case 'MIN': { const z = num(A.map((_, i) => e(i))); return z.length ? Math.min(...z) : 0; }
          case 'MAX': { const z = num(A.map((_, i) => e(i))); return z.length ? Math.max(...z) : 0; }
          case 'AVERAGE': { const z = num(A.map((_, i) => e(i))); return z.length ? z.reduce((p, q) => p + q, 0) / z.length : Infinity; }
        }
      }
    }
    throw new Error('bad node');
  }
  function compile(t) {
    if (FN.has(t)) return FN.get(t);
    let fn = null; try { const ast = parse(t); fn = v => ev(ast, v); } catch (err) { fn = null; }
    FN.set(t, fn); return fn;
  }
  function evalT(t, d) {
    const fn = compile(t); if (!fn) return undefined;
    const v = i => { const x = d[i]; if (x === '' || x === null || x === undefined) return 0; if (typeof x === 'number') return x; const n = Number(x); return isNaN(n) ? x : n; };
    try {
      const r = fn(v);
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
  /* Totals line. Uses the sheet's own TOTAL row (below the data, or a SUBTOTAL row above the header):
     SUBTOTAL/SUM over a column = aggregate of the given rows; other formulas (e.g. =IF(K9=0,"",L9/K9))
     are worked out on the totals themselves. With no TOTAL row in the file: numbers are summed and
     calculated columns use their row formula on the totals. */
  const AGG = /^\s*(?:SUBTOTAL\(\s*(\d+)\s*,|SUM\()\s*\$?([A-Z]{1,3})\$?\d+\s*:\s*\$?([A-Z]{1,3})\$?\d+\s*\)\s*$/i;
  function totalDef(meta) {
    const b = (meta.bottom || [])[0]; if (b) return b;
    const top = meta.top || []; for (let k = 0; k < top.length; k++) { const t = top[k]; if (Object.values(t.cells || {}).some(c => c.f && AGG.test(String(c.f).replace(/^=/, '')))) return { cells: t.cells, or: t.or || k + 1 }; }
    return null;
  }
  function aggregate(fulls, i, fn) {
    fn = fn % 100; const vals = fulls.map(d => d[i]).filter(filled);
    const nums = vals.map(x => (typeof x === 'number' ? x : /^\s*-?\d+(\.\d+)?(e-?\d+)?\s*$/i.test(String(x)) ? Number(x) : NaN)).filter(x => !isNaN(x));
    const sum = nums.reduce((p, q) => p + q, 0);
    const r = fn === 1 ? (nums.length ? sum / nums.length : '') : fn === 2 ? nums.length : fn === 3 ? vals.length : fn === 4 ? (nums.length ? Math.max(...nums) : '') : fn === 5 ? (nums.length ? Math.min(...nums) : '') : sum;
    return typeof r === 'number' ? Math.round(r * 1e9) / 1e9 : r;
  }
  function totals(cols, meta, fulls, rows) {
    const n = cols.length; const out = new Array(n).fill(''); const calc = {}; const def = totalDef(meta);
    if (def) {
      for (const [k, c] of Object.entries(def.cells || {})) { const i = +k; if (i >= n) continue;
        if (c.f) { const m = AGG.exec(String(c.f).replace(/^=/, '')); if (m && m[2].toUpperCase() === m[3].toUpperCase()) out[i] = aggregate(fulls, colN(m[2]), m[1] ? +m[1] : 9); else { const t = template(c.f, def.or); if (t) calc[i] = t; } }
        else if (typeof c.v === 'number') out[i] = c.v; else out[i] = '';
      }
    } else {
      const fxc = {}; for (const r of rows || []) { if (!r.fx) continue; for (const k of Object.keys(r.fx)) if (!(k in fxc)) fxc[k] = template(r.fx[k], r.or); if (Object.keys(fxc).length >= n) break; }
      cols.forEach((c, i) => {
        if (fxc[i] && !c.e) { calc[i] = fxc[i]; return; }
        const vals = fulls.map(d => d[i]).filter(filled); if (!vals.length || /date|year|code|^#|^s\.?\s?no|sr\.?\s?no/i.test(c.n)) return;
        if (vals.every(x => typeof x === 'number' || /^\s*-?\d+(\.\d+)?\s*$/.test(String(x)))) out[i] = aggregate(fulls, i, 9);
      });
    }
    for (let p = 0; p < 3; p++) for (const k of Object.keys(calc)) { const r = evalT(calc[k], out); out[+k] = r === undefined ? '' : r; }
    return { vals: out, fromFile: !!def };
  }
  // formula of a TOTAL row moved from row `from` to row `to`: data ranges -> new data area, same-row refs follow
  function shiftT(f, from, to, hdr, first, last) {
    let s = String(f).replace(/^=/, ''); const keep = [];
    s = s.replace(/(\$?[A-Z]{1,3}\$?)(\d{1,7}):(\$?[A-Z]{1,3}\$?)(\d{1,7})/g, (m, a, r1, b, r2) => { keep.push(+r1 >= hdr && +r1 <= hdr + 2 && +r2 > +r1 ? `${a}${+r1 <= hdr ? r1 : first}:${b}${last}` : m); return `\u0002${keep.length - 1}\u0002`; });
    s = mapRefs(s, x => (x.sh || x.dr ? x.m : x.r === from ? `${x.dc}${x.c}${to}` : x.m));
    return s.replace(/\u0002(\d+)\u0002/g, (m, i) => keep[+i]);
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
    // the sheet's TOTAL row(s) below the data, with formulas pointing to the new data area
    const B = meta.bottom || []; const dataLast = first + Math.max(rows.length, 1) - 1;
    if (B.length) { const tv = totals(cols, meta, rows.map(r => rowFull(cols, r)), rows).vals;
      B.forEach((br, j) => { const xr = dataLast + 2 + j; const row = ws.getRow(xr);
        for (const [k, cell] of Object.entries(br.cells || {})) { const i = +k; if (i >= nC) continue; const c = row.getCell(i + 1);
          if (cell.f) { if (/!/.test(String(cell.f).replace(/"(?:[^"]|"")*"/g, ''))) { lost++; c.value = excelVal(j === 0 ? tv[i] : cell.v); } else c.value = { formula: shiftT(cell.f, br.or, xr, hdrRow, first, dataLast), result: j === 0 && tv[i] !== '' ? excelVal(tv[i]) : undefined }; }
          else c.value = excelVal(cell.v);
          c.font = { bold: true }; if (cols[i] && cols[i].fmt) c.numFmt = cols[i].fmt;
          c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2CC' } }; } }); }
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
  return { colN, colL, shift, shiftT, template, compile, evalT, rowFull, totals, toXlsx, guessHeader, filled, done };
});
