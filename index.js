const express = require('express');
const { addonBuilder, getRouter } = require('stremio-addon-sdk');
// express kept for future routes; getRouter mounts the addon onto it

const KITSU_BASE = 'https://kitsu.io/api/edge';
const KITSU_HEADERS = { Accept: 'application/vnd.api+json' };

const CACHE_TTL_CATALOG  = 60 * 60 * 1000;   // 1 hour
const CACHE_TTL_EPISODES = 30 * 60 * 1000;   // 30 min
const PAGE_SIZE = 20;

// ── Cache ─────────────────────────────────────────────────────────────────────

const cache = new Map();

function getCached(key, ttl) {
  const e = cache.get(key);
  return e && Date.now() - e.ts < ttl ? e.data : null;
}

function setCached(key, data) {
  cache.set(key, { data, ts: Date.now() });
  return data;
}

// ── Kitsu fetch ───────────────────────────────────────────────────────────────

async function kitsuFetch(url, ttl = CACHE_TTL_EPISODES) {
  const cached = getCached(url, ttl);
  if (cached) return cached;
  const res = await fetch(url, { headers: KITSU_HEADERS });
  if (!res.ok) throw new Error(`Kitsu ${res.status}: ${url}`);
  const json = await res.json();
  return setCached(url, json);
}

// ── Season detection ──────────────────────────────────────────────────────────

function getCurrentSeason() {
  const month = new Date().getMonth() + 1; // 1-12
  const year  = new Date().getFullYear();
  const season = month <= 3 ? 'winter' : month <= 6 ? 'spring' : month <= 9 ? 'summer' : 'fall';
  return { season, year };
}

// ── Fetch all seasonal anime from Kitsu ───────────────────────────────────────

async function fetchSeasonalAnime() {
  const cacheKey = '__seasonal_kitsu';
  const cached = getCached(cacheKey, CACHE_TTL_CATALOG);
  if (cached) return cached;

  const { season, year } = getCurrentSeason();
  console.log(`Fetching ${season} ${year} anime from Kitsu...`);

  const fields = [
    'id', 'titles', 'canonicalTitle', 'posterImage', 'coverImage',
    'synopsis', 'averageRating', 'episodeCount', 'episodeLength',
    'nextRelease', 'startDate', 'subtype', 'youtubeVideoId',
  ].join(',');

  const all = [];
  let offset = 0;

  while (true) {
    const url =
      `${KITSU_BASE}/anime` +
      `?filter[seasonYear]=${year}` +
      `&filter[season]=${season}` +
      `&fields[anime]=${fields}` +
      `&page[limit]=20&page[offset]=${offset}`;

    const json = await kitsuFetch(url, CACHE_TTL_CATALOG);
    all.push(...json.data);

    const total = json.meta?.count || 0;
    if (!json.links?.next || all.length >= total) break;
    offset += 20;
    if (offset > 500) break; // safety cap
  }

  console.log(`Found ${all.length} anime for ${season} ${year}`);

  // Keep only TV and ONA (weekly series)
  const series = all.filter(a => ['TV', 'ONA'].includes(a.attributes?.subtype));

  // Sort: most recently aired first.
  // For weekly shows: larger nextRelease (furthest in future) means last ep aired more recently.
  // Null nextRelease (no upcoming ep / finished) goes to the end.
  series.sort((a, b) => {
    const ta = a.attributes?.nextRelease ? new Date(a.attributes.nextRelease).getTime() : 0;
    const tb = b.attributes?.nextRelease ? new Date(b.attributes.nextRelease).getTime() : 0;
    return tb - ta;
  });

  return setCached(cacheKey, series);
}

// ── Fetch episodes for an anime ───────────────────────────────────────────────

async function fetchEpisodes(kitsuId) {
  const cacheKey = `eps:${kitsuId}`;
  const cached = getCached(cacheKey, CACHE_TTL_EPISODES);
  if (cached) return cached;

  const all = [];
  let offset = 0;

  while (true) {
    const url =
      `${KITSU_BASE}/anime/${kitsuId}/episodes` +
      `?sort=number` +
      `&fields[episodes]=id,titles,number,airdate,synopsis,thumbnail` +
      `&page[limit]=20&page[offset]=${offset}`;

    const json = await kitsuFetch(url);
    all.push(...json.data);

    const total = json.meta?.count || 0;
    if (!json.links?.next || all.length >= total) break;
    offset += 20;
    if (offset > 1000) break;
  }

  return setCached(cacheKey, all);
}

// ── Convert Kitsu item → Stremio meta ─────────────────────────────────────────

function kitsuToMeta(item, videos) {
  const a = item.attributes;
  const id    = `kitsu:${item.id}`;
  const title = a.titles?.en || a.canonicalTitle || a.titles?.en_jp || a.titles?.ja_jp || 'Unknown';
  const poster = a.posterImage?.large || a.posterImage?.medium;
  const cover  = a.coverImage?.large  || a.coverImage?.medium;

  // Prefer YouTube trailer thumbnail (wide 16:9) as background; fall back to cover art
  const background = a.youtubeVideoId
    ? `https://img.youtube.com/vi/${a.youtubeVideoId}/maxresdefault.jpg`
    : (cover || poster);

  // Build description
  const lines = [];
  if (a.nextRelease) {
    const d = new Date(a.nextRelease);
    lines.push(`Next ep: ${d.toUTCString().replace(' GMT', ' UTC')}`);
  }
  const stats = [];
  if (a.averageRating) stats.push(`⭐ ${(parseFloat(a.averageRating) / 10).toFixed(1)}/10`);
  if (a.episodeCount)  stats.push(`${a.episodeCount} episodes`);
  if (a.episodeLength) stats.push(`${a.episodeLength} min`);
  if (stats.length) lines.push(stats.join('  ·  '));
  if (lines.length) lines.push('');
  if (a.synopsis) lines.push(a.synopsis);

  const meta = {
    id,
    type: 'anime',
    name: title,
    poster,
    background,
    description: lines.join('\n'),
    genres: item._genres || [],
    releaseInfo: a.startDate ? String(new Date(a.startDate).getFullYear()) : undefined,
    runtime: a.episodeLength ? `${a.episodeLength} min` : undefined,
  };

  if (a.youtubeVideoId) {
    meta.trailers = [{ source: a.youtubeVideoId, type: 'Trailer' }];
  }

  if (videos?.length) meta.videos = videos;
  return meta;
}

// ── Manifest ──────────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 7000;
const PUBLIC_URL = process.env.PUBLIC_URL || `http://127.0.0.1:${PORT}`;

// Logo served via express at /logo.svg — Stremio requires a real HTTP URL, not a data URI
const LOGO_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256"><defs><linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="#e91e63"/><stop offset="100%" stop-color="#ff5722"/></linearGradient></defs><rect width="256" height="256" rx="40" fill="url(#g)"/><circle cx="128" cy="98" r="42" fill="none" stroke="white" stroke-width="9" opacity="0.9"/><polygon points="118,80 118,116 154,98" fill="white"/><text x="128" y="168" text-anchor="middle" font-family="Arial,sans-serif" font-size="23" font-weight="bold" fill="white">SEASONAL</text><text x="128" y="196" text-anchor="middle" font-family="Arial,sans-serif" font-size="18" fill="rgba(255,255,255,0.85)">ANIME</text></svg>`;

const builder = new addonBuilder({
  id: 'community.seasonal-anime',
  version: '2.2.0',
  name: 'Seasonal Anime',
  description: 'Currently airing anime this season, ordered by most recently broadcast in Japan. Streams via Torrentio.',
  logo: `${PUBLIC_URL}/logo.svg`,
  types: ['anime'],
  catalogs: [
    {
      type: 'anime',
      id: 'seasonal-anime',
      name: 'Airing This Season',
      extra: [{ name: 'skip', isRequired: false }],
    },
  ],
  resources: ['catalog', 'meta'],
  idPrefixes: ['kitsu'],
  behaviorHints: { configurable: false },
});

// ── Catalog handler ───────────────────────────────────────────────────────────

builder.defineCatalogHandler(async ({ type, id, extra }) => {
  if (type !== 'anime' || id !== 'seasonal-anime') return { metas: [] };

  const skip = parseInt(extra?.skip || '0', 10);
  const all  = await fetchSeasonalAnime();
  const page = all.slice(skip, skip + PAGE_SIZE);

  return { metas: page.map(a => kitsuToMeta(a)) };
});

// ── Meta handler ──────────────────────────────────────────────────────────────

builder.defineMetaHandler(async ({ type, id }) => {
  if (type !== 'anime' || !id.startsWith('kitsu:')) return { meta: null };

  const kitsuId = id.replace('kitsu:', '');

  // Fetch full anime details (with genres) + episodes in parallel
  const [animeRes, episodes] = await Promise.all([
    kitsuFetch(
      `${KITSU_BASE}/anime/${kitsuId}` +
      `?include=genres` +
      `&fields[anime]=id,titles,canonicalTitle,posterImage,coverImage,synopsis,averageRating,episodeCount,episodeLength,nextRelease,startDate,subtype,youtubeVideoId` +
      `&fields[genres]=name`
    ),
    fetchEpisodes(kitsuId),
  ]);

  const anime = animeRes.data;

  // Map genre IDs → names via the included array
  const includedGenres = (animeRes.included || []).filter(i => i.type === 'genres');
  const genreMap = Object.fromEntries(includedGenres.map(g => [g.id, g.attributes.name]));
  const genreIds = (anime.relationships?.genres?.data || []).map(g => g.id);
  anime._genres = genreIds.map(id => genreMap[id]).filter(Boolean);

  const videos = episodes
    .filter(ep => ep.attributes?.number != null)
    .map(ep => {
      const epNum = ep.attributes.number;
      const epTitle =
        ep.attributes.titles?.en ||
        ep.attributes.titles?.en_jp ||
        ep.attributes.canonicalTitle;

      return {
        id: `kitsu:${kitsuId}:${epNum}`,
        title: epTitle ? `Ep ${epNum}: ${epTitle}` : `Episode ${epNum}`,
        season: 1,
        episode: epNum,
        released: ep.attributes.airdate ? new Date(ep.attributes.airdate) : undefined,
        overview: ep.attributes.synopsis || undefined,
        thumbnail: ep.attributes.thumbnail?.medium || undefined,
      };
    });

  return { meta: kitsuToMeta(anime, videos) };
});

// ── Express server ────────────────────────────────────────────────────────────

const app = express();

app.get('/logo.svg', (_req, res) => {
  res.setHeader('Content-Type', 'image/svg+xml');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.send(LOGO_SVG);
});

app.use(getRouter(builder.getInterface()));

app.listen(PORT, () => {
  console.log(`\nSeasonal Anime addon running`);
  console.log(`Add to Stremio: http://localhost:${PORT}/manifest.json\n`);
});
