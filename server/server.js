// Servidor de contas do Faves.
// Sem dependências externas: usa só módulos do Node (>= 22.5), com SQLite embutido.
//
// Variáveis de ambiente:
//   PORT             porta HTTP (padrão 3000)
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
import { DatabaseSync } from 'node:sqlite';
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

// ---------- banco ----------
if (DB_PATH !== ':memory:') fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL,
  username_lc TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL UNIQUE,
  pass TEXT NOT NULL,
  bio TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS states (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`);

const q = {
  userByLogin: db.prepare('SELECT * FROM users WHERE username_lc = ? OR email = ?'),
  userById: db.prepare('SELECT * FROM users WHERE id = ?'),
  taken: db.prepare('SELECT 1 FROM users WHERE username_lc = ? OR email = ?'),
  addUser: db.prepare('INSERT INTO users (username, username_lc, email, pass, created_at) VALUES (?, ?, ?, ?, ?)'),
  setBio: db.prepare('UPDATE users SET bio = ? WHERE id = ?'),
  setPass: db.prepare('UPDATE users SET pass = ? WHERE id = ?'),
  addSession: db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'),
  session: db.prepare('SELECT * FROM sessions WHERE token_hash = ?'),
  delSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
  delOtherSessions: db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?'),
  delExpired: db.prepare('DELETE FROM sessions WHERE expires_at < ?'),
  getState: db.prepare('SELECT data, updated_at FROM states WHERE user_id = ?'),
  putState: db.prepare(`INSERT INTO states (user_id, data, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`),
};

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
function newSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  q.addSession.run(sha(token), userId, now, now + SESSION_DAYS * 864e5);
  return token;
}
function auth(req) {
  const m = /^Bearer ([A-Za-z0-9_-]{20,})$/.exec(req.headers.authorization || '');
  if (!m) return null;
  const s = q.session.get(sha(m[1]));
  if (!s || s.expires_at < Date.now()) return null;
  const user = q.userById.get(s.user_id);
  return user ? { user, tokenHash: s.token_hash } : null;
}
setInterval(() => q.delExpired.run(Date.now()), 36e5).unref();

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
const publicUser = u => ({ username: u.username, email: u.email, bio: u.bio });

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
    const username = str(b.username).trim(), email = str(b.email).trim().toLowerCase(), password = str(b.password);
    if (!USER_RE.test(username)) throw new HttpError(400, 'Usuário: 3 a 20 caracteres, só letras, números, ponto e underline.');
    if (!EMAIL_RE.test(email) || email.length > 254) throw new HttpError(400, 'Digite um e-mail válido.');
    if (password.length < 8) throw new HttpError(400, 'A senha precisa ter pelo menos 8 caracteres.');
    if (password.length > 200) throw new HttpError(400, 'Senha longa demais.');
    const pass = await hashPassword(password);
    let id;
    try {
      if (q.taken.get(username.toLowerCase(), email)) throw new HttpError(409, 'Usuário ou e-mail já cadastrado.');
      id = Number(q.addUser.run(username, username.toLowerCase(), email, pass, Date.now()).lastInsertRowid);
    } catch (e) {
      if (e instanceof HttpError) throw e;
      if (/UNIQUE/.test(e.message)) throw new HttpError(409, 'Usuário ou e-mail já cadastrado.');
      throw e;
    }
    let state = null;
    if (b.state && typeof b.state === 'object') {
      const now = Date.now();
      q.putState.run(id, JSON.stringify(b.state), now);
      state = { data: b.state, updatedAt: now };
    }
    return [201, { token: newSession(id), user: publicUser(q.userById.get(id)), state }];
  },

  'POST /api/login': async (req) => {
    const b = await readJson(req);
    const login = str(b.login).trim().toLowerCase(), password = str(b.password);
    if (!login || !password) throw new HttpError(400, 'Preencha usuário e senha.');
    const ipKey = 'login-ip:' + ip(req), accKey = 'login-acc:' + login;
    if (limited(ipKey, 30, 9e5) || limited(accKey, 8, 9e5)) throw new HttpError(429, 'Muitas tentativas. Aguarde alguns minutos.');
    const user = q.userByLogin.get(login, login);
    const ok = await checkPassword(password.slice(0, 200), user ? user.pass : DUMMY_HASH);
    if (!user || !ok) throw new HttpError(401, 'Usuário ou senha incorretos.');
    clearLimit(accKey);
    const s = q.getState.get(user.id);
    return [200, { token: newSession(user.id), user: publicUser(user), state: s ? { data: JSON.parse(s.data), updatedAt: s.updated_at } : null }];
  },

  'POST /api/logout': async (req) => {
    const a = auth(req);
    if (a) q.delSession.run(a.tokenHash);
    return [204];
  },

  'GET /api/me': async (req, a) => {
    const s = q.getState.get(a.user.id);
    return [200, { user: publicUser(a.user), state: s ? { data: JSON.parse(s.data), updatedAt: s.updated_at } : null }];
  },

  'PUT /api/me': async (req, a) => {
    const b = await readJson(req);
    if (typeof b.bio === 'string') q.setBio.run(b.bio.slice(0, 160), a.user.id);
    return [200, { user: publicUser(q.userById.get(a.user.id)) }];
  },

  'PUT /api/state': async (req, a) => {
    const b = await readJson(req);
    if (!b.data || typeof b.data !== 'object' || Array.isArray(b.data)) throw new HttpError(400, 'Estado inválido.');
    const now = Date.now();
    q.putState.run(a.user.id, JSON.stringify(b.data), now);
    return [200, { updatedAt: now }];
  },

  'PUT /api/password': async (req, a) => {
    if (limited('pw:' + a.user.id, 8, 9e5)) throw new HttpError(429, 'Muitas tentativas. Aguarde alguns minutos.');
    const b = await readJson(req);
    const cur = str(b.current), next = str(b.next);
    if (!(await checkPassword(cur.slice(0, 200), a.user.pass))) throw new HttpError(403, 'A senha atual está errada.');
    if (next.length < 8) throw new HttpError(400, 'A nova senha precisa ter pelo menos 8 caracteres.');
    if (next.length > 200) throw new HttpError(400, 'Senha longa demais.');
    q.setPass.run(await hashPassword(next), a.user.id);
    q.delOtherSessions.run(a.user.id, a.tokenHash); // sai dos outros aparelhos
    return [204];
  },
};
const PUBLIC = new Set(['POST /api/signup', 'POST /api/login', 'POST /api/logout']);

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
  const { pathname } = new URL(req.url, 'http://x');
  if (!pathname.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'Método não permitido.' });
    return serveStatic(req, res, pathname);
  }
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (pathname === '/api/health') return send(res, 200, { ok: true });
  const key = `${req.method} ${pathname}`;
  const fn = routes[key];
  if (!fn) return send(res, 404, { error: 'Rota não encontrada.' });
  try {
    let a = null;
    if (!PUBLIC.has(key)) { a = auth(req); if (!a) throw new HttpError(401, 'Sessão expirada. Entre de novo.'); }
    const [status, body] = await fn(req, a);
    send(res, status, body);
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.message });
    console.error(e);
    send(res, 500, { error: 'Erro no servidor.' });
  }
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  server.listen(PORT, () => console.log(`Faves rodando em http://localhost:${PORT}`));
}
