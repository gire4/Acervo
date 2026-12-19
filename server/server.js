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
//   TMDB_TOKEN       Chave do TMDB (Token de leitura v4 ou chave v3) para a busca ao vivo de filmes e séries.
//   GOOGLE_CLIENT_ID ID de cliente OAuth do Google (Google Cloud > Credenciais). Sem ele, o
//                    botão "Continuar com o Google" não aparece no site.
//   PIX_KEY          chave Pix que recebe os cafés (CPF, CNPJ, e-mail, celular +55... ou aleatória)
//   PIX_NAME         nome de quem recebe, como no banco (até 25 letras)
//   PIX_CITY         cidade de quem recebe (até 15 letras). Sem as três, a página de apoio avisa
//                    que o Pix ainda não foi configurado.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { openStore } from './store.js';
import { makeTmdb } from './tmdb.js';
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
const hasPassword = u => String(u.pass).startsWith('scrypt$');
const publicUser = u => ({ username: u.username, displayName: u.display_name || u.username, email: u.email, bio: u.bio, hasPassword: hasPassword(u), google: !!u.google_sub });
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
  const topIds = Object.values(top).flatMap(v => (Array.isArray(v) ? v.slice(0, 5) : [])).map(String);
  const ids = new Set([...Object.keys(lib), ...cols.flatMap(c => c.it), ...topIds]);
  const cat = (Array.isArray(d.cat) ? d.cat : []).filter(x => obj(x) && ids.has(x.id)).slice(0, 2000)
    .map(x => ({ id: x.id, t: x.t, y: x.y, p: x.p, h: x.h, b: x.b, g: x.g, d: x.d }));
  return { username: u.username, displayName: u.display_name || u.username, bio: u.bio,
    lib, cols, cat, pf: obj(d.pf) || {}, following: Array.isArray(d.fol) ? d.fol.length : 0 };
}

// ---------- HTTP ----------
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

// ---------- login com o Google ----------
// O site recebe do Google um "ID token" (JWT assinado). Aqui conferimos a assinatura com as
// chaves públicas do Google, para quem ele foi emitido (o nosso ID de cliente) e a validade.
const TMDB = makeTmdb({ token: process.env.TMDB_TOKEN, base: process.env.TMDB_BASE || undefined });
const tmdbType = v => (v === 'tv' || v === 'serie' ? 'tv' : 'movie');
async function tmdbCall(req, fn) {
  if (!TMDB.on) throw new HttpError(503, 'A busca no TMDB ainda não está configurada no servidor.');
  if (limited('tmdb:' + ip(req), 120, 60e3)) throw new HttpError(429, 'Muitas buscas seguidas. Espere um pouco.');
  try { return [200, await fn()]; }
  catch (e) { if (e instanceof HttpError) throw e; console.error('TMDB:', e.message); throw new HttpError(502, 'O TMDB não respondeu agora. Tente de novo.'); }
}
const pageNum = v => Math.min(Math.max(parseInt(v, 10) || 1, 1), 500);
const GOOGLE_IDS = (process.env.GOOGLE_CLIENT_ID || '').split(',').map(s => s.trim()).filter(Boolean);
// ---------- Pix do "Me pague um café" ----------
const ascii = (v, n) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9 .,-]/g, '').replace(/\s+/g, ' ').trim().slice(0, n);
export function pixConfig(env) {
  let k = String(env.PIX_KEY || '').trim();
  const name = ascii(env.PIX_NAME, 25), city = ascii(env.PIX_CITY, 15);
  if (!k || !name || !city) return null;
  if (/^[\d.\-/]+$/.test(k) && [11, 14].includes(k.replace(/\D/g, '').length)) k = k.replace(/\D/g, '');        // CPF ou CNPJ
  else if (/^\+?[\d\s()-]+$/.test(k)) { const d = k.replace(/\D/g, ''); k = '+' + (d.startsWith('55') ? d : '55' + d); } // celular
  else k = k.toLowerCase();
  const ok = /^\d{11}$|^\d{14}$/.test(k) || /^\+55\d{10,11}$/.test(k) || (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(k) && k.length <= 77)
    || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(k);
  if (!ok) { console.error('PIX_KEY em formato não reconhecido: a página de apoio fica sem Pix.'); return null; }
  return { k, n: name, c: city };
}
const PIX = pixConfig(process.env);
const GOOGLE_ISS = ['accounts.google.com', 'https://accounts.google.com'];
let gKeys = null, gKeysExp = 0;
export function _testGoogle(keys, ids) { gKeys = keys; gKeysExp = Infinity; GOOGLE_IDS.splice(0, GOOGLE_IDS.length, ...ids); }
async function googleKeys(force) {
  if (!force && gKeys && gKeysExp > Date.now()) return gKeys;
  if (gKeysExp === Infinity) return gKeys;
  let r;
  try { r = await fetch('https://www.googleapis.com/oauth2/v3/certs'); } catch { r = null; }
  if (!r || !r.ok) throw new HttpError(502, 'Não foi possível falar com o Google. Tente de novo.');
  const j = await r.json(), m = /max-age=(\d+)/.exec(r.headers.get('cache-control') || '');
  gKeys = Array.isArray(j.keys) ? j.keys : [];
  gKeysExp = Date.now() + Math.min(m ? Number(m[1]) : 3600, 86400) * 1000;
  return gKeys;
}
async function verifyGoogle(cred) {
  const bad = new HttpError(401, 'O login com o Google expirou ou é inválido. Tente de novo.');
  const parts = String(cred).split('.');
  if (parts.length !== 3) throw bad;
  let head, pay;
  try { head = JSON.parse(Buffer.from(parts[0], 'base64url')); pay = JSON.parse(Buffer.from(parts[1], 'base64url')); } catch { throw bad; }
  if (!head || head.alg !== 'RS256' || !pay) throw bad;
  let key = (await googleKeys()).find(k => k.kid === head.kid);
  if (!key) key = (await googleKeys(true)).find(k => k.kid === head.kid); // o Google troca as chaves de tempos em tempos
  if (!key) throw bad;
  let ok = false;
  try { ok = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), crypto.createPublicKey({ key, format: 'jwk' }), Buffer.from(parts[2], 'base64url')); } catch { ok = false; }
  const now = Date.now() / 1000;
  if (!ok || !GOOGLE_ISS.includes(pay.iss) || !GOOGLE_IDS.includes(pay.aud) || !(Number(pay.exp) > now - 60) || !pay.sub) throw bad;
  if (pay.email_verified !== true && pay.email_verified !== 'true') throw new HttpError(403, 'O e-mail dessa conta do Google ainda não foi verificado.');
  return { sub: String(pay.sub), email: str(pay.email).trim().toLowerCase(), name: str(pay.name) };
}
// sugestão de @ a partir do e-mail: "Luna.Pixel+x@gmail.com" vira "luna.pixel"
async function suggestHandle(email, name) {
  let base = fold(email.split('@')[0].split('+')[0] || name).replace(/[^a-z0-9._]/g, '').replace(/^[._]+|[._]+$/g, '').slice(0, 16);
  if (base.length < 3) base = (base + 'fave').slice(0, 16);
  if (!(await db.handleTaken(base))) return base;
  for (let i = 0; i < 30; i++) { const h = base + (Math.floor(Math.random() * 9000) + 100); if (!(await db.handleTaken(h))) return h; }
  return '';
}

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

  // o site pergunta o que está ligado (hoje: só o ID de cliente do Google, que é público)
  'GET /api/config': async () => [200, { google: GOOGLE_IDS[0] || null, pix: PIX, tmdb: TMDB.on }],
  'GET /api/tmdb/search': async (req, a, url) => {
    const q = str(url.searchParams.get('q')).trim().slice(0, 100);
    if (q.length < 2) throw new HttpError(400, 'Digite pelo menos 2 letras.');
    return tmdbCall(req, () => TMDB.search(tmdbType(url.searchParams.get('type')), q, pageNum(url.searchParams.get('page'))));
  },
  'GET /api/tmdb/discover': async (req, a, url) => {
    const sp = url.searchParams, year = str(sp.get('year')), sort = str(sp.get('sort')) || 'pop';
    if (year && !/^(18|19|20)\d{2}s?$/.test(year)) throw new HttpError(400, 'Ano inválido.');
    if (!['pop', 'new', 'old', 'top'].includes(sort)) throw new HttpError(400, 'Ordem inválida.');
    return tmdbCall(req, () => TMDB.discover(tmdbType(sp.get('type')), { year, genre: str(sp.get('genre')).slice(0, 40), sort, p: pageNum(sp.get('page')) }));
  },
  'GET /api/tmdb/item': async (req, a, url) => {
    const id = str(url.searchParams.get('id'));
    if (!/^\d{1,9}$/.test(id)) throw new HttpError(400, 'Obra inválida.');
    return tmdbCall(req, () => TMDB.item(tmdbType(url.searchParams.get('type')), id));
  },

  // entrar ou criar conta com o Google
  'POST /api/google': async (req) => {
    if (!GOOGLE_IDS.length) throw new HttpError(503, 'O login com o Google ainda não foi configurado.');
    if (limited('google:' + ip(req), 30, 9e5)) throw new HttpError(429, 'Muitas tentativas. Aguarde alguns minutos.');
    const b = await readJson(req);
    const g = await verifyGoogle(str(b.credential).slice(0, 8192));
    const loginWith = async user => {
      const s = await db.getState(user.id);
      return [200, { token: await newSession(user.id), user: publicUser(user), state: s ? { data: JSON.parse(s.data), updatedAt: s.updated_at } : null }];
    };
    let user = await db.userByGoogle(g.sub);
    if (user) return loginWith(user);
    // já existe conta com esse e-mail: liga o Google a ela (o Google confirmou que o e-mail é da pessoa)
    user = g.email ? await db.userByEmail(g.email) : null;
    if (user) {
      if (user.google_sub) throw new HttpError(409, 'Esse e-mail já está ligado a outra conta do Google.');
      await db.setGoogle(user.id, g.sub);
      return loginWith(await db.userById(user.id));
    }
    // conta nova: primeiro a pessoa escolhe o @
    if (!g.email) throw new HttpError(400, 'A conta do Google não informou um e-mail.');
    const nameOk = n => n.replace(new RegExp(BAD_NAME.source, 'g'), '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (b.username === undefined) return [200, { needUsername: true, suggestion: await suggestHandle(g.email, g.name), name: nameOk(g.name), email: g.email }];
    const username = cleanHandle(b.username);
    if (!USER_RE.test(username)) throw new HttpError(400, 'Usuário: 3 a 20 caracteres, só letras, números, ponto e underline.');
    const displayName = b.displayName ? checkName(b.displayName) : (nameOk(g.name) || username);
    let id;
    try {
      if (await db.handleTaken(username)) throw new HttpError(409, 'Esse @ já está em uso. Escolha outro.');
      id = await db.addUser(username, username, g.email, 'google$', Date.now(), displayName, searchKey(username, displayName));
      await db.setGoogle(id, g.sub);
    } catch (e) {
      if (e instanceof HttpError) throw e;
      if (/UNIQUE|duplicate key/i.test(e.message)) throw new HttpError(409, 'Esse @ ou e-mail já está em uso.');
      throw e;
    }
    let state = null;
    if (b.state && typeof b.state === 'object' && !Array.isArray(b.state)) {
      const now = Date.now();
      await db.putState(id, JSON.stringify(b.state), now);
      state = { data: b.state, updatedAt: now };
    }
    return [201, { token: await newSession(id), user: publicUser(await db.userById(id)), state }];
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
    // quem entrou só com o Google ainda não tem senha: pode criar uma sem a atual
    if (hasPassword(a.user) && !(await checkPassword(cur.slice(0, 200), a.user.pass))) throw new HttpError(403, 'A senha atual está errada.');
    if (next.length < 8) throw new HttpError(400, 'A nova senha precisa ter pelo menos 8 caracteres.');
    if (next.length > 200) throw new HttpError(400, 'Senha longa demais.');
    await db.setPass(await hashPassword(next), a.user.id);
    await db.delOtherSessions(a.user.id, a.tokenHash); // sai dos outros aparelhos
    return [204];
  },
};

// ---------- atividade de todos os perfis (aba "Atividade" do site) ----------
// Monta a lista a partir das estantes salvas: resenhas, registros (visto/concluído) e favoritos.
// Curtidas vêm do campo lk de cada estante, com chaves "@usuario:chave-da-resenha".
const FEED_USERS = 400, FEED_MAX = 300, FEED_TTL = 30000;
const AVATAR_RE = /^data:image\/(png|jpeg|jpg|gif|webp);base64,([A-Za-z0-9+/=]+)$/;
const GIF_RE = /^https:\/\/(media\d?\.giphy\.com|i\.giphy\.com|media\.tenor\.com|c\.tenor\.com)\/[^\s'"()<>\\]+$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const LOG_VERBS = new Set(['assistiu', 'concluiu']);
let feedCache = null, feedLikes = {};
async function getFeed() {
  if (!feedCache || feedCache.at + FEED_TTL < Date.now()) feedCache = buildFeed(await db.recentStates(FEED_USERS));
  return feedCache;
}
const avTag = av => crypto.createHash('sha1').update(av).digest('base64url').slice(0, 10);
export function buildFeed(rows) {
  const ev = [], users = {}, cat = {}, likes = {};
  for (const row of rows) {
    let d; try { d = obj(JSON.parse(row.data)); } catch { d = null; }
    if (!d) continue;
    const h = String(row.username).toLowerCase();
    const lk = obj(d.lk) || {};
    for (const k of Object.keys(lk)) { const m = /^@([a-z0-9._]{3,20}):(.{1,80})$/.exec(k); if (m && m[1] !== h) likes[k] = (likes[k] || 0) + 1; }
    const lib = obj(d.lib) || {}, rev = obj(d.rev) || {}, mine = [];
    const cats = new Map((Array.isArray(d.cat) ? d.cat : []).filter(x => obj(x) && typeof x.id === 'string').map(x => [x.id, x]));
    const okId = id => typeof id === 'string' && id.length <= 80;
    const revDays = new Set();
    for (const [id, list] of Object.entries(rev)) {
      if (!okId(id) || !Array.isArray(list)) continue;
      for (const r of list) {
        if (!obj(r) || r.u !== 'me' || !str(r.t).trim()) continue;
        const k = str(r.k).slice(0, 80), m = /^me(\d{12,14})$/.exec(k);
        const ts = m ? Number(m[1]) : DAY_RE.test(str(r.d)) ? Date.parse(r.d + 'T12:00:00Z') : 0;
        if (!ts) continue;
        if (DAY_RE.test(str(r.d))) revDays.add(id + '|' + r.d);
        mine.push({ t: 'review', id, ts, r: Math.max(0, Math.min(5, r.r | 0)), x: str(r.t).slice(0, 1500), k, d: DAY_RE.test(str(r.d)) ? r.d : '', e: r.e ? 1 : 0 });
      }
    }
    const logged = new Set();
    for (const a of (Array.isArray(d.act) ? d.act : []).slice(0, 400)) {
      if (!obj(a) || a.u !== 'me' || !okId(a.id) || typeof a.ts !== 'number' || a.x) continue;
      const t = LOG_VERBS.has(a.t) ? 'log' : a.t === 'favoritou' ? 'fav' : null;
      if (!t) continue;
      if (t === 'log') logged.add(a.id);
      const l = obj(lib[a.id]) || {};
      mine.push({ t, id: a.id, ts: a.ts, r: t === 'log' ? Math.max(0, Math.min(5, (a.r || l.r) | 0)) : 0, d: t === 'log' && DAY_RE.test(str(l.d)) ? l.d : '' });
    }
    for (const [id, l] of Object.entries(lib)) {
      if (!okId(id) || !obj(l) || l.s !== 'done' || !DAY_RE.test(str(l.d)) || logged.has(id) || revDays.has(id + '|' + l.d)) continue;
      mine.push({ t: 'log', id, ts: Date.parse(l.d + 'T12:00:00Z'), r: Math.max(0, Math.min(5, l.r | 0)), d: l.d });
    }
    if (!mine.length) continue;
    mine.sort((a, b) => b.ts - a.ts);
    for (const e of mine.slice(0, 60)) {
      e.u = h; ev.push(e);
      const c = cats.get(e.id);
      if (c && !cat[e.id]) cat[e.id] = { id: c.id, t: c.t, y: c.y, p: c.p, h: c.h, b: c.b, g: c.g };
    }
    const pf = obj(d.pf) || {}, av = str(pf.av);
    users[h] = { n: row.display_name || row.username, h: row.username, av: AVATAR_RE.test(av) ? avTag(av) : GIF_RE.test(av) ? av : '' };
  }
  ev.sort((a, b) => b.ts - a.ts);
  const out = ev.slice(0, FEED_MAX);
  for (const e of out) if (e.t === 'review') e.n = likes['@' + e.u + ':' + e.k] || 0;
  const used = new Set(out.map(e => e.u)), ids = new Set(out.map(e => e.id));
  feedLikes = likes;
  return { events: out, users: Object.fromEntries(Object.entries(users).filter(([k]) => used.has(k))), cat: Object.values(cat).filter(c => ids.has(c.id)), at: Date.now() };
}
routes['GET /api/feed'] = async (req) => {
  if (limited('feed:' + ip(req), 60, 6e4)) throw new HttpError(429, 'Muitas consultas. Aguarde um pouco.');
  const f = await getFeed(), cc = {};
  for (const x of await db.commentCounts()) cc[x.review_user + ':' + x.review_key] = Number(x.n);
  return [200, { ...f, events: f.events.map(e => (e.t === 'review' ? { ...e, c: cc[e.u + ':' + e.k] || 0 } : e)) }];
};

// ---------- uma avaliação aberta, com comentários ----------
const avOf = data => { let av = ''; try { av = str((obj(obj(JSON.parse(data)) && JSON.parse(data).pf) || {}).av); } catch { av = ''; } return AVATAR_RE.test(av) ? avTag(av) : GIF_RE.test(av) ? av : ''; };
async function findReview(handle, key) {
  const u = await db.userByHandle(cleanHandle(handle));
  if (!u || !/^me\d{6,14}$|^me-?\d{1,12}$/.test(str(key))) return null;
  const s = await db.getState(u.id);
  let d = null; try { d = obj(JSON.parse(s.data)); } catch { d = null; }
  if (!d) return null;
  for (const [id, list] of Object.entries(obj(d.rev) || {})) {
    if (!Array.isArray(list)) continue;
    const r = list.find(x => obj(x) && x.u === 'me' && x.k === key && str(x.t).trim());
    if (!r) continue;
    const c = (Array.isArray(d.cat) ? d.cat : []).find(x => obj(x) && x.id === id);
    const l = obj(obj(d.lib) && d.lib[id]) || {};
    const m = /^me(\d{12,14})$/.exec(key);
    return { u, review: { id, x: str(r.t).slice(0, 5000), r: Math.max(0, Math.min(5, r.r | 0)), d: DAY_RE.test(str(r.d)) ? r.d : '', e: r.e ? 1 : 0, ts: m ? Number(m[1]) : 0, f: l.f ? 1 : 0 },
      cat: c ? { id: c.id, t: c.t, y: c.y, p: c.p, h: c.h, b: c.b, g: c.g } : null, av: avOf(s.data) };
  }
  return null;
}
const pubComment = c => ({ id: c.id, u: c.username, n: c.display_name || c.username, av: avOf(c.data || ''), x: c.body, ts: Number(c.created_at) });
routes['GET /api/review'] = async (req, a, url) => {
  if (limited('review:' + ip(req), 120, 6e4)) throw new HttpError(429, 'Muitas consultas. Aguarde um pouco.');
  const h = cleanHandle(url.searchParams.get('u')), k = str(url.searchParams.get('k')).slice(0, 40);
  const f = await findReview(h, k);
  if (!f) throw new HttpError(404, 'Essa avaliação não existe mais.');
  await getFeed();
  const lk = feedLikes['@' + f.u.username_lc + ':' + k] || 0;
  return [200, { review: { ...f.review, k, u: f.u.username, n: f.u.display_name || f.u.username, av: f.av, likes: lk }, cat: f.cat, comments: (await db.comments(f.u.username_lc, k)).map(pubComment) }];
};
routes['POST /api/comments'] = async (req, a) => {
  if (limited('comment:' + a.user.id, 20, 6e4)) throw new HttpError(429, 'Você comentou muitas vezes seguidas. Aguarde um pouco.');
  const b = await readJson(req);
  const text = str(b.t).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/\n{3,}/g, '\n\n').trim();
  if (!text) throw new HttpError(400, 'Escreva um comentário.');
  if (text.length > 1000) throw new HttpError(400, 'O comentário pode ter até 1000 caracteres.');
  const f = await findReview(b.u, str(b.k).slice(0, 40));
  if (!f) throw new HttpError(404, 'Essa avaliação não existe mais.');
  const now = Date.now(), id = await db.addComment(f.u.username_lc, str(b.k), a.user.id, text, now);
  const s = await db.getState(a.user.id);
  return [201, { comment: pubComment({ id, body: text, created_at: now, username: a.user.username, display_name: a.user.display_name, data: s ? s.data : '' }) }];
};
routes['DELETE /api/comments'] = async (req, a, url) => {
  const c = await db.commentById(Number(url.searchParams.get('id')) || 0);
  if (!c) return [204, undefined];
  if (Number(c.author_id) !== a.user.id && c.review_user !== a.user.username_lc) throw new HttpError(403, 'Você só pode apagar os seus comentários ou os da sua avaliação.');
  await db.delComment(c.id);
  return [204, undefined];
};
export function _clearFeedCache() { feedCache = null; }
// foto de perfil como imagem (a lista de atividade não carrega as fotos em base64)
async function serveAvatar(req, res, url) {
  if (limited('avatar:' + ip(req), 600, 6e4)) return send(res, 429, { error: 'Muitas consultas.' });
  const u = await db.userByHandle(cleanHandle(url.searchParams.get('u')));
  const s = u && await db.getState(u.id);
  let av = ''; try { av = str((obj(JSON.parse(s.data).pf) || {}).av); } catch { av = ''; }
  const m = AVATAR_RE.exec(av);
  if (!m) return send(res, 404, { error: 'Sem foto.' });
  const buf = Buffer.from(m[2], 'base64');
  res.writeHead(200, { 'Content-Type': 'image/' + (m[1] === 'jpg' ? 'jpeg' : m[1]), 'Content-Length': buf.length, 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'cross-origin' });
  res.end(req.method === 'HEAD' ? undefined : buf);
}
const PUBLIC = new Set(['POST /api/signup', 'POST /api/login', 'POST /api/google', 'GET /api/config', 'POST /api/logout', 'GET /api/handle', 'GET /api/search', 'GET /api/profile', 'GET /api/feed', 'GET /api/review', 'GET /api/tmdb/search', 'GET /api/tmdb/discover', 'GET /api/tmdb/item']);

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
  if (pathname === '/api/avatar' && (req.method === 'GET' || req.method === 'HEAD')) {
    try { return await serveAvatar(req, res, url); } catch (e) { console.error(hideUrls(e && e.stack || e)); return send(res, 500, { error: 'Erro no servidor.' }); }
  }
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
