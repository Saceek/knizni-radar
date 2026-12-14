/**
 * Sáčkův radar – Playdate: hry z oficiálního Playdate Catalogu a z itch.io (tag playdate)
 * ---------------------------------------------------------------------------------------
 *  - Catalog (play.date/games, server-rendered HTML): nejnovější hry + hry ve slevě.
 *    Žánr a cena z detailu hry (cachuje se, detail se stahuje jen u nových her).
 *  - itch.io: žebříčky populární / nejnovější / nejlépe hodnocené / nejprodávanější /
 *    zdarma / ve slevě (pořadí v každém žebříčku se ukládá do `ranks`).
 *  - firstSeen = den, kdy radar hru poprvé uviděl (Catalog neuvádí datum vydání) –
 *    podle něj build-news.js pozná, co je nové. Při úplně prvním běhu se nic
 *    za nové nepovažuje (firstSeen = null), ať se Novinky nezaplaví stovkou her.
 *   node build-playdate.js
 */

const fs = require("fs");
const path = require("path");
const cheerio = require("cheerio");

const OUT = path.join(__dirname, "playdate.json");
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const PD = "https://play.date";
const CATALOG_PAGES = 4;      // 30 her na stránku → 120 nejnovějších
const ITCH_PAGES = 2;         // ~36 her na stránku
const ITCH_LISTS = {
  popular: "https://itch.io/games/tag-playdate",
  newest: "https://itch.io/games/newest/tag-playdate",
  top: "https://itch.io/games/top-rated/tag-playdate",
  sellers: "https://itch.io/games/top-sellers/tag-playdate",
  free: "https://itch.io/games/free/tag-playdate",
  sale: "https://itch.io/games/on-sale/tag-playdate",
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const today = () => new Date().toISOString().slice(0, 10);

async function get(url) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers: { "user-agent": UA, "accept-language": "en" } });
      if (r.ok) return await r.text();
      if (r.status === 404) return "";
    } catch (e) {}
    await sleep(1500 * (i + 1));
  }
  throw new Error("nelze stáhnout " + url);
}

// ---------- Playdate Catalog ----------
function parseCatalogList(h) {
  const $ = cheerio.load(h);
  return $("li.gameCard").map((_, el) => {
    const c = $(el);
    const href = c.find("a").first().attr("href") || "";
    const img = ((c.find(".gameCardImage").attr("style") || "").match(/url\(['"]?([^'")]+)/) || [])[1] || null;
    return {
      id: "pd:" + href.replace(/^\/games\/|\/$/g, ""),
      src: "catalog",
      title: c.find(".gameTitle").text().trim(),
      dev: c.find(".gameDeveloper").text().replace(/^by\s+/i, "").trim(),
      img: img && img.startsWith("/") ? PD + img : img,
      url: PD + href,
      salePrice: c.find(".discountedPrice").first().text().trim() || null,
    };
  }).get().filter((g) => g.title && g.url);
}
async function catalogDetail(url) {
  const $ = cheerio.load(await get(url));
  const genres = [...new Set($('a[href^="/games/tags/"]').map((_, a) => $(a).text().trim()).get()
    .filter((t) => t && !/^(all|on sale|recently updated|new games)$/i.test(t)))].slice(0, 3);
  const price = $(".price").first().text().trim() || null;
  return { genres, price };
}

// ---------- itch.io ----------
function parseItch(h) {
  const $ = cheerio.load(h);
  return $(".game_cell").map((_, el) => {
    const c = $(el);
    const a = c.find(".game_title a").first();
    const tip = c.find(".game_rating").attr("data-tooltip") || "";
    const img = c.find(".game_thumb img").attr("data-lazy_src") || c.find(".game_thumb img").attr("src") || c.find("img").attr("data-lazy_src") || null;
    const price = c.find(".price_value").first().text().trim();
    return {
      id: "itch:" + (c.attr("data-game_id") || a.attr("href")),
      src: "itch",
      title: a.text().trim().replace(/\s*[\(\[]\s*playdate\s*[\)\]]\s*/i, " ").replace(/\s+[—–-]\s*$/, "").trim(),
      dev: c.find(".game_author a").first().text().trim(),
      img: img ? img.replace(/\/\d+x\d+%23c\//, "/315x250%23c/") : null,
      url: a.attr("href"),
      price: price || null,
      free: !price,
      sale: c.find(".sale_tag").first().text().trim() || null,
      genres: c.find(".game_genre").text().trim() ? [c.find(".game_genre").text().trim()] : [],
      text: c.find(".game_text").text().trim().slice(0, 140) || null,
      rating: +(tip.match(/([\d.]+) average/) || [])[1] || null,
      rcount: +(tip.match(/from (\d+)/) || [])[1] || null,
    };
  }).get().filter((g) => g.title && g.url);
}

async function main() {
  console.log("[playdate] start", new Date().toISOString());
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(OUT, "utf-8")); } catch (e) {}
  const prevById = new Map((prev?.games || []).map((g) => [g.id, g]));
  // trvalá paměť „tuhle hru už jsme viděli“ (id → firstSeen), i když mezitím vypadne ze žebříčků
  const known = { ...(prev?.known || {}) };
  for (const g of prev?.games || []) if (!(g.id in known)) known[g.id] = g.firstSeen ?? null;
  const firstRun = !prev;
  const games = new Map();
  const add = (g, list, rank) => {
    const x = games.get(g.id) || { ...g, ranks: {} };
    // itch karty z různých žebříčků se můžou lišit (hodnocení jen v top-rated) – doplnit chybějící
    for (const k of ["rating", "rcount", "text", "sale", "price"]) if (x[k] == null && g[k] != null) x[k] = g[k];
    if (list && x.ranks[list] == null) x.ranks[list] = rank;
    games.set(g.id, x);
  };

  // Catalog – nejnovější (pořadí = ranks.newest) + ve slevě
  let rank = 0;
  for (let p = 1; p <= CATALOG_PAGES; p++) {
    const list = parseCatalogList(await get(`${PD}/games/tags/all/?sort=newest&page=${p}`));
    if (!list.length) break;
    list.forEach((g) => add(g, "newest", ++rank));
    await sleep(400);
  }
  const sale = parseCatalogList(await get(`${PD}/games/tags/on-sale/`));
  sale.forEach((g, i) => add(g, "sale", i + 1));
  const catCount = [...games.values()].filter((g) => g.src === "catalog").length;
  if (catCount < 20) throw new Error(`podezřele málo her z Catalogu (${catCount}) – nic neměním`);

  // detail (žánr, cena) jen u her, které ještě neznáme
  for (const g of games.values()) {
    if (g.src !== "catalog") continue;
    const old = prevById.get(g.id);
    if (old?.genres?.length || old?.detailAt) { g.genres = old.genres || []; g.price = old.price ?? null; g.detailAt = old.detailAt || today(); }
    else {
      try { Object.assign(g, await catalogDetail(g.url)); g.detailAt = today(); } catch (e) { g.genres = []; }
      await sleep(300);
    }
    if (g.salePrice) { g.sale = g.price && g.price !== g.salePrice ? `${g.price} → ${g.salePrice}` : "sleva"; g.price = g.salePrice; }
    delete g.salePrice;
    g.free = g.price === "$0" || g.price === "Free";
  }

  // itch.io žebříčky
  for (const [list, url] of Object.entries(ITCH_LISTS)) {
    let r = 0;
    for (let p = 1; p <= ITCH_PAGES; p++) {
      const items = parseItch(await get(p === 1 ? url : `${url}?page=${p}`));
      if (!items.length) break;
      items.forEach((g) => add(g, list, ++r));
      await sleep(600);
    }
    console.log(`[playdate] itch ${list}: ${r}`);
  }

  // firstSeen – zděděný, jinak dnešek (při prvním běhu null = „ne novinka“)
  const out = [...games.values()].map((g) => {
    const firstSeen = g.id in known ? known[g.id] : firstRun ? null : today();
    known[g.id] = firstSeen;
    return { ...g, firstSeen };
  });
  fs.writeFileSync(OUT, JSON.stringify({ updatedAt: new Date().toISOString(), games: out, known }, null, 1));
  const fresh = out.filter((g) => g.firstSeen === today()).length;
  console.log(`[playdate] hotovo: ${out.length} her (Catalog ${out.filter((g) => g.src === "catalog").length}, itch ${out.filter((g) => g.src === "itch").length}), nově dnes ${fresh} → playdate.json`);
}

main().catch((e) => { console.error("[playdate] chyba:", e.message); process.exit(1); });
