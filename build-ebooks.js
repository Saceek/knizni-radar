/**
 * Sáčkův radar – E-knihovna: nově vydané e-knihy k vypůjčení v Městské knihovně Rokycany
 * ---------------------------------------------------------------------------------------
 * 1) Katalog knihovny (katalog.rokyknih.cz, VuFind za Anubis výzvou → Playwright) – všechny
 *    české e-knihy z Palmknih vydané letos a loni (id záznamu, název, ISBN).
 * 2) databazeknih.cz – podle ISBN (záložně podle názvu) hodnocení, počet hodnocení, datum
 *    vydání, obálka, žánry. Slovenská vydání se přeskočí.
 * Výsledek: knihovna-novinky.json. Průběžně: už zpracované záznamy se neověřují znovu,
 * jen se jim po REFRESH_DAYS obnoví hodnocení (u knih vydaných za posledních 400 dní).
 *   node build-ebooks.js
 */

const fs = require("fs");
const path = require("path");
const cheerio = require("cheerio");
const { normalizeGameTitle: norm } = require("./gamepass-match");

const OUT = path.join(__dirname, "knihovna-novinky.json");
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const KAT = "https://katalog.rokyknih.cz";
const DBK = "https://www.databazeknih.cz";
const KEEP_DAYS = 400;        // starší vydání se z dat vyhodí (stránka ukazuje max. 360 dní)
const REFRESH_DAYS = 7;       // jak často obnovit hodnocení
const MISS_RETRY_DAYS = 7;    // nenalezené na databazeknih zkusit znovu (mohou přibýt)
const MAX_LOOKUPS = 3000;     // strop dotazů na databazeknih za jeden běh
const WORKERS = 3;

const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (d) => (Date.parse(today()) - Date.parse(d)) / 864e5;
function isbn13(i) {
  if (!i) return null;
  if (i.length === 13) return i;
  const c = "978" + i.slice(0, 9); let s = 0;
  for (let k = 0; k < 12; k++) s += (+c[k]) * (k % 2 ? 3 : 1);
  return c + ((10 - (s % 10)) % 10);
}
const dec = (s) => s.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
  .replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&#0?39;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
// "Hory z křišťálu / Scarlett St. Clair ; přeložila…" → "Hory z křišťálu"
const cleanTitle = (t) => t.split(" / ")[0].replace(/\s*\/\s*$/, "").trim();

// "Hory z křišťálu / Scarlett St. Clair ; přeložila…" → "Scarlett St. Clair ; přeložila…"
const respOf = (t) => t.split(" / ").slice(1).join(" / ").trim();
const words = (t) => (t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
// Sedí příjmení některého autora z databazeknih na údaj v katalogu? (Larsson = Larssonová)
function sameAuthor(resp, author) {
  const have = words(resp);
  return (author || "").split(",").some((a) => {
    const sur = words(a).pop();
    return !!sur && have.some((w) => w === sur || w.replace(/ova$/, "") === sur.replace(/ova$/, ""));
  });
}

// Detail knihy na databazeknih → data, nebo null (nejde o knihu / slovenské vydání)
function parseDbk(url, h) {
  const lang = (h.match(/"inLanguage":\s*"([^"]+)"/) || [])[1];
  if (lang && lang !== "cs") return null;
  const og = dec((h.match(/property="og:title" content="([^"]+)"/) || [])[1] || "");
  if (!og) return null;
  const i = og.lastIndexOf(" - ") >= 0 ? og.lastIndexOf(" - ") : og.lastIndexOf(" – ");
  const title = i > 0 ? og.slice(0, i) : og;
  const author = i > 0 ? og.slice(i + 3).replace(/\s*\(\d{4}\)\s*$/, "") : "";
  const m = h.match(/Hodnocení (\d+) % od (\d+)/);
  const g = (h.match(/"genre":\s*\[([^\]]*)\]/) || [])[1];
  return {
    title, author,
    rating: m ? +m[1] : null, readers: m ? +m[2] : 0,
    date: (h.match(/"datePublished":\s*"([^"]+)"/) || [])[1] || null,
    cover: (h.match(/property="og:image" content="([^"]+)"/) || [])[1] || null,
    link: url.split("?")[0],
    genres: g ? [...g.matchAll(/"([^"]+)"/g)].map((x) => dec(x[1])) : [],
  };
}

async function main() {
  console.log("[ebooks] start", new Date().toISOString());
  let prev = { books: [] };
  try { prev = JSON.parse(fs.readFileSync(OUT, "utf-8")); } catch (e) {}
  const byId = new Map();
  for (const b of prev.books || []) {
    const id = b.id || (b.palmknihy || "").split("/Record/")[1];
    if (id) byId.set(id, { ...b, id });
  }
  for (const m of prev.misses || []) if (!byId.has(m.id)) byId.set(m.id, { ...m, miss: true });

  const { chromium } = require("playwright");
  const browser = await chromium.launch();
  const kat = await browser.newPage({ userAgent: UA });
  await kat.goto(KAT + "/", { waitUntil: "domcontentloaded", timeout: 30000 });
  await kat.waitForTimeout(5000);
  const katGet = (u) => kat.evaluate(async (u) => { const r = await fetch(u); return r.ok ? r.text() : ""; }, u);

  // 1) katalog – letošní a loňské české e-knihy z Palmknih
  const year = new Date().getFullYear();
  const cat = [], seen = new Set();   // katalog za poslední stránkou vrací záznamy znovu → bez duplicit
  for (const y of [year, year - 1]) {
    const base = `/Search/Results?lookfor=&type=AllFields&filter%5B%5D=building%3A%22palmknihy%22&filter%5B%5D=language%3A%22Czech%22&filter%5B%5D=format%3A%22eBook%22&filter%5B%5D=publishDate%3A%22${y}%22&limit=20&page=`;
    for (let pg = 1, empty = 0; pg < 400 && empty < 2; pg++) {
      const h = await katGet(base + pg);
      if (pg === 1 && !/Výsledky vyhledávání/.test(h)) throw new Error("katalog se nenačetl (Anubis?)");
      const $ = cheerio.load(h); let n = 0;
      $(".result").each((_, el) => {
        const id = $(el).find(".hiddenId").attr("value");
        if (!id || !id.startsWith("PALMKNIHY.") || seen.has(id)) return;
        seen.add(id);
        const isbn = ($(el).html().match(/"isbn":"(\d{9,13}X?)"/) || [])[1];
        const full = $(el).find("a.title").first().text().trim();
        cat.push({ id, isbn: isbn13(isbn), title: cleanTitle(full), resp: respOf(full) });
        n++;
      });
      empty = n ? 0 : empty + 1;   // dvě stránky po sobě bez nového záznamu = konec
    }
    console.log(`[ebooks] katalog ${y}: celkem ${cat.length}`);
  }
  if (cat.length < 100) throw new Error(`podezřele málo záznamů z katalogu (${cat.length}) – nic neměním`);
  const inCatalog = new Set(cat.map((c) => c.id));

  // 2) co dohledat: nové záznamy, nenalezené po MISS_RETRY_DAYS, hodnocení po REFRESH_DAYS
  const todo = cat.filter((c) => {
    const x = byId.get(c.id);
    if (!x) return true;
    if (x.old) return false;   // vydané před víc než KEEP_DAYS – už nikdy nebude potřeba
    if (x.miss) return !x.checkedAt || daysAgo(x.checkedAt) >= MISS_RETRY_DAYS;
    if (x.date && daysAgo(x.date) > KEEP_DAYS) return false;
    return !x.checkedAt || daysAgo(x.checkedAt) >= REFRESH_DAYS;
  }).slice(0, MAX_LOOKUPS);
  console.log(`[ebooks] k dohledání na databazeknih: ${todo.length}`);

  const dbk = await browser.newPage({ userAgent: UA });
  await dbk.goto(DBK + "/", { waitUntil: "domcontentloaded", timeout: 30000 });
  const dbkGet = (u) => dbk.evaluate(async (u) => { const r = await fetch(u); return [r.url, r.ok ? await r.text() : ""]; }, u);

  async function lookup(c) {
    const x = byId.get(c.id);
    // obnova u už nalezené knihy rovnou z jejího odkazu
    if (x && !x.miss && x.link) {
      const [u, h] = await dbkGet(x.link);
      const d = h && parseDbk(u, h);
      if (d) return d;
    }
    if (c.isbn) {
      const [u, h] = await dbkGet(`${DBK}/search?q=${c.isbn}`);
      if (u.includes("/prehled-knihy/")) { const d = parseDbk(u, h); if (d) return d; }
    }
    // záložně podle názvu – musí přesně sedět název a zároveň autor (stejný název mívá víc knih);
    // když katalog autora neuvádí, jen pokud je kniha toho názvu ve výsledcích jediná
    if (c.title) {
      const [, h] = await dbkGet(`${DBK}/search?q=${encodeURIComponent(c.title)}`);
      const hits = [...new Set([...h.matchAll(/<a href="(\/prehled-knihy\/[^"]+)">\s*<picture>[\s\S]{0,600}?alt="Obálka knihy ([^"]+)"/g)]
        .filter((m) => norm(dec(m[2])) === norm(c.title)).map((m) => m[1]))];
      if (!c.resp && hits.length !== 1) return null;
      for (const href of hits.slice(0, 4)) {
        const [u2, h2] = await dbkGet(DBK + href);
        const d = parseDbk(u2, h2);
        if (d && (!c.resp || sameAuthor(c.resp, d.author))) return d;
      }
    }
    return null;
  }

  let i = 0, found = 0;
  async function worker() {
    while (i < todo.length) {
      const c = todo[i++];
      try {
        const d = await lookup(c);
        if (d && d.date) { byId.set(c.id, { id: c.id, ...d, palmknihy: `${KAT}/Record/${c.id}`, checkedAt: today() }); found++; }
        else byId.set(c.id, { id: c.id, title: c.title, miss: true, checkedAt: today() });
      } catch (e) { /* síť – zkusí se příště */ }
      if (i % 250 === 0) console.log(`[ebooks] ${i}/${todo.length} (nalezeno ${found})`);
    }
  }
  await Promise.all(Array.from({ length: WORKERS }, worker));
  await browser.close();

  // 3) uložit – jen co je pořád v katalogu a nespadlo pod KEEP_DAYS
  const all = [...byId.values()].filter((b) => inCatalog.has(b.id));
  const books = all.filter((b) => !b.miss && b.date && daysAgo(b.date) <= KEEP_DAYS)
    .sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  const misses = all.filter((b) => b.miss || b.old).map(({ id, title, checkedAt, old }) => (old ? { id, old: true } : { id, title, checkedAt }))
    .concat(all.filter((b) => !b.miss && !b.old && b.date && daysAgo(b.date) > KEEP_DAYS).map(({ id }) => ({ id, old: true })));
  fs.writeFileSync(OUT, JSON.stringify({ updatedAt: new Date().toISOString(), books, misses }, null, 1));
  console.log(`[ebooks] hotovo: ${books.length} e-knih (${books.filter((b) => b.rating != null).length} s hodnocením), ${misses.length} nenalezeno → knihovna-novinky.json`);
}

main().catch((e) => { console.error("[ebooks] chyba:", e.message); process.exit(1); });
