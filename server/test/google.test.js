import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

// Login com o Google: as chaves do Google são trocadas por uma chave de teste.
process.env.DB_PATH = ':memory:';
if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
const { server, ready, getDb, _testGoogle } = await import('../server.js');
await ready;

const CID = 'teste.apps.googleusercontent.com';
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
_testGoogle([{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }], [CID]);

const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
function idToken(claims, { key = privateKey, kid = 'k1' } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64({ alg: 'RS256', kid, typ: 'JWT' });
  const p = b64({ iss: 'https://accounts.google.com', aud: CID, iat: now, exp: now + 3600, email_verified: true, ...claims });
  return `${h}.${p}.${crypto.sign('RSA-SHA256', Buffer.from(h + '.' + p), key).toString('base64url')}`;
}

let base;
before(() => new Promise(r => server.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; r(); })));
after(async () => { await new Promise(r => server.close(r)); await getDb().close(); });
const call = async (method, path, body, token) => {
  const res = await fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

test('config mostra o ID de cliente', async () => {
  assert.deepEqual((await call('GET', '/api/config')).body, { google: CID, pix: null, tmdb: false });
});

test('conta nova pelo Google: escolhe o @, entra de novo sem senha e cria uma senha', async () => {
  const cred = idToken({ sub: 'g-1', email: 'Nova.Pessoa+x@gmail.com', name: "Ana O'Brien" });
  const ask = await call('POST', '/api/google', { credential: cred });
  assert.equal(ask.status, 200);
  assert.equal(ask.body.needUsername, true);
  assert.equal(ask.body.suggestion, 'nova.pessoa');
  assert.equal(ask.body.name, 'Ana OBrien');

  const bad = await call('POST', '/api/google', { credential: cred, username: 'a' });
  assert.equal(bad.status, 400);
  const made = await call('POST', '/api/google', { credential: cred, username: 'nova.pessoa', state: { lib: {} } });
  assert.equal(made.status, 201);
  assert.equal(made.body.user.username, 'nova.pessoa');
  assert.equal(made.body.user.displayName, 'Ana OBrien');
  assert.equal(made.body.user.hasPassword, false);
  assert.equal(made.body.user.google, true);
  assert.deepEqual(made.body.state.data, { lib: {} });

  // senha nunca funciona numa conta só do Google
  assert.equal((await call('POST', '/api/login', { login: 'nova.pessoa', password: 'google$' })).status, 401);

  const again = await call('POST', '/api/google', { credential: idToken({ sub: 'g-1', email: 'nova.pessoa+x@gmail.com' }) });
  assert.equal(again.status, 200);
  assert.equal(again.body.user.username, 'nova.pessoa');
  assert.deepEqual(again.body.state.data, { lib: {} });

  // cria uma senha sem precisar da atual e passa a entrar com ela também
  assert.equal((await call('PUT', '/api/password', { current: '', next: 'senha-nova-1' }, again.body.token)).status, 204);
  assert.equal((await call('POST', '/api/login', { login: 'nova.pessoa', password: 'senha-nova-1' })).status, 200);
  assert.equal((await call('PUT', '/api/password', { current: '', next: 'outra-senha-2' }, again.body.token)).status, 403);

  // o @ sugerido para outra pessoa com o mesmo começo de e-mail não repete
  const ask2 = await call('POST', '/api/google', { credential: idToken({ sub: 'g-9', email: 'nova.pessoa@outro.com' }) });
  assert.notEqual(ask2.body.suggestion, 'nova.pessoa');
  assert.match(ask2.body.suggestion, /^nova\.pessoa\d+$/);
});

test('conta antiga com o mesmo e-mail é ligada ao Google', async () => {
  const up = await call('POST', '/api/signup', { username: 'velha', email: 'velha@ex.com', password: 'senha-forte-1' });
  assert.equal(up.status, 201);
  const g = await call('POST', '/api/google', { credential: idToken({ sub: 'g-2', email: 'VELHA@ex.com' }) });
  assert.equal(g.status, 200);
  assert.equal(g.body.user.username, 'velha');
  assert.equal(g.body.user.hasPassword, true);
  assert.equal(g.body.user.google, true);
  // outra conta do Google com o mesmo e-mail não toma a conta
  assert.equal((await call('POST', '/api/google', { credential: idToken({ sub: 'g-3', email: 'velha@ex.com' }) })).status, 409);
});

test('tokens inválidos são recusados', async () => {
  const no = async (cred, status = 401) => assert.equal((await call('POST', '/api/google', { credential: cred })).status, status);
  await no('abc');
  await no(idToken({ sub: 'x', email: 'x@ex.com' }, { key: other.privateKey }));      // assinado por outra chave
  await no(idToken({ sub: 'x', email: 'x@ex.com', aud: 'outro.apps.googleusercontent.com' }));
  await no(idToken({ sub: 'x', email: 'x@ex.com', iss: 'https://malvado.com' }));
  await no(idToken({ sub: 'x', email: 'x@ex.com', exp: Math.floor(Date.now() / 1000) - 600 }));
  await no(idToken({ sub: 'x', email: 'x@ex.com', email_verified: false }), 403);
  const [h, p] = idToken({ sub: 'x', email: 'x@ex.com' }).split('.');
  await no(`${h}.${p}.`);                                                                 // sem assinatura
  const none = b64({ alg: 'none', kid: 'k1' });
  await no(`${none}.${p}.`);
});
