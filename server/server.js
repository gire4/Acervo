// Servidor de contas do Faves.
// Node >= 22.5. Banco: Postgres (com DATABASE_URL) ou o SQLite que vem no Node.
//
// Variáveis de ambiente:
//   PORT             porta HTTP (padrão 3000)
//   DATABASE_URL     endereço de um banco Postgres (ex.: Neon). Se vazio, usa SQLite.
//   DB_PATH          arquivo do banco SQLite (padrão server/data/faves.db)
//   ALLOWED_ORIGINS  sites que podem chamar a API de outro domínio, separados por vírgula
//                    (ex.: https://gire4.github.io). Não precisa se o site for servido por aqui.
//   STATIC_DIR       pasta do site servida em / (padrão: a pasta acima de server/)
//   TRUST_PROXY      "1" se o servidor roda atrás de um proxy (Render, Fly, Railway...)

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { openStore } from './store.js';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const DB_PATH = process.env.DB_PATH || path.join(HERE, 'data', 'faves.db');
const STATIC_DIR = path.resolve(process.env.STATIC_DIR || path.join(HERE, '..'));
const ALLOWED = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);
const TRUST_PROXY = process.env.TRUST_PROXY === '1';

const SESSION_DAYS = 30;
const MAX_BODY = 8 * 1024 * 1024; // a estante pode ter fotos em base64
const scrypt = promisify(crypto.scrypt);

// busca ignora acentos e maiúsculas: "João" acha com "joao"
const fold = v => String(v == null ? '' : v).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const searchKey = (username, name) => fold(`${username} ${name || ''}`);

// ---------- banco ----------
// O servidor liga mesmo se o banco falhar, e tenta de novo a cada 10 s.
// Assim /api/health mostra o erro em vez de o serviço cair.
let db = null, dbError = null;
const hideUrls = t => String(t).replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[endereço oculto]');
export const ready = (async () => {
  for (;;) {
    try {
      db = await openStore({ databaseUrl: process.env.DATABASE_URL, dbPath: DB_PATH });
      // contas antigas ganham a chave de busca sem acento
      for (const u of await db.missingKeys()) await db.setKey(u.id, searchKey(u.username, u.display_name));
      dbError = null;
      console.log(`Banco conectado (${db.kind})`);
      return;
    } catch (e) {
      dbError = hideUrls(`${e.code ? e.code + ': ' : ''}${e.message}`);
      console.error('Falha ao conectar no banco:', dbError);
      await new Promise(r => setTimeout(r, 10000).unref());
    }
  }
})();
export const getDb = () => db;
process.on('unhandledRejection', e => console.error('Erro não tratado:', hideUrls(e && e.message || e)));

// ---------- senhas e sessões ----------
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw.normalize('NFKC'), salt, 64);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}
async function checkPassword(pw, stored) {
  const [alg, s, h] = String(stored).split('$');
  if (alg !== 'scrypt' || !s || !h) return false;
  const want = Buffer.from(h, 'base64');
  const got = await scrypt(pw.normalize('NFKC'), Buffer.from(s, 'base64'), want.length);
  return crypto.timingSafeEqual(got, want);
}
// usado quando o usuário não existe, para a resposta levar o mesmo tempo
const DUMMY_HASH = await hashPassword(crypto.randomBytes(12).toString('hex'));

const sha = t => crypto.createHash('sha256').update(t).digest('hex');
async function newSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  await db.addSession(sha(token), userId, now, now + SESSION_DAYS * 864e5);
  return token;
}
async function auth(req) {
  const m = /^Bearer ([A-Za-z0-9_-]{20,})$/.exec(req.headers.authorization || '');
  if (!m) return null;
  const s = await db.session(sha(m[1]));
  if (!s || s.expires_at < Date.now()) return null;
  const user = await db.userById(s.user_id);
  return user ? { user, tokenHash: s.token_hash } : null;
}
setInterval(() => db && db.delExpired(Date.now()).catch(e => console.error(hideUrls(e.message))), 36e5).unref();

// ---------- limite de tentativas ----------
const hits = new Map();
function limited(key, max, windowMs) {
  const now = Date.now();
  const h = hits.get(key);
  if (!h || h.reset < now) { hits.set(key, { n: 1, reset: now + windowMs }); return false; }
  h.n++;
  return h.n > max;
}
function clearLimit(key) { hits.delete(key); }
setInterval(() => { const now = Date.now(); for (const [k, h] of hits) if (h.reset < now) hits.delete(k); }, 6e5).unref();

// ---------- validação ----------
const USER_RE = /^[a-z0-9._]{3,20}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const publicUser = u => ({ username: u.username, displayName: u.display_name || u.username, email: u.email, bio: u.bio });
// nome de exibição: 1 a 40 caracteres, sem símbolos que poderiam virar código na página
const BAD_NAME = /[<>"'`&\\\u0000-\u001f\u007f]/;
function checkName(v) {
  const n = str(v).normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!n) throw new HttpError(400, 'Digite um nome de exibição.');
  if (n.length > 40) throw new HttpError(400, 'O nome de exibição pode ter até 40 caracteres.');
  if (BAD_NAME.test(n)) throw new HttpError(400, 'O nome de exibição não pode ter < > " \' ` & ou \\.');
  return n;
}
const cleanHandle = v => str(v).trim().replace(/^@/, '').toLowerCase();
const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);
// parte pública da estante: nada de e-mail, moedas, coleções privadas ou envios
function publicProfile(u, data) {
  const d = obj(data) || {};
  const lib = obj(d.lib) || {};
  const cols = (Array.isArray(d.cols) ? d.cols : []).filter(c => obj(c) && c.o === 'me' && c.p === 'pub').slice(0, 100)
    .map(c => ({ id: str(c.id).slice(0, 40), n: str(c.n).slice(0, 80), d: str(c.d).slice(0, 300), it: (Array.isArray(c.it) ? c.it : []).map(String).slice(0, 500) }));
  const top = obj(obj(d.pf) && d.pf.top) || {};
  const topIds = Object.values(top).flatMap(v => (Array.isArray(v) ? v.slice(0, 10) : [])).map(String);
  const ids = new Set([...Object.keys(lib), ...cols.flatMap(c => c.it), ...topIds]);
  const cat = (Array.isArray(d.cat) ? d.cat : []).filter(x => obj(x) && ids.has(x.id)).slice(0, 2000)
    .map(x => ({ id: x.id, t: x.t, y: x.y, p: x.p, h: x.h, b: x.b, g: x.g, d: x.d }));
  return { username: u.username, displayName: u.display_name || u.username, bio: u.bio,
    lib, cols, cat, pf: obj(d.pf) || {}, following: Array.isArray(d.fol) ? d.fol.length : 0 };
}

// ---------- HTTP ----------
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

function ip(req) {
  if (TRUST_PROXY) { const f = req.headers['x-forwarded-for']; if (f) return f.split(',')[0].trim(); }
  return req.socket.remoteAddress || '?';
}
function cors(req, res) {
  const o = req.headers.origin;
  if (o && ALLOWED.includes(o)) {
    res.setHeader('Access-Control-Allow-Origin', o);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '600');
  }
}
function send(res, status, body) {
  const s = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(s);
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return reject(new HttpError(415, 'Envie JSON.'));
    let size = 0; const parts = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new HttpError(413, 'Dados grandes demais.')); req.destroy(); return; }
      parts.push(c);
    });
    req.on('end', () => {
      try { const v = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}'); if (v && typeof v === 'object' && !Array.isArray(v)) resolve(v); else reject(new HttpError(400, 'JSON inválido.')); }
      catch { reject(new HttpError(400, 'JSON inválido.')); }
    });
    req.on('error', reject);
  });
}
const str = v => (typeof v === 'string' ? v : '');

// ---------- rotas da API ----------
const routes = {
  'POST /api/signup': async (req) => {
    if (limited('signup:' + ip(req), 10, 36e5)) throw new HttpError(429, 'Muitas contas criadas daqui. Tente mais tarde.');
    const b = await readJson(req);
    const username = cleanHandle(b.username), email = str(b.email).trim().toLowerCase(), password = str(b.password);
    if (!USER_RE.test(username)) throw new HttpError(400, 'Usuário: 3 a 20 caracteres, só letras, números, ponto e underline.');
    if (!EMAIL_RE.test(email) || email.length > 254) throw new HttpError(400, 'Digite um e-mail válido.');
    if (password.length < 8) throw new HttpError(400, 'A senha precisa ter pelo menos 8 caracteres.');
    if (password.length > 200) throw new HttpError(400, 'Senha longa demais.');
    const displayName = b.displayName === undefined ? username : checkName(b.displayName);
    const pass = await hashPassword(password);
    let id;
    try {
      if (await db.taken(username.toLowerCase(), email)) throw new HttpError(409, (await db.handleTaken(username)) ? 'Esse @ já está em uso. Escolha outro.' : 'Esse e-mail já está cadastrado.');
      id = await db.addUser(username, username, email, pass, Date.now(), displayName, searchKey(username, displayName));
    } catch (e) {
      if (e instanceof HttpError) throw e;
      if (/UNIQUE|duplicate key/i.test(e.message)) throw new HttpError(409, 'Esse @ ou e-mail já está em uso.');
      throw e;
    }
    let state = null;
    if (b.state && typeof b.state === 'object') {
      const now = Date.now();
      await db.putState(id, JSON.stringify(b.state), now);
      state = { data: b.state, updatedAt: now };
    }
    return [201, { token: await newSession(id), user: publicUser(await db.userById(id)), state }];
  },

  'POST /api/login': async (req) => {
    const b = await readJson(req);
    const login = cleanHandle(b.login), password = str(b.password);
    if (!login || !password) throw new HttpError(400, 'Preencha usuário e senha.');
    const ipKey = 'login-ip:' + ip(req), accKey = 'login-acc:' + login;
    if (limited(ipKey, 30, 9e5) || limited(accKey, 8, 9e5)) throw new HttpError(429, 'Muitas tentativas. Aguarde alguns minutos.');
    const user = await db.userByLogin(login);
    const ok = await checkPassword(password.slice(0, 200), user ? user.pass : DUMMY_HASH);
    if (!user || !ok) throw new HttpError(401, 'Usuário ou senha incorretos.');
    clearLimit(accKey);
    const s = await db.getState(user.id);
    return [200, { token: await newSession(user.id), user: publicUser(user), state: s ? { data: JSON.parse(s.data), updatedAt: s.updated_at } : null }];
  },

  'POST /api/logout': async (req) => {
    const a = await auth(req);
    if (a) await db.delSession(a.tokenHash);
    return [204];
  },

  'GET /api/me': async (req, a) => {
    const s = await db.getState(a.user.id);
    return [200, { user: publicUser(a.user), state: s ? { data: JSON.parse(s.data), updatedAt: s.updated_at } : null }];
  },

  'PUT /api/me': async (req, a) => {
    const b = await readJson(req);
    if (typeof b.bio === 'string') await db.setBio(b.bio.slice(0, 160), a.user.id);
    if (b.displayName !== undefined) { const dn = checkName(b.displayName); await db.setDisplayName(dn, a.user.id, searchKey(a.user.username, dn)); }
    return [200, { user: publicUser(await db.userById(a.user.id)) }];
  },

  'PUT /api/state': async (req, a) => {
    const b = await readJson(req);
    if (!b.data || typeof b.data !== 'object' || Array.isArray(b.data)) throw new HttpError(400, 'Estado inválido.');
    const now = Date.now();
    await db.putState(a.user.id, JSON.stringify(b.data), now);
    return [200, { updatedAt: now }];
  },

  // o @ está livre?
  'GET /api/handle': async (req, a, url) => {
    if (limited('handle:' + ip(req), 120, 6e4)) throw new HttpError(429, 'Muitas consultas. Aguarde um pouco.');
    const h = cleanHandle(url.searchParams.get('u'));
    if (!USER_RE.test(h)) return [200, { handle: h, valid: false, available: false }];
    return [200, { handle: h, valid: true, available: !(await db.handleTaken(h)) }];
  },

  'GET /api/search': async (req, a, url) => {
    if (limited('search:' + ip(req), 120, 6e4)) throw new HttpError(429, 'Muitas buscas. Aguarde um pouco.');
    const q = fold(str(url.searchParams.get('q')).trim().replace(/^@/, '')).replace(/\s+/g, ' ').slice(0, 40);
    if (q.length < 2) return [200, { users: [] }];
    const like = '%' + q.replace(/[\\%_]/g, m => '\\' + m) + '%';
    const rows = await db.search(like, 8);
    return [200, { users: rows.map(r => ({ username: r.username, displayName: r.display_name || r.username, bio: str(r.bio).slice(0, 80) })) }];
  },

  'GET /api/profile': async (req, a, url) => {
    if (limited('profile:' + ip(req), 120, 6e4)) throw new HttpError(429, 'Muitas consultas. Aguarde um pouco.');
    const u = await db.userByHandle(cleanHandle(url.searchParams.get('u')));
    if (!u) throw new HttpError(404, 'Perfil não encontrado.');
    const s = await db.getState(u.id);
    return [200, { profile: publicProfile(u, s ? JSON.parse(s.data) : null) }];
  },

  'PUT /api/password': async (req, a) => {
    if (limited('pw:' + a.user.id, 8, 9e5)) throw new HttpError(429, 'Muitas tentativas. Aguarde alguns minutos.');
    const b = await readJson(req);
    const cur = str(b.current), next = str(b.next);
    if (!(await checkPassword(cur.slice(0, 200), a.user.pass))) throw new HttpError(403, 'A senha atual está errada.');
    if (next.length < 8) throw new HttpError(400, 'A nova senha precisa ter pelo menos 8 caracteres.');
    if (next.length > 200) throw new HttpError(400, 'Senha longa demais.');
    await db.setPass(await hashPassword(next), a.user.id);
    await db.delOtherSessions(a.user.id, a.tokenHash); // sai dos outros aparelhos
    return [204];
  },
};
const PUBLIC = new Set(['POST /api/signup', 'POST /api/login', 'POST /api/logout', 'GET /api/handle', 'GET /api/search', 'GET /api/profile']);

// ---------- arquivos do site ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.json': 'application/json; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp' };
function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { return send(res, 400, { error: 'Endereço inválido.' }); }
  if (rel.endsWith('/')) rel += 'index.html';
  const parts = rel.split('/').filter(Boolean);
  // nada de arquivos ocultos (.git, .env) nem do código do servidor
  if (parts.some(p => p.startsWith('.')) || ['server', 'scripts'].includes(parts[0])) return send(res, 404, { error: 'Não encontrado.' });
  const file = path.resolve(STATIC_DIR, ...parts);
  if (!file.startsWith(STATIC_DIR + path.sep) || !TYPES[path.extname(file)]) return send(res, 404, { error: 'Não encontrado.' });
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, { error: 'Não encontrado.' });
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)], 'Content-Length': st.size, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

// ---------- servidor ----------
export const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'), { pathname } = url;
  if (!pathname.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'Método não permitido.' });
    return serveStatic(req, res, pathname);
  }
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (pathname === '/api/health') return send(res, 200, { ok: !!db, banco: db ? db.kind : 'sem conexão', erro: dbError, temDatabaseUrl: !!process.env.DATABASE_URL, node: process.version });
  if (!db) return send(res, 503, { error: 'O servidor está sem conexão com o banco de dados. Tente de novo em instantes.' });
  const key = `${req.method} ${pathname}`;
  const fn = routes[key];
  if (!fn) return send(res, 404, { error: 'Rota não encontrada.' });
  try {
    let a = null;
    if (!PUBLIC.has(key)) { a = await auth(req); if (!a) throw new HttpError(401, 'Sessão expirada. Entre de novo.'); }
    const [status, body] = await fn(req, a, url);
    send(res, status, body);
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.message });
    console.error(hideUrls(e && e.stack || e));
    send(res, 500, { error: 'Erro no servidor.' });
  }
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  server.listen(PORT, () => console.log(`Faves rodando em http://localhost:${PORT}`));
}
