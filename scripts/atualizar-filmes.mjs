// Atualiza tmdb.json com filmes do TMDB: em cartaz e em breve no Brasil,
// e os filmes mais populares de cada ano que ainda não estão em filmes.json.
// Roda na GitHub Action "Atualizar filmes" (todo dia) ou à mão:
//   TMDB_TOKEN=seu_token node scripts/atualizar-filmes.mjs
// Aceita o "Token de leitura da API" (v4, mais longo) ou a "Chave da API" (v3, 32 caracteres).
// Este produto usa a API do TMDB, mas não é endossado nem certificado pelo TMDB.
import fs from 'node:fs';

const TOKEN = (process.env.TMDB_TOKEN || '').trim();
if (!TOKEN) { console.error('Falta o segredo TMDB_TOKEN.'); process.exit(1); }
const V3 = /^[0-9a-f]{32}$/i.test(TOKEN);
const ANO = new Date().getUTCFullYear();
const PRIMEIRO_ANO = 2000;
const PAGINAS_POR_ANO = Number(process.env.PAGINAS_POR_ANO || 5); // 20 filmes por página
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function api(path, params = {}) {
  const u = new URL((process.env.TMDB_BASE || 'https://api.themoviedb.org/3') + path);
  for (const [k, v] of Object.entries({ language: 'pt-BR', ...params })) u.searchParams.set(k, v);
  if (V3) u.searchParams.set('api_key', TOKEN);
  const headers = V3 ? { accept: 'application/json' } : { accept: 'application/json', Authorization: 'Bearer ' + TOKEN };
  for (let i = 0; i < 5; i++) {
    const r = await fetch(u, { headers });
    if (r.status === 429 || r.status >= 500) { await sleep(1500 * (i + 1)); continue; }
    if (!r.ok) throw new Error(`TMDB ${r.status} em ${path}: ${await r.text()}`);
    return r.json();
  }
  throw new Error('TMDB não respondeu em ' + path);
}

const fold = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const RENOME = { Thriller: 'Suspense', 'Cinema TV': 'Filme para TV' };

// Filmes que já estão no catálogo base (filmes.json), para não repetir
const base = JSON.parse(fs.readFileSync('filmes.json', 'utf8')).m;
const ja = new Map(base.map(m => [fold(m[0]) + '|' + m[1], m[0]]));
const titulos = {}; // título do catálogo base -> título em português e pôster do TMDB

const generos = Object.fromEntries((await api('/genre/movie/list')).genres.map(g => [g.id, RENOME[g.name] || g.name]));

function linha(m, elenco = []) {
  const ano = (m.release_date || '').slice(0, 4);
  const sinopse = (m.overview || '').replace(/\s+/g, ' ').trim();
  return [
    m.title || m.original_title,                                  // t: título em português
    ano ? +ano : '',                                              // y: ano
    (m.genre_ids || []).map(id => generos[id]).filter(Boolean).slice(0, 3), // g: gêneros
    m.poster_path || '',                                          // p: pôster
    sinopse.length > 320 ? sinopse.slice(0, 317).replace(/\s\S*$/, '') + '…' : sinopse, // d: sinopse
    elenco,                                                       // c: elenco
    'tmdb:' + m.id,                                               // h: id
    Math.round((m.vote_average || 0) * 10) / 10,                  // va: nota no TMDB
    m.vote_count || 0,                                            // vc: votos
    m.release_date || '',                                         // r: data de lançamento
    m.original_title || '',                                       // o: título original
  ];
}

async function lista(path, paginas, params = {}) {
  const out = [];
  for (let p = 1; p <= paginas; p++) {
    const r = await api(path, { page: p, ...params });
    out.push(...r.results);
    if (p >= r.total_pages) break;
  }
  return out.filter(m => !m.adult);
}

async function elenco(id) {
  try { return (await api(`/movie/${id}/credits`)).cast.slice(0, 3).map(c => c.name); } catch { return []; }
}

const hoje = new Date().toISOString().slice(0, 10);
const porId = new Map();
const guarda = (m, c) => { if (!porId.has(m.id) || c.length) porId.set(m.id, linha(m, c)); };

// 1) Em cartaz e em breve nos cinemas do Brasil
const emCartaz = (await lista('/movie/now_playing', 3, { region: 'BR' })).sort((a, b) => b.popularity - a.popularity).slice(0, 24);
const emBreve = (await lista('/movie/upcoming', 4, { region: 'BR' })).filter(m => (m.release_date || '') >= hoje)
  .sort((a, b) => b.popularity - a.popularity).slice(0, 24).sort((a, b) => a.release_date.localeCompare(b.release_date));
for (const m of [...emCartaz, ...emBreve]) guarda(m, await elenco(m.id));

// 2) Mais populares de cada ano (de 2000 até o ano que vem), fora do catálogo base
for (let ano = PRIMEIRO_ANO; ano <= ANO + 1; ano++) {
  const filmes = await lista('/discover/movie', PAGINAS_POR_ANO, {
    primary_release_year: ano, sort_by: 'popularity.desc', include_adult: 'false',
    'vote_count.gte': ano >= ANO - 1 ? 0 : 20,
  });
  for (const m of filmes) {
    const k1 = fold(m.title) + '|' + ano, k2 = fold(m.original_title) + '|' + ano;
    if (!porId.has(m.id) && (ja.has(k1) || ja.has(k2))) {
      const orig = ja.get(k2) || ja.get(k1);
      if (m.title && fold(m.title) !== fold(orig)) titulos[orig + '|' + ano] = m.title;
      continue;
    }
    guarda(m, []);
  }
  console.log(ano, 'ok', porId.size);
}

const saida = {
  atualizado: new Date().toISOString(),
  fonte: 'TMDB (themoviedb.org). Este produto usa a API do TMDB, mas não é endossado nem certificado pelo TMDB.',
  f: ['t', 'y', 'g', 'p', 'd', 'c', 'h', 'va', 'vc', 'r', 'o'],
  cartaz: emCartaz.map(m => 'tmdb:' + m.id),
  breve: emBreve.map(m => 'tmdb:' + m.id),
  m: [...porId.values()],
  titulos, // títulos em português para filmes do catálogo base
};
fs.writeFileSync('tmdb.json', JSON.stringify(saida));
console.log(`tmdb.json: ${saida.m.length} filmes, ${saida.cartaz.length} em cartaz, ${saida.breve.length} em breve.`);
