import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync(process.env.CATALOG_DB || '/data/musicbrainz.sqlite', { readOnly: true });
if (db.prepare('PRAGMA user_version').get().user_version !== 1) throw new Error('Importa el catálogo antes de iniciar la API.');

const joinRelease = `SELECT r.*, a.name AS artist_name, g.gid AS album_gid, k.name AS kind,
  p.name AS packaging_name, lan.code AS language_code FROM release r
  JOIN artist_credit a ON a.id=r.artist JOIN release_group g ON g.id=r.album
  LEFT JOIN release_group_primary_type k ON k.id=g.kind
  LEFT JOIN release_packaging p ON p.id=r.packaging LEFT JOIN language lan ON lan.id=r.language`;
const releaseById = db.prepare(`${joinRelease} WHERE r.gid=?`);
const groupById = db.prepare(`SELECT g.id, g.gid, k.name AS kind FROM release_group g
  LEFT JOIN release_group_primary_type k ON k.id=g.kind WHERE g.gid=?`);
const releaseDates = db.prepare(`SELECT c.year, c.month, c.day, i.code FROM release_country c
  LEFT JOIN iso_3166_1 i ON i.area=c.area WHERE c.release=?
  UNION ALL SELECT year, month, day, NULL FROM release_unknown_country WHERE release=?
  ORDER BY year NULLS LAST, month NULLS LAST, day NULLS LAST, code LIMIT 1`);
const albumYear = db.prepare(`SELECT MIN(year) AS year FROM (
  SELECT MIN(c.year) AS year FROM release r JOIN release_country c ON c.release=r.id WHERE r.album=?
  UNION ALL SELECT MIN(c.year) FROM release r JOIN release_unknown_country c ON c.release=r.id WHERE r.album=?)`);
const mediums = db.prepare(`SELECT m.id, f.name AS format FROM medium m LEFT JOIN medium_format f ON f.id=m.format
  WHERE m.release=? ORDER BY m.position`);
const tracks = db.prepare('SELECT title, length FROM track WHERE medium=? ORDER BY position LIMIT 500');
const labels = db.prepare(`SELECT rl.catalog AS 'catalog-number', l.name FROM release_label rl
  LEFT JOIN label l ON l.id=rl.label WHERE rl.release=? ORDER BY rl.rowid`);

const fold = (text) => (typeof text === 'string' ? text.slice(0, 250).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim() : '');
const titleWords = (key) => key.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
db.function('title_words', { deterministic: true }, titleWords);

function titleDistance(key, title, limit) {
  const candidate = titleWords(key);
  if (Math.abs(candidate.length - title.length) > limit ||
      String(candidate.match(/\p{N}+/gu)) !== String(title.match(/\p{N}+/gu))) return null;

  let previous = Array.from({ length: title.length + 1 }, (_, index) => index);
  let current = new Array(title.length + 1);
  for (let row = 1; row <= candidate.length; row++) {
    current[0] = row;
    let best = row;
    for (let column = 1; column <= title.length; column++) {
      current[column] = Math.min(previous[column] + 1, current[column - 1] + 1,
        previous[column - 1] + Number(candidate[row - 1] !== title[column - 1]));
      best = Math.min(best, current[column]);
    }
    if (best > limit) return null;
    [previous, current] = [current, previous];
  }
  return previous[title.length] <= limit ? previous[title.length] : null;
}

db.function('title_distance', { deterministic: true }, titleDistance);
const formatDate = ({ year, month, day } = {}) => year ? String(year).padStart(4, '0') +
  (month ? '-' + String(month).padStart(2, '0') + (day ? '-' + String(day).padStart(2, '0') : '') : '') : undefined;

function releaseGroup(album, gid, kind, requestYears) {
  if (!requestYears.has(album)) requestYears.set(album, albumYear.get(album, album).year);
  return { id: gid, 'primary-type': kind ?? undefined, 'first-release-date': formatDate({ year: requestYears.get(album) }) };
}

function releaseResult(row, includeTracks, requestYears) {
  const date = releaseDates.get(row.id, row.id);
  const media = mediums.all(row.id).map(({ id, format }) => ({ format: format ?? undefined,
    ...(includeTracks && { tracks: tracks.all(id) }),
  }));
  return { id: row.gid, title: row.title, date: formatDate(date), country: date?.code ?? undefined,
    'artist-credit': [{ name: row.artist_name }], 'release-group': releaseGroup(row.album, row.album_gid, row.kind, requestYears),
    'text-representation': { language: row.language_code ?? undefined }, 'media-count': media.length, media,
    barcode: row.barcode ?? undefined, packaging: row.packaging_name ?? undefined, disambiguation: row.variant || undefined,
    'label-info': labels.all(row.id).map(({ name, 'catalog-number': catalog }) => ({
      label: name ? { name } : undefined, 'catalog-number': catalog ?? undefined,
    })),
  };
}

function findReleases(input, requestYears = new Map()) {
  const barcode = fold(input.barcode).replace(/[\s-]/g, '');
  const catalog = fold(input.catalog).replace(/[^\p{L}\p{N}]/gu, '');
  const title = fold(input.title) || fold(input.text);
  const artist = fold(input.artist);
  let rows;
  if (barcode) {
    const alternate = /^\d{12}$/.test(barcode) ? '0' + barcode : /^0\d{12}$/.test(barcode) ? barcode.slice(1) : barcode;
    rows = db.prepare(`${joinRelease} WHERE r.barcode IN (?,?) ORDER BY r.id LIMIT 20`).all(barcode, alternate);
  } else if (catalog) {
    rows = db.prepare(`${joinRelease} WHERE r.id IN (SELECT release FROM release_label WHERE search_key=?)
      AND (?='' OR r.search_key=?) AND (?='' OR a.search_key=?) ORDER BY r.id LIMIT 20`).all(catalog, title, title, artist, artist);
  } else if (title) {
    const words = artist ? titleWords(title) : '';
    rows = db.prepare(`${joinRelease} WHERE r.search_key=? AND (?='' OR a.search_key=?) ORDER BY r.id LIMIT 20`).all(title, artist, artist);
    if (!rows.length && words) {
      rows = db.prepare(`${joinRelease} WHERE r.artist IN (SELECT id FROM artist_credit WHERE search_key=?)
        AND title_words(r.search_key)=? ORDER BY r.id LIMIT 20`).all(artist, words);
    }
    if (!rows.length && title.length >= 2) {
      rows = db.prepare(`${joinRelease} WHERE r.search_key>=? AND r.search_key<? AND (?='' OR a.search_key=?)
        ORDER BY r.search_key, r.artist LIMIT 20`).all(title, title + '\u{10ffff}', artist, artist);
    }
    if (!rows.length && words.length >= 5) {
      const limit = words.length >= 10 ? 2 : 1;
      rows = db.prepare(`${joinRelease} WHERE r.artist IN (SELECT id FROM artist_credit WHERE search_key=?)
        AND title_distance(r.search_key, ?, ?) IS NOT NULL
        ORDER BY title_distance(r.search_key, ?, ?), r.id LIMIT 20`).all(artist, words, limit, words, limit);
    }
  } else if (artist) {
    rows = db.prepare(`${joinRelease} WHERE a.search_key=? LIMIT 20`).all(artist);
  } else return [];
  return rows.map((row) => releaseResult(row, false, requestYears));
}

function send(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
}

const discogsToken = process.env.DISCOGS_TOKEN?.trim();
const discogsAgent = `OtraVuelta/1.4.7 (+https://github.com/victorvargass/otra-vuelta-catalogo)`;
let discogsNextRequest = 0;
let discogsConnection;

async function discogsRequest(path) {
  const now = Date.now();
  if (discogsNextRequest > now + 1800) return { status: 429 };
  const start = Math.max(now, discogsNextRequest);
  discogsNextRequest = start + 1500;
  if (start > now) await new Promise((resolve) => setTimeout(resolve, start - now));
  const response = await fetch(`https://api.discogs.com${path}`, {
    headers: { Authorization: `Discogs token=${discogsToken}`, 'User-Agent': discogsAgent },
    redirect: 'error', signal: AbortSignal.timeout(6000),
  });
  if (response.status === 429) {
    const retryAfter = Number(response.headers.get('retry-after')) || 60;
    discogsNextRequest = Math.max(discogsNextRequest, Date.now() + retryAfter * 1000);
  }
  return { status: response.status, data: response.ok && path !== '/oauth/identity' ? await response.json() : undefined };
}

function discogsPreview(value) {
  if (typeof value !== 'string') return undefined;
  const url = URL.parse(value);
  if (url?.protocol === 'https:' && ['i.discogs.com', 'img.discogs.com'].includes(url.hostname) && !url.username && !url.password) return value;
}

async function handleDiscogs(url, response) {
  const checking = url.pathname === '/discogs-status';
  if (!discogsToken) return send(response, 200, checking ? { connected: false } : []);
  if (checking && discogsConnection?.until > Date.now()) return send(response, 200, { connected: discogsConnection.connected });

  const get = (key) => url.searchParams.get(key)?.trim().slice(0, 150);
  const barcode = get('barcode')?.replace(/[\s-]/g, '');
  const catalog = get('catalog');
  const title = get('title');
  const artist = get('artist');
  const text = get('text');
  const query = new URLSearchParams({ type: 'release', per_page: '15' });
  if (barcode) query.set('barcode', barcode);
  else {
    if (catalog) query.set('catno', catalog);
    if (title) query.set('release_title', title);
    if (artist) query.set('artist', artist);
    if (text) query.set('q', text);
  }
  if (!checking && query.size === 2) return send(response, 200, []);

  try {
    const { status, data } = await discogsRequest(checking ? '/oauth/identity' : '/database/search?' + query);
    if (checking && [200, 401, 403].includes(status)) {
      discogsConnection = { connected: status === 200, until: Date.now() + 60_000 };
      return send(response, 200, { connected: discogsConnection.connected });
    }
    if (status === 429) return send(response, 429, { error: 'Discogs está limitando las consultas. Intenta en un momento.' });
    if (status !== 200) return send(response, 502, { error: 'Discogs no pudo completar la consulta.' });
    const matches = (data?.results ?? []).filter((item) => Number.isSafeInteger(item.id)).map((item) => {
      const [releaseArtist, ...words] = (item.title ?? '').split(' - ');
      return { title: words.length ? words.join(' - ') : releaseArtist, artist: words.length ? releaseArtist : undefined,
        editionYear: item.year, country: item.country, label: item.label?.[0], catalog: item.catno, barcode: item.barcode?.[0],
        format: item.format?.[0], genre: item.genre?.join(', '), style: item.style?.join(', '),
        previewCover: discogsPreview(item.thumb) ?? discogsPreview(item.cover_image),
        editionId: String(item.id), source: 'Discogs', sourceUrl: `https://www.discogs.com/release/${item.id}` };
    });
    return send(response, 200, matches);
  } catch {
    return send(response, 502, { error: 'No se pudo consultar Discogs.' });
  }
}

const server = createServer({ requestTimeout: 15000 }, async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost');
    if (request.method !== 'GET') return send(response, 405, { error: 'Método no permitido' });
    if (url.pathname === '/discogs-status' || url.pathname === '/discogs-search') return await handleDiscogs(url, response);
    if (url.pathname === '/health') return send(response, 200, { ok: true, catalog: 'musicbrainz-cc0' });
    if (url.pathname === '/catalog/releases') return send(response, 200, { releases: findReleases(Object.fromEntries(url.searchParams)) });
    const lookup = url.pathname.match(/^\/catalog\/(release|release-group)\/([a-f0-9-]{36})$/i);
    if (!lookup) return send(response, 404, { error: 'Ruta desconocida' });
    const [, type, id] = lookup;
    if (type === 'release-group') {
      const row = groupById.get(id.toLowerCase());
      return row ? send(response, 200, releaseGroup(row.id, row.gid, row.kind, new Map())) : send(response, 404, { error: 'Álbum no encontrado' });
    }
    const row = releaseById.get(id.toLowerCase());
    return row ? send(response, 200, releaseResult(row, (url.searchParams.get('inc') || '').split(' ').includes('recordings'), new Map())) :
      send(response, 404, { error: 'Edición no encontrada' });
  } catch (error) {
    console.error(error.message);
    send(response, 500, { error: 'No se pudo consultar el catálogo' });
  }
});
server.listen(Number(process.env.PORT || 8787), process.env.CATALOG_HOST || '127.0.0.1', () => {
  console.log(`Catálogo Otra Vuelta en el puerto ${server.address().port}`);
});

