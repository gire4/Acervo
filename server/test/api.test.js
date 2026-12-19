import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

// Roda com SQLite em memória; com TEST_DATABASE_URL, roda num Postgres (use um banco vazio, só de teste).
process.env.DB_PATH = ':memory:';
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.ALLOWED_ORIGINS = 'https://exemplo.github.io';
const { server, ready, getDb } = await import('../server.js');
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
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
};

test('cadastro, login, estante e logout', async () => {
  const up = await call('POST', '/api/signup', { username: 'Luna.Pixel', email: 'Luna@Ex.com', password: 'senha-forte-1', state: { lib: { zelda: { s: 'done' } } } });
  assert.equal(up.status, 201);
  assert.equal(up.body.user.username, 'luna.pixel');
  assert.equal(up.body.user.displayName, 'luna.pixel');
  assert.equal(up.body.user.email, 'luna@ex.com');
  assert.ok(up.body.token.length > 30);

  const dup = await call('POST', '/api/signup', { username: 'luna.pixel', email: 'outro@ex.com', password: 'senha-forte-1' });
  assert.equal(dup.status, 409);

  const bad = await call('POST', '/api/login', { login: 'luna.pixel', password: 'errada123' });
  assert.equal(bad.status, 401);
  const ghost = await call('POST', '/api/login', { login: 'ninguem', password: 'errada123' });
  assert.equal(ghost.status, 401);
  assert.equal(ghost.body.error, bad.body.error);

  const byMail = await call('POST', '/api/login', { login: 'LUNA@ex.com', password: 'senha-forte-1' });
  assert.equal(byMail.status, 200);
  assert.deepEqual(byMail.body.state.data, { lib: { zelda: { s: 'done' } } });
  const tok = byMail.body.token;

  assert.equal((await call('PUT', '/api/state', { data: { lib: {} } }, tok)).status, 200);
  assert.equal((await call('PUT', '/api/me', { bio: 'oi' }, tok)).body.user.bio, 'oi');
  const me = await call('GET', '/api/me', null, tok);
  assert.deepEqual(me.body.state.data, { lib: {} });
  assert.equal(me.body.user.bio, 'oi');
  assert.equal(me.body.user.pass, undefined);

  assert.equal((await call('POST', '/api/logout', null, tok)).status, 204);
  assert.equal((await call('GET', '/api/me', null, tok)).status, 401);
});

test('troca de senha derruba as outras sessões', async () => {
  const up = await call('POST', '/api/signup', { username: 'kai', email: 'kai@ex.com', password: '12345678' });
  const other = (await call('POST', '/api/login', { login: 'kai', password: '12345678' })).body.token;
  assert.equal((await call('PUT', '/api/password', { current: 'errada00', next: 'nova-senha' }, up.body.token)).status, 403);
  assert.equal((await call('PUT', '/api/password', { current: '12345678', next: 'nova-senha' }, up.body.token)).status, 204);
  assert.equal((await call('GET', '/api/me', null, other)).status, 401);
  assert.equal((await call('GET', '/api/me', null, up.body.token)).status, 200);
  assert.equal((await call('POST', '/api/login', { login: 'kai', password: 'nova-senha' })).status, 200);
});

test('validação e limite de tentativas', async () => {
  assert.equal((await call('POST', '/api/signup', { username: 'a', email: 'x@y.z', password: '12345678' })).status, 400);
  assert.equal((await call('POST', '/api/signup', { username: 'abc', email: 'sem-arroba', password: '12345678' })).status, 400);
  assert.equal((await call('POST', '/api/signup', { username: 'abc', email: 'a@b.co', password: 'curta' })).status, 400);
  let last;
  for (let i = 0; i < 9; i++) last = await call('POST', '/api/login', { login: 'alvo', password: 'xxxxxxxx' });
  assert.equal(last.status, 429);
});

test('CORS só para origens liberadas e site estático sem vazar arquivos', async () => {
  const ok = await fetch(base + '/api/health', { headers: { Origin: 'https://exemplo.github.io' } });
  assert.equal(ok.headers.get('access-control-allow-origin'), 'https://exemplo.github.io');
  const no = await fetch(base + '/api/health', { headers: { Origin: 'https://malvado.com' } });
  assert.equal(no.headers.get('access-control-allow-origin'), null);

  const home = await fetch(base + '/');
  assert.equal(home.status, 200);
  assert.match(await home.text(), /faves/);
  for (const p of ['/server/server.js', '/.git/config', '/%2e%2e/etc/passwd', '/scripts/atualizar-filmes.mjs'])
    assert.equal((await fetch(base + p)).status, 404, p);
});

test('@, nome de exibição, busca e perfil público', async () => {
  assert.deepEqual((await call('GET', '/api/handle?u=@bia.reads')).body, { handle: 'bia.reads', valid: true, available: true });
  assert.equal((await call('GET', '/api/handle?u=a')).body.valid, false);

  const bad = await call('POST', '/api/signup', { displayName: '<b>oi</b>', username: 'bia.reads', email: 'bia@ex.com', password: '12345678' });
  assert.equal(bad.status, 400);
  const up = await call('POST', '/api/signup', { displayName: '  Bia   Lima ', username: '@Bia.Reads', email: 'bia@ex.com', password: '12345678',
    state: { lib: { dune: { s: 'done', r: 5, f: 1 } }, coins: 999, fol: ['kai', 'noa'], sub: [{ t: 'segredo' }],
      cols: [{ id: 'c1', n: 'Pública', p: 'pub', o: 'me', it: ['dune'] }, { id: 'c2', n: 'Secreta', p: 'priv', o: 'me', it: [] }, { id: 'c4', n: 'De outra', p: 'pub', o: 'kai', it: [] }] ,
      pf: { top: { filme: ['mtop'] } }, cat: [{ id: 'mtop', t: 'Filme do Top', y: '2020' }, { id: 'msolto', t: 'Filme solto', y: '2021' }] } });
  assert.equal(up.status, 201);
  assert.equal(up.body.user.username, 'bia.reads');
  assert.equal(up.body.user.displayName, 'Bia Lima');
  assert.equal((await call('GET', '/api/handle?u=BIA.READS')).body.available, false);

  const dup = await call('POST', '/api/signup', { displayName: 'Outra', username: 'bia.reads', email: 'outra@ex.com', password: '12345678' });
  assert.equal(dup.status, 409);
  assert.match(dup.body.error, /@ já está em uso/);

  const byName = await call('GET', '/api/search?q=lima');
  assert.deepEqual(byName.body.users.map(u => u.username), ['bia.reads']);
  assert.equal((await call('GET', '/api/search?q=@bia')).body.users[0].displayName, 'Bia Lima');
  assert.deepEqual((await call('GET', '/api/search?q=%25%25')).body.users, []);
  assert.equal(JSON.stringify(byName.body).includes('bia@ex.com'), false);

  const pr = await call('GET', '/api/profile?u=@bia.reads');
  assert.equal(pr.status, 200);
  const prof = pr.body.profile;
  assert.equal(prof.displayName, 'Bia Lima');
  assert.deepEqual(prof.cols.map(c => c.n), ['Pública']);
  assert.equal(prof.following, 2);
  assert.deepEqual(prof.cat.map(x => x.id), ['mtop']);
  assert.deepEqual(prof.pf.top.filme, ['mtop']);
  const text = JSON.stringify(pr.body);
  for (const leak of ['bia@ex.com', 'Secreta', 'segredo', '999', 'scrypt']) assert.equal(text.includes(leak), false, leak);
  assert.equal((await call('GET', '/api/profile?u=ninguem')).status, 404);

  assert.equal((await call('PUT', '/api/me', { displayName: 'Bia L.' }, up.body.token)).body.user.displayName, 'Bia L.');
  assert.equal((await call('PUT', '/api/me', { displayName: '' }, up.body.token)).status, 400);
  assert.equal((await call('POST', '/api/login', { login: '@BIA.reads', password: '12345678' })).status, 200);
});

test('busca de pessoas ignora acentos e maiúsculas', async () => {
  const up = await call('POST', '/api/signup', { displayName: 'João Ávila', username: 'jao.avila', email: 'joao@ex.com', password: '12345678' });
  assert.equal(up.status, 201);
  for (const q of ['joão', 'JOAO', 'avila', 'Ávila', 'joão áv', '@jao.av'])
    assert.deepEqual((await call('GET', '/api/search?q=' + encodeURIComponent(q))).body.users.map(u => u.username), ['jao.avila'], q);
  await call('PUT', '/api/me', { displayName: 'Zé Ninguém' }, up.body.token);
  assert.deepEqual((await call('GET', '/api/search?q=ze ning')).body.users.map(u => u.username), ['jao.avila']);
  assert.deepEqual((await call('GET', '/api/search?q=joao')).body.users, []);
});
