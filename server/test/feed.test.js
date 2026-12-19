import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.DB_PATH = ':memory:';
process.env.ALLOWED_ORIGINS = 'https://exemplo.github.io';
const { server, ready, getDb, _clearFeedCache } = await import('../server.js');
await ready;

let base;
before(() => new Promise(r => server.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; r(); })));
after(async () => { await new Promise(r => server.close(r)); await getDb().close(); });

const call = async (method, path, body, token) => {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const buf = Buffer.from(await res.arrayBuffer());
  let json = null; try { json = JSON.parse(buf.toString()); } catch {}
  return { status: res.status, body: json, buf, headers: res.headers };
};
const PNG = 'data:image/png;base64,' + Buffer.from('fake-png-bytes').toString('base64');

test('atividade junta resenhas, registros e favoritos de todos os perfis, com curtidas', async () => {
  const a = (await call('POST', '/api/signup', { username: 'ana.film', email: 'ana@ex.com', password: '12345678' })).body.token;
  const b = (await call('POST', '/api/signup', { username: 'beto', email: 'beto@ex.com', password: '12345678' })).body.token;
  const k = 'me' + Date.UTC(2026, 11, 10);
  await call('PUT', '/api/state', { data: {
    lib: { interstellar: { s: 'done', r: 5, d: '2026-12-10' }, dune: { s: 'done', r: 4, d: '2026-12-01' }, hp: { s: 'want' } },
    rev: { interstellar: [{ u: 'me', t: 'Obra-prima.', r: 5, k, d: '2026-12-10' }, { u: 'kai', t: 'demo', r: 3 }] },
    act: [{ u: 'me', t: 'favoritou', id: 'zelda', ts: Date.UTC(2026, 11, 12) }, { u: 'me', t: 'avaliou', id: 'interstellar', x: 'Obra-prima.', ts: 1 }],
    cat: [{ id: 'tm1', t: 'Filme externo', y: '2024' }],
    pf: { av: PNG }, email: 'segredo@ex.com', coins: 999,
  } }, a);
  await call('PUT', '/api/state', { data: { lib: {}, lk: { ['@ana.film:' + k]: 1 } } }, b);
  _clearFeedCache();
  const f = await call('GET', '/api/feed');
  assert.equal(f.status, 200);
  const ev = f.body.events;
  assert.deepEqual(ev.map(e => [e.t, e.id]), [['fav', 'zelda'], ['review', 'interstellar'], ['log', 'dune']]);
  assert.equal(ev[1].n, 1);
  assert.equal(ev[1].x, 'Obra-prima.');
  assert.equal(ev[0].u, 'ana.film');
  assert.ok(!ev.some(e => e.x === 'demo'));
  assert.equal(f.body.users['ana.film'].h, 'ana.film');
  assert.ok(/^[A-Za-z0-9_-]{10}$/.test(f.body.users['ana.film'].av));
  assert.equal(f.body.users.beto, undefined);
  const raw = JSON.stringify(f.body);
  assert.ok(!raw.includes('segredo') && !raw.includes('base64') && !raw.includes('999'));

  const av = await call('GET', '/api/avatar?u=ana.film');
  assert.equal(av.status, 200);
  assert.equal(av.headers.get('content-type'), 'image/png');
  assert.equal(av.buf.toString(), 'fake-png-bytes');
  assert.equal((await call('GET', '/api/avatar?u=beto')).status, 404);
  assert.equal((await call('GET', '/api/avatar?u=ninguem')).status, 404);
});

test('configuração do Pix aceita os tipos de chave e recusa formatos estranhos', async () => {
  const { pixConfig } = await import('../server.js');
  const base = { PIX_NAME: 'José da Silva Júnior Pereira Santos', PIX_CITY: 'São José dos Campos' };
  assert.deepEqual(pixConfig({ ...base, PIX_KEY: '123.456.789-09' }), { k: '12345678909', n: 'Jose da Silva Junior Pere', c: 'Sao Jose dos Ca' });
  assert.equal(pixConfig({ ...base, PIX_KEY: '(11) 99999-8888' }).k, '+5511999998888');
  assert.equal(pixConfig({ ...base, PIX_KEY: 'Pessoa@Ex.com' }).k, 'pessoa@ex.com');
  assert.equal(pixConfig({ ...base, PIX_KEY: '123e4567-e12b-12d1-a456-426655440000' }).k, '123e4567-e12b-12d1-a456-426655440000');
  assert.equal(pixConfig({ ...base, PIX_KEY: 'nada disso <script>' }), null);
  assert.equal(pixConfig({ PIX_KEY: 'pessoa@ex.com' }), null);
  const c = await (await fetch(base0() + '/api/config')).json();
  assert.ok('pix' in c);
});
const base0 = () => base;

test('avaliação aberta: comentar, listar, contar no feed e apagar', async () => {
  const dono = (await call('POST', '/api/signup', { username: 'dona.rv', email: 'dona@ex.com', password: '12345678' })).body.token;
  const leitor = (await call('POST', '/api/signup', { username: 'leitor', email: 'leitor@ex.com', password: '12345678' })).body.token;
  const outro = (await call('POST', '/api/signup', { username: 'outro', email: 'outro@ex.com', password: '12345678' })).body.token;
  const k = 'me' + Date.UTC(2026, 11, 1);
  await call('PUT', '/api/state', { data: { lib: { dune: { s: 'done', r: 4, d: '2026-12-01' } }, rev: { dune: [{ u: 'me', t: 'Gostei muito.', r: 4, k, d: '2026-12-01' }] } } }, dono);
  assert.equal((await call('GET', '/api/review?u=dona.rv&k=me123')).status, 404);
  const v = await call('GET', `/api/review?u=dona.rv&k=${k}`);
  assert.equal(v.status, 200);
  assert.equal(v.body.review.x, 'Gostei muito.');
  assert.equal(v.body.review.id, 'dune');
  assert.deepEqual(v.body.comments, []);

  assert.equal((await call('POST', '/api/comments', { u: 'dona.rv', k, t: 'oi' })).status, 401);
  assert.equal((await call('POST', '/api/comments', { u: 'dona.rv', k, t: '   ' }, leitor)).status, 400);
  assert.equal((await call('POST', '/api/comments', { u: 'dona.rv', k, t: 'x'.repeat(1001) }, leitor)).status, 400);
  assert.equal((await call('POST', '/api/comments', { u: 'dona.rv', k: 'me999', t: 'oi' }, leitor)).status, 404);
  const c1 = await call('POST', '/api/comments', { u: 'dona.rv', k, t: '  Concordo!\n\n\n\nDemais.  ' }, leitor);
  assert.equal(c1.status, 201);
  assert.equal(c1.body.comment.x, 'Concordo!\n\nDemais.');
  assert.equal(c1.body.comment.u, 'leitor');
  const c2 = await call('POST', '/api/comments', { u: 'dona.rv', k, t: 'Eu também.' }, outro);

  const lst = await call('GET', `/api/review?u=dona.rv&k=${k}`);
  assert.deepEqual(lst.body.comments.map(c => [c.u, c.x]), [['leitor', 'Concordo!\n\nDemais.'], ['outro', 'Eu também.']]);
  _clearFeedCache();
  const f = await call('GET', '/api/feed');
  assert.equal(f.body.events.find(e => e.u === 'dona.rv' && e.k === k).c, 2);

  // só o autor ou a dona da avaliação apagam
  assert.equal((await call('DELETE', `/api/comments?id=${c1.body.comment.id}`, null, outro)).status, 403);
  assert.equal((await call('DELETE', `/api/comments?id=${c1.body.comment.id}`, null, leitor)).status, 204);
  assert.equal((await call('DELETE', `/api/comments?id=${c2.body.comment.id}`, null, dono)).status, 204);
  assert.deepEqual((await call('GET', `/api/review?u=dona.rv&k=${k}`)).body.comments, []);
});
