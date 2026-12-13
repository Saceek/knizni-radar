/**
 * Sdílená logika pro ověření dostupnosti e-knihy přes Palmknihy v katalogu
 * Městské knihovny Rokycany (katalog.rokyknih.cz - VuFind, chráněný Anubis
 * JS výzvou jako ČSFD, proto Playwright). Používá build-enrich-backlog.js
 * (knihy v backlogu) i build-library.js (knihy v hlavním žebříčku/Novinkách).
 */

const cheerio = require("cheerio");
const { normalizeGameTitle: normalizeTitle } = require("./gamepass-match");

const PALMKNIHY_WAIT = 6000;

async function fetchPalmknihyMatch(page, title, author) {
  const url = `https://katalog.rokyknih.cz/Search/Results?lookfor=${encodeURIComponent(title)}&type=Title&filter%5B%5D=format%3A%22eBook%22&filter%5B%5D=building%3A%22palmknihy%22`;
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(PALMKNIHY_WAIT);
  const html = await page.content();
  const $ = cheerio.load(html);
  // Když stránku zablokuje Anubis (nebo se nenačte), nesmí to vypadat jako „nenalezeno“ -
  // to by se uložilo natrvalo. Chyba = příští běh to zkusí znovu.
  if (!/Výsledky vyhledávání/i.test($("title").text())) throw new Error(`katalog se nenačetl (${$("title").text().trim() || "bez titulku"})`);
  // Titul a autora se musí ověřovat zvlášť, ne jako jeden pytel slov - dvě různé knihy s
  // podobným názvem (např. "Tohle nikdo nečekal" vs. "Tak tohle nikdo nečekal") jinak snadno
  // překročí práh shody i s úplně jiným autorem, protože název sám dodá většinu slov.
  const titleWords = normalizeTitle(title).split(" ").filter((w) => w.length > 2);
  const authorWords = author ? normalizeTitle(author).split(" ").filter((w) => w.length > 2) : [];
  if (!titleWords.length) return null;
  let best = null, bestScore = 0;
  $(".result").each((_, el) => {
    const id = $(el).find(".hiddenId").first().attr("value");
    if (!id || !id.startsWith("PALMKNIHY.")) return;
    const linkText = $(el).find(`a[href="/Record/${id}"]`).first().text().trim();
    if (!linkText) return;
    const norm = normalizeTitle(linkText);
    const titleMatches = titleWords.filter((w) => norm.includes(w)).length;
    const titleScore = titleMatches / titleWords.length;
    const authorMatches = authorWords.length ? authorWords.filter((w) => norm.includes(w)).length : 0;
    const authorOk = !authorWords.length || authorMatches > 0; // známe-li autora, aspoň jedno slovo se musí trefit
    if (titleScore < 0.7 || !authorOk) return;
    const score = titleScore + (authorMatches > 0 ? 0.5 : 0);
    if (score > bestScore) { bestScore = score; best = id; }
  });
  if (!best) return null;
  return { url: `https://katalog.rokyknih.cz/Record/${best}` };
}

// Kdy (znovu) ověřit dostupnost: nikdy neověřené hned, „nenalezeno“ znovu po RECHECK_DAYS dnech
// (knihovna e-knihy průběžně přidává - např. Živé terče přibyly až po prvním ověření).
const RECHECK_DAYS = 7;
const todayStr = () => new Date().toISOString().slice(0, 10);
function needsPalmknihyCheck(item) {
  if (item.palmknihy === undefined) return true;
  if (item.palmknihy !== null) return false;
  if (!item.palmknihyAt) return true;
  return (Date.parse(todayStr()) - Date.parse(item.palmknihyAt)) / 864e5 >= RECHECK_DAYS;
}
// Zapíše výsledek ověření; u „nenalezeno“ si pamatuje datum kvůli pozdějšímu přeověření
function setPalmknihy(item, match) {
  item.palmknihy = match;
  if (match) delete item.palmknihyAt; else item.palmknihyAt = todayStr();
}

module.exports = { fetchPalmknihyMatch, needsPalmknihyCheck, setPalmknihy };
