/* Price Approval engine – shared by the server (Excel print) and the browser (form, checks, live calculations).
 * Price Approval – Trade follows the "Price approval – Trade" Excel format (Master Sheet - PA):
 *   Freight / unit      = Freight per container (US$) / Units per container
 *   Ex-factory US$      = Requested price (US$) – Freight / unit
 *   Ex-factory INR      = Exchange rate × Ex-factory US$
 *   Business plan in $  = Business plan in units × Requested price
 *   Gross margin %      = 1 – COP (INR) / Ex-factory INR
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PAE = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const MAX_LINES = 50;
  const FIRST = 10;                 // first product row in the template
  const PARAM = FIRST + MAX_LINES;  // row with exchange rate, freight and the total
  const TERMS = PARAM + 2;          // first terms row
  const SIGN = TERMS + 9;           // signature row
  const KINDS = {
    trade: { name: 'Price Approval – Trade', short: 'Trade', prefix: 'PA/TR', ic: '🛒', ready: true, desc: 'Price request for a distributor or tender, with ex-factory, freight, gross margin and EXIM benchmarks.' },
    change: { name: 'Price Approval – Price Change', short: 'Price Change', prefix: 'PA/PC', ic: '🔁', ready: true, desc: 'Change of an existing price: previous price and new proposed price side by side, with ex-factory, gross margin, business plan and EXIM benchmarks.' },
    tender: { name: 'Price Approval – Tender', short: 'Tender', prefix: 'PA/TN', ic: '📜', ready: true, desc: 'Tender price with QC, custom & clearance, internal freight, warehouse costs, distributor margin, final quote and last won price.' },
    tenderc: { name: 'Price Approval – Tender with Commission', short: 'Tender with Commission', prefix: 'PA/TC', ic: '💼', ready: true, desc: 'The Tender sheet plus commission on the ex-factory price and the gross margin after commission (GM % change).' }
  };
  const DEAL = ['Trade', 'Tender'];
  const INCOTERM = ['CIF', 'FOB', 'Ex-Factory', 'DDP', 'CIP', 'CPT'];
  const QTY_BASIS = ['Business Plan', 'Order Qty'];   // what the quantity columns mean for this request
  const qtyWord = d => (d && d.qtyBasis === 'Order Qty' ? 'Order Qty' : 'Business plan');
  const DMF = ['DMF', 'Non DMF'];
  const CARTON = ['With Monocarton', 'Without Monocarton'];
  const PRICE_TO = ['Hospital', 'Distributor', 'Tender Body'];
  const PURCHASE = ['Tender (One time)', 'Tender (Rate Contract)', 'Direct Purchase'];
  const THROUGH = ['Distributor', 'Company'];
  const LISTS = { dealType: DEAL, incoterm: INCOTERM, qtyBasis: QTY_BASIS, priceTo: PRICE_TO, purchase: PURCHASE, through: THROUGH };
  const LINE_LISTS = { dmf: DMF, carton: CARTON };
  // product line fields in the order the user fills them (generic → volume and Mfg unit come from the list)
  const LINE_FIELDS = ['generic', 'dmf', 'carton', 'volume', 'mfg', 'pts', 'price', 'upc', 'units', 'cop',
    'hiQty', 'hiMmyy', 'hiCo', 'hiPrice', 'loQty', 'loMmyy', 'loCo', 'loPrice'];
  const LINE_NUM = ['pts', 'price', 'upc', 'units', 'cop', 'hiQty', 'hiPrice', 'loQty', 'loPrice'];
  // Price Change: previous price block and new proposed price block for each product
  const CHANGE_FIELDS = ['generic', 'dmf', 'carton', 'volume', 'mfg', 'pts', 'upc', 'pPrice', 'pCop', 'pUnits', 'nPrice', 'nCop', 'nUnits',
    'hiQty', 'hiMmyy', 'hiCo', 'hiPrice', 'loQty', 'loMmyy', 'loCo', 'loPrice'];
  const CHANGE_NUM = ['pts', 'upc', 'pPrice', 'pCop', 'pUnits', 'nPrice', 'nCop', 'nUnits', 'hiQty', 'hiPrice', 'loQty', 'loPrice'];
  // Tender: the Trade product line plus the last won price; tender cost % are set once per request
  const TENDER_FIELDS = ['generic', 'dmf', 'carton', 'volume', 'mfg', 'pts', 'price', 'upc', 'units', 'cop', 'lastWon',
    'hiQty', 'hiMmyy', 'hiCo', 'hiPrice', 'loQty', 'loMmyy', 'loCo', 'loPrice'];
  const TENDER_NUM = ['pts', 'price', 'upc', 'units', 'cop', 'lastWon', 'hiQty', 'hiPrice', 'loQty', 'loPrice'];
  const PCT = ['qcPct', 'customPct', 'inlandPct', 'whPct', 'marginPct'];   // entered as %, e.g. 2 = 2%
  const isTender = kind => kind === 'tender' || kind === 'tenderc';
  const pctOf = kind => (kind === 'tenderc' ? [...PCT, 'commPct'] : isTender(kind) ? PCT : []);
  const kindOf = d => (d && (d.kind === 'change' || isTender(d.kind)) ? d.kind : d && !d.kind && (d.lines || []).some(l => l && 'pPrice' in l) ? 'change' : 'trade');
  const fieldsOf = kind => (kind === 'change' ? CHANGE_FIELDS : isTender(kind) ? TENDER_FIELDS : LINE_FIELDS);
  const numOf = kind => (kind === 'change' ? CHANGE_NUM : isTender(kind) ? TENDER_NUM : LINE_NUM);
  const LINE_LABEL = { generic: 'Generic name', dmf: 'DMF / Non DMF', carton: 'Monocarton', volume: 'Volume', mfg: 'Mfg unit', pts: 'PTS',
    price: 'Requested price', upc: 'Units / container', units: 'Business plan / Order qty units', cop: 'COP (INR)',
    hiQty: 'EXIM highest – Qty', hiMmyy: 'EXIM highest – MM/YY', hiCo: 'EXIM highest – Co.', hiPrice: 'EXIM highest – Price',
    loQty: 'EXIM lowest – Qty', loMmyy: 'EXIM lowest – MM/YY', loCo: 'EXIM lowest – Co.', loPrice: 'EXIM lowest – Price',
    lastWon: 'Last won price', pPrice: 'Previous price', pCop: 'Previous COP (INR)', pUnits: 'Previous units (business plan / order qty)', nPrice: 'New proposed price', nCop: 'New COP (INR)', nUnits: 'New units (business plan / order qty)' };
  // header and terms fields in filling order (all required)
  const HEAD = ['date', 'country', 'distributor', 'dealType', 'incoterm', 'qtyBasis', 'fx', 'freight'];
  const TENDER_HEAD = ['date', 'country', 'distributor', 'tenderNo', 'incoterm', 'qtyBasis', 'fx', 'freight', ...PCT];
  const headOf = kind => (kind === 'tenderc' ? [...TENDER_HEAD, 'commPct'] : kind === 'tender' ? TENDER_HEAD : HEAD);
  const TERM_FIELDS = ['priceTo', 'purchase', 'through', 'shelfLife', 'payment', 'delivery', 'commission', 'termRemarks'];
  const TENDER_TERMS = ['priceTo', 'purchase', 'through', 'bankGuarantee', 'shelfLife', 'payment', 'delivery', 'penalty', 'commission', 'termRemarks'];
  const termsOf = kind => (isTender(kind) ? TENDER_TERMS : TERM_FIELDS);
  const SIGN_FIELDS = ['bdm', 'bdm2', 'checker', 'approver1', 'approver2'];
  const LABEL = { date: 'Date', country: 'Country', distributor: 'Name of distributor', dealType: 'Tender / Trade', incoterm: 'Incoterm', qtyBasis: 'Business Plan or Order Qty',
    fx: 'Exchange rate (INR per US$)', freight: 'Freight per container (US$)', priceTo: 'Price to be given to', purchase: 'Type of purchase',
    through: 'Supplies through', shelfLife: 'Any shelf life requirement', payment: 'Payment terms', delivery: 'Delivery',
    commission: 'Commission', termRemarks: 'Remarks', bankGuarantee: 'Bank guarantee requirement', penalty: 'Penalty', tenderNo: 'Tender No.',
    qcPct: 'QC charge %', customPct: 'Custom & clearance %', inlandPct: 'Internal freight %', whPct: 'Warehouse & distribution %', marginPct: 'Distributor margin on FOB %', commPct: 'Commission %', bdm: 'Name 1 (BDM)', bdm2: 'Name 2', checker: 'Checked by', approver1: 'Approver', approver2: 'Final approver (CEO)' };
  const TEXT = ['no', 'date', 'country', 'distributor', 'dealType', 'tenderNo', 'incoterm', 'qtyBasis', 'bankGuarantee', 'penalty', ...TERM_FIELDS, ...SIGN_FIELDS, 'remarks'];
  const DEFAULTS = { commPct: 2, qcPct: 0.01, customPct: 2, inlandPct: 1, whPct: 1, marginPct: 5, bdm: '', bdm2: '', dealType: '', incoterm: '', qtyBasis: '', priceTo: '', purchase: '', through: '', shelfLife: '', payment: '', delivery: '', commission: '', termRemarks: '', tenderNo: '', bankGuarantee: '', penalty: '',
    checker: 'Mr Lalit Prajapti', approver1: 'Mr Neeraj Juneja', approver2: 'Mr GuhaPrasad Sir', fx: 95, freight: 3000 };
  const SUGGEST = { payment: ['LC 60days', 'LC at sight', 'Advance', 'CAD', 'DA 60 days', 'DA 90 days'], delivery: ['Within 3 Months', 'Within 45 days', 'Within 2 Months'],
    commission: ['None'], penalty: ['None'], bankGuarantee: ['None'], shelfLife: ['> 80% Shelf Life', '> 75% Shelf Life', '> 60% Shelf Life'] };

  const n = v => { if (v === '' || v === null || v === undefined) return null; const x = typeof v === 'number' ? v : parseFloat(String(v).replace(/,/g, '')); return isFinite(x) ? x : null; };
  const has = v => v !== null && v !== undefined && String(v).trim() !== '';
  const r9 = x => (x === null ? null : Math.round(x * 1e9) / 1e9);
  const priceOf = l => (has(l.price) ? l.price : l.cif); // older drafts called it "cif"
  // one price block: freight/unit, ex-factory US$ and INR, price in INR, gross margin and business plan $
  function calcSide(priceV, copV, unitsV, upcV, fx, freight) {
    const price = n(priceV), upc = n(upcV), units = n(unitsV), cop = n(copV), F = n(fx), H = n(freight);
    const freightU = upc ? (H || 0) / upc : null;
    const exUsd = price === null ? null : price - (freightU || 0);
    const exInr = exUsd === null ? null : (F || 0) * exUsd;
    const inr = price === null ? null : (F || 0) * price;
    const biz = price === null || units === null ? null : units * price;
    const gm = cop === null || !exInr ? null : 1 - cop / exInr;
    return { freightU: r9(freightU), exUsd: r9(exUsd), exInr: r9(exInr), inr: r9(inr), biz: r9(biz), gm: r9(gm) };
  }
  const calcLine = (l, fx, freight) => calcSide(priceOf(l), l.cop, l.units, l.upc, fx, freight);
  // Tender costs on the ex-factory US$ price (as in the Tender sheet): QC, custom & clearance, internal freight,
  // warehouse & distribution; landed cost = requested price + those; final quote = landed cost + distributor margin
  function calcTender(l, d) {
    const c = calcLine(l, d.fx, d.freight); const pc = k => (n(d[k]) || 0) / 100; const b = c.exUsd;
    const f = k => (b === null ? null : r9(b * pc(k)));
    const qc = f('qcPct'), custom = f('customPct'), inland = f('inlandPct'), wh = f('whPct'), margin = f('marginPct');
    const price = n(priceOf(l));
    const landed = price === null ? null : r9(price + (qc || 0) + (custom || 0) + (inland || 0) + (wh || 0));
    const quote = landed === null ? null : r9(landed + (margin || 0));
    // Tender with Commission: commission on ex-factory US$, and GM after it = 1 – (COP in US$ + commission) / ex-factory US$
    const commission = kindOf(d) === 'tenderc' ? f('commPct') : null;
    const cop = n(l.cop), F = n(d.fx);
    const gmAfter = kindOf(d) !== 'tenderc' || cop === null || !F || !b ? null : r9(1 - (cop / F + (commission || 0)) / b);
    return { ...c, qc, custom, inland, wh, landed, margin, quote, commission, gmAfter };
  }
  const calcChange = (l, fx, freight) => ({ p: calcSide(l.pPrice, l.pCop, l.pUnits, l.upc, fx, freight), n: calcSide(l.nPrice, l.nCop, l.nUnits, l.upc, fx, freight) });
  const lineUsed = l => !!l && typeof l === 'object' && Object.keys(l).some(k => k !== 'volume' && k !== 'mfg' && has(l[k]));
  function totals(d) {
    const ls = (d.lines || []).filter(lineUsed); let biz = 0, units = 0, prevBiz = 0;
    if (kindOf(d) === 'change') ls.forEach(l => { const c = calcChange(l, d.fx, d.freight); biz += c.n.biz || 0; prevBiz += c.p.biz || 0; units += n(l.nUnits) || 0; });
    else ls.forEach(l => { const c = calcLine(l, d.fx, d.freight); biz += c.biz || 0; units += n(l.units) || 0; });
    return { lines: ls.length, biz: r9(biz), prevBiz: r9(prevBiz), units };
  }
  // first missing required item, in filling order – '' when everything is complete
  function missing(d) {
    const K = kindOf(d);
    for (const k of headOf(K)) if (!has(d[k])) return LABEL[k];
    for (const k of pctOf(K)) if (n(d[k]) === null || n(d[k]) < 0) return LABEL[k] + ' (number)';
    if (n(d.fx) === null || n(d.fx) <= 0) return LABEL.fx;
    if (n(d.freight) === null || n(d.freight) < 0) return LABEL.freight;
    const ls = (d.lines || []).filter(lineUsed);
    if (!ls.length) return 'at least one product';
    const F = fieldsOf(kindOf(d)), NUM = numOf(kindOf(d));
    for (let i = 0; i < ls.length; i++) for (const k of F) {
      if (!has(ls[i][k])) return `Product ${i + 1}: ${LINE_LABEL[k]}`;
      if (NUM.includes(k) && n(ls[i][k]) === null) return `Product ${i + 1}: ${LINE_LABEL[k]} (number)`;
    }
    for (const k of termsOf(K)) if (!has(d[k])) return LABEL[k];
    if (!has(d.bdm)) return LABEL.bdm;
    if (!has(d.bdm2)) return LABEL.bdm2;
    return '';
  }
  const ddmmyyyy = d => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d || ''); return m ? `${m[3]}-${m[2]}-${m[1]}` : d || ''; };
  // Check boxes as in the original format: Wingdings ü = tick, □ = not selected
  const boxRich = (opts, sel) => {
    const f = { name: 'Calibri', bold: true, size: 18 }, w = { name: 'Wingdings', charset: 2, bold: true, size: 18 };
    const rt = [];
    opts.forEach((o, i) => { rt.push(o === sel ? { text: 'ü', font: w } : { text: '□', font: f }); rt.push({ text: ' ' + o + (i < opts.length - 1 ? '            ' : ''), font: f }); });
    return { richText: rt };
  };

  /* Fill the Excel template (the user's own format) with one trade price approval. */
  async function toXlsx(ExcelJS, templateBuf, d, meta) {
    if (kindOf(d) === 'change') return toXlsxChange(ExcelJS, templateBuf, d, meta);
    if (isTender(kindOf(d))) return toXlsxTender(ExcelJS, templateBuf, d, meta);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(templateBuf);
    const ws = wb.worksheets[0];
    const set = (a, v) => { ws.getCell(a).value = v === undefined || v === '' ? null : v; };
    const fval = (a, result) => { const c = ws.getCell(a); const f = c.formula || (c.value && c.value.formula); if (f) c.value = { formula: f, result: result === null || result === undefined ? '' : result }; else c.value = result; };
    const num = v => (n(v) === null ? (has(v) ? String(v) : null) : n(v));
    set('C2', ddmmyyyy(d.date)); set('C3', d.country); set('C4', d.distributor);
    set('C5', String(d.dealType || '').toUpperCase()); set('C6', d.incoterm);
    if (d.incoterm) set('K7', `Requested Price (${d.incoterm} US$)`);
    { const W = qtyWord(d); set('L7', `${W} in units`); set('M7', `${W} in $`); set(`K${PARAM}`, `Total ${W.toLowerCase()} in $:`); }
    set(`H${PARAM}`, n(d.fx)); set(`J${PARAM}`, n(d.freight));
    const lines = (d.lines || []).filter(lineUsed).slice(0, MAX_LINES);
    for (let i = 0; i < MAX_LINES; i++) {
      const r = FIRST + i, l = lines[i];
      if (!l) { ws.getRow(r).hidden = i > 0 || lines.length > 0; for (const c of ['H', 'I', 'J', 'M', 'O']) fval(c + r, ''); if (!lines.length && i === 0) set('A' + r, null); continue; }
      const c = calcLine(l, d.fx, d.freight);
      set('A' + r, i + 1); set('B' + r, l.generic); set('C' + r, l.dmf); set('D' + r, l.carton); set('E' + r, l.volume); set('F' + r, l.mfg);
      set('G' + r, num(l.pts)); set('K' + r, n(priceOf(l))); set('L' + r, n(l.units)); set('N' + r, n(l.cop)); set('X' + r, n(l.upc));
      set('P' + r, num(l.hiQty)); set('Q' + r, l.hiMmyy); set('R' + r, l.hiCo); set('S' + r, num(l.hiPrice));
      set('T' + r, num(l.loQty)); set('U' + r, l.loMmyy); set('V' + r, l.loCo); set('W' + r, num(l.loPrice));
      fval('H' + r, c.exInr); fval('I' + r, c.exUsd); fval('J' + r, c.freightU); fval('M' + r, c.biz); fval('O' + r, c.gm);
    }
    fval(`M${PARAM}`, totals(d).biz);
    set('E' + TERMS, boxRich(PRICE_TO, d.priceTo));
    set('E' + (TERMS + 1), boxRich(PURCHASE, d.purchase));
    set('E' + (TERMS + 2), boxRich(THROUGH, d.through));
    set('E' + (TERMS + 3), d.shelfLife); set('E' + (TERMS + 4), d.payment); set('E' + (TERMS + 5), d.delivery);
    set('E' + (TERMS + 6), d.commission); set('E' + (TERMS + 7), d.termRemarks);
    { const rc = ws.getCell('E' + (TERMS + 7)); rc.style = { ...rc.style, alignment: { horizontal: 'left', vertical: 'top', wrapText: true, indent: 1 } };
      const lines = Math.max(1, Math.ceil(String(d.termRemarks || '').length / 160) + (String(d.termRemarks || '').match(/\n/g) || []).length);
      ws.getRow(TERMS + 7).height = Math.max(28, Math.min(160, lines * 24)); }
    set('A' + SIGN, d.bdm); set('E' + SIGN, d.bdm2); set('I' + SIGN, d.checker); set('N' + SIGN, d.approver1); set('S' + SIGN, d.approver2);
    // up to 20 products fit one page; more products run onto further pages with the column headings repeated
    ws.pageSetup = { ...(ws.pageSetup || {}), printArea: `A$1:W$${SIGN + 6}`, printTitlesRow: '7:9', orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: lines.length > 20 ? 0 : 1,
      horizontalCentered: true, margins: { left: 0.3, right: 0.3, top: 0.4, bottom: 0.5, header: 0.2, footer: 0.2 } };
    if (meta) {
      const tag = [meta.no, meta.status, meta.approved].filter(Boolean).join('  ·  ');
      ws.headerFooter = { ...(ws.headerFooter || {}), oddFooter: '&L&8Aculife-IB Portal  ·  ' + tag.replace(/&/g, '&&') + '&R&8Printed &D' };
    }
    // Excel (unlike LibreOffice) refuses the sheet if <outlinePr> comes after <pageSetUpPr>: ExcelJS writes them in that order, so drop it
    if (ws.properties) { delete ws.properties.outlineProperties; delete ws.properties.outlineLevelCol; delete ws.properties.outlineLevelRow; }
    wb.calcProperties = { ...(wb.calcProperties || {}), fullCalcOnLoad: true };
    return wb.xlsx.writeBuffer();
  }
  /* Tender print: the Trade sheet plus tender cost columns P..W; the cost % sit in row 9 above them. */
  async function toXlsxTender(ExcelJS, templateBuf, d, meta) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(templateBuf);
    const ws = wb.worksheets[0];
    const TT = PARAM + 2, SG = TT + TENDER_TERMS.length + 1;
    const CM = kindOf(d) === 'tenderc', X2 = CM ? 2 : 0;
    const cl = i => { let s_ = '', x = i; while (x > 0) { const m = (x - 1) % 26; s_ = String.fromCharCode(65 + m) + s_; x = Math.floor((x - 1) / 26); } return s_; };
    const E = j => cl(24 + X2 + j);   // EXIM columns (X.. or Z..)
    const set = (a, v) => { ws.getCell(a).value = v === undefined || v === '' ? null : v; };
    const fval = (a, result) => { const c = ws.getCell(a); const f = c.formula || (c.value && c.value.formula); if (f) c.value = { formula: f, result: result === null || result === undefined ? '' : result }; else c.value = result; };
    const num = v => (n(v) === null ? (has(v) ? String(v) : null) : n(v));
    set('C2', ddmmyyyy(d.date)); set('C3', d.country); set('C4', d.distributor); set('C5', d.tenderNo); set('C6', d.incoterm);
    if (d.incoterm) set('K7', `Requested Price (${d.incoterm} US$)`);
    { const W = qtyWord(d); set('L7', `${W} in units`); set('M7', `${W} in $`); set(`K${PARAM}`, `Total ${W.toLowerCase()} in $:`); }
    [['P9', 'qcPct'], ['Q9', 'customPct'], ['R9', 'inlandPct'], ['S9', 'whPct'], ['U9', 'marginPct'], ...(CM ? [['X9', 'commPct']] : [])].forEach(([a, k]) => set(a, n(d[k]) === null ? null : n(d[k]) / 100));
    set(`H${PARAM}`, n(d.fx)); set(`J${PARAM}`, n(d.freight));
    const lines = (d.lines || []).filter(lineUsed).slice(0, MAX_LINES);
    const FORM = ['H', 'I', 'J', 'M', 'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', ...(CM ? ['X', 'Y'] : [])];
    for (let i = 0; i < MAX_LINES; i++) {
      const r = FIRST + i, l = lines[i];
      if (!l) { ws.getRow(r).hidden = i > 0 || lines.length > 0; for (const c of FORM) fval(c + r, ''); if (!lines.length && i === 0) set('A' + r, null); continue; }
      const c = calcTender(l, d);
      set('A' + r, i + 1); set('B' + r, l.generic); set('C' + r, l.dmf); set('D' + r, l.carton); set('E' + r, l.volume); set('F' + r, l.mfg);
      set('G' + r, num(l.pts)); set('K' + r, n(priceOf(l))); set('L' + r, n(l.units)); set('N' + r, n(l.cop)); set('W' + r, n(l.lastWon)); set(cl(32 + X2) + r, n(l.upc));
      set(E(0) + r, num(l.hiQty)); set(E(1) + r, l.hiMmyy); set(E(2) + r, l.hiCo); set(E(3) + r, num(l.hiPrice));
      set(E(4) + r, num(l.loQty)); set(E(5) + r, l.loMmyy); set(E(6) + r, l.loCo); set(E(7) + r, num(l.loPrice));
      fval('J' + r, c.freightU); fval('I' + r, c.exUsd); fval('H' + r, c.exInr); fval('M' + r, c.biz); fval('O' + r, c.gm);
      fval('P' + r, c.qc); fval('Q' + r, c.custom); fval('R' + r, c.inland); fval('S' + r, c.wh); fval('T' + r, c.landed); fval('U' + r, c.margin); fval('V' + r, c.quote);
      if (CM) { fval('X' + r, c.commission); fval('Y' + r, c.gmAfter); }
    }
    fval(`M${PARAM}`, totals(d).biz);
    set('E' + TT, boxRich(PRICE_TO, d.priceTo)); set('E' + (TT + 1), boxRich(PURCHASE, d.purchase)); set('E' + (TT + 2), boxRich(THROUGH, d.through));
    set('E' + (TT + 3), d.bankGuarantee); set('E' + (TT + 4), d.shelfLife); set('E' + (TT + 5), d.payment); set('E' + (TT + 6), d.delivery);
    set('E' + (TT + 7), d.penalty); set('E' + (TT + 8), d.commission); set('E' + (TT + 9), d.termRemarks);
    { const rc = ws.getCell('E' + (TT + 9)); rc.style = { ...rc.style, alignment: { horizontal: 'left', vertical: 'top', wrapText: true, indent: 1 } };
      const lines_ = Math.max(1, Math.ceil(String(d.termRemarks || '').length / 160) + (String(d.termRemarks || '').match(/\n/g) || []).length);
      ws.getRow(TT + 9).height = Math.max(28, Math.min(160, lines_ * 24)); }
    set('A' + SG, d.bdm); set('E' + SG, d.bdm2); set('K' + SG, d.checker); set('P' + SG, d.approver1); set(cl(24 + X2) + SG, d.approver2);
    ws.pageSetup = { ...(ws.pageSetup || {}), printArea: `A$1:${cl(31 + X2)}$${SG + 6}`, printTitlesRow: '7:9', orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: lines.length > 20 ? 0 : 1,
      horizontalCentered: true, margins: { left: 0.3, right: 0.3, top: 0.4, bottom: 0.5, header: 0.2, footer: 0.2 } };
    if (meta) {
      const tag = [meta.no, meta.status, meta.approved].filter(Boolean).join('  ·  ');
      ws.headerFooter = { ...(ws.headerFooter || {}), oddFooter: '&L&8Aculife-IB Portal  ·  ' + tag.replace(/&/g, '&&') + '&R&8Printed &D' };
    }
    if (ws.properties) { delete ws.properties.outlineProperties; delete ws.properties.outlineLevelCol; delete ws.properties.outlineLevelRow; }
    wb.calcProperties = { ...(wb.calcProperties || {}), fullCalcOnLoad: true };
    return wb.xlsx.writeBuffer();
  }
  /* Price Change print: the same sheet with a Previous Price block (H..P) and a New Proposed Price block (Q..Y). */
  async function toXlsxChange(ExcelJS, templateBuf, d, meta) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(templateBuf);
    const ws = wb.worksheets[0];
    const set = (a, v) => { ws.getCell(a).value = v === undefined || v === '' ? null : v; };
    const fval = (a, result) => { const c = ws.getCell(a); const f = c.formula || (c.value && c.value.formula); if (f) c.value = { formula: f, result: result === null || result === undefined ? '' : result }; else c.value = result; };
    const num = v => (n(v) === null ? (has(v) ? String(v) : null) : n(v));
    set('C2', ddmmyyyy(d.date)); set('C3', d.country); set('C4', d.distributor);
    set('C5', String(d.dealType || '').toUpperCase()); set('C6', d.incoterm);
    if (d.incoterm) { set('K8', `Price (${d.incoterm} US$)`); set('T8', `Price (${d.incoterm} US$)`); }
    { const W = qtyWord(d); for (const c of ['O8', 'X8']) set(c, `${W} in units`); for (const c of ['P8', 'Y8']) set(c, `${W} in $`);
      set(`K${PARAM}`, `Total ${W.toLowerCase()} in $ (previous):`); set(`T${PARAM}`, `Total ${W.toLowerCase()} in $ (new):`); }
    set(`H${PARAM}`, n(d.fx)); set(`J${PARAM}`, n(d.freight));
    const lines = (d.lines || []).filter(lineUsed).slice(0, MAX_LINES);
    const FORM = ['H', 'I', 'J', 'L', 'N', 'P', 'Q', 'R', 'S', 'U', 'W', 'Y'];
    for (let i = 0; i < MAX_LINES; i++) {
      const r = FIRST + i, l = lines[i];
      if (!l) { ws.getRow(r).hidden = i > 0 || lines.length > 0; for (const c of FORM) fval(c + r, ''); if (!lines.length && i === 0) set('A' + r, null); continue; }
      const c = calcChange(l, d.fx, d.freight);
      set('A' + r, i + 1); set('B' + r, l.generic); set('C' + r, l.dmf); set('D' + r, l.carton); set('E' + r, l.volume); set('F' + r, l.mfg);
      set('G' + r, num(l.pts)); set('AH' + r, n(l.upc));
      set('K' + r, n(l.pPrice)); set('M' + r, n(l.pCop)); set('O' + r, n(l.pUnits));
      set('T' + r, n(l.nPrice)); set('V' + r, n(l.nCop)); set('X' + r, n(l.nUnits));
      set('Z' + r, num(l.hiQty)); set('AA' + r, l.hiMmyy); set('AB' + r, l.hiCo); set('AC' + r, num(l.hiPrice));
      set('AD' + r, num(l.loQty)); set('AE' + r, l.loMmyy); set('AF' + r, l.loCo); set('AG' + r, num(l.loPrice));
      fval('J' + r, c.p.freightU); fval('I' + r, c.p.exUsd); fval('H' + r, c.p.exInr); fval('L' + r, c.p.inr); fval('N' + r, c.p.gm); fval('P' + r, c.p.biz);
      fval('S' + r, c.n.freightU); fval('R' + r, c.n.exUsd); fval('Q' + r, c.n.exInr); fval('U' + r, c.n.inr); fval('W' + r, c.n.gm); fval('Y' + r, c.n.biz);
    }
    const t = totals(d); fval(`P${PARAM}`, t.prevBiz); fval(`Y${PARAM}`, t.biz);
    set('E' + TERMS, boxRich(PRICE_TO, d.priceTo));
    set('E' + (TERMS + 1), boxRich(PURCHASE, d.purchase));
    set('E' + (TERMS + 2), boxRich(THROUGH, d.through));
    set('E' + (TERMS + 3), d.shelfLife); set('E' + (TERMS + 4), d.payment); set('E' + (TERMS + 5), d.delivery);
    set('E' + (TERMS + 6), d.commission); set('E' + (TERMS + 7), d.termRemarks);
    { const rc = ws.getCell('E' + (TERMS + 7)); rc.style = { ...rc.style, alignment: { horizontal: 'left', vertical: 'top', wrapText: true, indent: 1 } };
      const lines = Math.max(1, Math.ceil(String(d.termRemarks || '').length / 160) + (String(d.termRemarks || '').match(/\n/g) || []).length);
      ws.getRow(TERMS + 7).height = Math.max(28, Math.min(160, lines * 24)); }
    set('A' + SIGN, d.bdm); set('E' + SIGN, d.bdm2); set('K' + SIGN, d.checker); set('Q' + SIGN, d.approver1); set('Z' + SIGN, d.approver2);
    ws.pageSetup = { ...(ws.pageSetup || {}), printArea: `A$1:AG$${SIGN + 6}`, printTitlesRow: '7:9', orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: lines.length > 20 ? 0 : 1,
      horizontalCentered: true, margins: { left: 0.3, right: 0.3, top: 0.4, bottom: 0.5, header: 0.2, footer: 0.2 } };
    if (meta) {
      const tag = [meta.no, meta.status, meta.approved].filter(Boolean).join('  ·  ');
      ws.headerFooter = { ...(ws.headerFooter || {}), oddFooter: '&L&8Aculife-IB Portal  ·  ' + tag.replace(/&/g, '&&') + '&R&8Printed &D' };
    }
    if (ws.properties) { delete ws.properties.outlineProperties; delete ws.properties.outlineLevelCol; delete ws.properties.outlineLevelRow; }
    wb.calcProperties = { ...(wb.calcProperties || {}), fullCalcOnLoad: true };
    return wb.xlsx.writeBuffer();
  }
  return { isTender, pctOf, TENDER_FIELDS, TENDER_NUM, TENDER_HEAD, TENDER_TERMS, PCT, headOf, termsOf, calcTender, QTY_BASIS, qtyWord, MAX_LINES, CHANGE_FIELDS, CHANGE_NUM, kindOf, fieldsOf, numOf, calcSide, calcChange, KINDS, DEAL, INCOTERM, DMF, CARTON, PRICE_TO, PURCHASE, THROUGH, LISTS, LINE_LISTS, LINE_FIELDS, LINE_NUM, LINE_LABEL,
    HEAD, TERM_FIELDS, SIGN_FIELDS, LABEL, TEXT, DEFAULTS, SUGGEST, n, has, priceOf, calcLine, lineUsed, totals, missing, toXlsx, ddmmyyyy };
});
