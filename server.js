// Letterboxd watchlist -> Stremio catalog add-on.
// Install URL per user:  https://<your-host>/<letterboxd-username>/manifest.json
const http = require('http');
const cheerio = require('cheerio');

const PORT = process.env.PORT || 7000;
const MAX_PAGES = Number(process.env.MAX_PAGES || 15); // 28 films per page
const CACHE_MS = Number(process.env.CACHE_SECONDS || 10) * 1000; // watchlist: refetched on (almost) every open
const CINEMETA = 'https://v3-cinemeta.strem.io';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const cache = new Map();
async function cached(key, ms, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < ms) return hit.v;
  const v = await fn();
  cache.set(key, { t: Date.now(), v });
  return v;
}

// ---- Letterboxd parsing -------------------------------------------------
// Letterboxd changes its markup now and then, so this tries several attributes.
function parseWatchlist(html) {
  const $ = cheerio.load(html);
  const films = [];
  const seen = new Set();
  $('[data-film-slug], [data-item-slug], [data-target-link*="/film/"]').each((_, el) => {
    const a = el.attribs || {};
    const slug =
      a['data-film-slug'] ||
      a['data-item-slug'] ||
      (a['data-target-link'] || '').replace(/^\/film\/|\/$/g, '');
    if (!slug || seen.has(slug)) return;
    let name = a['data-film-name'] || '';
    let year = a['data-film-release-year'] || '';
    const item = a['data-item-name'] || a['data-item-full-display-name'] || '';
    if (item) {
      const m = item.match(/^(.*?)\s*\((\d{4})\)\s*$/);
      if (m) {
        name = name || m[1];
        year = year || m[2];
      } else {
        name = name || item;
      }
    }
    if (!name) name = $(el).find('img').attr('alt') || '';
    name = name.replace(/^Poster for /i, '').trim();
    if (!name) return;
    seen.add(slug);
    films.push({ slug, name, year: String(year || '') });
  });
  return films;
}

async function fetchText(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en' } });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.text();
}

function lastPageNumber(html) {
  const $ = cheerio.load(html);
  let max = 1;
  $('.paginate-pages a, .paginate-page a, .pagination a').each((_, el) => {
    const n = parseInt($(el).text().trim(), 10);
    if (n > max) max = n;
  });
  return max;
}

async function getWatchlist(user) {
  return cached('wl:' + user, CACHE_MS, async () => {
    const url = (page) => `https://letterboxd.com/${user}/watchlist/${page > 1 ? `page/${page}/` : ''}`;
    const first = await fetchText(url(1));
    const all = parseWatchlist(first);
    const add = (films) => {
      for (const f of films) if (!all.some((x) => x.slug === f.slug)) all.push(f);
    };
    const last = Math.min(lastPageNumber(first), MAX_PAGES);
    if (last > 1) {
      // Page count known: fetch the rest in parallel, keep the order.
      const pages = await mapLimit(
        Array.from({ length: last - 1 }, (_, i) => i + 2),
        4,
        (n) => fetchText(url(n)).then(parseWatchlist).catch(() => [])
      );
      pages.forEach(add);
    } else if (all.length >= 20) {
      // No pagination found but the page looks full: walk the pages one by one.
      for (let page = 2; page <= MAX_PAGES; page++) {
        let films;
        try {
          films = parseWatchlist(await fetchText(url(page)));
        } catch {
          break;
        }
        const before = all.length;
        add(films);
        if (all.length === before) break;
      }
    }
    return all;
  });
}

// ---- Match to IMDb ids through Cinemeta (Stremio's own catalog) ----------
const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
async function resolve(film) {
  return cached('film:' + film.slug, 24 * 60 * 60 * 1000, async () => {
    try {
      const url = `${CINEMETA}/catalog/movie/top/search=${encodeURIComponent(film.name)}.json`;
      const j = JSON.parse(await fetchText(url));
      const metas = j.metas || [];
      const y = Number(film.year);
      const yearOk = (m) => !y || Math.abs(parseInt(m.releaseInfo || m.year, 10) - y) <= 1;
      const best =
        metas.find((m) => norm(m.name) === norm(film.name) && yearOk(m)) ||
        metas.find(yearOk) ||
        metas[0];
      if (!best) return null;
      return { id: best.id, type: 'movie', name: best.name, poster: best.poster, releaseInfo: best.releaseInfo };
    } catch {
      return null;
    }
  });
}

async function mapLimit(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k]);
      }
    })
  );
  return out;
}

async function getCatalog(user) {
  const films = await getWatchlist(user);
  const metas = (await mapLimit(films, 6, resolve)).filter(Boolean);
  const seen = new Set();
  return metas.filter((m) => (seen.has(m.id) ? false : seen.add(m.id)));
}

// ---- HTTP ---------------------------------------------------------------
const manifest = (user) => ({
  id: 'community.letterboxd.watchlist.' + user.toLowerCase(),
  version: '1.0.0',
  name: `Letterboxd watchlist (${user})`,
  description: `The public Letterboxd watchlist of ${user} as a Stremio catalog.`,
  resources: ['catalog'],
  types: ['movie'],
  idPrefixes: ['tt'],
  catalogs: [{ type: 'movie', id: 'letterboxd-watchlist', name: 'Letterboxd Watchlist' }],
});

const home = (host) => `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width">
<title>Letterboxd watchlist for Stremio</title>
<body style="font:16px system-ui;max-width:34rem;margin:3rem auto;padding:0 1rem">
<h1>Letterboxd watchlist for Stremio</h1>
<p>Enter a Letterboxd username (the watchlist must be public).</p>
<form onsubmit="go(event)"><input id=u placeholder=username style="font:inherit;padding:.4rem">
<button style="font:inherit;padding:.4rem .8rem">Show install link</button></form>
<p id=out></p>
<script>function go(e){e.preventDefault();var u=document.getElementById('u').value.trim();
if(!/^[A-Za-z0-9_-]{1,40}$/.test(u))return;var h=location.host;
var web=location.origin+'/'+u+'/manifest.json';
document.getElementById('out').innerHTML='Paste this in Stremio &gt; Add-ons &gt; Install from URL:<br><code>'+web+'</code><br><br><a href="stremio://'+h+'/'+u+'/manifest.json">Open in Stremio</a>';}</script>`;

function send(res, code, body, type = 'application/json', cc = 'max-age=300') {
  res.writeHead(code, {
    'Content-Type': type + '; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Cache-Control': cc,
  });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  try {
    const path = decodeURIComponent(req.url.split('?')[0]);
    if (req.method === 'OPTIONS') return send(res, 204, '');
    if (path === '/') return send(res, 200, home(req.headers.host), 'text/html');
    let m = path.match(/^\/([A-Za-z0-9_-]{1,40})\/manifest\.json$/);
    if (m) return send(res, 200, manifest(m[1]));
    m = path.match(/^\/([A-Za-z0-9_-]{1,40})\/catalog\/movie\/letterboxd-watchlist(?:\/[^/]*)?\.json$/);
    if (m) {
      try {
        return send(res, 200, { metas: await getCatalog(m[1]) }, 'application/json', 'no-cache');
      } catch (e) {
        console.error('catalog error:', e.message);
        return send(res, 200, { metas: [] }, 'application/json', 'no-cache');
      }
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, 500, { error: String(e.message || e) });
  }
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`Add-on on http://localhost:${PORT}  (try /<username>/manifest.json)`));
}
module.exports = { parseWatchlist, getCatalog, server };
