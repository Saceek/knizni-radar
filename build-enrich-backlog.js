/**
 * Sáčkův radar – Enrichment backlogu
 * -----------------------------------
 * Projde backlog.json a doplní:
 *  - knihy přidané z databazeknih.cz: hodnocení z databazeknih.cz, cenu z Kosmasu/Dobrovského
 *  - filmy/seriály přidané "naslepo" (ČSFD blokuje živé vyhledávání v appce, viz index.html
 *    "+ Přidat i bez nalezení"): rok, plakát, hodnocení, typ (film/seriál) z ČSFD přes Playwright
 *    (obyčejný fetch ČSFD blokuje - stejný BotStopper důvod jako u build-movies.js)
 *  - knihy: dostupnost e-knihy k půjčení přes Palmknihy v Městské knihovně Rokycany
 *    (katalog.rokyknih.cz, taky přes Playwright - stejná Anubis JS výzva jako u ČSFD)
 *  - knihy: počet stran primárně z databazeknih.cz (Playwright - donačítá se JS až po
 *    rozkliknutí "Více info", v prostém HTML není), Google Books jako záložní zdroj
 * Spouštět jako poslední krok v build pipeline.   node build-enrich-backlog.js
 */

const cheerio = require("cheerio");
const fs = require("fs");
const path = require("path");
const { loadGamePassSet, isInGamePass } = require("./gamepass-match");
const { normalizeGameTitle: normalizeTitle } = require("./gamepass-match"); // obecná normalizace, hodí se i na filmy

const BACKLOG_FILE = path.join(__dirname, "backlog.json");
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const DELAY = 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadBacklog() {
  try { return JSON.parse(fs.readFileSync(BACKLOG_FILE, "utf-8")); }
  catch { return []; }
}

async function getHtml(url) {
  const res = await fetch(url, { headers: { "User-Agent": UA, "Accept-Language": "cs" } });
  if (!res.ok) throw new Error("HTTP " + res.status);
  return res.text();
}

// Fetch rating + cover from databazeknih detail page
async function enrichFromDatabazeknih(link) {
  try {
    const $ = cheerio.load(await getHtml(link));
    let rating = null;
    $("a[href*='/hodnoceni-knihy/']").each((_, el) => {
      if (rating != null) return;
      const m = $(el).text().replace(/\s+/g, "").match(/(\d{1,3})%/);
      if (m) { const n = parseInt(m[1], 10); if (n >= 0 && n <= 100) rating = n; }
    });
    const cover = $("meta[property='og:image']").attr("content") || null;
    return { rating, cover };
  } catch (e) {
    console.warn("[enrich] databazeknih error:", e.message);
    return {};
  }
}

const norm = (s = "") => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g,"").replace(/[^a-z0-9 ]/g," ").replace(/\s+/g," ").trim();

// Search Kosmas for price — matches title before accepting price
async function fetchKosmasPrice(title) {
  try {
    const url = `https://www.kosmas.cz/hledej/?q=${encodeURIComponent(title)}`;
    const html = await getHtml(url);
    const $ = cheerio.load(html);
    const normTitle = norm(title);
    let price = null, priceUrl = null;
    $(".grid-item").each((_, item) => {
      if (price) return;
      // Title is in the book detail link text (not the discount span)
      let itemTitle = "";
      $(item).find("a[href*='/knihy/']").each((_, a) => {
        const t = $(a).text().trim();
        if (t && t.length > 3 && !t.includes("%") && !t.includes("Kč")) { itemTitle = norm(t); return false; }
      });
      if (!itemTitle) {
        // Fallback: get title from link title attribute
        const a = $(item).find("a[href*='/knihy/'][title]").first();
        itemTitle = norm(a.attr("title") || "");
      }
      const words = normTitle.split(" ").filter(w => w.length > 3);
      if (!words.length) return;
      const matches = words.filter(w => itemTitle.includes(w)).length;
      if (matches < Math.ceil(words.length * 0.5)) return;
      const href = $(item).find("a[href*='/knihy/']").first().attr("href") || "";
      const priceEl = $(item).find(".price__default").first().text().trim();
      const priceMatch = priceEl.match(/(\d[\d\s]*)\s*Kč/);
      if (priceMatch && href) {
        const p = parseInt(priceMatch[1].replace(/\s/g,""), 10);
        if (p >= 50 && p < 5000) { price = p; priceUrl = "https://www.kosmas.cz"+href; }
      }
    });
    return price ? { shop: "Kosmas", price, url: priceUrl } : null;
  } catch (e) { return null; }
}

// Search Dobrovský for price — matches title before accepting price
async function fetchDobrovskýPrice(title) {
  try {
    const url = `https://www.knihydobrovsky.cz/vyhledavani?search=${encodeURIComponent(title)}`;
    const html = await getHtml(url);
    const $ = cheerio.load(html);
    const normTitle = norm(title);
    let price = null, priceUrl = null;
    $("h3.title").each((_, h3) => {
      if (price) return;
      const nameSpan = $(h3).find("span.name").first();
      const itemTitle = norm(nameSpan.attr("title") || nameSpan.text());
      const words = normTitle.split(" ").filter(w => w.length > 3);
      if (!words.length) return;
      const matches = words.filter(w => itemTitle.includes(w)).length;
      if (matches < Math.ceil(words.length * 0.5)) return;
      const href = $(h3).find("a[href*='/kniha/']").first().attr("href") || "";
      // price is in the sibling .content div (h3's parent contains both h3.title and div.content)
      const container = $(h3).parent();
      const priceText = container.find(".price-wrap .price strong").first().text().trim();
      const priceMatch = priceText.match(/(\d[\d\s]*)\s*Kč/);
      if (priceMatch && href) {
        const p = parseInt(priceMatch[1].replace(/\s/g,""), 10);
        if (p >= 50 && p < 5000) {
          price = p;
          priceUrl = href.startsWith("http") ? href : "https://www.knihydobrovsky.cz"+href;
        }
      }
    });
    return price ? { shop: "Dobrovský", price, url: priceUrl } : null;
  } catch (e) { return null; }
}

const CSFD_WAIT = 6000; // Anubis/BotStopper JS výzva potřebuje pár vteřin, než přesměruje na skutečný obsah

// Vybere nejlepší shodu z výsledků hledání – přeskočí epizody seriálů (dvojité id/slug v URL,
// např. /film/237486-pernikovy-tata/420273-pilotni-dil/) a vezme tu s nejvyšším překryvem slov.
function bestCsfdMatch(items, title) {
  const wanted = normalizeTitle(title).split(" ").filter((w) => w.length > 2);
  if (!wanted.length) return null;
  let best = null, bestScore = 0;
  for (const it of items) {
    if (/\/film\/\d+-[^/]+\/\d+-/.test(it.href)) continue; // epizoda, ne hlavní záznam
    const norm = normalizeTitle(it.title);
    const matches = wanted.filter((w) => norm.includes(w)).length;
    const score = matches / wanted.length;
    if (score > bestScore) { bestScore = score; best = it; }
  }
  return bestScore >= 0.5 ? best : null;
}

// ---- plakát odjinud, když ho ČSFD nemá (menší dokumenty, sportovní série) ----
const badPoster = (u) => !u || u.startsWith("data:") || /logo-social|placeholder|poster-free/i.test(u);
const normT = (s) => (s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
const yearOk = (a, b) => !a || !b || Math.abs(+a - +b) <= 1;

// JustWatch (zná české i originální názvy)
async function justWatchPoster(title, year, isSeries) {
  const q = `query S($c: Country!, $q: String!) { popularTitles(country: $c, first: 5, filter: { searchQuery: $q }) {
    edges { node { objectType content(country: $c, language: "cs") { title originalTitle originalReleaseYear posterUrl } } } } }`;
  const r = await fetch("https://apis.justwatch.com/graphql", { method: "POST", headers: { "Content-Type": "application/json", "User-Agent": UA },
    body: JSON.stringify({ query: q, variables: { c: "CZ", q: title } }) });
  const j = await r.json();
  const hit = (j.data?.popularTitles?.edges || []).map((e) => e.node).find((n) => {
    const c = n.content || {};
    return c.posterUrl && n.objectType === (isSeries ? "SHOW" : "MOVIE") && [c.title, c.originalTitle].some((t) => normT(t) === normT(title)) && yearOk(c.originalReleaseYear, year);
  });
  return hit ? "https://images.justwatch.com" + hit.content.posterUrl.replace("{profile}", "s332").replace("{format}", "jpg") : null;
}

// IMDb – veřejné našeptávání (bez klíče), zná i malé dokumenty a minisérie
async function imdbPoster(title, year) {
  const r = await fetch(`https://v3.sg.media-imdb.com/suggestion/x/${encodeURIComponent(title.toLowerCase())}.json`, { headers: { "User-Agent": UA } });
  const j = await r.json();
  const hit = (j.d || []).find((x) => x.i?.imageUrl && /^tt/.test(x.id) && normT(x.l) === normT(title) && yearOk(x.y, year));
  return hit ? hit.i.imageUrl.replace(/\._V1_.*\.jpg$/, "._V1_SX400.jpg") : null;
}

async function fillMissingPosters(backlog) {
  let n = 0;
  for (const item of backlog.filter((x) => x._category === "movie" && badPoster(x.poster))) {
    try {
      const p = (await justWatchPoster(item.title, item.year, item.type === "seriál")) || (await imdbPoster(item.title, item.year));
      console.log(`  plakát ${item.title}: ${p ? "✓ " + p : "✗ nenalezen"}`);
      if (p) { item.poster = p; n++; }
      else if (item.poster && badPoster(item.poster)) { delete item.poster; n++; }   // logo ČSFD radši vůbec
    } catch (e) { console.warn(`  ! plakát ${item.title}: ${e.message}`); }
    await sleep(400);
  }
  return n;
}

async function scrapeCsfdDetail(page, url, fallbackTitle) {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(CSFD_WAIT);
  const detailHtml = await page.content();
  const $d = cheerio.load(detailHtml);

  const og = $d("meta[property='og:image']").attr("content") || null;
  const poster = badPoster(og) ? null : og;   // bez plakátu dává ČSFD logo webu – doplní fillMissingPosters
  const titleFromPage = $d("h1").first().text().trim() || fallbackTitle;
  const originText = $d(".origin").text().replace(/\s+/g, " ").trim();
  const country = (originText.split(/\d{4}/)[0] || "").replace(/[,·]/g, "").trim() || null;
  // Rok(y): "(2008–2013)" = seriál, jednoduchý rok "1994" = film
  const isSeries = /\(\d{4}\s*[–-]\s*\d{0,4}\)/.test(originText);
  const yearMatch = originText.match(/\b(19|20)\d{2}\b/);
  const ratingText = $d(".film-rating-average").first().text().trim();
  const ratingMatch = ratingText.match(/(\d{1,3})\s*%/);
  const genres = $d(".genres").text().split(/\s{2,}|,|\//).map((g) => g.replace(/\s+/g, " ").trim()).filter(Boolean);

  return {
    title: titleFromPage,
    url,
    poster,
    country,
    year: yearMatch ? yearMatch[0] : null,
    rating: ratingMatch ? parseInt(ratingMatch[1], 10) : null,
    genres,
    type: isSeries ? "seriál" : "film",
  };
}

async function enrichMovieFromCSFD(page, title) {
  const searchUrl = `https://www.csfd.cz/hledat/?q=${encodeURIComponent(title)}`;
  await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(CSFD_WAIT);
  const searchHtml = await page.content();
  const $s = cheerio.load(searchHtml);
  const items = [];
  $s("article.article-poster-50").each((_, el) => {
    const a = $s(el).find("a.film-title-name");
    const href = a.attr("href") || "";
    const t = a.text().trim();
    if (t && href) items.push({ title: t, href });
  });
  const match = bestCsfdMatch(items, title);
  if (!match) return null;
  return scrapeCsfdDetail(page, "https://www.csfd.cz" + match.href, match.title);
}

// Titul přidaný přímo přes odkaz na ČSFD (viz "+ Přidat podle odkazu" v appce) - obchází
// hledání+matching úplně, jde se rovnou na detail stránky, spolehlivější než odhad podle názvu.
async function enrichMovieFromCSFDUrl(page, url, fallbackTitle) {
  return scrapeCsfdDetail(page, url, fallbackTitle);
}

// Počet stran z Google Books (pro widget "Právě dělám" - přednastavený cíl progresu u knih)
async function fetchGoogleBooksPages(title, author) {
  try {
    const params = new URLSearchParams({ q: `intitle:${title}${author ? ` inauthor:${author}` : ""}`, maxResults: "3", langRestrict: "cs" });
    if (process.env.GOOGLE_BOOKS_API_KEY) params.set("key", process.env.GOOGLE_BOOKS_API_KEY);
    const res = await fetch(`https://www.googleapis.com/books/v1/volumes?${params.toString()}`);
    if (!res.ok) return null;
    const j = await res.json();
    const hit = (j.items || []).find((it) => it.volumeInfo && it.volumeInfo.pageCount);
    return hit ? hit.volumeInfo.pageCount : null;
  } catch (e) { return null; }
}

// appid z Steam URL (backlog položky z Očekávaných/starších verzí appky appid pole nemají)
function appidFromUrl(url) {
  const m = (url || "").match(/store\.steampowered\.com\/app\/(\d+)/);
  return m ? m[1] : null;
}

async function fetchDemoAppid(appid) {
  try {
    const text = await getHtml(`https://store.steampowered.com/api/appdetails?appids=${appid}&filters=demos&l=czech&cc=cz`);
    const j = JSON.parse(text);
    const node = j && j[appid];
    if (!node || !node.success || !node.data) return null;
    return (node.data.demos && node.data.demos[0] && node.data.demos[0].appid) || null;
  } catch (e) { return null; }
}

// Souhrn recenzí ze Steamu. Steam sám skóre ukazuje až od 10 recenzí, pod tím nic nevracíme
// (nevydaná hra má 0 → zůstane bez hodnocení a zkusí se znovu při dalším běhu).
async function fetchSteamReviews(appid) {
  try {
    const j = JSON.parse(await getHtml(`https://store.steampowered.com/appreviews/${appid}?json=1&language=all&purchase_type=all&num_per_page=0&filter=summary`));
    const q = j && j.query_summary;
    if (!q || !q.total_reviews || q.total_reviews < 10) return null;
    return { rating: Math.round((q.total_positive / q.total_reviews) * 100), reviews: q.total_reviews, scoreDesc: q.review_score_desc || null };
  } catch (e) { return null; }
}

// Aktuální cena/sleva v CZ obchodě. Bez price_overview (nevydaná nebo free hra) necháme cenu beze změny.
async function fetchSteamPrice(appid) {
  try {
    const j = JSON.parse(await getHtml(`https://store.steampowered.com/api/appdetails?appids=${appid}&filters=price_overview&cc=cz&l=czech`));
    const p = j && j[appid] && j[appid].success && j[appid].data && j[appid].data.price_overview;
    if (!p) return null;
    const discount = p.discount_percent || 0;
    return { price: p.final_formatted, priceOriginal: discount ? p.initial_formatted : null, discount: discount || null };
  } catch (e) { return null; }
}

// Počet stran přímo z databazeknih.cz - je to na stránce, ale dotahuje se JS teprve po
// rozkliknutí odkazu "Více info" (v prostém fetch/cheerio HTML vůbec není), proto Playwright.
async function fetchPagesFromDatabazeknih(page, link, expectedTitle) {
  try {
    // networkidle je na této stránce nespolehlivé (reklamy pořád něco pollují a nikdy
    // "neztichnou") - domcontentloaded + pevné čekání, stejně jako u ostatních scraperů zde.
    await page.goto(link, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(2500);
    try { await page.getByText("Souhlasím", { exact: true }).click({ timeout: 3000 }); await page.waitForTimeout(600); } catch (e) { /* cookie lišta nemusí být */ }
    await page.getByText("Více info", { exact: false }).first().click({ timeout: 5000 });
    await page.waitForTimeout(800);
    const html = await page.content();
    const $ = cheerio.load(html);
    // Pojistka proti stavu, kdy klik/čtení proběhne dřív, než stránka doopravdy dokončí
    // přechod - bez tohoto ověření hrozí, že se tiše převezme číslo z PŘEDCHOZÍ knihy ve frontě.
    const h1 = $("h1").first().text().trim();
    if (expectedTitle) {
      const wanted = normalizeTitle(expectedTitle).split(" ").filter((w) => w.length > 2);
      const got = normalizeTitle(h1);
      const matches = wanted.filter((w) => got.includes(w)).length;
      if (!wanted.length || matches / wanted.length < 0.6) {
        console.warn(`    ! nesedí název stránky ("${h1}" vs "${expectedTitle}") - přeskočeno`);
        return null;
      }
    }
    const pages = parseInt($('[itemprop="numberOfPages"]').first().text().trim(), 10);
    return Number.isFinite(pages) ? pages : null;
  } catch (e) { return null; }
}

// Dostupnost e-knihy k půjčení přes Palmknihy v katalogu Městské knihovny Rokycany
// (katalog.rokyknih.cz - VuFind, chráněný Anubis JS výzvou jako ČSFD, proto Playwright).
const { fetchPalmknihyMatch, needsPalmknihyCheck, setPalmknihy } = require("./lib-palmknihy");

async function main() {
  console.log("[enrich] start", new Date().toISOString());
  const backlog = loadBacklog();
  if (!backlog.length) { console.log("[enrich] prázdný backlog, končím"); return; }

  // Find books needing enrichment: from databazeknih.cz without rating or price
  const toEnrich = backlog.filter((item) =>
    (item._category === "book" || item._category === "comic" || !item._category) &&
    (item.cat || []).includes("databazeknih.cz") &&
    (item.rating == null || !item.prices?.length)
  );

  let changed = 0;

  // Game Pass flag pro hry v backlogu (přepočítá se vždy, katalog se mění denně)
  const gamePassSet = loadGamePassSet(__dirname);
  backlog.forEach((item) => {
    if (item._category !== "game") return;
    const flag = isInGamePass(item.title, gamePassSet);
    if (item.gamePass !== flag) { item.gamePass = flag; changed++; }
  });

  // Demo dostupnost pro hry v backlogu, které ji ještě nemají dotaženou (appid dřív chybělo
  // v položce, nebo přišly z Očekávaných, kde build-coming.js demo data vůbec nefetchuje)
  const toEnrichDemo = backlog.filter((item) => item._category === "game" && item.demoAppid === undefined && appidFromUrl(item.url));
  if (toEnrichDemo.length) {
    console.log(`[enrich] ${toEnrichDemo.length} her k obohacení o demo dostupnost`);
    for (const item of toEnrichDemo) {
      const appid = appidFromUrl(item.url);
      const demoAppid = await fetchDemoAppid(appid);
      item.demoAppid = demoAppid;
      changed++;
      if (demoAppid) console.log(`    ${item.title}: demo appid ${demoAppid}`);
      await sleep(DELAY);
    }
  }

  // Hodnocení + cena her ze Steamu – u všech her při každém běhu: hry přidané před vydáním
  // hodnocení nemají vůbec, u vydaných se mění hodnocení i slevy
  const toSyncSteam = backlog.filter((item) => item._category === "game" && (item.appid || appidFromUrl(item.url)));
  if (toSyncSteam.length) {
    console.log(`[enrich] ${toSyncSteam.length} her k synchronizaci hodnocení a ceny ze Steamu`);
    for (const item of toSyncSteam) {
      const appid = item.appid || appidFromUrl(item.url);
      const before = JSON.stringify([item.rating, item.reviews, item.scoreDesc, item.price, item.priceOriginal, item.discount]);
      const reviews = await fetchSteamReviews(appid);
      if (reviews) Object.assign(item, reviews);
      await sleep(DELAY);
      const price = await fetchSteamPrice(appid);
      if (price) Object.assign(item, price);
      await sleep(DELAY);
      if (JSON.stringify([item.rating, item.reviews, item.scoreDesc, item.price, item.priceOriginal, item.discount]) !== before) {
        changed++;
        console.log(`    ${item.title}: ${item.rating != null ? item.rating + " %" : "bez hodnocení"}, ${item.price || "bez ceny"}${item.discount ? ` (-${item.discount} %)` : ""}`);
      }
    }
  }

  // Počet stran u knih bez tohoto údaje - přednastaví cíl v widgetu "Aktivní questy".
  // Primárně z databazeknih.cz (Playwright, viz níže), Google Books jen jako záložní zdroj
  // pro tituly, co na databazeknih stránky neuvádí.
  const toEnrichPages = backlog.filter((item) => (item._category === "book" || !item._category) && (!item.pages || item.pagesSource !== "databazeknih.cz"));

  const toEnrichMovies = backlog.filter((item) => item._category === "movie" && item.rating == null);
  const toEnrichPalmknihy = backlog.filter((item) => (item._category === "book" || !item._category) && needsPalmknihyCheck(item));

  const needPoster = backlog.some((x) => x._category === "movie" && badPoster(x.poster));
  if (!toEnrich.length && !toEnrichMovies.length && !toEnrichPalmknihy.length && !toEnrichPages.length && !changed && !needPoster) { console.log("[enrich] vše obohaceno, nic k dělání"); return; }
  if (toEnrich.length) console.log(`[enrich] ${toEnrich.length} knih k obohacení`);
  for (const item of toEnrich) {
    console.log(`  → ${item.title}`);

    // Rating from databazeknih
    if (item.rating == null && item.link && item.link.includes("databazeknih")) {
      const { rating, cover } = await enrichFromDatabazeknih(item.link);
      if (rating != null) { item.rating = rating; item.ratingSource = "databazeknih.cz"; changed++; console.log(`    rating: ${rating}%`); }
      if (cover && !item.cover) item.cover = cover;
      await sleep(DELAY);
    }

    // Price from Kosmas
    if (!item.prices?.length) {
      const kosmas = await fetchKosmasPrice(item.title);
      if (kosmas) {
        item.prices = [kosmas];
        changed++;
        console.log(`    cena: ${kosmas.price} Kč (${kosmas.shop})`);
      }
      await sleep(DELAY);
      // Also try Dobrovský
      const dobr = await fetchDobrovskýPrice(item.title);
      if (dobr) {
        item.prices = [...(item.prices || []), dobr];
        changed++;
        console.log(`    cena: ${dobr.price} Kč (${dobr.shop})`);
      }
      await sleep(DELAY);
    }
  }

  // Filmy/seriály přidané "naslepo" z Backlog vyhledávání (bez rating = ještě neobohaceno) +
  // dostupnost e-knih přes Palmknihy + počet stran u knih - všechno potřebuje Playwright
  // (Anubis JS výzva u ČSFD/katalogu, JS donačítání u databazeknih), sdílí browser
  if (toEnrichMovies.length || toEnrichPalmknihy.length || toEnrichPages.length) {
    const { chromium } = require("playwright");
    const browser = await chromium.launch();
    const page = await browser.newPage({ userAgent: UA });

    if (toEnrichMovies.length) {
      console.log(`[enrich] ${toEnrichMovies.length} filmů/seriálů k obohacení z ČSFD`);
      for (const item of toEnrichMovies) {
        console.log(`  → ${item.title}`);
        try {
          // Přidané přes "+ Přidat podle odkazu" mají už rovnou skutečnou /film/ stránku -
          // jde se přímo na ni, žádné hledání+matching podle názvu (spolehlivější).
          const isDirectUrl = item.url && /\/film\/[^/]+\/(?!hledat)/.test(item.url) && !item.url.includes("/hledat/");
          const info = isDirectUrl
            ? await enrichMovieFromCSFDUrl(page, item.url, item.title)
            : await enrichMovieFromCSFD(page, item.title);
          if (info) {
            if (info.title) item.title = info.title;
            if (info.poster) item.poster = info.poster;
            if (info.rating != null) item.rating = info.rating;
            if (info.year) item.year = info.year;
            if (info.country) item.country = info.country;
            if (info.genres?.length) item.genres = info.genres;
            if (info.type) item.type = info.type;
            if (info.url) item.url = info.url;
            changed++;
            console.log(`    ✓ ${info.title}, ${info.type}, ${info.rating}%, ${info.year}`);
          } else {
            console.log("    ✗ na ČSFD nenalezeno");
          }
        } catch (e) {
          console.warn("    ! chyba:", e.message);
        }
      }
    }

    if (toEnrichPalmknihy.length) {
      console.log(`[enrich] ${toEnrichPalmknihy.length} knih k ověření dostupnosti v knihovně (Palmknihy)`);
      for (const item of toEnrichPalmknihy) {
        try {
          const match = await fetchPalmknihyMatch(page, item.title, item.author);
          setPalmknihy(item, match);
          changed++;
          console.log(`  → ${item.title}: ${match ? "✓ k dispozici" : "✗ nenalezeno"}`);
        } catch (e) {
          console.warn(`  → ${item.title}: chyba - ${e.message}`);
        }
      }
    }

    if (toEnrichPages.length) {
      console.log(`[enrich] ${toEnrichPages.length} knih k obohacení o počet stran`);
      for (const item of toEnrichPages) {
        let pages = item.link && item.link.includes("databazeknih") ? await fetchPagesFromDatabazeknih(page, item.link, item.title) : null;
        let source = "databazeknih.cz";
        if (!pages) { pages = await fetchGoogleBooksPages(item.title, item.author); source = "Google Books"; }
        if (pages) { item.pages = pages; item.pagesSource = source; changed++; console.log(`  → ${item.title}: ${pages} str. (${source})`); }
        else console.log(`  → ${item.title}: ✗ nenalezeno`);
        await sleep(DELAY);
      }
    }

    await browser.close();
  }

  if (needPoster || toEnrichMovies.length) changed += await fillMissingPosters(backlog);

  if (changed > 0) {
    fs.writeFileSync(BACKLOG_FILE, JSON.stringify(backlog, null, 2));
    console.log(`[enrich] hotovo: ${changed} změn uloženo → backlog.json`);
  } else {
    console.log("[enrich] žádné nové informace nenalezeny");
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
