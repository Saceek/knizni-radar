/**
 * Sáčkův radar – podcasty (nové díly, žebříčky CZ, Spotify Wrapped, ČeskéPodcasty)
 * --------------------------------------------------------------------------------
 * Node 18+ (globální fetch), bez závislostí.   node build-podcasts.js
 *
 *  - Odebírané podcasty: podcast-subs.json (spravuje se z webu, sync přes /api/sync)
 *  - Nové díly: iTunes lookup ?entity=podcastEpisode (odkaz rovnou na díl v Apple Podcasts)
 *  - Žebříčky: Apple Podcasts CZ – celkový + žánrové pro žánry, které poslouchám.
 *    Pohyb (▲▼) proti snímku z předchozího dne.
 *  - Spotify Wrapped CZ (roční, ručně udržovaný seznam) – obálky z iTunes
 *  - ČeskéPodcasty.cz „Objevuj“ – právě vydané díly (data z __NEXT_DATA__ stránky)
 *
 * Výstup: podcasts.json
 */

const fs = require("fs");
const path = require("path");

const DIR = __dirname;
const OUT = path.join(DIR, "podcasts.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const loadJson = (f) => { try { return JSON.parse(fs.readFileSync(path.join(DIR, f), "utf-8")); } catch { return null; } };
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const img600 = (u) => (u || "").replace(/\/\d+x\d+bb\.(jpg|png)$/, "/600x600bb.$1");
const norm = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]/g, "");
const today = new Date().toISOString().slice(0, 10);

// Spotify Wrapped – nejposlouchanější podcasty v Česku (zdroj: ceskepodcasty.cz/blog, 2. 12. 2026)
const WRAPPED = { year: 2026, titles: ["Opravdové zločiny", "Čestmír Strakatý", "Kriminálka", "Hype-Cast Podcast", "Kecy a politika",
  "Vinohradská 12", "Hlasy zločinu", "Zpusy Club", "Studio N", "Neurazitelný podcast Jardy Jiráka"] };

const GENRE_CZ = { "True Crime": "True crime", History: "Historie", "Video Games": "Hry", Books: "Knihy", Technology: "Technologie",
  Comedy: "Komedie", "Society & Culture": "Společnost", Politics: "Politika", News: "Zprávy", "Daily News": "Zprávy", "News Commentary": "Komentáře",
  Documentary: "Dokumenty", Management: "Byznys", Entrepreneurship: "Byznys", Business: "Byznys", "Music History": "Hudba", Music: "Hudba",
  Relationships: "Vztahy", Sports: "Sport", Science: "Věda", Education: "Vzdělávání", "Health & Fitness": "Zdraví", Fiction: "Fikce",
  "Arts": "Umění", "Leisure": "Volný čas", "Kids & Family": "Děti", "Religion & Spirituality": "Víra", "Personal Journals": "Deníky", Film: "Film", "TV & Film": "Film a TV" };
const genreCz = (g) => GENRE_CZ[g] || g || "";
// Apple ID žánrů: Byznys 1321 a jeho podžánry (Kariéra, Investice, Management, Marketing, Podnikání, Neziskovky)
const ALWAYS_GENRES = ["1321"];
const GENRE_LABEL = { "1321": "Byznys" };
const PARENT_GENRE = { "1410": "1321", "1412": "1321", "1491": "1321", "1492": "1321", "1493": "1321", "1494": "1321" };

async function getJson(url) {
  const r = await fetch(url, { headers: { "User-Agent": UA } });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  return r.json();
}

// Apple Podcasts CZ žebříček (starý iTunes RSS – nový marketingtools pro CZ nefunguje)
async function appleChart(genreId, limit) {
  const j = await getJson(`https://itunes.apple.com/cz/rss/toppodcasts/limit=${limit}${genreId ? "/genre=" + genreId : ""}/json`);
  return (j.feed?.entry || []).map((e, i) => ({
    rank: i + 1, id: e.id?.attributes?.["im:id"] || null, title: e["im:name"]?.label, author: e["im:artist"]?.label || "",
    img: img600(e["im:image"]?.at(-1)?.label), genre: genreCz(e.category?.attributes?.label), url: e.link?.attributes?.href || e.id?.label || null,
  }));
}

// pohyb v žebříčku proti snímku z minulého dne
function withMoves(key, items, prev) {
  const hist = prev.rankHist?.[key] || {};
  // když se den změnil, dnešní snímek se stává „předchozím“
  const base = hist.date === today ? hist.prev || {} : hist.ranks || {};
  const hasBase = Object.keys(base).length > 0;
  items.forEach((x) => { const k = x.id || norm(x.title); const b = base[k]; x.move = !hasBase ? 0 : b == null ? "new" : b - x.rank; });
  const ranks = Object.fromEntries(items.map((x) => [x.id || norm(x.title), x.rank]));
  return { date: today, ranks, prev: base };
}

async function episodes(subs) {
  const out = [];
  for (const s of subs) {
    if (!s.id) continue;
    try {
      const j = await getJson(`https://itunes.apple.com/lookup?id=${s.id}&entity=podcastEpisode&limit=6&country=cz`);
      (j.results || []).filter((x) => x.wrapperType === "podcastEpisode").forEach((x) => out.push({
        pid: String(s.id), show: s.title, img: img600(s.img), title: x.trackName, date: x.releaseDate,
        dur: x.trackTimeMillis ? Math.round(x.trackTimeMillis / 1000) : null, url: x.trackViewUrl || s.url,
      }));
    } catch (e) { console.warn("  ! díly", s.title, e.message); }
    await sleep(250);
  }
  const cut = Date.now() - 45 * 864e5;
  return out.filter((e) => e.date && Date.parse(e.date) >= cut).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 80);
}

async function searchOne(title) {
  const j = await getJson(`https://itunes.apple.com/search?term=${encodeURIComponent(title)}&media=podcast&country=cz&limit=5`);
  const r = j.results || [];
  return r.find((x) => norm(x.collectionName) === norm(title)) || r.find((x) => norm(x.collectionName).startsWith(norm(title).slice(0, 10))) || r[0] || null;
}

async function wrapped(prev) {
  const old = prev.wrapped?.year === WRAPPED.year ? new Map((prev.wrapped.items || []).map((x) => [x.title, x])) : new Map();
  const items = [];
  for (const [i, t] of WRAPPED.titles.entries()) {
    let x = old.get(t);
    if (!x || !x.img) {
      try { const r = await searchOne(t); x = r ? { title: t, id: String(r.collectionId), author: r.artistName, img: img600(r.artworkUrl600), genre: genreCz(r.primaryGenreName), url: r.collectionViewUrl } : { title: t }; }
      catch (e) { x = { title: t }; }
      await sleep(250);
    }
    items.push({ ...x, rank: i + 1, move: 0 });
  }
  return { year: WRAPPED.year, label: `Spotify Wrapped ${WRAPPED.year}`, items };
}

async function ceskePodcasty() {
  const r = await fetch("https://www.ceskepodcasty.cz/objevuj/podcast-chart", { headers: { "User-Agent": UA } });
  const html = await r.text();
  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw new Error("chybí __NEXT_DATA__");
  const j = JSON.parse(m[1]);
  const blocks = j.props?.pageProps?.blocksPropsMap || {};
  const b = Object.values(blocks).find((x) => x?.data?.results);
  return (b?.data?.results || []).map((x, i) => {
    const a = x.attributes || {};
    return { rank: i + 1, title: a.title, author: a.author || "", img: a.image?.data?.[0]?.attributes?.url || null,
      genre: a.primary_category?.data?.attributes?.name || "", url: a.slug ? `https://ceskepodcasty.cz/podcast/${a.slug}` : null, move: 0 };
  });
}

async function main() {
  console.log("[podcasty] start", new Date().toISOString());
  const prev = loadJson("podcasts.json") || {};
  const subs = loadJson("podcast-subs.json") || [];
  const out = { updatedAt: new Date().toISOString(), episodes: prev.episodes || [], charts: prev.charts || {}, wrapped: prev.wrapped || null, cp: prev.cp || [], rankHist: prev.rankHist || {} };

  try { out.episodes = await episodes(subs); console.log(`[podcasty] díly: ${out.episodes.length} z ${subs.length} podcastů`); }
  catch (e) { console.warn("[podcasty] díly selhaly:", e.message); }

  // žebříčky: celkový + Byznys (vždy) + žánry odebíraných podcastů (podle počtu, max 6).
  // Podžánry (Management, Podnikání…) mají v CZ hlavně zahraniční pořady → počítají se pod nadžánr.
  const gcount = {};
  subs.forEach((s) => { const g = PARENT_GENRE[s.genreId] || s.genreId; if (g) gcount[g] = (gcount[g] || 0) + 1; });
  const genres = [...new Set([...ALWAYS_GENRES, ...Object.entries(gcount).filter(([g]) => !ALWAYS_GENRES.includes(g)).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([g]) => g)])];
  const charts = {};
  for (const g of [null, ...genres]) {
    const key = g ? "g" + g : "top";
    try {
      const items = await appleChart(g, g ? 25 : 50);
      if (items.length < 5) continue;
      out.rankHist[key] = withMoves(key, items, out);
      const label = !g ? "Apple Podcasts" : GENRE_LABEL[g] || genreCz(subs.find((s) => String(s.genreId) === g)?.genre) || items[0].genre;
      // genreIds = žánr + jeho podžánry (doporučení „protože posloucháš…“ v prohlížeči)
      charts[key] = { label, genreId: g, genreIds: g ? [g, ...Object.keys(PARENT_GENRE).filter((k) => PARENT_GENRE[k] === g)] : [], items };
    } catch (e) { console.warn("  ! žebříček", key, e.message); if (out.charts[key]) charts[key] = out.charts[key]; }
    await sleep(300);
  }
  if (Object.keys(charts).length) out.charts = charts;
  console.log("[podcasty] žebříčky:", Object.entries(out.charts).map(([k, c]) => `${c.label} (${c.items.length})`).join(", "));

  try { out.wrapped = await wrapped(prev); } catch (e) { console.warn("[podcasty] Wrapped selhal:", e.message); }
  try { const cp = await ceskePodcasty(); if (cp.length) out.cp = cp; console.log(`[podcasty] ČeskéPodcasty: ${cp.length}`); }
  catch (e) { console.warn("[podcasty] ČeskéPodcasty selhaly:", e.message); }

  fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
  console.log("[podcasty] hotovo → podcasts.json");
}

main().catch((e) => { console.error(e); process.exit(1); });
