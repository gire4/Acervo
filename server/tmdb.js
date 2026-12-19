// Busca ao vivo no TMDB (filmes e séries), com a chave guardada no servidor.
// A chave vem de TMDB_TOKEN: aceita o "Token de leitura da API" (v4) ou a "Chave da API" (v3).
// Este produto usa a API do TMDB, mas não é endossado nem certificado pelo TMDB.

const RENOME = { Thriller: 'Suspense', 'Cinema TV': 'Filme para TV', 'Action & Adventure': 'Ação e aventura', 'Sci-Fi & Fantasy': 'Ficção científica e fantasia', 'War & Politics': 'Guerra e política' };
export const TYPES = { movie: 'movie', tv: 'tv' };

export function makeTmdb({ token = '', base = 'https://api.themoviedb.org/3', fetchFn = fetch } = {}) {
  token = String(token || '').trim();
  const v3 = /^[0-9a-f]{32}$/i.test(token);
  const cache = new Map(); // url -> { t, v }
  const TTL = 30 * 60e3, MAX = 800;

  async function api(path, params = {}) {
    const u = new URL(base.replace(/\/$/, '') + path);
    for (const [k, v] of Object.entries({ language: 'pt-BR', include_adult: 'false', ...params })) if (v !== '' && v != null) u.searchParams.set(k, v);
    const key = u.toString();
    const hit = cache.get(key);
    if (hit && Date.now() - hit.t < TTL) return hit.v;
    if (v3) u.searchParams.set('api_key', token);
    const headers = v3 ? { accept: 'application/json' } : { accept: 'application/json', Authorization: 'Bearer ' + token };
    let r;
    for (let i = 0; i < 3; i++) {
      r = await fetchFn(u, { headers, signal: AbortSignal.timeout(8000) });
      if (r.status !== 429 && r.status < 500) break;
      await new Promise(ok => setTimeout(ok, 700 * (i + 1)));
    }
    if (!r.ok) { const e = new Error('TMDB ' + r.status); e.tmdb = r.status; throw e; }
    const v = await r.json();
    if (cache.size >= MAX) cache.delete(cache.keys().next().value);
    cache.set(key, { t: Date.now(), v });
    return v;
  }

  const genres = {};
  async function genreMap(type) {
    if (!genres[type]) genres[type] = api(`/genre/${type}/list`).then(j => Object.fromEntries((j.genres || []).map(g => [g.id, RENOME[g.name] || g.name]))).catch(e => { delete genres[type]; throw e; });
    return genres[type];
  }

  const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 3).replace(/\s\S*$/, '') + '…' : s; };
  async function row(type, m, cast = []) {
    const g = await genreMap(type).catch(() => ({}));
    const tv = type === 'tv', date = (tv ? m.first_air_date : m.release_date) || '';
    const ids = m.genre_ids || (m.genres || []).map(x => x.id);
    return [
      (tv ? m.name || m.original_name : m.title || m.original_title) || '',
      date ? +date.slice(0, 4) : '',
      ids.map(id => g[id]).filter(Boolean).slice(0, 3),
      m.poster_path || '',
      clip(m.overview, 400),
      cast,
      (tv ? 'tmdbtv:' : 'tmdb:') + m.id,
      Math.round((m.vote_average || 0) * 10) / 10,
      m.vote_count || 0,
      date,
      (tv ? m.original_name : m.original_title) || '',
    ];
  }
  const rows = (type, list) => Promise.all((list || []).filter(m => !m.adult).map(m => row(type, m)));
  const page = (j, list) => ({ page: j.page || 1, pages: Math.min(j.total_pages || 1, 500), total: j.total_results || list.length, results: list });

  return {
    on: !!token,
    async search(type, q, p = 1) {
      const j = await api(`/search/${type}`, { query: q, page: p });
      return page(j, await rows(type, j.results));
    },
    async discover(type, { year = '', genre = '', sort = 'pop', p = 1 } = {}) {
      const params = { page: p, 'vote_count.gte': sort === 'pop' ? '' : 20 };
      params.sort_by = sort === 'new' ? (type === 'tv' ? 'first_air_date.desc' : 'primary_release_date.desc') : sort === 'old' ? (type === 'tv' ? 'first_air_date.asc' : 'primary_release_date.asc') : sort === 'top' ? 'vote_average.desc' : 'popularity.desc';
      if (sort === 'top') params['vote_count.gte'] = 300;
      if (sort === 'new') params[type === 'tv' ? 'first_air_date.lte' : 'primary_release_date.lte'] = new Date().toISOString().slice(0, 10);
      const ym = String(year).match(/^(\d{4})(s?)$/);
      if (ym) {
        const y = +ym[1], to = ym[2] ? y + 9 : y;
        params[type === 'tv' ? 'first_air_date.gte' : 'primary_release_date.gte'] = `${y}-01-01`;
        params[type === 'tv' ? 'first_air_date.lte' : 'primary_release_date.lte'] = `${to}-12-31`;
      }
      if (genre) {
        const g = await genreMap(type);
        const id = Object.keys(g).find(k => g[k].toLowerCase() === String(genre).toLowerCase());
        if (!id) return page({}, []);
        params.with_genres = id;
      }
      const j = await api(`/discover/${type}`, params);
      return page(j, await rows(type, j.results));
    },
    async item(type, id) {
      const j = await api(`/${type}/${id}`, { append_to_response: 'credits' });
      const cast = ((j.credits || {}).cast || []).slice(0, 3).map(c => c.name);
      const r = await row(type, j, cast);
      const extra = type === 'tv' ? { temporadas: j.number_of_seasons || 0, episodios: j.number_of_episodes || 0, status: j.status || '' } : { duracao: j.runtime || 0 };
      return { row: r, ...extra };
    },
    _cache: cache,
  };
}
