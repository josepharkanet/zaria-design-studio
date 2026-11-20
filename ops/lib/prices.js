/**
 * Prices: the same two ways of working as Inventory, for the selling price and the price it
 * is marked down from.
 *
 *   a sheet   download every item with its prices in it, edit the two "New" columns, upload,
 *             read the dry run, then apply. A blank cell means leave that one alone, so a
 *             sheet with three rows filled in changes three prices.
 *   by hand   search for one item and set its two prices.
 *
 * THE UNIT IS THE PART THAT MATTERS. Cloth is sold in half-metre units, so the figure Shopify
 * holds for a bolt is the price of HALF a metre - and nobody in this business talks that way.
 * The client's own master file prices a metre, and so does this sheet: the Unit column says
 * "per metre" on cloth and "each" on everything else, and the conversion happens here, out of
 * sight. Typing 390 against a bolt sets it to 390 a metre, which is 195 in Shopify. Getting
 * this wrong in either direction halves or doubles the catalogue, which is why it is written
 * on the sheet rather than left to be remembered.
 *
 * Rounding follows the rest of the shop: a halved odd fil rounds UP, so a per-metre price can
 * end up one fil above exactly half the struck price. Same rule as fabric-half-price.mjs.
 *
 * An empty "New was-price" leaves the strike-through alone; the word `none` clears it, which
 * is how an item comes off sale.
 */
import express from 'express';
import multer from 'multer';
import ExcelJS from 'exceljs';
import { gql, searchVariants, resolveLocationId, isCloth } from './shopify.js';

const UNITS_PER_METRE = 2;
const money = (n) => Number(n).toFixed(2);
const fils = (n) => Math.round(Number(n) * 100);
/* the price Shopify holds, from the price a person says out loud */
const toStored = (perUnit, cloth) => (cloth ? Math.ceil(fils(perUnit) / UNITS_PER_METRE) / 100 : Number(perUnit));
/* and back again, for showing */
const toSpoken = (stored, cloth) => (stored == null ? null : (cloth ? Number(stored) * UNITS_PER_METRE : Number(stored)));

const HEADERS = ['Item code', 'Barcode', 'Product', 'Variant', 'Unit', 'Price now', 'Was-price now', 'New price', 'New was-price'];
const WIDTHS = [24, 16, 52, 18, 11, 12, 15, 12, 15];

/* Every sellable variant with both its prices, which is what the sheet is built from and what
   an upload is matched against. One pass, because the catalogue is about 1,500 variants. */
async function fetchAll() {
  const out = [];
  let cursor = null;
  for (;;) {
    const d = await gql(`query($c:String){ productVariants(first:250, after:$c){
      pageInfo{ hasNextPage endCursor }
      nodes{ id title sku barcode price compareAtPrice
        product{ id title status tags } } } }`, { c: cursor });
    for (const v of d.productVariants.nodes) {
      const cloth = isCloth(v);
      out.push({
        variantId: v.id, productId: v.product.id,
        sku: v.sku || '', barcode: v.barcode || '',
        title: v.product.title, status: v.product.status,
        variantTitle: v.title && v.title !== 'Default Title' ? v.title : '',
        cloth,
        price: toSpoken(v.price, cloth),
        was: v.compareAtPrice == null ? null : toSpoken(v.compareAtPrice, cloth),
      });
    }
    if (!d.productVariants.pageInfo.hasNextPage) break;
    cursor = d.productVariants.pageInfo.endCursor;
  }
  return out;
}

const key = (s) => String(s || '').trim().toUpperCase().replace(/\s+/g, '');
function indexOf(rows) {
  const m = new Map();
  for (const r of rows) {
    if (r.sku) m.set(key(r.sku), r);
    if (r.barcode && !m.has(key(r.barcode))) m.set(key(r.barcode), r);
  }
  return m;
}

/* A cell an operator left alone, versus one they meant. Blank, a dash or the sheet's own
   example text all mean "not this one". */
function wanted(cell) {
  if (cell == null) return null;
  let v = cell;
  if (typeof v === 'object') v = v.result ?? v.text ?? v.richText?.map((t) => t.text).join('') ?? '';
  const s = String(v).replace(/[^0-9.a-zA-Z-]/g, '').trim();
  if (!s || s === '-') return null;
  if (/^none$/i.test(s)) return 'none';
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

async function buildSheet(rows) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Zaria Operations';
  const ws = wb.addWorksheet('Prices');
  ws.addRow(HEADERS);
  for (const r of rows) {
    ws.addRow([
      r.sku, r.barcode, r.title, r.variantTitle,
      r.cloth ? 'per metre' : 'each',
      r.price == null ? '' : Number(r.price.toFixed(2)),
      r.was == null ? '' : Number(r.was.toFixed(2)),
      '', '',
    ]);
  }
  const head = ws.getRow(1);
  head.font = { bold: true };
  head.height = 20;
  ws.columns = WIDTHS.map((width) => ({ width }));
  ws.getColumn(1).numFmt = '@';          /* codes are text: 23882.0006.000 is not a number */
  ws.getColumn(2).numFmt = '@';
  [6, 7, 8, 9].forEach((c) => { ws.getColumn(c).numFmt = '#,##0.00'; ws.getColumn(c).alignment = { horizontal: 'right' }; });
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  ws.autoFilter = { from: 'A1', to: 'I1' };
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/* Read an uploaded sheet into the changes it asks for. Matching is by item code, falling back
   to barcode, and anything that matches nothing is reported rather than guessed at. */
async function readSheet(buffer, rows) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const ws = wb.worksheets[0];
  if (!ws) throw new Error('That file has no sheet in it.');
  const idx = indexOf(rows);
  const changes = [], unmatched = [], ignored = [];
  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const code = String(row.getCell(1).value ?? '').trim() || String(row.getCell(2).value ?? '').trim();
    if (!code) continue;
    const newPrice = wanted(row.getCell(8).value);
    const newWas = wanted(row.getCell(9).value);
    if (newPrice == null && newWas == null) { ignored.push(code); continue; }
    const item = idx.get(key(code));
    if (!item) { unmatched.push(code); continue; }
    if (newPrice === 'none') { unmatched.push(code + ' (a price cannot be removed)'); continue; }
    changes.push({
      ...item,
      newPrice: newPrice == null ? item.price : newPrice,
      newWas: newWas === 'none' ? null : (newWas == null ? item.was : newWas),
      clearWas: newWas === 'none',
      touchedPrice: newPrice != null,
      touchedWas: newWas != null,
    });
  }
  /* A sale price above the price it is marked down from is not a sale, it is a mistake. */
  const suspect = changes.filter((c) => c.newWas != null && c.newPrice != null && c.newWas < c.newPrice);
  return { changes, unmatched, ignored, suspect };
}

async function write(changes) {
  const byProduct = new Map();
  for (const c of changes) (byProduct.get(c.productId) || byProduct.set(c.productId, []).get(c.productId)).push(c);
  const updated = [], failed = [];
  for (const [pid, list] of byProduct) {
    try {
      const d = await gql(`mutation($pid:ID!,$v:[ProductVariantsBulkInput!]!){
        productVariantsBulkUpdate(productId:$pid, variants:$v){ userErrors{ field message } } }`, {
        pid,
        v: list.map((c) => ({
          id: c.variantId,
          price: money(toStored(c.newPrice, c.cloth)),
          compareAtPrice: c.clearWas || c.newWas == null ? null : money(toStored(c.newWas, c.cloth)),
        })),
      });
      const ue = d.productVariantsBulkUpdate.userErrors;
      if (ue.length) list.forEach((c) => failed.push({ code: c.sku || c.barcode, error: ue.map((e) => e.message).join('; ') }));
      else list.forEach((c) => updated.push({ code: c.sku || c.barcode, name: c.title, price: c.newPrice, was: c.clearWas ? null : c.newWas }));
    } catch (e) {
      list.forEach((c) => failed.push({ code: c.sku || c.barcode, error: String(e.message || e) }));
    }
  }
  return { updated, failed };
}

export function mountPrices(app) {
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

  app.get('/api/price-template.xlsx', async (_req, res) => {
    try {
      const buf = await buildSheet(await fetchAll());
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      const stamp = new Date().toISOString().slice(0, 10);
      res.setHeader('Content-Disposition', `attachment; filename="Zaria-prices-${stamp}.xlsx"`);
      res.setHeader('Cache-Control', 'no-store');
      res.send(buf);
    } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
  });

  app.post('/api/price-preview', upload.single('file'), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });
      const rows = await fetchAll();
      const { changes, unmatched, ignored, suspect } = await readSheet(req.file.buffer, rows);
      res.json({
        counts: { changes: changes.length, unmatched: unmatched.length, untouched: ignored.length, suspect: suspect.length },
        sample: changes.slice(0, 40).map((c) => ({
          code: c.sku || c.barcode, name: c.title, variant: c.variantTitle,
          unit: c.cloth ? 'per metre' : 'each',
          from: c.price, to: c.newPrice,
          wasFrom: c.was, wasTo: c.clearWas ? null : c.newWas,
        })),
        unmatchedSample: unmatched.slice(0, 25),
        suspectSample: suspect.slice(0, 15).map((c) => ({ code: c.sku || c.barcode, name: c.title, price: c.newPrice, was: c.newWas })),
      });
    } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
  });

  app.post('/api/price-apply', upload.single('file'), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });
      const rows = await fetchAll();
      const { changes, unmatched, suspect } = await readSheet(req.file.buffer, rows);
      /* The operator has to have seen the dry run and said yes to the odd ones. */
      if (suspect.length && String(req.body.allowSuspect || '') !== 'yes') {
        return res.status(400).json({ error: `${suspect.length} row(s) have a was-price below the price. Review them, then tick the box to go ahead.` });
      }
      const out = await write(changes);
      res.json({ attempted: changes.length, updated: out.updated.length, failed: out.failed, unmatched: unmatched.length, sample: out.updated.slice(0, 25) });
    } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
  });

  /* ---- one item at a time ---- */
  app.get('/api/price-search', async (req, res) => {
    try {
      const loc = await resolveLocationId(req.query.location);
      const found = await searchVariants(req.query.q, loc.id);
      const rows = await fetchAll();
      const byId = new Map(rows.map((r) => [r.variantId, r]));
      res.json({ items: found.map((f) => {
        const r = byId.get(f.variantId) || {};
        return { ...f, unitLabel: r.cloth ? 'per metre' : 'each', price: r.price ?? null, was: r.was ?? null };
      }) });
    } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
  });

  app.post('/api/set-price', express.json(), async (req, res) => {
    try {
      const { variantId } = req.body || {};
      if (!variantId) return res.status(400).json({ error: 'No item chosen.' });
      const rows = await fetchAll();
      const item = rows.find((r) => r.variantId === variantId);
      if (!item) return res.status(404).json({ error: 'That item is no longer in the catalogue.' });

      const p = wanted(req.body.price);
      const w = wanted(req.body.was);
      if (p == null || p === 'none') return res.status(400).json({ error: 'Enter a price.' });
      const newWas = w === 'none' ? null : (w == null ? item.was : w);
      if (newWas != null && newWas < p) {
        return res.status(400).json({ error: 'The was-price is below the price, which would read as a rise rather than a sale.' });
      }
      const out = await write([{ ...item, newPrice: p, newWas, clearWas: w === 'none' }]);
      if (out.failed.length) return res.status(500).json({ error: out.failed[0].error });
      res.json({ ok: true, name: item.title, unit: item.cloth ? 'per metre' : 'each', price: p, was: newWas });
    } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
  });
}
