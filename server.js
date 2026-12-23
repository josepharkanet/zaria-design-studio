/*
 * Zaria Design Studio.
 * Customer "Design Your Look" request + measurement capture, and a
 * password-protected designer dashboard with search, status board, notes,
 * archive, CSV export and optional new-request webhook alerts.
 * Self-contained (Express + SQLite), deployable on Coolify. No Shopify app needed.
 */
const fs = require("fs");
const path = require("path");

// Load .env before anything reads process.env. Both halves of this app capture their
// settings at module load, and the operations modules do it inside dynamic imports that
// resolve later, so this has to run first and synchronously. Real environment variables
// (Coolify's) always win; .env only fills the gaps, which is what makes it safe in production.
(() => {
  const envPath = path.join(__dirname, ".env");
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, "utf8").split("\n")) {
    if (line.trim().startsWith("#") || !line.includes("=")) continue;
    const eq = line.indexOf("=");
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (key && process.env[key] === undefined) process.env[key] = val;
  }
})();
// Which build is this? A change can be committed, pushed, and still not be on the server,
// because the deploy is a button someone presses. Work it out once here and hand it to the
// rest of the app through the environment, so both navigation bars and the /build route
// read the same string without repeating the logic. BUILD_AT is written into the image by
// the Dockerfile, so a local run honestly says "dev" rather than inventing a date, and
// SOURCE_COMMIT appears only when the host passes it as a build argument.
const BUILD = (() => {
  let version = "";
  try { version = require("./package.json").version || ""; } catch (_) { /* no package.json */ }
  let builtAt = "";
  for (const f of [path.join(__dirname, "BUILD_AT"), "/app/BUILD_AT"]) {
    try { builtAt = fs.readFileSync(f, "utf8").trim(); if (builtAt) break; } catch (_) { /* next */ }
  }
  const commit = (process.env.SOURCE_COMMIT || "").trim().slice(0, 7);
  const when = builtAt ? builtAt.replace("T", " ").replace("Z", " UTC") : "dev";
  return {
    version, commit: commit || null, builtAt: builtAt || null,
    stamp: [version ? "v" + version : "", when, commit].filter(Boolean).join(" \u00b7 "),
  };
})();
process.env.ZARIA_BUILD = BUILD.stamp;

const crypto = require("crypto");
const https = require("https");
const http = require("http");
const express = require("express");
const Database = require("better-sqlite3");
const PDFDocument = require("pdfkit");

const PORT = Number(process.env.PORT || 3000);
const BRAND = process.env.BRAND_NAME || "Zaria";
const STORE_URL = (process.env.STORE_URL || "https://zaria-collections-2.myshopify.com").replace(/\/+$/, "");
const WHATSAPP = process.env.WHATSAPP || "";
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
// Optional: POST a JSON alert to this URL whenever a new request arrives
// (e.g. a Slack/Make/n8n/WhatsApp-API webhook). Credential-free: URL only.
const NOTIFY_WEBHOOK = (process.env.NOTIFY_WEBHOOK || "").trim();

// ---- data ----------------------------------------------------------------
const db = new Database(path.join(DATA_DIR, "studio.db"));
db.pragma("journal_mode = WAL");
db.exec(`CREATE TABLE IF NOT EXISTS requests (
  id            TEXT PRIMARY KEY,
  created_at    TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'new',
  name          TEXT,
  email         TEXT,
  phone         TEXT,
  garment       TEXT,
  occasion      TEXT,
  fabric        TEXT,
  color         TEXT,
  budget        TEXT,
  event_date    TEXT,
  notes         TEXT,
  measurements  TEXT,
  reference_url TEXT,
  preferred_date TEXT,
  boutique      TEXT
)`);
// Migrations (safe to re-run)
for (const alter of [
  "ALTER TABLE requests ADD COLUMN product_ref TEXT",
  "ALTER TABLE requests ADD COLUMN designer_notes TEXT",
  "ALTER TABLE requests ADD COLUMN archived INTEGER DEFAULT 0",
]) { try { db.exec(alter); } catch (_) { /* column exists */ } }

// Price requests. Some pieces reach the catalogue before their price does, so the
// storefront offers "Ask for Price" instead of a cart. Each ask is kept against the
// product so staff can see who is waiting and write back once the price is set.
db.exec(`CREATE TABLE IF NOT EXISTS price_requests (
  id             TEXT PRIMARY KEY,
  created_at     TEXT NOT NULL,
  name           TEXT,
  email          TEXT,
  phone          TEXT,
  note           TEXT,
  product_title  TEXT,
  product_handle TEXT,
  product_sku    TEXT,
  told_at        TEXT
)`);
// The price itself, once the atelier sets it. Kept here and not in Shopify because a
// quoted price is not the same as putting the piece on sale.
db.exec(`CREATE TABLE IF NOT EXISTS price_quotes (
  product_handle TEXT PRIMARY KEY,
  product_title  TEXT,
  price          TEXT,
  updated_at     TEXT
)`);

// The shop's own three, plus Other. Gown, Two-piece and Kaftan were categories the site
// does not have, so a brief could name a piece nobody could point at.
const GARMENTS = ["Abaya", "Jalabiya", "Sheila", "Other"];
// Occasion was dropped from the brief at the client's request (2026-11-09). The database column
// and the admin rows stay, so the requests already taken still read in full; nothing collects it.
// Matches the 9 storefront fabric categories (+ an "advise me" option)
const FABRICS = ["Luxe Silks", "Fine Cottons", "Chiffons & Organza", "Linen Blends", "Velvets", "Tulle & 3D Work", "Silk Blends", "Sequins & Embroidery", "Hand-Painted", "Not sure, advise me"];
// Consultations are online only, so there is nothing for the client to choose. Kept as a
// constant (not inlined) so the stored value stays identical to every earlier record.
const CONSULTATION_MODE = "Online / video consultation";
// Mirrors the storefront ready-to-wear "Choose your size" form
// (snippets/zaria-measure-form.liquid). [hmin,hmax] are half-INCH units
// (option value = n/2) so each dropdown steps in half an inch. They were
// labelled centimetres until 2026-11-09, which would have sent the atelier a
// 38 cm bust. Keys align with the cutting-pattern generator
// (bust / waist / hips / shoulder / sleeve / length).
const MEASURES = [
  ["neck_open", "Neck Open", 26, 35],
  ["shoulder", "Shoulder to Shoulder", 26, 37],
  ["sleeve_loose", "Sleeve Loose", 12, 25],
  ["sleeve", "Sleeve Length", 52, 68],
  ["sleeve_open", "Sleeve Open", 18, 25],
  ["bust", "Bust", 76, 117],
  ["waist", "Waist", 76, 124],
  ["hips", "Hip", 86, 136],
  ["length", "Length", 100, 130],
  ["bottom_open", "Bottom Open", 30, 48],
];
const RTW_SIZES = ["36 / XS", "38 / S", "40 / M", "42 / L", "44 / XL", "46 / XXL"];
// Ready-to-wear is cut in one standard length, the same as the product page: every length is
// listed so the customer can see the range, but only the one Zaria cuts can be chosen.
const RTW_LENGTHS = ["53", "54", "55", "56", "57", "58", "59", "60", "61"];
const RTW_LENGTH = process.env.RTW_LENGTH || "58";
const RTW_SLEEVE = process.env.RTW_SLEEVE || "23";
// The storefront's size guide, kept as its own file so it stays diffable against
// the Shopify snippet it was lifted from.
const SIZE_CHART = fs.readFileSync(path.join(__dirname, "size-chart.html"), "utf8");
const STATUSES = ["new", "contacted", "measured", "in production", "delivered"];
const STATUS_META = {
  "new": { label: "New", cls: "new" },
  "contacted": { label: "Contacted", cls: "contacted" },
  "measured": { label: "Measured", cls: "measured" },
  "in production": { label: "In production", cls: "production" },
  "delivered": { label: "Delivered", cls: "delivered" },
};

// ---- helpers -------------------------------------------------------------
const esc = (s) =>
  String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const SITE_NAV = [["Shop","/collections/all"],["New","/collections/new"],["Ready to Wear","/collections/ready-to-wear"],["Custom Design","/pages/design-your-look"],["Fabrics","/collections/all-fabrics"],["Gifts","/collections/gift-sets"]];
// The four tabs, matching NAV() in ops/lib/dispatch.js. Duplicated rather than imported
// because that module is ESM and loads asynchronously, while these pages render from
// CommonJS at request time. Keep the two in step if a tab is ever added.
const OPS_NAV = (active) => `<nav class="ops-nav">${[
  ["/prices", "Price Requests", "prices"],
  ["/inventory", "Inventory", "inventory"],
  ["/pricing", "Prices", "pricing"],
  ["/dispatch", "Dispatch", "dispatch"],
  ["/dashboard", "Dashboard", "dashboard"],
].map(([href, label, key]) => `<a href="${href}"${active === key ? ' class="on"' : ""}>${label}</a>`).join("")}<span class="ops-nav__build" title="The build now running. If this has not moved, the deploy has not happened.">${esc(BUILD.stamp)}</span></nav>`;
const OPS_NAV_CSS = `<style>
.ops-nav{display:flex;gap:6px;max-width:1100px;margin:0 auto 22px;padding:0 20px;border-bottom:1px solid #ededed}
.ops-nav a{padding:10px 16px;text-decoration:none;color:#6a6a6a;font-size:11px;font-weight:400;letter-spacing:.14em;text-transform:uppercase;border-bottom:2px solid transparent;margin-bottom:-1px}
.ops-nav a:hover{color:#111}
.ops-nav a.on{color:#111;border-bottom-color:#111}
.ops-nav__build{margin-left:auto;align-self:center;padding:0 4px 10px;color:#9a9a9a;font-size:10px;letter-spacing:.08em;white-space:nowrap}
</style>`;

const SITE_HEADER = `<header class="site-header"><div class="site-header__inner"><a class="site-header__logo" href="https://zaria.ae" aria-label="${esc(BRAND)} home"><img src="/brand.png" alt="${esc(BRAND)}"></a><nav class="site-nav">${SITE_NAV.map(([t,u])=>`<a href="https://zaria.ae${u}">${t}</a>`).join("")}</nav></div></header>`;
function layout(title, body, { wide = false } = {}) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · ${esc(BRAND)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Jost:wght@300;400;500;600&family=Playfair+Display:wght@400;500;600&display=swap" rel="stylesheet">
<style>
  :root{--ink:#111111;--paper:#ffffff;--bg:#ffffff;--muted:#6a6a6a;--line:#e3ded6;--soft:#fafafa;--wine:#7a1f34;
    /* the field figures, same as the shop's snippets/zaria-fields.liquid */
    --zf-h:52px;--zf-px:16px;--zf-pr:46px;--zf-size:14px;}
  /* 16px keeps iOS from zooming the page the moment a field takes focus */
  @media(max-width:749px){:root{--zf-h:50px;--zf-px:14px;--zf-pr:42px;--zf-size:16px;}}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--ink);
    font-family:"Jost",-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
    font-size:15.5px;line-height:1.7;letter-spacing:.01em;-webkit-font-smoothing:antialiased}
  .display{font-family:"Jost",sans-serif}
  .wrap{max-width:${wide ? "1120px" : "660px"};margin:0 auto;padding:56px 24px 88px}
  .brand{font-family:"Jost",sans-serif;font-weight:500;font-size:22px;letter-spacing:.22em;text-transform:uppercase;color:var(--ink);line-height:1}
  .brand-logo{display:block;height:42px;width:auto}
  .topbar .brand-logo{height:34px}
  .site-header{border-bottom:1px solid var(--line);background:#fff;padding:20px 24px 0}
  .site-header__inner{max-width:1120px;margin:0 auto;text-align:center}
  .site-header__logo{display:inline-block}
  .site-header__logo img{height:38px;width:auto;display:block;margin:0 auto}
  .site-nav{display:flex;justify-content:center;flex-wrap:wrap;gap:10px 26px;padding:16px 0}
  .site-nav a{font-size:12px;letter-spacing:.16em;text-transform:uppercase;color:var(--ink);text-decoration:none;transition:color .2s ease}
  .site-nav a:hover{color:var(--wine)}
  @media(max-width:560px){.site-nav{gap:8px 15px;padding:12px 0}.site-nav a{font-size:11px;letter-spacing:.1em}.site-header__logo img{height:31px}}
  .eyebrow{font-size:11px;letter-spacing:.28em;text-transform:uppercase;color:var(--muted);margin:0 0 14px}
  h1{font-family:"Jost",sans-serif;font-weight:400;font-size:clamp(28px,4.4vw,42px);line-height:1.14;letter-spacing:.05em;text-transform:uppercase;margin:0 0 16px}
  p.lede{color:var(--muted);font-size:16px;line-height:1.75;margin:0 0 30px;max-width:58ch}
  .card{background:var(--paper);border:1px solid var(--line);border-radius:2px;padding:32px}
  label{display:block;font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:#6a6a6a;margin:0 0 8px;line-height:1.4}
  label .req{color:var(--wine)}
  .field{margin-bottom:20px}
  .fixed-value{margin:0;padding:11px 0 0;font-size:15px;color:#161616;line-height:1.4}
  .picked{display:flex;align-items:center;gap:12px;padding:13px 15px;border:1px solid var(--line);border-left:3px solid var(--wine);border-radius:2px;background:#fbf7f8;font-size:15px;color:var(--ink)}
  .picked svg{flex:none;color:var(--wine)}
  .picked a{color:var(--muted);font-size:12px;letter-spacing:.02em;margin-left:auto;white-space:nowrap}
  .picked-note{font-size:12.5px;color:var(--muted);margin:8px 0 0;line-height:1.5}
  .fabric-banner{display:flex;align-items:center;gap:12px;margin:0 0 8px;padding:12px 16px;border:1px solid #efe0e4;border-radius:2px;background:#fbf6f7;font-size:14px;color:var(--ink)}
  .fabric-banner svg{flex:none;color:var(--wine)}
  .fabric-banner b{font-weight:500}
  /* One control: the same height, padding, border and chevron inset the storefront uses,
     so the brief here and the brief on zaria.ae are plainly the same form. */
  input,select,textarea{width:100%;box-sizing:border-box;border:1px solid var(--line);border-radius:2px;
    background:#fff;font-family:inherit;font-size:var(--zf-size);letter-spacing:.01em;color:var(--ink);
    transition:border-color .18s ease,box-shadow .18s ease}
  input,select{height:var(--zf-h);padding:0 var(--zf-px);line-height:1.3}
  /* The native chevron sits hard against the border. Draw our own and give it room. */
  select{-webkit-appearance:none;-moz-appearance:none;appearance:none;cursor:pointer;padding-right:var(--zf-pr);
    background-image:url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 8'><path d='M1 1.7 L6 6.3 L11 1.7' fill='none' stroke='%23161616' stroke-width='1.25' stroke-linecap='round' stroke-linejoin='round'/></svg>");
    background-repeat:no-repeat;background-position:right var(--zf-px) center;background-size:11px 7px}
  select::-ms-expand{display:none}
  input::placeholder,textarea::placeholder{color:#a6a6a6}
  input:hover,select:hover,textarea:hover{border-color:#b6ada1}
  input:focus,select:focus,textarea:focus{outline:none;border-color:#161616;box-shadow:0 0 0 3px rgba(122,31,52,.09)}
  textarea{min-height:104px;padding:14px var(--zf-px);resize:vertical;line-height:1.6}
  .row{display:grid;grid-template-columns:1fr 1fr;gap:16px}
  .grid3{display:grid;grid-template-columns:repeat(3,1fr);gap:16px}
  .section-h{font-size:11px;letter-spacing:.24em;text-transform:uppercase;color:var(--ink);font-weight:600;margin:34px 0 8px;padding-top:26px;border-top:1px solid var(--line)}
  .hint{font-size:13px;color:var(--muted);margin:-10px 0 18px;line-height:1.6}
  .btn{display:inline-block;background:var(--ink);color:#fff;border:none;border-radius:2px;padding:15px 34px;
    font-family:"Jost",sans-serif;font-size:12px;letter-spacing:.2em;text-transform:uppercase;cursor:pointer;transition:opacity .2s ease;text-decoration:none}
  .btn:hover{opacity:.85}
  .btn-ghost{background:#fff;color:var(--ink);border:1px solid var(--ink)}
  .btn-ghost:hover{background:var(--ink);color:#fff;opacity:1}
  .btn-sm{padding:10px 20px}
  .btn-danger{background:#fff;color:var(--wine);border:1px solid #e2c3cb}
  .btn-danger:hover{background:var(--wine);color:#fff;opacity:1}
  a{color:var(--ink)}
  .muted{color:var(--muted)}
  table{width:100%;border-collapse:collapse;font-size:14.5px}
  th,td{text-align:left;padding:14px 12px;border-bottom:1px solid var(--line);vertical-align:top}
  th{font-size:10.5px;letter-spacing:.2em;text-transform:uppercase;color:var(--muted);font-weight:600}
  tbody tr:hover{background:var(--soft)}
  tr.is-new td{box-shadow:inset 3px 0 0 var(--wine)}
  .pill{display:inline-block;font-size:10px;letter-spacing:.16em;text-transform:uppercase;padding:4px 10px;border-radius:2px;border:1px solid var(--line);background:#f4f4f4;color:#333;white-space:nowrap}
  .pill.new{background:#111;color:#fff;border-color:#111}
  .pill.contacted{background:#fff;color:#111;border-color:#111}
  .pill.measured{background:#efefef;color:#111;border-color:#e0e0e0}
  .pill.production{background:#e6e6e6;color:#111;border-color:#dcdcdc}
  .pill.delivered{background:#fafafa;color:#8a8a8a;border-color:#eeeeee}
  .dl{display:grid;grid-template-columns:180px 1fr;gap:12px 20px;font-size:15px}
  .dl dt{color:var(--muted);font-size:11px;letter-spacing:.14em;text-transform:uppercase;padding-top:3px}
  .dl dd{margin:0}
  .mgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:12px;margin-top:10px}
  .mchip{border:1px solid var(--line);border-radius:2px;padding:10px 12px;background:#fff}
  .mchip b{display:block;font-size:10px;letter-spacing:.14em;text-transform:uppercase;color:var(--muted);font-weight:600;margin-bottom:2px}
  .topbar{display:flex;align-items:center;justify-content:space-between;margin-bottom:30px;flex-wrap:wrap;gap:12px}
  /* dashboard */
  .stats{display:grid;grid-template-columns:repeat(6,1fr);gap:10px;margin:0 0 22px}
  .stat{display:block;text-decoration:none;border:1px solid var(--line);border-radius:2px;padding:14px 15px;background:#fff;transition:border-color .15s ease,background .15s ease}
  .stat:hover{border-color:#111}
  .stat.is-active{border-color:var(--wine);background:#fbf7f8}
  .stat b{display:block;font-family:"Jost";font-size:26px;font-weight:400;line-height:1;color:var(--ink)}
  .stat span{display:block;font-size:10px;letter-spacing:.16em;text-transform:uppercase;color:var(--muted);margin-top:7px}
  .toolbar{display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin:0 0 16px}
  .toolbar form{display:flex;gap:8px;flex:1 1 260px}
  .toolbar input{flex:1}
  .tabs{display:flex;gap:6px;flex-wrap:wrap;margin:0 0 14px}
  .tab{font-size:11px;letter-spacing:.14em;text-transform:uppercase;padding:8px 14px;border:1px solid var(--line);border-radius:2px;color:var(--muted);text-decoration:none;background:#fff}
  .tab.is-active{border-color:#111;color:#111;background:#f6f6f6}
  footer{margin-top:56px;padding-top:22px;border-top:1px solid var(--line);font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:#9a9a9a;text-align:center}
  @media(max-width:820px){.stats{grid-template-columns:repeat(3,1fr)}}
  @media(max-width:560px){.row,.grid3{grid-template-columns:1fr}.dl{grid-template-columns:1fr;gap:4px 0}.dl dt{padding-top:12px}.wrap{padding:40px 20px 64px}.stats{grid-template-columns:repeat(2,1fr)}}
</style></head><body>${body}
<footer>${esc(BRAND)} Design Studio · by Arkanet</footer>
</body></html>`;
}

// ---- customer: the form --------------------------------------------------
function optionList(arr, name, required) {
  return `<select name="${name}" ${required ? "required" : ""}>
    <option value="">Please choose…</option>
    ${arr.map((o) => `<option value="${esc(o)}">${esc(o)}</option>`).join("")}
  </select>`;
}

// 0.5 cm dropdown options between two half-cm bounds (value = n/2).
// Inches, with the centimetre in brackets after it - the one way both units are
// written across the shop, the size guide and this brief.
// Inches to whole centimetres, for the bracket that follows every inch figure.
const inCm = (inches) => Math.round(Number(inches) * 2.54);

function stepOptions(hmin, hmax) {
  let out = '<option value="">– Select –</option>';
  for (let h = hmin; h <= hmax; h++) {
    const lab = (h % 2 === 0) ? String(h / 2) : (Math.floor(h / 2) + ".5");
    const cm = Math.round(h * 1.27);
    out += `<option value="${lab} in (${cm} cm)">${lab} in (${cm} cm)</option>`;
  }
  return out;
}

function formPage(q = {}) {
  const pickedFabric = (q.fabric || "").toString().trim().slice(0, 200);
  const pickedProduct = (q.product || "").toString().trim().slice(0, 200);
  const fabricIcon = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 8c3 0 3 2 6 2s3-2 6-2 3 2 6 2M3 14c3 0 3 2 6 2s3-2 6-2 3 2 6 2"/></svg>';
  const productLink = pickedProduct ? `${STORE_URL}/products/${encodeURIComponent(pickedProduct)}` : "";
  const fabricBanner = pickedFabric
    ? `<div class="fabric-banner">${fabricIcon}<span>Designing with <b>${esc(pickedFabric)}</b>${productLink ? ` &middot; <a href="${esc(productLink)}" target="_blank" rel="noopener" style="color:var(--wine)">view fabric</a>` : ""}<br><span class="picked-note" style="margin:0">Selected from the Zaria collection, no need to choose it again.</span></span></div>`
    : "";
  const hiddenFabric = pickedFabric
    ? `<input type="hidden" name="fabric" value="${esc(pickedFabric)}"><input type="hidden" name="product_ref" value="${esc(pickedProduct)}">`
    : "";
  const pieceRow = pickedFabric
    ? `<div class="field"><label>Colour accents (optional)</label><input name="color" placeholder="e.g. ivory, emerald, black"></div>`
    : `<div class="row">
        <div class="field"><label>Fabric preference</label>${optionList(FABRICS, "fabric", false)}</div>
        <div class="field"><label>Colour</label><input name="color" placeholder="e.g. ivory, emerald, black"></div>
      </div>`;
  const sizeFields = MEASURES.map(
    ([k, label, hmin, hmax], i) => `<div class="zmm__field" data-zmm-field="${i + 1}">
      <div class="zmm__fhead"><span class="zmm__num">${i + 1}</span><span class="zmm__fname">${esc(label)}</span></div>
      <select name="m_${k}" data-size-in="custom" data-zmm-field-select="${i + 1}" disabled>${stepOptions(hmin, hmax)}</select>
    </div>`
  ).join("");

  // Couture measurement sketch (mirrors the ready-to-wear product page). The numbered
  // points light up as each measurement dropdown is completed. Order = MEASURES order.
  const measureFigure = `<div class="zmm__figure" aria-hidden="true">
    <svg viewBox="0 0 300 500" fill="none" stroke="#151515" stroke-width="1.4" stroke-linejoin="round">
      <path d="M124 66 L176 66 L268 470 Q150 486 32 470 Z" fill="#faf7f2"/>
      <path d="M148 92 L141 470 L159 470 L152 92 Z" fill="#efe7db"/>
      <path d="M124 66 L52 238 L80 252 L140 122 Z" fill="#faf7f2"/>
      <path d="M176 66 L248 238 L220 252 L160 122 Z" fill="#faf7f2"/>
      <path d="M138 64 L150 92 L162 64"/>
      <path d="M148 92 L141 470M152 92 L159 470" stroke-width="1.1"/>
      <g stroke="#d9c9a4" stroke-dasharray="4 4" stroke-width="1">
        <path d="M114 154 H188"/><path d="M102 216 H202"/><path d="M80 302 H222"/><path d="M40 468 H260"/>
      </g>
      <g stroke="#c9c1b4" stroke-width="1">
        <path d="M22 74 L22 470" stroke-dasharray="3 5"/>
        <path d="M18 80 L22 72 L26 80M18 464 L22 472 L26 464"/>
      </g>
      <g class="zmm__marks">
        <g class="zmm__mark" data-zmm-mark="1"><circle cx="150" cy="80" r="10"/><text x="150" y="84" text-anchor="middle">1</text></g>
        <g class="zmm__mark" data-zmm-mark="2"><circle cx="127" cy="71" r="10"/><text x="127" y="75" text-anchor="middle">2</text></g>
        <g class="zmm__mark" data-zmm-mark="3"><circle cx="101" cy="167" r="10"/><text x="101" y="171" text-anchor="middle">3</text></g>
        <g class="zmm__mark" data-zmm-mark="4"><circle cx="81" cy="209" r="10"/><text x="81" y="213" text-anchor="middle">4</text></g>
        <g class="zmm__mark" data-zmm-mark="5"><circle cx="63" cy="245" r="10"/><text x="63" y="249" text-anchor="middle">5</text></g>
        <g class="zmm__mark" data-zmm-mark="6"><circle cx="196" cy="154" r="10"/><text x="196" y="158" text-anchor="middle">6</text></g>
        <g class="zmm__mark" data-zmm-mark="7"><circle cx="206" cy="216" r="10"/><text x="206" y="220" text-anchor="middle">7</text></g>
        <g class="zmm__mark" data-zmm-mark="8"><circle cx="226" cy="302" r="10"/><text x="226" y="306" text-anchor="middle">8</text></g>
        <g class="zmm__mark" data-zmm-mark="9"><circle cx="22" cy="272" r="10"/><text x="22" y="276" text-anchor="middle">9</text></g>
        <g class="zmm__mark" data-zmm-mark="10"><circle cx="96" cy="468" r="11.5"/><text x="96" y="472" text-anchor="middle">10</text></g>
      </g>
    </svg>
    <p class="zmm__figcap">Where we measure</p>
  </div>`;

  // The Zaria journey: a couture 4-step process band (Freya-style, our own words).
  // Light grey band, black type. It was black with a gold overline; the gold was the only
  // warm colour in a house that is black and white, so it reads as the muted ink instead.
  const journeySteps = [
    ["01", "consult", "The Vision", "It begins with a conversation. We listen to your story, your occasion and the feeling you want to carry, and a vision starts to take form."],
    ["02", "design", "The Design", "Silhouettes are sketched and fabrics are chosen, every detail considered until the design is unmistakably yours."],
    ["03", "craft", "The Atelier", "Skilled hands bring the design to life, transforming our finest fabrics into a piece made to be treasured."],
    ["04", "final", "The Fitting", "Every seam is refined and every fold perfected, until it is not simply a dress but an extension of you."],
  ];
  const journeyIcon = (k) => ({
    consult: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19h16"/><path d="M15 5l4 4-9 9-4 1 1-4z"/></svg>',
    design: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="7" r="2.2"/><circle cx="6" cy="17" r="2.2"/><path d="M8 8.4 20 16M8 15.6 20 8"/></svg>',
    craft: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21c7-1 11-7 17-17"/><path d="M17 4l3 3"/><path d="M9 16l-2 5 5-2"/></svg>',
    final: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 3l1.7 5.3L18 10l-5.3 1.7L11 17l-1.7-5.3L4 10l5.3-1.7z"/><path d="M18 14l.7 2.3L21 17l-2.3.7L18 20l-.7-2.3L15 17l2.3-.7z"/></svg>',
  }[k] || "");
  const journey = `<section class="journey"><div class="journey__inner">
      <p class="journey__eyebrow">The Zaria journey</p>
      <h2 class="journey__title">From first vision to a piece that is yours</h2>
      <div class="journey__grid">
        ${journeySteps.map(([, ic, title, text]) => `<article class="journey__step">
          <div class="journey__icon" aria-hidden="true">${journeyIcon(ic)}</div>
          <h3 class="journey__step-title">${esc(title)}</h3>
          <p class="journey__step-text">${esc(text)}</p>
        </article>`).join("")}
      </div>
    </div></section>`;

  return layout("Design Your Look", `${SITE_HEADER}<div class="wrap">
    <p class="eyebrow">The Design Studio</p>
    <h1>Design your look</h1>
    <p class="lede">Tell us about the piece you have in mind. One of our designers will reach out to refine the design, confirm your measurements and guide you to a finished garment made only for you.</p>
    ${fabricBanner}

    ${journey}

    <form class="card" method="post" action="/request">
      ${hiddenFabric}
      <p class="section-h" style="margin-top:0;border-top:none;padding-top:0">Your details</p>
      <div class="row">
        <div class="field"><label>Full name <span class="req">*</span></label><input name="name" required></div>
        <div class="field"><label>Phone / WhatsApp <span class="req">*</span></label><input name="phone" required></div>
      </div>
      <div class="field"><label>Email</label><input type="email" name="email" placeholder="optional"></div>

      <p class="section-h">The piece</p>
      <div class="row">
        <div class="field"><label>Garment <span class="req">*</span></label>${optionList(GARMENTS, "garment", true)}</div>
      </div>
      ${pieceRow}
      <div class="row">
        <div class="field"><label>Event date (if any)</label><input type="date" name="event_date"></div>
        <div class="field"><label>Budget range (optional)</label><input name="budget" placeholder="AED"></div>
      </div>
      <div class="field"><label>Describe the design</label>
        <textarea name="notes" placeholder="Silhouette, sleeves, neckline, embroidery, inspiration… paste reference image links here too."></textarea>
      </div>
      <div class="field"><label>Reference links (optional)</label>
        <input name="reference_url" placeholder="Pinterest / Instagram / image URLs"></div>

      <p class="section-h">Choose your size <span class="req">*</span></p>
      <p class="hint">Select <b>Readymade</b> for a standard size, or <b>Customized</b> to have it cut to your measurements. Unsure of the numbers? Pick Customized and leave them blank — our designer will measure you precisely at the fitting.</p>
      <div class="size-modes" data-size-modes>
        <label class="size-mode" data-size-modelabel><input type="radio" name="size_type" value="Readymade" data-size-mode="ready"> Readymade</label>
        <label class="size-mode" data-size-modelabel><input type="radio" name="size_type" value="Customized" data-size-mode="custom"> Customized</label>
      </div>
      <div class="size-panel" data-size-panel="ready" hidden>
        <div class="size-ready">
          <div class="field"><label>Length <span class="req">*</span></label>
            <select name="size" data-size-in="ready" disabled>${RTW_LENGTHS.map((L) =>
              L === RTW_LENGTH
                ? `<option value="${esc(L)} in (${inCm(L)} cm)" selected>${esc(L)} in (${inCm(L)} cm)</option>`
                : `<option value="" disabled>${esc(L)} in (${inCm(L)} cm) &mdash; not available</option>`
            ).join("")}</select>
          </div>
          <div class="size-chart">${SIZE_CHART}</div>
        </div>
        <p class="hint">This piece is available in <b>${esc(RTW_LENGTH)} in (${inCm(RTW_LENGTH)} cm) length</b> only, with a <b>${esc(RTW_SLEEVE)} in (${inCm(RTW_SLEEVE)} cm) sleeve</b>. Open the <b>Size Chart</b> for full measurements, or choose <b>Customized</b> to have it cut to your own measurements.</p>
      </div>
      <div class="size-panel" data-size-panel="custom" hidden>
        <div class="zmm__visual">
          ${measureFigure}
          <div>
            <p class="zmm__prog"><b data-size-count>0</b> of ${MEASURES.length} measurements added <span class="zmm__punit">&mdash; inches, with the centimetre in brackets</span></p>
            <div class="zmm__fields">${sizeFields}</div>
          </div>
        </div>
      </div>
      <div class="field" style="margin-top:14px;max-width:320px"><label>Sheila (for abayas)</label>
        <select name="sheila"><option value="">Not applicable</option><option value="With Sheila">With Sheila</option><option value="Without Sheila">Without Sheila</option></select>
      </div>

      <p class="section-h">Consultation</p>
      <div class="row">
        <div class="field"><label>Preferred date</label><input type="date" name="preferred_date"></div>
        <div class="field"><label>Where</label><p class="fixed-value">${esc(CONSULTATION_MODE)}</p>
          <input type="hidden" name="boutique" value="${esc(CONSULTATION_MODE)}"></div>
      </div>

      <div style="margin-top:24px"><button class="btn" type="submit">Send my design request</button></div>
      ${WHATSAPP ? `<p class="hint" style="margin-top:16px">Prefer to chat? WhatsApp us at ${esc(WHATSAPP)}.</p>` : ""}
    </form>
  </div>
  <style>
    .size-ready{display:flex;align-items:flex-end;gap:20px;flex-wrap:wrap}
    .size-ready .field{flex:0 1 320px;max-width:320px;margin-bottom:0}
    .size-chart{padding-bottom:9px}
    @media(max-width:560px){.size-ready{display:block}.size-ready .field{margin-bottom:10px;max-width:none}.size-chart{padding-bottom:0}}
    .size-modes{display:flex;gap:10px;margin:12px 0 0}
    .size-mode{flex:1 1 0;display:flex;align-items:center;justify-content:center;gap:9px;cursor:pointer;border:1px solid #d7d2ca;background:#fff;padding:14px 12px;font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:#4a4a4a;transition:border-color .15s,color .15s,background .15s}
    .size-mode:hover{border-color:#161616;color:#161616}
    .size-mode input{accent-color:var(--wine,#7a1f34);width:16px;height:16px;margin:0}
    .size-mode.is-active{border-color:var(--wine,#7a1f34);color:#161616;background:#fbf7f8}
    .size-panel{margin-top:16px}
    .size-panel[hidden]{display:none}
    .zmnum{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;border-radius:50%;background:#f1ece3;color:#8a7a53;border:1px solid #e0d8c8;font-size:11px;margin-right:4px;vertical-align:middle}
    /* couture measurement sketch (mirrors ready-to-wear PDP) */
    .zmm__visual{display:grid;grid-template-columns:210px 1fr;gap:clamp(18px,3vw,34px);align-items:start;margin-top:4px}
    .zmm__figure{position:sticky;top:14px}
    .zmm__figure svg{width:100%;height:auto;display:block}
    .zmm__figcap{text-align:center;font-size:10.5px;letter-spacing:.18em;text-transform:uppercase;color:#a79f93;margin:10px 0 0}
    .zmm__mark{transition:transform .18s ease}
    .zmm__mark circle{fill:#fff;stroke:#c9a86a;stroke-width:1.4;transition:fill .18s ease,stroke .18s ease}
    .zmm__mark text{fill:#7a6a3f;stroke:none;font-family:"Jost",sans-serif;font-size:11px;font-weight:600;transition:fill .18s ease;paint-order:stroke fill}
    .zmm__mark.is-done circle{fill:var(--wine,#7a1f34);stroke:var(--wine,#7a1f34)}
    .zmm__mark.is-done text{fill:#fff}
    .zmm__mark.is-active{transform:scale(1.28)}
    .zmm__mark.is-active circle{stroke:#161616}
    .zmm__fields{display:grid;grid-template-columns:1fr 1fr;gap:12px 16px}
    .zmm__field{display:flex;flex-direction:column;position:relative;margin:0}
    .zmm__field select{margin:0}
    .zmm__punit{letter-spacing:.04em;text-transform:none;color:#a8a097}
    .zmm__fhead{display:flex;align-items:center;gap:8px;margin:0 0 6px}
    .zmm__num{flex:none;width:20px;height:20px;border-radius:50%;background:#f1ece3;color:#8a7a53;border:1px solid #e0d8c8;font-size:11px;font-weight:500;display:flex;align-items:center;justify-content:center;transition:background .18s ease,color .18s ease,border-color .18s ease}
    .zmm__field.is-done .zmm__num{background:var(--wine,#7a1f34);color:#fff;border-color:var(--wine,#7a1f34)}
    .zmm__fname{font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#5a5a5a}
    .zmm__fname .u{color:#b3aca0;letter-spacing:.02em}
    .zmm__prog{font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:#8a8a8a;margin:2px 0 14px}
    .zmm__prog b{color:var(--wine,#7a1f34);font-weight:500}
    @media(max-width:620px){.zmm__visual{grid-template-columns:1fr}.zmm__figure{position:static;max-width:190px;margin:0 auto}.zmm__fields{grid-template-columns:1fr}}
    .journey{margin:14px calc(50% - 50vw) 44px;background:#f4f3f1;color:#111;padding:66px 24px;overflow:hidden}
    .journey__inner{max-width:1160px;margin:0 auto}
    .journey__eyebrow{font-family:"Jost",sans-serif;font-size:11px;letter-spacing:.3em;text-transform:uppercase;color:#6a6a6a;margin:0 0 12px;text-align:center}
    .journey__title{font-family:"Jost",sans-serif;font-weight:300;font-size:clamp(21px,3.4vw,32px);letter-spacing:.03em;text-align:center;margin:0 0 44px;color:#111}
    .journey__grid{display:grid;grid-template-columns:repeat(4,1fr);gap:30px}
    .journey__step{min-width:0}
    .journey__icon{margin:0 0 18px}
    .journey__icon svg{width:30px;height:30px;color:var(--wine,#7a1f34);display:block}
    .journey__step-title{font-family:"Jost",sans-serif;font-weight:500;font-size:13.5px;letter-spacing:.22em;text-transform:uppercase;color:#111;margin:0 0 12px}
    .journey__step-text{font-size:13.5px;line-height:1.75;color:#6a6a6a;margin:0}
    @media(max-width:900px){.journey__grid{grid-template-columns:1fr 1fr;gap:28px}}
    @media(max-width:560px){.journey__grid{grid-template-columns:1fr}.journey{padding:48px 22px}}
  </style>
  <script>
    (function(){
      var form=document.querySelector('form[action="/request"]');
      if(!form)return;
      var modes=form.querySelectorAll('input[data-size-mode]');
      var labels=form.querySelectorAll('[data-size-modelabel]');
      var countEl=form.querySelector('[data-size-count]');
      function panel(n){return form.querySelector('[data-size-panel="'+n+'"]');}
      function mark(n){return form.querySelector('[data-zmm-mark="'+n+'"]');}
      function refreshProgress(){
        var done=0;
        form.querySelectorAll('[data-zmm-field-select]').forEach(function(sel){
          var n=sel.getAttribute('data-zmm-field-select');
          var field=form.querySelector('[data-zmm-field="'+n+'"]');
          var m=mark(n);
          var filled=!!sel.value;
          if(filled)done++;
          if(field)field.classList.toggle('is-done',filled);
          if(m)m.classList.toggle('is-done',filled);
        });
        if(countEl)countEl.textContent=done;
      }
      function apply(which){
        ['ready','custom'].forEach(function(n){var p=panel(n);if(p)p.hidden=(n!==which);});
        form.querySelectorAll('[data-size-in]').forEach(function(el){el.disabled=el.getAttribute('data-size-in')!==which;});
        labels.forEach(function(l){var r=l.querySelector('input');l.classList.toggle('is-active',!!(r&&r.checked));});
        if(which==='custom')refreshProgress();
      }
      modes.forEach(function(r){r.addEventListener('change',function(){apply(r.getAttribute('data-size-mode'));});});
      form.querySelectorAll('[data-zmm-field-select]').forEach(function(sel){
        var n=sel.getAttribute('data-zmm-field-select');
        sel.addEventListener('change',refreshProgress);
        sel.addEventListener('focus',function(){var m=mark(n);if(m)m.classList.add('is-active');});
        sel.addEventListener('blur',function(){var m=mark(n);if(m)m.classList.remove('is-active');});
      });
    })();
  </script>`);
}

// ---- whatsapp deep-link (no credentials, opens a prefilled chat) ---------
const WA_DIGITS = WHATSAPP.replace(/[^0-9]/g, "");
function waLink(r) {
  if (!WA_DIGITS || !r) return "";
  const bits = [
    `Hello ${BRAND}, this is ${r.name || "a client"}.`,
    "I have just submitted a design request" +
      (r.garment ? ` for a ${r.garment}` : "") +
      (r.occasion ? ` (${r.occasion})` : "") + ".",
    r.color ? `Colour: ${r.color}.` : "",
    `Reference ${String(r.id).slice(0, 8)}.`,
  ].filter(Boolean);
  return `https://wa.me/${WA_DIGITS}?text=${encodeURIComponent(bits.join(" "))}`;
}
// designer-side: message the customer directly (their number)
function waTo(number, text) {
  const d = String(number || "").replace(/[^0-9]/g, "");
  if (!d) return "";
  return `https://wa.me/${d}?text=${encodeURIComponent(text || "")}`;
}
function thanksPage(r) {
  const wa = waLink(r);
  const waBtn = wa
    ? `<a class="btn" href="${esc(wa)}" target="_blank" rel="noopener" style="margin-right:12px">Send your brief on WhatsApp</a>`
    : "";
  const waLine = wa
    ? `<p class="lede" style="margin-top:-16px">You can send your brief straight to our studio on WhatsApp, or simply wait for our designer to reach you.</p>`
    : "";
  const ref = r ? `<p class="hint" style="margin-top:0">Your reference: <b>${esc(String(r.id).slice(0, 8).toUpperCase())}</b></p>` : "";
  return layout("Thank you", `${SITE_HEADER}<div class="wrap">
    <p class="eyebrow">Received</p>
    <h1>Thank you.</h1>
    <p class="lede">Your design request is with our studio. A designer will contact you shortly to refine the design and arrange your fitting.</p>
    ${ref}
    ${waLine}
    <div style="margin-top:8px">${waBtn}<a class="btn btn-ghost" href="/design">Start another design</a></div>
  </div>`);
}

// ---- optional new-request webhook alert (URL only, no credentials) --------
function notify(r) {
  if (!NOTIFY_WEBHOOK) return;
  try {
    const u = new URL(NOTIFY_WEBHOOK);
    const summary = `New Zaria design request: ${r.name || "client"} (${r.phone || "no phone"}) · ${r.garment || "garment"}${r.occasion ? " / " + r.occasion : ""}${r.fabric ? " · " + r.fabric : ""}. Ref ${String(r.id).slice(0, 8)}.`;
    const payload = JSON.stringify({ text: summary, request: { id: r.id, name: r.name, phone: r.phone, garment: r.garment, occasion: r.occasion, fabric: r.fabric } });
    const lib = u.protocol === "http:" ? http : https;
    const req = lib.request({
      hostname: u.hostname, port: u.port || (u.protocol === "http:" ? 80 : 443),
      path: u.pathname + u.search, method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
    });
    req.on("error", () => {});
    req.write(payload); req.end();
  } catch (_) { /* never block the customer */ }
}

// ---- made-to-measure cutting pattern (1:1 / original-size PDF) -----------
const PT = 72 / 2.54; // points per cm, so 1 cm on paper = 1 cm real when printed at 100%
function mnum(v, d) { const n = parseFloat(String(v == null ? "" : v).replace(/[^0-9.]/g, "")); return isFinite(n) && n > 0 ? n : d; }

function draftPattern(m, garment) {
  const height  = mnum(m.height, 0);
  const bust    = mnum(m.bust, 96);
  const hips    = mnum(m.hips, bust + 4);
  const shoulder= mnum(m.shoulder, 40);
  const sleeveL = mnum(m.sleeve, 56);
  const bicep   = mnum(m.arm, 32);
  const length  = mnum(m.length, height ? Math.round(height * 0.82) : 140);
  const bodyEase = 22;                                     // loose robe ease around the body (cm)
  const half     = (Math.max(bust, hips) + bodyEase) / 4;  // fold -> side seam at chest
  const hemHalf  = half + 16;                              // A-line flare added at hem
  const neckW = 9, neckDrop = 9, shHalf = shoulder / 2, shSlope = 5;
  const armDepth = Math.max(22, bust / 4 + 2);
  const capW = bicep + 10, wristW = Math.max(20, bicep * 0.72 + 4), capH = 12;
  const provided = {};
  ["bust","underbust","waist","hips","shoulder","sleeve","arm","length","height"].forEach(k => provided[k] = mnum(m[k], 0) > 0);
  return { garment, length, half, hemHalf, neckW, neckDrop, shHalf, shSlope, armDepth,
           bicep, sleeveL, capW, wristW, capH, provided,
           vals: { bust, hips, shoulder, sleeveL, bicep, length, waist: mnum(m.waist, 0), height } };
}

function renderPatternPDF(r, m, stream) {
  const p = draftPattern(m, r.garment || "Garment");
  const MARGIN = 3, HEADER = 22, GAP = 8;                  // all cm
  const bodyW = p.hemHalf, bodyH = p.length, sleeveW = p.capW, sleeveH = p.sleeveL + p.capH;
  const contentW = bodyW + GAP + sleeveW;
  const pageWcm = MARGIN * 2 + Math.max(contentW, 46);
  const pageHcm = MARGIN * 2 + HEADER + Math.max(bodyH, sleeveH);
  const doc = new PDFDocument({ size: [pageWcm * PT, pageHcm * PT], margin: 0 });
  doc.pipe(stream);
  const cm = (v) => v * PT;

  // header
  doc.font("Helvetica-Bold").fontSize(22).fillColor("#111").text("ZARIA  ·  CUTTING PATTERN", cm(MARGIN), cm(MARGIN));
  const ref = String(r.id).slice(0, 8).toUpperCase();
  doc.font("Helvetica").fontSize(11).fillColor("#333")
     .text(`${r.name || "Customer"}   ·   Ref ${ref}   ·   ${p.garment}${r.occasion ? " (" + r.occasion + ")" : ""}   ·   ${new Date().toLocaleDateString()}`, cm(MARGIN), cm(MARGIN + 1.15));
  const mm = [["Bust", p.vals.bust, p.provided.bust], ["Waist", p.vals.waist, p.provided.waist], ["Hips", p.vals.hips, p.provided.hips],
              ["Shoulder", p.vals.shoulder, p.provided.shoulder], ["Sleeve", p.vals.sleeveL, p.provided.sleeve], ["Bicep", p.vals.bicep, p.provided.arm],
              ["Length", p.vals.length, p.provided.length], ["Height", p.vals.height, p.provided.height]]
    .filter(x => x[1] > 0).map(x => `${x[0]} ${x[1]}${x[2] ? "" : "*"}`).join("     ");
  doc.fontSize(10).fillColor("#444").text("Measurements (cm):  " + mm, cm(MARGIN), cm(MARGIN + 2.1), { width: cm(pageWcm - 2 * MARGIN) });
  doc.fontSize(8.5).fillColor("#888").text("* value assumed (not provided).  Lines are the finished shape — add 1.5 cm seam allowance on every edge except the fold.  Confirm the 10 cm square measures exactly 10 cm (print at 100%, no fit-to-page) before cutting.",
     cm(MARGIN), cm(MARGIN + 3.2), { width: cm(pageWcm - 2 * MARGIN - 14) });
  // 10 cm calibration square
  const csx = pageWcm - MARGIN - 12, csy = MARGIN + 0.4;
  doc.lineWidth(1).strokeColor("#111").rect(cm(csx), cm(csy), cm(10), cm(10)).stroke();
  doc.fontSize(9).fillColor("#111").text("10 cm calibration", cm(csx), cm(csy + 10.3));

  // body (fold at left)
  const bx = MARGIN, by = MARGIN + HEADER, BX = (v) => cm(bx + v), BY = (v) => cm(by + v);
  doc.lineWidth(1.4).strokeColor("#111")
     .moveTo(BX(0), BY(p.neckDrop))
     .quadraticCurveTo(BX(p.neckW * 0.55), BY(p.neckDrop * 0.35), BX(p.neckW), BY(1))
     .lineTo(BX(p.shHalf), BY(p.shSlope))
     .quadraticCurveTo(BX(p.half + 2), BY(p.armDepth - 5), BX(p.half), BY(p.armDepth))
     .lineTo(BX(p.hemHalf), BY(p.length))
     .lineTo(BX(0), BY(p.length))
     .lineTo(BX(0), BY(p.neckDrop))
     .stroke();
  doc.save().dash(5, { space: 3 }).lineWidth(0.9).strokeColor("#7a1f34").moveTo(BX(0), BY(0)).lineTo(BX(0), BY(p.length)).stroke().restore();
  doc.font("Helvetica").fontSize(11).fillColor("#7a1f34").text("PLACE ON FOLD", BX(0.4), BY(p.length / 2), { rotate: 0 });
  doc.font("Helvetica-Bold").fontSize(13).fillColor("#111").text("BODY  ·  cut 2 on fold", BX(4), BY(p.armDepth + 7));
  doc.font("Helvetica").fontSize(9).fillColor("#555")
     .text(`chest ½ ${p.half.toFixed(0)} cm`, BX(p.half * 0.35), BY(p.armDepth + 1))
     .text(`hem ½ ${p.hemHalf.toFixed(0)} cm`, BX(p.hemHalf * 0.45), BY(p.length - 2))
     .text(`length ${p.length.toFixed(0)} cm`, BX(0.5), BY(p.length * 0.7));

  // sleeve
  const sx = MARGIN + bodyW + GAP, sy = MARGIN + HEADER, cxs = sx + sleeveW / 2, SY = (v) => cm(sy + v);
  doc.lineWidth(1.4).strokeColor("#111")
     .moveTo(cm(sx), SY(p.capH))
     .quadraticCurveTo(cm(cxs), SY(-p.capH * 0.45), cm(sx + sleeveW), SY(p.capH))
     .lineTo(cm(cxs + p.wristW / 2), SY(p.capH + p.sleeveL))
     .lineTo(cm(cxs - p.wristW / 2), SY(p.capH + p.sleeveL))
     .lineTo(cm(sx), SY(p.capH))
     .stroke();
  doc.font("Helvetica-Bold").fontSize(13).fillColor("#111").text("SLEEVE  ·  cut 2", cm(sx + 2), SY(p.capH + p.sleeveL * 0.42));
  doc.font("Helvetica").fontSize(9).fillColor("#555")
     .text(`bicep ${p.capW.toFixed(0)} cm`, cm(sx + 1.5), SY(p.capH + 0.8))
     .text(`sleeve ${p.sleeveL.toFixed(0)} cm`, cm(sx + 2), SY(p.capH + p.sleeveL * 0.72));

  doc.end();
}

// ---- app -----------------------------------------------------------------
const app = express();
app.disable("x-powered-by");
// Everything except the Quiqup webhook, whose signature is an HMAC over the raw body.
// A global json parser would consume the stream first and leave the verifier with
// nothing to hash, so every delivery update would fail the signature check.
const RAW_BODY_PATHS = new Set(["/dispatch/courier/webhook"]);
const skipRaw = (mw) => (req, res, next) => (RAW_BODY_PATHS.has(req.path) ? next() : mw(req, res, next));
app.use(skipRaw(express.urlencoded({ extended: true, limit: "1mb" })));
app.use(skipRaw(express.json({ limit: "1mb" })));

// ---- sign-in -------------------------------------------------------------
// One dashboard, one login: the Shopify admin OAuth gate from the operations app now
// guards this whole site, replacing a shared preview password and a Basic-auth prompt
// whose credentials defaulted to designer/zaria. Anyone with staff access to the store
// gets in; nobody else does, and there is no shared secret to leak or rotate.
//
// It loads asynchronously because that code is ESM and this app is CommonJS, so the
// gate is held behind a reference the request path checks. Until it resolves the app
// answers 503 rather than serving anything unprotected.
let opsGate = null;

function gate(req, res, next) {
  if (!opsGate) return res.status(503).type("text").send("Starting up. Refresh in a moment.");
  return opsGate(req, res, next);
}
app.use(gate);

// The designer board used to carry its own Basic auth. The gate above already proves
// Shopify staff access, which is strictly stronger, but these routes keep an explicit
// check so they stay protected if the middleware order above ever changes.
const auth = gate;

app.get("/health", (_req, res) => res.type("text").send("ok"));

// Deliberately says nothing about the store: a version, a build date and, if the host
// passed one, a commit. Enough to answer "did the redeploy happen?" and nothing more.
app.get("/build", (_req, res) => res.json(BUILD));

app.get("/brand.png", (_req, res) => {
  res.type("png").set("Cache-Control", "public, max-age=86400").sendFile(path.join(__dirname, "brand.png"));
});

// The front door is the design board, not the request form. Customers fill in the form on
// zaria.ae/pages/design-your-look now, so landing a signed-in designer on it was a leftover
// from when this app faced the public. The form stays at /design, query parameters and all,
// so staff can still take a request by hand for a walk-in or a phone call.
// The front door was the design board, which is no longer a tab, so it now opens on the
// first tab there is. /studio still answers for anyone who holds the link.
app.get("/", (_req, res) => res.redirect("/prices"));
app.get("/design", (req, res) => res.send(formPage(req.query || {})));

// One request record, whichever form it came from: this app's own page or the
// native Shopify page on zaria.ae posting to /api/request. Keeping a single
// builder means the designer board never has to care which one it was.
function buildRequest(b) {
  b = b || {};
  const measurements = {};
  for (const [k] of MEASURES) {
    const v = (b["m_" + k] || "").toString().trim();
    if (v) measurements[k] = v;
  }
  for (const k of ["size_type", "size", "sheila"]) {
    const v = (b[k] || "").toString().trim();
    if (v) measurements[k] = v;
  }
  const id = crypto.randomUUID();
  return {
    id,
    created_at: new Date().toISOString(),
    name: (b.name || "").trim(),
    email: (b.email || "").trim(),
    phone: (b.phone || "").trim(),
    garment: b.garment || "",
    occasion: b.occasion || "",
    fabric: b.fabric || "",
    color: (b.color || "").trim(),
    budget: (b.budget || "").trim(),
    event_date: b.event_date || "",
    notes: (b.notes || "").trim(),
    measurements: JSON.stringify(measurements),
    reference_url: (b.reference_url || "").trim(),
    preferred_date: b.preferred_date || "",
    boutique: b.boutique || CONSULTATION_MODE,
    product_ref: (b.product_ref || "").toString().trim(),
  };
}

function saveRequest(rec) {
  db.prepare(
    `INSERT INTO requests (id,created_at,status,name,email,phone,garment,occasion,fabric,color,budget,event_date,notes,measurements,reference_url,preferred_date,boutique,product_ref)
     VALUES (@id,@created_at,'new',@name,@email,@phone,@garment,@occasion,@fabric,@color,@budget,@event_date,@notes,@measurements,@reference_url,@preferred_date,@boutique,@product_ref)`
  ).run(rec);
  notify(rec);
  return rec.id;
}

app.post("/request", (req, res) => {
  const rec = buildRequest(req.body);
  saveRequest(rec);
  res.redirect("/thanks/" + rec.id);
});

// ---- API for the storefront form ----------------------------------------
// The customer form lives as a native Shopify page on zaria.ae and posts here,
// so requests still land on the designer board. Only the storefront's own
// origins may call it; anything else is refused rather than quietly accepted.
const API_ORIGINS = (process.env.API_ORIGINS || "https://zaria.ae,https://www.zaria.ae")
  .split(",").map((o) => o.trim()).filter(Boolean);
function allowOrigin(req, res) {
  const o = req.headers.origin || "";
  if (!API_ORIGINS.includes(o)) return false;
  res.set("Access-Control-Allow-Origin", o);
  res.set("Vary", "Origin");
  res.set("Access-Control-Allow-Headers", "Content-Type");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.set("Access-Control-Max-Age", "86400");
  return true;
}
app.options("/api/request", (req, res) => { allowOrigin(req, res); res.status(204).end(); });
app.post("/api/request", (req, res) => {
  if (!allowOrigin(req, res)) return res.status(403).json({ ok: false, error: "origin not allowed" });
  const rec = buildRequest(req.body);
  if (!rec.name) return res.status(400).json({ ok: false, error: "Please tell us your name." });
  if (!rec.email && !rec.phone) return res.status(400).json({ ok: false, error: "Please leave an email or a phone number." });
  saveRequest(rec);
  res.json({ ok: true, id: rec.id });
});

// ---- price requests ------------------------------------------------------
// The storefront posts here when someone asks the price of a piece that has none yet.
// Same origin guard as the design form: only zaria.ae may call it.
app.options("/api/price-request", (req, res) => { allowOrigin(req, res); res.status(204).end(); });
app.post("/api/price-request", (req, res) => {
  if (!allowOrigin(req, res)) return res.status(403).json({ ok: false, error: "origin not allowed" });
  const b = req.body || {};
  const str = (k, max) => (b[k] == null ? "" : String(b[k])).trim().slice(0, max);
  const name = str("name", 120), email = str("email", 160);
  if (!name) return res.status(400).json({ ok: false, error: "Please tell us your name." });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ ok: false, error: "Please leave an email we can reply to." });
  const handle = str("product_handle", 160);
  if (!handle) return res.status(400).json({ ok: false, error: "missing product" });
  const rec = {
    id: crypto.randomUUID(), created_at: new Date().toISOString(),
    name, email, phone: str("phone", 60), note: str("note", 1000),
    product_title: str("product_title", 200) || handle, product_handle: handle,
    product_sku: str("product_sku", 80), told_at: null,
  };
  db.prepare(`INSERT INTO price_requests
    (id, created_at, name, email, phone, note, product_title, product_handle, product_sku, told_at)
    VALUES (@id, @created_at, @name, @email, @phone, @note, @product_title, @product_handle, @product_sku, @told_at)`).run(rec);
  res.json({ ok: true, id: rec.id });
});

// One line per person waiting, grouped by piece, with the price once it is known and a
// prefilled message to everyone still owed an answer. Mail goes out from the staff
// member's own mail client: this app holds no mail credentials and sends nothing itself.
// Prices: the sheet-and-by-hand editor, a sibling of /inventory. It is a static page talking
// to the /api/price-* routes in ops/lib/prices.js. Note the two near-namesakes: "/prices" below
// is the Price Requests board, where customers ask what a piece costs. This one sets them.
app.get("/pricing", auth, (_req, res) =>
  res.sendFile(path.join(__dirname, "ops", "public", "pricing.html")));

app.get("/prices", auth, (req, res) => {
  const rows = db.prepare("SELECT * FROM price_requests ORDER BY created_at DESC").all();
  const quotes = {};
  for (const q of db.prepare("SELECT * FROM price_quotes").all()) quotes[q.product_handle] = q;

  const groups = new Map();
  for (const r of rows) {
    if (!groups.has(r.product_handle)) groups.set(r.product_handle, { title: r.product_title, handle: r.product_handle, sku: r.product_sku, rows: [] });
    groups.get(r.product_handle).rows.push(r);
  }
  const list = [...groups.values()].sort((a, b) => b.rows.length - a.rows.length);
  const waitingAll = rows.filter((r) => !r.told_at).length;

  const card = (g) => {
    const quote = quotes[g.handle] || {};
    const waiting = g.rows.filter((r) => !r.told_at);
    const emails = [...new Set(waiting.map((r) => r.email).filter(Boolean))];
    const subject = `${BRAND}: the price for the ${g.title}`;
    const body = [
      `Thank you for asking about the ${g.title}.`, "",
      quote.price ? `The price is ${quote.price}.` : "The price is [ADD THE PRICE].", "",
      `You can see the piece here: https://zaria.ae/products/${g.handle}`, "",
      "If you would like it in your own measurements, or in another colourway, tell us and we will arrange it.", "",
      `With warm regards,`, BRAND,
    ].join("\n");
    const mail = `mailto:?bcc=${encodeURIComponent(emails.join(","))}&subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
    return `<div class="pcard">
      <div class="phead">
        <div><a class="ptitle" href="https://zaria.ae/products/${esc(g.handle)}" target="_blank" rel="noopener">${esc(g.title)}</a>
          <div class="muted small">${esc(g.sku || "")} &middot; ${g.rows.length} asked &middot; <b>${waiting.length} waiting</b></div></div>
        <form class="pprice" method="post" action="/prices/${encodeURIComponent(g.handle)}/quote">
          <input type="hidden" name="title" value="${esc(g.title)}">
          <input name="price" value="${esc(quote.price || "")}" placeholder="AED 0,000" aria-label="Price">
          <button>Save price</button>
        </form>
      </div>
      <table class="ptable"><thead><tr><th>Asked</th><th>Name</th><th>Email</th><th>Phone</th><th>Note</th><th></th></tr></thead><tbody>
      ${g.rows.map((r) => `<tr${r.told_at ? ' class="told"' : ""}>
        <td class="muted small">${esc((r.created_at || "").slice(0, 10))}</td>
        <td>${esc(r.name)}</td><td><a href="mailto:${esc(r.email)}">${esc(r.email)}</a></td>
        <td>${esc(r.phone || "")}</td><td class="small">${esc(r.note || "")}</td>
        <td class="small muted">${r.told_at ? "told " + esc(r.told_at.slice(0, 10)) : ""}
          <form method="post" action="/prices/${esc(r.id)}/remove" class="rm"><button title="Remove this one" aria-label="Remove ${esc(r.name)}">&times;</button></form>
        </td></tr>`).join("")}
      </tbody></table>
      <div class="pactions">
        ${emails.length ? `<a class="btn" href="${mail}">Write to the ${emails.length} waiting</a>` : `<span class="muted small">Everyone here has been told.</span>`}
        ${waiting.length ? `<form method="post" action="/prices/${encodeURIComponent(g.handle)}/told"><button class="btn ghost">Mark them told</button></form>` : ""}
      </div>
    </div>`;
  };

  res.send(layout("Price Requests", `${OPS_NAV_CSS}${OPS_NAV("prices")}<div class="wrap">
    <h1 class="h">Price Requests</h1>
    <p class="muted">Pieces in the catalogue whose price is not set yet. ${rows.length} ${rows.length === 1 ? "person has" : "people have"} asked, <b>${waitingAll} still waiting</b>.
    Set the price, then write to everyone waiting: the message opens in your own mail client with the addresses hidden from one another.</p>
    ${list.length ? list.map(card).join("") : `<p class="muted">Nobody has asked yet.</p>`}
    <p class="muted small" style="margin-top:28px"><a href="/prices/export.csv">Download as CSV</a></p>
  </div>
  <style>
    .h{font-size:22px;letter-spacing:.16em;text-transform:uppercase;font-weight:400;margin:0 0 6px}
    .pcard{border:1px solid var(--line);margin:22px 0;padding:18px 20px}
    .phead{display:flex;flex-wrap:wrap;gap:14px;justify-content:space-between;align-items:flex-start;margin-bottom:12px}
    .ptitle{color:var(--ink);text-decoration:none;font-size:16px}
    .ptitle:hover{text-decoration:underline}
    .pprice{display:flex;gap:8px}
    .pprice input{border:1px solid var(--line);padding:8px 10px;font-family:inherit;font-size:14px;width:140px}
    .pprice button,.btn{border:1px solid var(--ink);background:var(--ink);color:#fff;padding:8px 16px;font-family:inherit;
      font-size:11px;letter-spacing:.14em;text-transform:uppercase;cursor:pointer;text-decoration:none;display:inline-block}
    .btn.ghost{background:transparent;color:var(--ink)}
    .ptable{width:100%;border-collapse:collapse;font-size:14px}
    .ptable th{text-align:left;font-weight:400;font-size:10px;letter-spacing:.14em;text-transform:uppercase;color:var(--muted);border-bottom:1px solid var(--line);padding:6px 8px 6px 0}
    .ptable td{padding:8px 8px 8px 0;border-bottom:1px solid var(--line);vertical-align:top}
    .ptable tr.told td{color:var(--muted)}
    .small{font-size:12.5px}.muted{color:var(--muted)}
    .pactions{display:flex;gap:10px;align-items:center;margin-top:14px;flex-wrap:wrap}
    .pactions form{margin:0}
    .rm{display:inline;margin:0}
    .rm button{border:0;background:none;color:var(--muted);cursor:pointer;font-size:15px;line-height:1;padding:0 4px}
    .rm button:hover{color:#b0223b}
  </style>`, { wide: true }));
});

app.post("/prices/:handle/quote", auth, (req, res) => {
  const price = (req.body.price || "").toString().trim().slice(0, 60);
  db.prepare(`INSERT INTO price_quotes (product_handle, product_title, price, updated_at)
    VALUES (?, ?, ?, ?) ON CONFLICT(product_handle) DO UPDATE SET price = excluded.price,
    product_title = excluded.product_title, updated_at = excluded.updated_at`)
    .run(req.params.handle, (req.body.title || "").toString().slice(0, 200), price, new Date().toISOString());
  res.redirect("/prices");
});

app.post("/prices/:handle/told", auth, (req, res) => {
  db.prepare("UPDATE price_requests SET told_at = ? WHERE product_handle = ? AND told_at IS NULL")
    .run(new Date().toISOString(), req.params.handle);
  res.redirect("/prices");
});

// One row at a time, for a test entry or an obvious piece of spam. The whole group is
// never dropped in one click: somebody waiting is somebody owed an answer.
app.post("/prices/:id/remove", auth, (req, res) => {
  db.prepare("DELETE FROM price_requests WHERE id = ?").run(req.params.id);
  res.redirect("/prices");
});

app.get("/prices/export.csv", auth, (_req, res) => {
  const rows = db.prepare("SELECT * FROM price_requests ORDER BY created_at DESC").all();
  const head = ["Asked", "Piece", "SKU", "Name", "Email", "Phone", "Note", "Told"];
  const csv = [head.map(csvCell).join(",")].concat(rows.map((r) => [
    r.created_at, r.product_title, r.product_sku, r.name, r.email, r.phone, r.note, r.told_at || "",
  ].map(csvCell).join(","))).join("\n");
  res.set("Content-Type", "text/csv; charset=utf-8")
     .set("Content-Disposition", 'attachment; filename="zaria-price-requests.csv"').send("﻿" + csv);
});

app.get("/thanks", (_req, res) => res.send(thanksPage(null)));
app.get("/thanks/:id", (req, res) => {
  const r = db.prepare("SELECT * FROM requests WHERE id = ?").get(req.params.id);
  res.send(thanksPage(r || null));
});

// ---- designer dashboard --------------------------------------------------
// Guarded by the Shopify admin gate declared above, not by Basic auth any more.
const pill = (s) => `<span class="pill ${STATUS_META[s] ? STATUS_META[s].cls : esc(s)}">${esc(STATUS_META[s] ? STATUS_META[s].label : s)}</span>`;
const csvCell = (v) => `"${String(v == null ? "" : v).replace(/"/g, '""')}"`;

app.get("/studio", auth, (req, res) => {
  const all = db.prepare("SELECT * FROM requests ORDER BY created_at DESC").all();
  const showArchived = req.query.archived === "1";
  const status = STATUSES.includes(req.query.status) ? req.query.status : "";
  const q = (req.query.q || "").toString().trim().toLowerCase();

  const counts = { total: 0 };
  STATUSES.forEach((s) => (counts[s] = 0));
  let archivedCount = 0;
  all.forEach((r) => {
    if (r.archived) { archivedCount++; return; }
    counts.total++; counts[r.status] = (counts[r.status] || 0) + 1;
  });

  let rows = all.filter((r) => (showArchived ? r.archived : !r.archived));
  if (status) rows = rows.filter((r) => r.status === status);
  if (q) rows = rows.filter((r) =>
    [r.name, r.phone, r.email, r.fabric, r.garment, r.occasion, r.notes, r.designer_notes]
      .map((x) => (x || "").toLowerCase()).join(" ").includes(q));

  const qs = (extra) => {
    const p = new URLSearchParams();
    if (status) p.set("status", status);
    if (q) p.set("q", q);
    if (showArchived) p.set("archived", "1");
    Object.entries(extra || {}).forEach(([k, v]) => (v ? p.set(k, v) : p.delete(k)));
    const s = p.toString();
    return s ? "/studio?" + s : "/studio";
  };

  const statCard = (key, label, val) =>
    `<a class="stat ${status === key || (key === "" && !status && !showArchived) ? "is-active" : ""}" href="/studio${key ? "?status=" + encodeURIComponent(key) : ""}"><b>${val}</b><span>${esc(label)}</span></a>`;
  const stats = `<div class="stats">
    ${statCard("", "All active", counts.total)}
    ${STATUSES.map((s) => statCard(s, STATUS_META[s].label, counts[s])).join("")}
  </div>`;

  const list = rows.length
    ? rows.map((r) => `<tr class="${r.status === "new" && !r.archived ? "is-new" : ""}">
        <td class="muted" style="white-space:nowrap">${esc(new Date(r.created_at).toLocaleDateString())}</td>
        <td><b>${esc(r.name || "Unnamed")}</b><br><span class="muted">${esc(r.phone || "")}</span></td>
        <td>${esc(r.garment || "")}<br><span class="muted">${esc(r.occasion || "")}</span></td>
        <td>${esc(r.fabric || "")}</td>
        <td>${pill(r.status)}${r.designer_notes ? ' <span class="muted" title="Has designer notes">✎</span>' : ""}</td>
        <td><a href="/studio/${esc(r.id)}">Open →</a></td>
      </tr>`).join("")
    : `<tr><td colspan="6" class="muted" style="padding:26px">No ${showArchived ? "archived " : ""}requests${status ? " with status “" + esc(status) + "”" : ""}${q ? " matching “" + esc(q) + "”" : ""}.</td></tr>`;

  res.send(layout("Studio", `${OPS_NAV_CSS}${OPS_NAV("studio")}<div class="wrap">
    <div class="topbar">
      <div><img class="brand-logo" src="/brand.png" alt="${esc(BRAND)}"><span class="muted" style="font-size:12px;letter-spacing:.2em;text-transform:uppercase">Design Studio</span></div>
      <div class="muted" style="font-size:13px">${esc(String(counts.total))} active · ${esc(String(archivedCount))} archived</div>
    </div>
    ${stats}
    <div class="toolbar">
      <form method="get" action="/studio">
        ${status ? `<input type="hidden" name="status" value="${esc(status)}">` : ""}
        ${showArchived ? '<input type="hidden" name="archived" value="1">' : ""}
        <input type="search" name="q" value="${esc(q)}" placeholder="Search name, phone, fabric, notes…">
        <button class="btn btn-sm" type="submit">Search</button>
      </form>
      <a class="tab ${showArchived ? "is-active" : ""}" href="${showArchived ? qs({ archived: "" }) : qs({ archived: "1" })}">${showArchived ? "← Active" : "Archived (" + archivedCount + ")"}</a>
      <a class="tab" href="/studio/export.csv" title="Download all requests as CSV">Export CSV</a>
    </div>
    <div class="card" style="padding:6px 8px">
      <table><thead><tr><th>Date</th><th>Customer</th><th>Piece</th><th>Fabric</th><th>Status</th><th></th></tr></thead>
      <tbody>${list}</tbody></table>
    </div>
  </div>`, { wide: true }));
});

app.get("/studio/export.csv", auth, (_req, res) => {
  const rows = db.prepare("SELECT * FROM requests ORDER BY created_at DESC").all();
  const cols = ["created_at", "status", "name", "phone", "email", "garment", "occasion", "fabric", "color", "budget", "event_date", "preferred_date", "boutique", "notes", "designer_notes", "reference_url", "product_ref", "archived"];
  const header = cols.join(",");
  const body = rows.map((r) => cols.map((c) => {
    if (c === "measurements") return csvCell("");
    return csvCell(r[c]);
  }).join(",")).join("\n");
  res.set("Content-Type", "text/csv; charset=utf-8");
  res.set("Content-Disposition", `attachment; filename="zaria-design-requests-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(header + "\n" + body);
});

app.get("/studio/:id", auth, (req, res) => {
  const r = db.prepare("SELECT * FROM requests WHERE id = ?").get(req.params.id);
  if (!r) return res.status(404).send("Not found");
  let m = {};
  try { m = JSON.parse(r.measurements || "{}"); } catch {}
  const mChips = MEASURES.filter(([k]) => m[k]).map(([k, label]) => `<div class="mchip"><b>${esc(label)}</b>${esc(m[k])} cm</div>`).join("");
  const sizeLine = [m.size_type ? `<b>${esc(m.size_type)}</b>` : "", m.size ? `Size ${esc(m.size)}` : "", m.sheila ? esc(m.sheila) : ""].filter(Boolean).join(" &middot; ");
  const row = (label, val) => val ? `<dt>${esc(label)}</dt><dd>${esc(val)}</dd>` : "";
  const statusForm = `<form method="post" action="/studio/${esc(r.id)}/status" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
    <select name="status" style="width:auto">${STATUSES.map((s) => `<option ${s === r.status ? "selected" : ""}>${esc(s)}</option>`).join("")}</select>
    <button class="btn btn-sm">Update status</button></form>`;
  const notesForm = `<form method="post" action="/studio/${esc(r.id)}/notes">
    <textarea name="designer_notes" placeholder="Private notes: call summary, fitting date, production updates…">${esc(r.designer_notes || "")}</textarea>
    <div style="margin-top:10px"><button class="btn btn-sm">Save notes</button></div></form>`;
  const waCustomer = waTo(r.phone, `Hello ${r.name || ""}, this is ${BRAND} Design Studio regarding your design request (ref ${String(r.id).slice(0, 8).toUpperCase()}).`);

  res.send(layout(r.name || "Request", `<div class="wrap">
    <div class="topbar">
      <img class="brand-logo" src="/brand.png" alt="${esc(BRAND)}">
      <a class="muted" href="/studio">← All requests</a>
    </div>
    <p class="eyebrow">Design request · ${pill(r.status)}${r.archived ? ' · <span class="muted">archived</span>' : ""}</p>
    <h1 style="margin-bottom:6px">${esc(r.name || "Design request")}</h1>
    <p class="muted" style="margin:0 0 16px">${esc(r.phone || "")}${r.email ? " · " + esc(r.email) : ""} · received ${esc(new Date(r.created_at).toLocaleString())}</p>
    <div style="margin:0 0 24px;display:flex;gap:10px;flex-wrap:wrap">
      ${waCustomer ? `<a class="btn btn-sm" href="${esc(waCustomer)}" target="_blank" rel="noopener">WhatsApp customer</a>` : ""}
      <form method="post" action="/studio/${esc(r.id)}/archive" style="display:inline"><button class="btn btn-sm btn-ghost">${r.archived ? "Unarchive" : "Archive"}</button></form>
      <form method="post" action="/studio/${esc(r.id)}/delete" style="display:inline" onsubmit="return confirm('Delete this request permanently? This cannot be undone.')"><button class="btn btn-sm btn-danger">Delete</button></form>
    </div>

    <div class="card">
      <dl class="dl">
        ${row("Garment", r.garment)}${row("Occasion", r.occasion)}
        ${r.fabric ? `<dt>Fabric</dt><dd>${esc(r.fabric)}${r.product_ref ? ` &nbsp;<a href="${esc(STORE_URL + "/products/" + encodeURIComponent(r.product_ref))}" target="_blank" rel="noopener" style="color:var(--wine);font-size:12px;letter-spacing:.02em">↗ view in store</a>` : ""}</dd>` : ""}${row("Colour", r.color)}
        ${row("Event date", r.event_date)}${row("Budget", r.budget)}
        ${row("Consultation", [r.preferred_date, r.boutique].filter(Boolean).join(" · "))}
        ${r.reference_url ? `<dt>References</dt><dd><a href="${esc(r.reference_url)}" target="_blank" rel="noopener">${esc(r.reference_url)}</a></dd>` : ""}
      </dl>
      ${r.notes ? `<p class="section-h">Design brief</p><p style="white-space:pre-wrap;margin:0">${esc(r.notes)}</p>` : ""}
      <p class="section-h">Size &amp; measurements</p>
      ${sizeLine ? `<p style="margin:0 0 ${mChips ? "12px" : "0"}">${sizeLine}</p>` : ""}
      ${mChips ? `<div class="mgrid">${mChips}</div>` : (sizeLine ? "" : `<p class="muted" style="margin:0">To be taken at the fitting.</p>`)}
      <div style="margin-top:16px;display:flex;align-items:center;gap:12px;flex-wrap:wrap">
        <a class="btn btn-sm" href="/studio/${esc(r.id)}/pattern.pdf" target="_blank" rel="noopener">Cutting pattern &middot; 1:1 PDF</a>
        <span class="muted" style="font-size:12.5px">Original-size body + sleeve block, drafted from these measurements. ${mChips ? "" : "<b>No measurements yet</b> — standard-size defaults will be used."}</span>
      </div>
      <p class="section-h">Designer notes</p>
      ${notesForm}
      <p class="section-h">Status</p>
      ${statusForm}
    </div>
  </div>`));
});

app.post("/studio/:id/status", auth, (req, res) => {
  const s = (req.body.status || "").toString();
  if (STATUSES.includes(s)) db.prepare("UPDATE requests SET status = ? WHERE id = ?").run(s, req.params.id);
  res.redirect("/studio/" + req.params.id);
});
app.post("/studio/:id/notes", auth, (req, res) => {
  db.prepare("UPDATE requests SET designer_notes = ? WHERE id = ?").run((req.body.designer_notes || "").toString().trim(), req.params.id);
  res.redirect("/studio/" + req.params.id);
});
app.post("/studio/:id/archive", auth, (req, res) => {
  const r = db.prepare("SELECT archived FROM requests WHERE id = ?").get(req.params.id);
  const next = r && r.archived ? 0 : 1;
  db.prepare("UPDATE requests SET archived = ? WHERE id = ?").run(next, req.params.id);
  res.redirect(next ? "/studio" : "/studio/" + req.params.id);
});
app.post("/studio/:id/delete", auth, (req, res) => {
  db.prepare("DELETE FROM requests WHERE id = ?").run(req.params.id);
  res.redirect("/studio");
});

// Original-size (1:1) cutting pattern PDF, drafted from the request's measurements
app.get("/studio/:id/pattern.pdf", auth, (req, res) => {
  const r = db.prepare("SELECT * FROM requests WHERE id = ?").get(req.params.id);
  if (!r) return res.status(404).send("Not found");
  let m = {}; try { m = JSON.parse(r.measurements || "{}"); } catch {}
  const safe = (r.name || "customer").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "customer";
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="zaria-cutting-${safe}-${String(r.id).slice(0, 8)}.pdf"`);
  try { renderPatternPDF(r, m, res); }
  catch (e) { if (!res.headersSent) res.status(500).send("Could not build pattern: " + e.message); }
});

// ---- operations app ------------------------------------------------------
// Inventory, Dispatch and Dashboard live in ops/, which is ES modules while this file
// is CommonJS, so they come in through dynamic import. They mount after the Studio's
// own routes, which is fine: the only path both sides want is "/", and the Studio's
// designer form keeps it. Listening starts once they are in, so there is no window
// where a request could reach a half-mounted app.
(async () => {
  try {
    const [{ mountAuth, requireShopifyAuth }, { mountInventory }, { mountDispatch }, { mountDashboard }, { mountPrices }] =
      await Promise.all([
        import("./ops/lib/auth.js"),
        import("./ops/lib/inventory.js"),
        import("./ops/lib/dispatch.js"),
        import("./ops/lib/dashboard.js"),
        import("./ops/lib/prices.js"),
      ]);

    // The storefront's Design Your Look form posts here from zaria.ae with no session,
    // so it has to stay open. /health and the logo are harmless and used by the host.
    mountAuth(app, { publicPaths: ["/api/request", "/api/price-request", "/health", "/healthz", "/build", "/brand.png"] });
    opsGate = requireShopifyAuth;

    mountInventory(app);
    mountPrices(app);
    mountDashboard(app);
    mountDispatch(app);

    app.get("/healthz", (_req, res) => res.type("text").send("ok"));
  } catch (e) {
    // Leave opsGate null on purpose: the gate answers 503 and nothing is served
    // unprotected. Better a dashboard that is down than one that is open.
    console.error("[ops] failed to mount, the site stays closed:", e);
  }

  app.listen(PORT, () => console.log(`${BRAND} Design Studio listening on :${PORT}`));
})();
