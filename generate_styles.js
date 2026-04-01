#!/usr/bin/env node
/**
 * Generate ProffieOS lightsaber styles with stratified sampling for LLM training.
 *
 * Tier 1 (atomic):   Every base style default + every effect option at least once
 * Tier 2 (pairwise): Random base + 2-3 non-default effect layers
 * Tier 3 (full):     Random base + all layers randomized
 *
 * Auto-fetches site files on first run (cached in .cache/).
 *
 * Usage:
 *   node generate_styles.js                     # default 50K target
 *   node generate_styles.js --target 100000     # 100K samples
 *   node generate_styles.js --test              # tiny run (20 samples)
 *   node generate_styles.js --seed 42           # reproducible
 *   node generate_styles.js --workers 10        # parallel workers
 *   node generate_styles.js --refresh           # re-download site files
 *
 * Prerequisites: npm install jsdom
 */

const { Worker, isMainThread, parentPort, workerData } = require("worker_threads");
const fs = require("fs");
const path = require("path");
const https = require("https");
const crypto = require("crypto");
const os = require("os");

const SITE_URL = "https://www.fett263.com";
const PAGE_PATH = "/fett263-proffieOS7-style-library.html";
const CACHE_DIR = path.join(__dirname, ".cache");
const HTML_FILE = path.join(CACHE_DIR, "page.html");
const OUTPUT_DIR = path.join(__dirname, "styles");
const NUM_GROUPS = 41;
const DEFAULT_TARGET = 50000;

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs() {
  const args = process.argv.slice(2);
  const flag = (n) => args.includes(n);
  const val = (n, d) => { const i = args.indexOf(n); return i !== -1 && args[i+1] ? args[i+1] : d; };
  return {
    test:    flag("--test"),
    refresh: flag("--refresh"),
    target:  flag("--test") ? 20 : parseInt(val("--target", String(DEFAULT_TARGET)), 10),
    seed:    parseInt(val("--seed", String(Date.now())), 10),
    workers: parseInt(val("--workers", String(Math.min(os.cpus().length, 8))), 10),
  };
}

// ---------------------------------------------------------------------------
// Seeded PRNG (mulberry32)
// ---------------------------------------------------------------------------

function mulberry32(seed) {
  let s = seed | 0;
  return function () {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Download helpers
// ---------------------------------------------------------------------------

function download(url) {
  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location)
        return download(res.headers.location).then(resolve, reject);
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve(Buffer.concat(chunks)));
      res.on("error", reject);
    }).on("error", reject);
  });
}

async function ensureSiteFiles(refresh) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  if (!refresh && fs.existsSync(HTML_FILE)) {
    const age = Date.now() - fs.statSync(HTML_FILE).mtimeMs;
    if (age < 7 * 24 * 3600 * 1000) {
      console.log("Using cached site files (< 7 days old). Use --refresh to update.");
      return;
    }
    console.log("Cache older than 7 days, refreshing...");
  }
  console.log(`Fetching ${SITE_URL}${PAGE_PATH} ...`);
  const html = await download(SITE_URL + PAGE_PATH);
  fs.writeFileSync(HTML_FILE, html);
  const htmlStr = html.toString();
  const scriptRe = /src="((?:library|base-library)-[^"]+\.js[^"]*)"/g;
  let match;
  while ((match = scriptRe.exec(htmlStr)) !== null) {
    const srcRaw = match[1].split("?")[0];
    const dest = path.join(CACHE_DIR, srcRaw);
    if (!refresh && fs.existsSync(dest)) continue;
    console.log(`Fetching ${SITE_URL}/${srcRaw} ...`);
    fs.writeFileSync(dest, await download(`${SITE_URL}/${srcRaw}`));
  }
  console.log("Site files cached.\n");
}

// ---------------------------------------------------------------------------
// HTML preparation
// ---------------------------------------------------------------------------

function getLibFiles() {
  const files = fs.readdirSync(CACHE_DIR).filter((f) => f.endsWith(".js"));
  const lib = files.find((f) => f.startsWith("library-"));
  const baseLib = files.find((f) => f.startsWith("base-library-"));
  if (!lib || !baseLib) { console.error("Missing JS in .cache/. Try --refresh."); process.exit(1); }
  return { lib: path.join(CACHE_DIR, lib), baseLib: path.join(CACHE_DIR, baseLib) };
}

function prepareHtml() {
  const { lib, baseLib } = getLibFiles();
  let h = fs.readFileSync(HTML_FILE, "utf-8");
  h = h.replace(/<script[^>]*src="library-[^"]*"[^>]*><\/script>/, `<script>${fs.readFileSync(lib, "utf-8")}<\/script>`);
  h = h.replace(/<script[^>]*src="base-library-[^"]*"[^>]*><\/script>/, `<script>${fs.readFileSync(baseLib, "utf-8")}<\/script>`);
  h = h.replace(/<script[^>]*src="https?:\/\/[^"]*"[^>]*><\/script>/g, "");
  return h;
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function sanitize(name) {
  return name.replace(/[<>:"/\\|?*]/g, "").replace(/[\s()]+/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "");
}

function htmlToText(html) {
  return html
    .replace(/<\/br>/gi, "\n").replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n");
}

function safe(w, fn, ...a) { try { if (typeof w[fn] === "function") w[fn](...a); } catch {} }

function getOptions(document, id) {
  const s = document.getElementById(id);
  return s ? Array.from(s.options).map((o) => o.value).filter((v) => v && v !== "0") : [];
}

function specHash(spec) {
  return crypto.createHash("md5").update(JSON.stringify(spec)).digest("hex").slice(0, 8);
}

const DEFAULTS = {
  ignition: "Standard Ignition", retraction: "Standard Retraction",
  swing: "0", clash: "Real Clash V1", preon: "0", emitter: "0",
  powerUp: "0", coolDown: "0", postOff: "0",
};

// ---------------------------------------------------------------------------
// Stratified sampling: build combo specs in main thread
// ---------------------------------------------------------------------------

function buildSpecs(baseStyles, effectLists, target, seed) {
  const rand = mulberry32(seed);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const pickBase = () => pick(baseStyles);
  const specs = [];
  const seen = new Set();

  function add(base, effects, tier) {
    const key = `${base.key}|${JSON.stringify(effects)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    specs.push({
      base, effects, tier,
      filename: `${sanitize(base.key)}_${specHash({ b: base.key, e: effects })}.txt`,
    });
    return true;
  }

  // --- Tier 1: Atomic coverage ---

  // 1a. Every base with defaults
  for (const base of baseStyles) {
    add(base, { ...DEFAULTS }, 1);
  }

  // 1b. Every individual effect option at least once (on random bases, other effects = default)
  const effectDims = ["ignition", "retraction", "swing", "clash", "preon", "emitter", "powerUp", "coolDown", "postOff"];
  for (const dim of effectDims) {
    for (const opt of effectLists[dim]) {
      if (opt === "0" || opt === DEFAULTS[dim]) continue;
      const base = pickBase();
      const fx = { ...DEFAULTS, [dim]: opt };
      add(base, fx, 1);
    }
  }

  // 1c. Repeat to get each option on ~3 different bases
  for (let rep = 0; rep < 2; rep++) {
    for (const dim of effectDims) {
      for (const opt of effectLists[dim]) {
        if (opt === "0" || opt === DEFAULTS[dim]) continue;
        const base = pickBase();
        add(base, { ...DEFAULTS, [dim]: opt }, 1);
      }
    }
  }

  const tier1Count = specs.length;

  // --- Budget allocation for Tier 2 + Tier 3 ---
  const remaining = Math.max(0, target - tier1Count);
  const tier2Budget = Math.floor(remaining * 0.6);
  const tier3Budget = remaining - tier2Budget;

  // --- Tier 2: Pairwise (2-3 active layers) ---
  for (let i = 0; i < tier2Budget * 2 && specs.length < tier1Count + tier2Budget; i++) {
    const base = pickBase();
    const fx = { ...DEFAULTS };
    // Pick 2-3 random dimensions to activate
    const numActive = 2 + (rand() < 0.5 ? 1 : 0);
    const dims = [...effectDims].sort(() => rand() - 0.5).slice(0, numActive);
    for (const dim of dims) {
      const opts = effectLists[dim].filter((v) => v !== "0" && v !== DEFAULTS[dim]);
      if (opts.length) fx[dim] = pick(opts);
    }
    add(base, fx, 2);
  }

  const tier2Count = specs.length - tier1Count;

  // --- Tier 3: Full random (all layers active) ---
  for (let i = 0; i < tier3Budget * 2 && specs.length < target; i++) {
    const base = pickBase();
    const fx = {
      ignition: pick(effectLists.ignition),
      retraction: pick(effectLists.retraction),
      swing: pick(effectLists.swing),
      clash: pick(effectLists.clash),
      preon:    rand() < 0.35 ? pick(effectLists.preon)    : "0",
      emitter:  rand() < 0.25 ? pick(effectLists.emitter)  : "0",
      powerUp:  rand() < 0.30 ? pick(effectLists.powerUp)  : "0",
      coolDown: rand() < 0.25 ? pick(effectLists.coolDown) : "0",
      postOff:  rand() < 0.20 ? pick(effectLists.postOff)  : "0",
    };
    add(base, fx, 3);
  }

  const tier3Count = specs.length - tier1Count - tier2Count;

  console.log(`Sampling plan:`);
  console.log(`  Tier 1 (atomic):   ${tier1Count}`);
  console.log(`  Tier 2 (pairwise): ${tier2Count}`);
  console.log(`  Tier 3 (full):     ${tier3Count}`);
  console.log(`  Total:             ${specs.length}`);

  // Shuffle for even distribution across workers
  for (let i = specs.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [specs[i], specs[j]] = [specs[j], specs[i]];
  }

  return specs;
}

// ---------------------------------------------------------------------------
// Worker thread
// ---------------------------------------------------------------------------

if (!isMainThread) {
  const { JSDOM, VirtualConsole } = require("jsdom");
  const { specs, html } = workerData;

  const vc = new VirtualConsole();
  vc.on("error", () => {}); vc.on("warn", () => {});
  const dom = new JSDOM(html, {
    url: "file:///page.html", runScripts: "dangerously",
    pretendToBeVisual: true, virtualConsole: vc,
  });
  const { window } = dom;
  const { document } = window;

  if (typeof window.getMainStyle !== "function") {
    parentPort.postMessage({ error: "Library not loaded" });
    process.exit(1);
  }

  let saved = 0, skipped = 0, errors = 0;

  for (const spec of specs) {
    const filepath = path.join(OUTPUT_DIR, spec.filename);
    if (fs.existsSync(filepath)) { skipped++; continue; }

    try {
      const { base, effects } = spec;

      // Activate base
      document.getElementById(base.group + "0").value = base.name;
      document.getElementById("base").value = base.name;
      document.getElementById("styleType").value = "main";
      document.getElementById("stylenum").value = base.group;
      document.getElementById("useControlLayer").checked = true;
      window.updateStyleOptions(base.group);
      safe(window, "changeSpecialAbility");

      // Set effects
      document.getElementById("mainIgnition0").value = effects.ignition;
      document.getElementById("mainRetraction0").value = effects.retraction;
      document.getElementById("mainSwing0").value = effects.swing;
      document.getElementById("mainClash").value = effects.clash;
      document.getElementById("mainBlast").value = "Randomly Selected";
      document.getElementById("mainPreon0").value = effects.preon;
      document.getElementById("mainEmitter").value = effects.emitter;
      document.getElementById("mainPowerUp0").value = effects.powerUp;
      document.getElementById("mainCoolDown0").value = effects.coolDown;
      document.getElementById("mainPstOff0").value = effects.postOff;

      safe(window, "updateChoices", "mainIgnition");
      safe(window, "updateChoices", "mainRetraction");
      safe(window, "updateChoices", "mainBlast");
      safe(window, "updateCombos");
      safe(window, "getBaseStyleInfo", base.group);
      safe(window, "initializeEffects", "main");
      safe(window, "checkColor", base.name);

      for (const id of [
        "styleOptionNumber", "overlayOptionNumber",
        "mainIgnitionOptionNumber", "mainPowerUpOptionNumber",
        "mainRetractionOptionNumber", "mainCoolDownOptionNumber",
        "mainPstOffOptionNumber", "mainSwingOptionNumber",
      ]) { const el = document.getElementById(id); if (el) el.value = 0; }

      // Generate text
      safe(window, "checkSpecialAbility");
      const basestyle = document.getElementById("base").value;
      if (document.getElementById("styleType").value !== "sequencer")
        safe(window, "checkRemap");

      let basemods = "";
      if (basestyle !== "CustomBlade")
        try { basemods = window.baseModInfo() || ""; } catch {}

      const nameHtml = document.getElementById("baseStyleOptionList").innerHTML;
      let note1 = document.getElementById("interactiveNote1").innerHTML;
      let note2 = document.getElementById("interactiveNote2").innerHTML;
      if (note2) note2 += "</br>";
      if (note1) note1 = "</br>" + note1;

      const link = window.styleURL(basestyle);
      const type = basestyle + " (Primary Blade) OS7 Style";
      const listOptions = window.getMainList();
      let code = window.getMainStyle();

      if (!document.getElementById("useControlLayer").checked) {
        for (const cid of ["kyberControlLayer", "spOnControlLayer", "spOffControlLayer"]) {
          const v = document.getElementById(cid).value;
          if (v) code = code.replace(v, "");
        }
      }

      const total = ["combo1", "stylecombo", "combo2"]
        .map((id) => document.getElementById(id).innerHTML).join(" ");

      const fullHtml =
        `/* copyright Fett263 ${type}</br>${link}</br>` +
        `OS7.15 v3.218p</br>${total}</br>${nameHtml}${basemods}` +
        `${note1}</br></br>${listOptions}${note2} */` +
        `</br>StylePtr&lt;${code}&gt;(),</br>`;

      const text = htmlToText(fullHtml).trim();
      if (!text.includes("StylePtr")) { errors++; continue; }

      fs.writeFileSync(filepath, text, "utf-8");
      saved++;
    } catch { errors++; }
  }

  dom.window.close();
  parentPort.postMessage({ saved, skipped, errors });
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Main thread
// ---------------------------------------------------------------------------

async function main() {
  const opts = parseArgs();
  console.log(`Config: target=${opts.target}, seed=${opts.seed}, workers=${opts.workers}${opts.test ? " [TEST]" : ""}\n`);

  await ensureSiteFiles(opts.refresh);
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  const html = prepareHtml();

  // Quick DOM parse for enumeration (no scripts needed)
  const { JSDOM, VirtualConsole } = require("jsdom");
  const vc = new VirtualConsole(); vc.on("error", () => {}); vc.on("warn", () => {});
  const tempDom = new JSDOM(html, { url: "file:///page.html", runScripts: "dangerously", pretendToBeVisual: true, virtualConsole: vc });
  const doc = tempDom.window.document;

  // Enumerate bases
  const baseStyles = [];
  const seen = new Map();
  for (let g = 1; g <= NUM_GROUPS; g++) {
    const sel = doc.getElementById(`style${g}-0`);
    if (!sel) continue;
    for (const opt of sel.options) {
      if (!opt.value || opt.value === "0") continue;
      let key = opt.value;
      if (seen.has(key)) key = `${opt.value} [style${g}]`;
      seen.set(key, true);
      baseStyles.push({ group: `style${g}-`, name: opt.value, key });
    }
  }

  // Enumerate effects
  const effectLists = {
    ignition:  getOptions(doc, "mainIgnition0"),
    retraction: getOptions(doc, "mainRetraction0"),
    swing:     ["0", ...getOptions(doc, "mainSwing0").filter((v) => v !== "Disable")],
    clash:     getOptions(doc, "mainClash"),
    preon:     ["0", ...getOptions(doc, "mainPreon0")],
    emitter:   ["0", ...getOptions(doc, "mainEmitter")],
    powerUp:   ["0", ...getOptions(doc, "mainPowerUp0")],
    coolDown:  ["0", ...getOptions(doc, "mainCoolDown0")],
    postOff:   ["0", ...getOptions(doc, "mainPstOff0")],
  };
  tempDom.window.close();

  console.log(`${baseStyles.length} base styles, effect dimensions: ${Object.entries(effectLists).map(([k,v]) => `${k}:${v.length}`).join(", ")}\n`);

  // Build stratified combo specs
  const specs = buildSpecs(baseStyles, effectLists, opts.target, opts.seed);

  // Distribute across workers
  const chunkSize = Math.ceil(specs.length / opts.workers);
  const chunks = [];
  for (let i = 0; i < specs.length; i += chunkSize) {
    chunks.push(specs.slice(i, i + chunkSize));
  }

  console.log(`\nLaunching ${chunks.length} workers...\n`);
  const t0 = Date.now();
  let totalSaved = 0, totalSkipped = 0, totalErrors = 0;

  await Promise.all(
    chunks.map((chunk, idx) => new Promise((resolve, reject) => {
      const w = new Worker(__filename, { workerData: { specs: chunk, html } });
      w.on("message", (msg) => {
        if (msg.error) console.error(`Worker ${idx}: ${msg.error}`);
        else { totalSaved += msg.saved; totalSkipped += msg.skipped; totalErrors += msg.errors; }
      });
      w.on("exit", () => {
        console.log(`Worker ${idx + 1}/${chunks.length} done (${chunk.length} specs)`);
        resolve();
      });
      w.on("error", reject);
    }))
  );

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\nDone in ${elapsed}s. ${totalSaved} saved, ${totalSkipped} skipped, ${totalErrors} errors.`);
}

main().catch(console.error);
