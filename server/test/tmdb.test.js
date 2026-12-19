import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

// TMDB falso, para testar sem a chave real
const seen = [];
const fake = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  seen.push(u);
  const ok = b => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(b)); };
  if (req.headers.authorization !== 'Bearer token-de-teste-v4') { res.writeHead(401); return res.end('{}'); }
  if (u.pathname === '/genre/movie/list') return ok({ genres: [{ id: 18, name: 'Drama' }, { id: 53, name: 'Thriller' }] });
  if (u.pathname === '/genre/tv/list') return ok({ genres: [{ id: 10765, name: 'Sci-Fi & Fantasy' }, { id: 18, name: 'Drama' }] });
  if (u.pathname === '/search/movie') return ok({ page: 1, total_pages: 1, total_results: 2, results: [
    { id: 11, title: 'Casablanca', original_title: 'Casablanca', release_date: '1942-11-26', genre_ids: [18], poster_path: '/c.jpg', overview: 'Amor e guerra.', vote_average: 8.15, vote_count: 5000 },
    { id: 12, title: 'Adulto', adult: true }] });
  if (u.pathname === '/search/tv') return ok({ page: 1, total_pages: 1, total_results: 1, results: [
    { id: 1396, name: 'Breaking Bad', original_name: 'Breaking Bad', first_air_date: '2008-01-20', genre_ids: [18], poster_path: '/b.jpg', overview: 'Química.', vote_average: 8.9, vote_count: 15000 }] });
  if (u.pathname === '/discover/tv') return ok({ page: 2, total_pages: 900, total_results: 18000, results: [
    { id: 66732, name: 'Stranger Things', first_air_date: '2016-07-15', genre_ids: [10765], vote_average: 8.6, vote_count: 18000 }] });
  if (u.pathname === '/movie/11') return ok({ id: 11, title: 'Casablanca', release_date: '1942-11-26', genres: [{ id: 18 }], runtime: 102, overview: 'x', credits: { cast: [{ name: 'Humphrey Bogart' }, { name: 'Ingrid Bergman' }, { name: 'Paul Henreid' }, { name: 'Claude Rains' }] } });
  if (u.pathname === '/tv/1396') return ok({ id: 1396, name: 'Breaking Bad', first_air_date: '2008-01-20', genres: [{ id: 18 }], number_of_seasons: 5, number_of_episodes: 62, status: 'Ended', credits: { cast: [{ name: 'Bryan Cranston' }] } });
  res.writeHead(404); res.end('{}');
});
await new Promise(r => fake.listen(0, r));
process.env.TMDB_BASE = `http://127.0.0.1:${fake.address().port}`;
process.env.TMDB_TOKEN = 'token-de-teste-v4';
process.env.DB_PATH = ':memory:';
const { server, ready, getDb } = await import('../server.js');
await ready;

let base;
before(() => new Promise(r => server.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; r(); })));
after(async () => { await new Promise(r => server.close(r)); await new Promise(r => fake.close(r)); await getDb().close(); });
const get = async p => { const r = await fetch(base + p); return { status: r.status, body: await r.json() }; };

test('busca de filmes no TMDB, de qualquer ano, sem conteúdo adulto', async () => {
  const r = await get('/api/tmdb/search?type=movie&q=casablanca');
  assert.equal(r.status, 200);
  assert.equal(r.body.results.length, 1);
  assert.deepEqual(r.body.results[0], ['Casablanca', 1942, ['Drama'], '/c.jpg', 'Amor e guerra.', [], 'tmdb:11', 8.2, 5000, '1942-11-26', 'Casablanca']);
  assert.ok(seen.some(u => u.pathname === '/search/movie' && u.searchParams.get('language') === 'pt-BR' && u.searchParams.get('include_adult') === 'false'));
});

test('busca e descoberta de séries', async () => {
  const s = await get('/api/tmdb/search?type=tv&q=breaking');
  assert.equal(s.body.results[0][6], 'tmdbtv:1396');
  assert.equal(s.body.results[0][1], 2008);
  const d = await get('/api/tmdb/discover?type=tv&year=2010s&genre=Ficção científica e fantasia&sort=pop&page=2');
  assert.equal(d.status, 200);
  assert.equal(d.body.pages, 500);
  assert.equal(d.body.results[0][0], 'Stranger Things');
  const u = seen.filter(x => x.pathname === '/discover/tv').pop();
  assert.equal(u.searchParams.get('with_genres'), '10765');
  assert.equal(u.searchParams.get('first_air_date.gte'), '2010-01-01');
  assert.equal(u.searchParams.get('first_air_date.lte'), '2019-12-31');
  assert.equal(u.searchParams.get('page'), '2');
});

test('detalhes com elenco, temporadas e duração', async () => {
  const m = await get('/api/tmdb/item?type=movie&id=11');
  assert.deepEqual(m.body.row[5], ['Humphrey Bogart', 'Ingrid Bergman', 'Paul Henreid']);
  assert.equal(m.body.duracao, 102);
  const t = await get('/api/tmdb/item?type=tv&id=1396');
  assert.equal(t.body.temporadas, 5);
  assert.equal(t.body.episodios, 62);
});

test('valida parâmetros e esconde a chave', async () => {
  assert.equal((await get('/api/tmdb/search?q=a')).status, 400);
  assert.equal((await get('/api/tmdb/discover?year=abc')).status, 400);
  assert.equal((await get('/api/tmdb/item?id=../x')).status, 400);
  assert.equal((await get('/api/tmdb/item?type=movie&id=999')).status, 502);
  const c = await get('/api/config');
  assert.equal(c.body.tmdb, true);
  assert.ok(!JSON.stringify(c.body).includes('token-de-teste'));
});
