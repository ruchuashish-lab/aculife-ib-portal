/* Monthly Planner engine – shared by the server (rules, Excel download) and the browser (grid, live totals).
 * Follows the "Monthly Plan format" sheet, columns A–AO:
 *   A–AB  IB team (Country C picks Region B + Classification D; Generic F picks Pack size G, Container H, Mfg unit I)
 *   AC–AF PPC team · AG Finance · AH–AJ Imp-Exp team · AK–AO Logistics
 *   Inco term sits before FOB Value (Y), so: X FOB price/unit, Y Inco term, Z FOB value, AA payment terms
 *   U = S × T (plan USD) · V = U × rate in V1 (plan INR) · X = T − W (FOB price/unit) · Z = X × S (FOB value)
 *   A month can be opened to the IB team for every column (e.g. December 2026)
 * Dates: when a date already filled is changed, the old date is kept and shown struck out.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MPE = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const TEAMS = { ib: 'IB team', ppc: 'PPC', finance: 'Finance', impexp: 'Imp-Exp', logistics: 'Logistics' };
  const INCO = ['CIF', 'FOB', 'Ex-Factory'];
  const CF = ['', 'Yes', 'No'];
  // [letter, key, header, type, team]   type: text | long | date | num | calc | auto | country | generic | cf | inco
  const COLS = [
    ['A', 'bdm', 'BDM', 'text', 'ib'], ['B', 'region', 'Region', 'auto', 'ib'], ['C', 'country', 'Country', 'country', 'ib'],
    ['D', 'cls', 'Classification', 'auto', 'ib'], ['E', 'partner', 'Partner Name', 'text', 'ib'], ['F', 'generic', 'Generic Name', 'generic', 'ib'],
    ['G', 'pack', 'Pack Size', 'auto', 'ib'], ['H', 'container', 'Container', 'auto', 'ib'], ['I', 'unit', 'Mfg_Unit', 'auto', 'ib'],
    ['J', 'aiNo', 'AI NUMBER', 'text', 'ib'], ['K', 'aiDate', 'AI DATE ddmmyy', 'date', 'ib'], ['L', 'aiBy', 'AI BY ddmmyy', 'date', 'ib'],
    ['M', 'fiNo', 'FI No.', 'text', 'ib'], ['N', 'fiDate', 'FI DATE ddmmyy', 'date', 'ib'], ['O', 'fiBy', 'FI BY ddmmyy', 'date', 'ib'],
    ['P', 'fiai', 'FI/AI', 'text', 'ib'], ['Q', 'cf', 'CF', 'cf', 'ib'], ['R', 'payBy', 'Payment by ddmmyy', 'date', 'ib'],
    ['S', 'qty', 'Quantity', 'num', 'ib'], ['T', 'price', 'Price unit  USD', 'num', 'ib'], ['U', 'planUsd', 'Plan (USD)', 'calc', 'ib'],
    ['V', 'planInr', 'Plan (INR)', 'calc', 'ib'], ['W', 'freight', 'Freight / Unit', 'num', 'ib'], ['X', 'fobUnit', 'FOB Price/ Unit', 'calc', 'ib'],
    ['Y', 'inco', 'Inco term', 'inco', 'ib'], ['Z', 'fobValue', 'FOB Value', 'calc', 'ib'], ['AA', 'terms', 'Current Payment Terms', 'text', 'ib'],
    ['AB', 'ibdNote', 'IBD Commnets spl instructions', 'long', 'ib'],
    ['AC', 'pmDate', 'Packing material Date ddmmyy', 'date', 'ppc'], ['AD', 'prodDate', 'Production date ddmmyy', 'date', 'ppc'],
    ['AE', 'packDate', 'Packing date ddmmyy', 'date', 'ppc'], ['AF', 'ppcNote', 'PPC Commnets', 'long', 'ppc'],
    ['AG', 'payStatus', 'Payemnt status by Bir', 'long', 'finance'],
    ['AH', 'rfqDate', 'RFQ Submisison Date', 'date', 'impexp'], ['AI', 'bookDate', 'Booking issuance date', 'date', 'impexp'],
    ['AJ', 'bookStatus', 'Booking status', 'text', 'impexp'], ['AK', 'containers', 'No. of Containers required', 'text', 'logistics'],
    ['AL', 'contStatus', 'Container status', 'text', 'logistics'], ['AM', 'dispatchBy', 'Dispatch by', 'date', 'logistics'],
    ['AN', 'dispatchStatus', 'Dispatch status', 'text', 'logistics'], ['AO', 'logNote', 'Logistic Remarks', 'long', 'logistics']
  ].map(([L, k, h, t, team], i) => ({ L, k, h, t, team, i }));
  const BY = Object.fromEntries(COLS.map(c => [c.k, c]));
  const SUMS = ['qty', 'planUsd', 'planInr', 'fobValue']; // added up in country / region / grand totals
  const DATES = COLS.filter(c => c.t === 'date').map(c => c.k);
  // columns that keep earlier entries (shown struck out): all dates, comments and the teams' status columns
  const HIST = COLS.filter(c => c.t === 'date' || c.t === 'long' || (c.team !== 'ib' && c.t === 'text')).map(c => c.k);
  const NUMS = COLS.filter(c => c.t === 'num').map(c => c.k);

  const n = v => { if (v === null || v === undefined || v === '') return null; const x = typeof v === 'number' ? v : Number(String(v).replace(/,/g, '').trim()); return isFinite(x) ? x : null; };
  const r2 = v => Math.round(v * 1e6) / 1e6;
  // the four calculated columns of a row
  function calc(d, fx) {
    const s = n(d.qty), t = n(d.price), w = n(d.freight), rate = n(fx) || 0;
    const planUsd = s !== null && t !== null ? r2(s * t) : null;
    const fobUnit = t !== null ? r2(t - (w || 0)) : null;
    return { planUsd, planInr: planUsd !== null ? r2(planUsd * rate) : null, fobUnit, fobValue: fobUnit !== null && s !== null ? r2(fobUnit * s) : null };
  }
  const full = (d, fx) => Object.assign({}, d, calc(d, fx));
  // who may change a column: admin everything; IB its own regions' rows (columns A–AB, or every column in a month
  // opened to the IB team); PPC / Finance / Imp-Exp / Logistics their own columns
  function canEdit(team, col, admin, ibAll) {
    const c = BY[col]; if (!c || c.t === 'auto' || c.t === 'calc') return false;
    return !!admin || c.team === team || (team === 'ib' && !!ibAll);
  }
  // columns kept in view while scrolling right (shown first in the portal)
  const PINNED = ['country', 'partner', 'generic', 'pack', 'fiNo', 'qty'];
  const ym = (y, m) => `${y}-${String(m).padStart(2, '0')}`;
  const ymNext = s => { const [y, m] = s.split('-').map(Number); return m === 12 ? ym(y + 1, 1) : ym(y, m + 1); };
  const ymPrev = s => { const [y, m] = s.split('-').map(Number); return m === 1 ? ym(y - 1, 12) : ym(y, m - 1); };
  const ymLabel = s => { const [y, m] = s.split('-').map(Number); return `${MON[m - 1]} ${y}`; };
  const headerOf = (c, month, fx) => (c.k === 'planUsd' ? `${MON[+month.split('-')[1] - 1]} Plan (USD)` : c.k === 'planInr' ? `${MON[+month.split('-')[1] - 1]} Plan (INR @ ${fx})` : c.h);
  const ddmmyy = s => (/^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) ? `${s.slice(8, 10)}-${s.slice(5, 7)}-${s.slice(2, 4)}` : String(s || ''));

  /* rows grouped Region → Country with totals. Returns a list of { kind: 'row' | 'country' | 'region' | 'grand', ... } */
  function grouped(rows, fx, regionOrder) {
    const ro = r => { const i = (regionOrder || []).indexOf(r); return i < 0 ? 999 : i; };
    const sorted = rows.slice().sort((a, b) => ro(a.region) - ro(b.region) || String(a.region).localeCompare(String(b.region)) || String(a.country).localeCompare(String(b.country)) || (a.seq || 0) - (b.seq || 0));
    const out = []; const zero = () => Object.fromEntries(SUMS.map(k => [k, 0]));
    const add = (t, f) => { for (const k of SUMS) { const v = n(f[k]); if (v !== null) t[k] += v; } };
    let g = zero(), reg = null, cty = null, rt = null, ct = null, rn = 0, cn = 0, gn = 0;
    const closeC = () => { if (cty !== null) out.push({ kind: 'country', region: reg, country: cty, sums: ct, count: cn }); };
    const closeR = () => { closeC(); if (reg !== null) out.push({ kind: 'region', region: reg, sums: rt, count: rn }); };
    for (const r of sorted) {
      const f = full(r.d || {}, fx);
      if (r.region !== reg) { closeR(); reg = r.region; rt = zero(); rn = 0; cty = null; }
      if (r.country !== cty) { closeC(); cty = r.country; ct = zero(); cn = 0; }
      out.push({ kind: 'row', row: r, f }); add(ct, f); add(rt, f); add(g, f); cn++; rn++; gn++;
    }
    closeR(); if (sorted.length) out.push({ kind: 'grand', sums: g, count: gn });
    return out;
  }

  /* Excel download – same columns and headers as the format; V1 holds the exchange rate as in the original */
  async function toXlsx(ExcelJS, month, rows, opt) {
    opt = opt || {}; const fx = n(month.fx) || 93;
    const wb = new ExcelJS.Workbook(); wb.creator = 'Aculife-IB Portal'; wb.calcProperties.fullCalcOnLoad = true;
    const ws = wb.addWorksheet('Monthly planner', { views: [{ state: 'frozen', xSplit: 8, ySplit: 1 }] });
    const TEAMFILL = { ib: 'FFDDEBF7', ppc: 'FFE2EFDA', finance: 'FFFFF2CC', impexp: 'FFE4DFEC', logistics: 'FFFCE4D6' };
    const thin = { style: 'thin', color: { argb: 'FFBFBFBF' } }; const box = { top: thin, left: thin, bottom: thin, right: thin };
    COLS.forEach(c => { const h = ws.getRow(1).getCell(c.i + 1);
      h.value = c.k === 'planInr' ? fx : headerOf(c, month.ym, fx);
      h.font = { bold: true, size: 10 }; h.alignment = { wrapText: true, vertical: 'middle', horizontal: 'center' }; h.border = box;
      h.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: TEAMFILL[c.team] } };
      ws.getColumn(c.i + 1).width = c.t === 'long' ? 30 : c.k === 'generic' ? 44 : c.k === 'partner' ? 26 : c.t === 'date' ? 12.5 : c.k === 'planInr' ? 17 : c.t === 'calc' ? 15 : c.t === 'num' ? 13 : 15; });
    ws.getRow(1).height = 42;
    if (ws.getRow(1).getCell(BY.planInr.i + 1)) ws.getRow(1).getCell(BY.planInr.i + 1).note = `Exchange rate (INR per US$) for ${ymLabel(month.ym)} – Plan (INR) = Plan (USD) × this rate`;
    const G = grouped(rows, fx, opt.regionOrder); let xr = 2; const start = { country: null, region: null }; let first = 2;
    const L = k => BY[k].L; const sumF = (k, a, b) => `SUBTOTAL(9,${L(k)}${a}:${L(k)}${b})`;
    for (const item of G) {
      const row = ws.getRow(xr);
      if (item.kind === 'row') {
        const r = item.row, d = r.d || {}, hist = r.hist || {};
        if (start.region === null) start.region = xr; if (start.country === null) start.country = xr;
        for (const c of COLS) {
          const cell = row.getCell(c.i + 1); cell.border = box; cell.alignment = { vertical: 'top', wrapText: c.t === 'long' };
          if (c.t === 'calc') {
            const Q = k => BY[k].L + xr; const S_ = Q('qty'), T_ = Q('price'), U_ = Q('planUsd'), W_ = Q('freight'), X_ = Q('fobUnit');
            const f = { planUsd: `IF(AND(ISNUMBER(${S_}),ISNUMBER(${T_})),${S_}*${T_},"")`, planInr: `IF(ISNUMBER(${U_}),${U_}*$${BY.planInr.L}$1,"")`, fobUnit: `IF(ISNUMBER(${T_}),${T_}-N(${W_}),"")`, fobValue: `IF(AND(ISNUMBER(${X_}),ISNUMBER(${S_})),${X_}*${S_},"")` }[c.k];
            const v = item.f[c.k]; cell.value = { formula: f, result: v === null ? '' : v }; cell.numFmt = '#,##0.00'; continue;
          }
          let v = d[c.k];
          if (c.t === 'num') { const x = n(v); cell.value = x; if (x !== null) cell.numFmt = c.k === 'qty' ? '#,##0' : '#,##0.00##'; continue; }
          if (c.t === 'date') {
            const old = (hist[c.k] || []).filter(Boolean);
            if (old.length) { // old dates struck out, then the current one
              cell.alignment = { vertical: 'top', wrapText: true };
              cell.value = { richText: [...old.map(o => ({ text: ddmmyy(o) + ' ', font: { strike: true, color: { argb: 'FF8C8C8C' }, size: 10 } })), { text: v ? ddmmyy(v) : '', font: { bold: true, size: 10 } }] };
            } else if (/^\d{4}-\d{2}-\d{2}$/.test(String(v || ''))) { cell.value = new Date(v + 'T00:00:00Z'); cell.numFmt = 'dd-mm-yy'; }
            else cell.value = v || null;
            continue;
          }
          const oldT = HIST.includes(c.k) ? (hist[c.k] || []).filter(Boolean) : [];
          if (oldT.length) { // earlier comments struck out, the latest one after them
            cell.value = { richText: [...oldT.map(o => ({ text: String(o) + '\n', font: { strike: true, color: { argb: 'FF8C8C8C' }, size: 9 } })), { text: v ? String(v) : '', font: { size: 10 } }] };
            cell.alignment = { vertical: 'top', wrapText: true }; continue;
          }
          cell.value = v === undefined || v === '' ? null : v;
        }
        if (r.carried) row.getCell(1).note = `Carried forward from ${ymLabel(r.carried)}`;
      } else {
        const label = item.kind === 'country' ? `${item.country} – Total` : item.kind === 'region' ? `${item.region} – Region total` : 'GRAND TOTAL';
        const fill = item.kind === 'country' ? 'FFF2F2F2' : item.kind === 'region' ? 'FFFFF2CC' : 'FFD9E1F2';
        const a = item.kind === 'country' ? start.country : item.kind === 'region' ? start.region : first;
        for (const c of COLS) { const cell = row.getCell(c.i + 1); cell.border = box; cell.font = { bold: true }; cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } }; }
        row.getCell(BY.country.i + 1).value = label; row.getCell(BY.region.i + 1).value = item.kind === 'grand' ? '' : item.region;
        for (const k of SUMS) { const c = row.getCell(BY[k].i + 1); c.value = { formula: sumF(k, a, xr - 1), result: r2(item.sums[k]) }; c.numFmt = k === 'qty' ? '#,##0' : '#,##0.00'; }
        if (item.kind === 'country') start.country = null; if (item.kind === 'region') { start.region = null; start.country = null; }
      }
      xr++;
    }
    const last = xr - 1;
    // drop-down lists as in the format
    if (last >= 2) {
      ws.dataValidations.add(`${BY.cf.L}2:${BY.cf.L}${last}`, { type: 'list', allowBlank: true, formulae: ['"Yes,No"'] });
      ws.dataValidations.add(`${BY.inco.L}2:${BY.inco.L}${last}`, { type: 'list', allowBlank: true, formulae: ['"CIF,FOB,Ex-Factory"'] });
    }
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(1, last), column: COLS.length } };
    ws.pageSetup = { orientation: 'landscape', paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: '1:1' };
    if (ws.properties) delete ws.properties.outlineProperties;
    // short note sheet
    const s = wb.addWorksheet('About');
    s.getCell('A1').value = `Monthly Planner – ${ymLabel(month.ym)}`; s.getCell('A1').font = { bold: true, size: 14 };
    [['Downloaded', new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC'], ['Rows', rows.length], ['Exchange rate (V1)', fx],
      ['Columns', 'A–AB IB team · AC–AF PPC · AG Finance · AH–AJ Imp-Exp · AK–AO Logistics'], ['Dates and comments', 'Earlier dates, comments and status updates are shown struck out before the current one'],
      ['Totals', 'Country total, Region total and Grand total rows use SUBTOTAL, so filtering keeps them right']].forEach(([a, b], i) => { s.getCell(i + 3, 1).value = a; s.getCell(i + 3, 1).font = { bold: true }; s.getCell(i + 3, 2).value = b; });
    s.getColumn(1).width = 22; s.getColumn(2).width = 70;
    return wb;
  }
  return { HIST, PINNED, COLS, BY, TEAMS, INCO, CF, SUMS, DATES, NUMS, MON, n, calc, full, canEdit, grouped, toXlsx, ym, ymNext, ymPrev, ymLabel, headerOf, ddmmyy };
});
