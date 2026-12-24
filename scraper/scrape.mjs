// PCC ToolFinder - daily scraper (headless, full-list)
// Pulls supported models from each tool's OWN published supported-model pages by
// scrolling the page so ALL models load, tags every row with its source, merges
// PCC Verified entries on top, writes ../data/models.json.
//
// Add a tool/brand: extend SOURCES below. Runs daily via GitHub Actions.

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "..", "data");
const OUT = path.join(DATA_DIR, "models.json");
const PCC = path.join(DATA_DIR, "pcc-verified.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const FUNCS = [
  "Remove FRP", "Factory Reset", "Network Factory Reset", "Update Firmware",
  "Advanced Update Firmware", "Unlock / Relock Bootloader", "Remove Device Lock",
  "Remove Screen Lock", "Screen Lock", "User Lock", "Flash", "Remove Warnings",
];
const TAGS = ["TP Info", "Dynamic", "Details"];

function normOps(feats) {
  const out = new Set();
  for (const f of feats) {
    const s = f.toLowerCase();
    if (s.includes("frp")) out.add("FRP");
    if (s.includes("factory reset") || s === "reset") out.add("Reset");
    if (s.includes("flash") || s.includes("firmware")) out.add("Flash");
    if (s.includes("screen lock") || s.includes("device lock") || s.includes("user lock"))
      out.add("Screen Lock");
  }
  return [...out];
}
function guessMode(text) {
  const s = text.toLowerCase();
  if (s.includes("qualcomm") || s.includes("edl")) return "Qualcomm EDL";
  if (s.includes("exynos")) return "Exynos";
  if (s.includes("unisoc") || s.includes("spd")) return "Unisoc";
  if (s.includes("mtk") || s.includes("mediatek") || s.includes("brom")) return "MTK BROM";
  return "Auto-detect";
}

// Brands to pull from Chimera (/en/models/<brand>). Extend freely.
const CHIMERA_BRANDS = (process.env.BRANDS
  ? process.env.BRANDS.split(",")
  : [
      "samsung", "vivo", "xiaomi", "oppo", "realme", "redmi", "poco", "motorola",
      "tecno", "infinix", "itel", "oneplus", "honor", "huawei", "nokia", "lenovo",
      "lava", "google", "nothing", "iqoo", "micromax", "tcl", "asus", "sony",
    ]).map((s) => s.trim()).filter(Boolean);

const SOURCES = [
  {
    source: "Chimera Tool",
    brands: CHIMERA_BRANDS,
    url: (b) => `https://chimeratool.com/en/models/${b}`,
  },
];

async function scrapeBrand(page, source, brand, url) {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
  // scroll until the model count stops growing
  let prev = 0, same = 0;
  for (let i = 0; i < 80; i++) {
    await page.mouse.wheel(0, 16000);
    await page.waitForTimeout(650);
    const n = await page.$$eval('a[href^="/en/models/"]', (els) =>
      els.filter((e) => /\/en\/models\/[a-z0-9-]+-[a-z0-9-]+/.test(e.getAttribute("href") || "")).length
    );
    if (n === prev) { if (++same >= 4) break; } else same = 0;
    prev = n;
  }
  const rows = await page.evaluate(
    ({ FUNCS, TAGS }) => {
      const seen = new Set(), out = [];
      const links = [...document.querySelectorAll('a[href^="/en/models/"]')];
      for (const a of links) {
        const href = a.getAttribute("href") || "";
        if (!/\/en\/models\/[a-z0-9-]+-[a-z0-9-]+/.test(href)) continue;
        if (seen.has(href)) continue;
        seen.add(href);
        let card = a.closest("div");
        for (let k = 0; k < 4 && card && !card.querySelector("h3"); k++) card = card.parentElement;
        if (!card) continue;
        const h3 = card.querySelector("h3");
        const name = h3 && h3.textContent.trim();
        if (!name) continue;
        // code = sibling text right after the heading
        let code = "";
        if (h3.nextElementSibling) code = h3.nextElementSibling.textContent.trim();
        code = code.replace(/\s+/g, " ").slice(0, 40);
        const text = card.textContent.replace(/\s+/g, " ");
        const feats = FUNCS.filter((f) => text.includes(f));
        out.push({ name, code, feats, text });
      }
      return out;
    },
    { FUNCS, TAGS }
  );
  return rows
    .map((r) => {
      const ops = normOps(r.feats);
      if (!ops.length) return null;
      return {
        brand: brand[0].toUpperCase() + brand.slice(1),
        name: r.name,
        code: r.code && !TAGS.includes(r.code) ? r.code : "",
        tools: [{ t: source, mode: guessMode(r.text), ops }],
      };
    })
    .filter(Boolean);
}

function mergeModels(rows) {
  const map = new Map();
  for (const r of rows) {
    const key = (r.brand + "|" + (r.code || r.name)).toLowerCase();
    if (!map.has(key)) map.set(key, { ...r, tools: [...r.tools] });
    else {
      const cur = map.get(key);
      for (const t of r.tools) {
        const ex = cur.tools.find((x) => x.t === t.t);
        if (ex) ex.ops = [...new Set([...ex.ops, ...t.ops])];
        else cur.tools.push(t);
      }
      if (r.verified) cur.verified = true;
      if (r.votes) cur.votes = Math.max(cur.votes || 0, r.votes);
    }
  }
  return [...map.values()];
}

async function loadPrev() {
  try { return (JSON.parse(await fs.readFile(OUT, "utf8")).models) || []; } catch { return []; }
}

async function main() {
  const prev = await loadPrev();
  const prevBySource = {};
  for (const m of prev) for (const t of m.tools || []) (prevBySource[t.t] ||= []).push({ ...m, tools: [t] });

  const browser = await chromium.launch();
  const page = await browser.newPage({ userAgent:
    "Mozilla/5.0 (compatible; PCC-ToolFinder/1.0; +https://prasadcellcare.com)" });

  let all = [];
  for (const src of SOURCES) {
    let got = [];
    for (const b of src.brands) {
      try {
        const rows = await scrapeBrand(page, src.source, b, src.url(b));
        console.log(`  ${src.source}/${b}: ${rows.length}`);
        got = got.concat(rows);
      } catch (e) {
        console.warn(`! ${src.source}/${b}: ${e.message}`);
      }
      await sleep(800);
    }
    if (got.length === 0 && prevBySource[src.source]) {
      console.warn(`! ${src.source}: 0 scraped, keeping previous`);
      got = prevBySource[src.source];
    }
    all = all.concat(got);
  }
  await browser.close();

  let pcc = [];
  try { pcc = JSON.parse(await fs.readFile(PCC, "utf8")).models || []; } catch {}
  const merged = mergeModels([...all, ...pcc]);

  const brands = new Set(merged.map((m) => m.brand)), tools = new Set();
  merged.forEach((m) => m.tools.forEach((t) => tools.add(t.t)));
  const payload = {
    updatedAt: new Date().toISOString(),
    stats: { models: merged.length, brands: brands.size, tools: tools.size, verified: merged.filter((m) => m.verified).length },
    models: merged.sort((a, b) => (b.verified ? 1 : 0) - (a.verified ? 1 : 0) || (b.votes || 0) - (a.votes || 0)),
  };
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(OUT, JSON.stringify(payload, null, 1));
  console.log(`\nDone: ${payload.stats.models} models, ${payload.stats.brands} brands, ${payload.stats.tools} tools.`);
}
main().catch((e) => { console.error(e); process.exit(1); });
