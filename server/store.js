// Banco de dados do Faves.
// Com DATABASE_URL (ex.: Neon), usa Postgres. Sem ela, usa um arquivo SQLite local.
import fs from 'node:fs';
import path from 'node:path';

const num = v => (v == null ? v : Number(v));
const row = r => r && { ...r, id: num(r.id), user_id: num(r.user_id), created_at: num(r.created_at), expires_at: num(r.expires_at), updated_at: num(r.updated_at) };

export async function openStore({ databaseUrl, dbPath }) {
  return databaseUrl ? openPostgres(databaseUrl) : openSqlite(dbPath);
}

async function openPostgres(url) {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: url, max: 5, idleTimeoutMillis: 30000, connectionTimeoutMillis: 20000 });
  pool.on('error', e => console.error('Postgres:', e.message));
  await pool.query(`
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  username TEXT NOT NULL,
  username_lc TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL UNIQUE,
  pass TEXT NOT NULL,
  bio TEXT NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS states (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data TEXT NOT NULL,
  updated_at BIGINT NOT NULL
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS search_key TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS google_sub TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS users_google ON users(google_sub);
CREATE TABLE IF NOT EXISTS comments (
  id SERIAL PRIMARY KEY,
  review_user TEXT NOT NULL,
  review_key TEXT NOT NULL,
  author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS comments_review ON comments(review_user, review_key);`);
  const one = async (sql, args) => row((await pool.query(sql, args)).rows[0]);
  const run = (sql, args) => pool.query(sql, args);
  return {
    kind: 'postgres',
    userByLogin: login => one('SELECT * FROM users WHERE username_lc = $1 OR email = $1', [login]),
    userById: id => one('SELECT * FROM users WHERE id = $1', [id]),
    userByEmail: e => one('SELECT * FROM users WHERE email = $1', [e]),
    userByGoogle: g => one('SELECT * FROM users WHERE google_sub = $1', [g]),
    setGoogle: (id, g) => run('UPDATE users SET google_sub = $1 WHERE id = $2', [g, id]),
    taken: async (ulc, email) => !!(await one('SELECT 1 AS x FROM users WHERE username_lc = $1 OR email = $2', [ulc, email])),
    addUser: async (u, ulc, email, pass, now, dn, key) => (await one('INSERT INTO users (username, username_lc, email, pass, created_at, display_name, search_key) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id', [u, ulc, email, pass, now, dn || '', key || ''])).id,
    missingKeys: async () => (await pool.query("SELECT id, username, display_name FROM users WHERE search_key = ''")).rows,
    setKey: (id, key) => run('UPDATE users SET search_key = $1 WHERE id = $2', [key, id]),
    userByHandle: h => one('SELECT * FROM users WHERE username_lc = $1', [h]),
    handleTaken: async h => !!(await one('SELECT 1 AS x FROM users WHERE username_lc = $1', [h])),
    search: async (like, limit) => (await pool.query(`SELECT username, display_name, bio FROM users
      WHERE search_key LIKE $1 ESCAPE '\\'
      ORDER BY (username_lc LIKE $1 ESCAPE '\\') DESC, username_lc LIMIT $2`, [like, limit])).rows,
    setDisplayName: (dn, id, key) => run('UPDATE users SET display_name = $1, search_key = $3 WHERE id = $2', [dn, id, key]),
    setBio: (bio, id) => run('UPDATE users SET bio = $1 WHERE id = $2', [bio, id]),
    setPass: (pass, id) => run('UPDATE users SET pass = $1 WHERE id = $2', [pass, id]),
    addSession: (h, uid, now, exp) => run('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES ($1,$2,$3,$4)', [h, uid, now, exp]),
    session: h => one('SELECT * FROM sessions WHERE token_hash = $1', [h]),
    delSession: h => run('DELETE FROM sessions WHERE token_hash = $1', [h]),
    delOtherSessions: (uid, h) => run('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [uid, h]),
    delExpired: now => run('DELETE FROM sessions WHERE expires_at < $1', [now]),
    getState: uid => one('SELECT data, updated_at FROM states WHERE user_id = $1', [uid]),
    addComment: async (ru, rk, aid, body, now) => (await one('INSERT INTO comments (review_user, review_key, author_id, body, created_at) VALUES ($1,$2,$3,$4,$5) RETURNING id', [ru, rk, aid, body, now])).id,
    comments: async (ru, rk) => (await pool.query('SELECT c.id, c.body, c.created_at, c.author_id, u.username, u.display_name, s.data FROM comments c JOIN users u ON u.id = c.author_id LEFT JOIN states s ON s.user_id = c.author_id WHERE c.review_user = $1 AND c.review_key = $2 ORDER BY c.created_at, c.id LIMIT 500', [ru, rk])).rows.map(row),
    commentById: id => one('SELECT * FROM comments WHERE id = $1', [id]),
    delComment: id => run('DELETE FROM comments WHERE id = $1', [id]),
    commentCounts: async () => (await pool.query('SELECT review_user, review_key, COUNT(*)::int AS n FROM comments GROUP BY review_user, review_key')).rows,
    recentStates: async limit => (await pool.query('SELECT u.username, u.display_name, s.data, s.updated_at FROM states s JOIN users u ON u.id = s.user_id ORDER BY s.updated_at DESC LIMIT $1', [limit])).rows,
    putState: (uid, data, now) => run(`INSERT INTO states (user_id, data, updated_at) VALUES ($1,$2,$3)
      ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`, [uid, data, now]),
    close: () => pool.end(),
  };
}

async function openSqlite(dbPath) {
  const { DatabaseSync } = await import('node:sqlite');
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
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
CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY,
  review_user TEXT NOT NULL,
  review_key TEXT NOT NULL,
  author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS comments_review ON comments(review_user, review_key);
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
);`);
  if (!db.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'display_name'))
    db.exec("ALTER TABLE users ADD COLUMN display_name TEXT NOT NULL DEFAULT ''");
  if (!db.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'search_key'))
    db.exec("ALTER TABLE users ADD COLUMN search_key TEXT NOT NULL DEFAULT ''");
  if (!db.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'google_sub'))
    db.exec('ALTER TABLE users ADD COLUMN google_sub TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_google ON users(google_sub)');
  const p = sql => db.prepare(sql);
  const s = {
    userByLogin: p('SELECT * FROM users WHERE username_lc = ? OR email = ?'),
    userById: p('SELECT * FROM users WHERE id = ?'),
    userByEmail: p('SELECT * FROM users WHERE email = ?'),
    userByGoogle: p('SELECT * FROM users WHERE google_sub = ?'),
    setGoogle: p('UPDATE users SET google_sub = ? WHERE id = ?'),
    taken: p('SELECT 1 FROM users WHERE username_lc = ? OR email = ?'),
    addUser: p('INSERT INTO users (username, username_lc, email, pass, created_at, display_name, search_key) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    missingKeys: p("SELECT id, username, display_name FROM users WHERE search_key = ''"),
    setKey: p('UPDATE users SET search_key = ? WHERE id = ?'),
    userByHandle: p('SELECT * FROM users WHERE username_lc = ?'),
    search: p(`SELECT username, display_name, bio FROM users
      WHERE search_key LIKE ?1 ESCAPE '\\'
      ORDER BY (username_lc LIKE ?1 ESCAPE '\\') DESC, username_lc LIMIT ?2`),
    setDisplayName: p('UPDATE users SET display_name = ?, search_key = ? WHERE id = ?'),
    setBio: p('UPDATE users SET bio = ? WHERE id = ?'),
    setPass: p('UPDATE users SET pass = ? WHERE id = ?'),
    addSession: p('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'),
    session: p('SELECT * FROM sessions WHERE token_hash = ?'),
    delSession: p('DELETE FROM sessions WHERE token_hash = ?'),
    delOtherSessions: p('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?'),
    delExpired: p('DELETE FROM sessions WHERE expires_at < ?'),
    getState: p('SELECT data, updated_at FROM states WHERE user_id = ?'),
    addComment: p('INSERT INTO comments (review_user, review_key, author_id, body, created_at) VALUES (?, ?, ?, ?, ?)'),
    comments: p('SELECT c.id, c.body, c.created_at, c.author_id, u.username, u.display_name, s.data FROM comments c JOIN users u ON u.id = c.author_id LEFT JOIN states s ON s.user_id = c.author_id WHERE c.review_user = ? AND c.review_key = ? ORDER BY c.created_at, c.id LIMIT 500'),
    commentById: p('SELECT * FROM comments WHERE id = ?'),
    delComment: p('DELETE FROM comments WHERE id = ?'),
    commentCounts: p('SELECT review_user, review_key, COUNT(*) AS n FROM comments GROUP BY review_user, review_key'),
    recentStates: p('SELECT u.username, u.display_name, s.data, s.updated_at FROM states s JOIN users u ON u.id = s.user_id ORDER BY s.updated_at DESC LIMIT ?'),
    putState: p(`INSERT INTO states (user_id, data, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`),
  };
  return {
    kind: 'sqlite',
    userByLogin: async login => row(s.userByLogin.get(login, login)),
    userById: async id => row(s.userById.get(id)),
    userByEmail: async e => row(s.userByEmail.get(e)),
    userByGoogle: async g => row(s.userByGoogle.get(g)),
    setGoogle: async (id, g) => { s.setGoogle.run(g, id); },
    taken: async (ulc, email) => !!s.taken.get(ulc, email),
    addUser: async (u, ulc, email, pass, now, dn, key) => Number(s.addUser.run(u, ulc, email, pass, now, dn || '', key || '').lastInsertRowid),
    missingKeys: async () => s.missingKeys.all(),
    setKey: async (id, key) => { s.setKey.run(key, id); },
    userByHandle: async h => row(s.userByHandle.get(h)),
    handleTaken: async h => !!s.userByHandle.get(h),
    search: async (like, limit) => s.search.all(like, limit),
    setDisplayName: async (dn, id, key) => { s.setDisplayName.run(dn, key, id); },
    setBio: async (bio, id) => { s.setBio.run(bio, id); },
    setPass: async (pass, id) => { s.setPass.run(pass, id); },
    addSession: async (...a) => { s.addSession.run(...a); },
    session: async h => row(s.session.get(h)),
    delSession: async h => { s.delSession.run(h); },
    delOtherSessions: async (uid, h) => { s.delOtherSessions.run(uid, h); },
    delExpired: async now => { s.delExpired.run(now); },
    getState: async uid => row(s.getState.get(uid)),
    recentStates: async limit => s.recentStates.all(limit),
    addComment: async (...a) => Number(s.addComment.run(...a).lastInsertRowid),
    comments: async (ru, rk) => s.comments.all(ru, rk).map(row),
    commentById: async id => row(s.commentById.get(id)),
    delComment: async id => { s.delComment.run(id); },
    commentCounts: async () => s.commentCounts.all().map(x => ({ ...x, n: Number(x.n) })),
    putState: async (...a) => { s.putState.run(...a); },
    close: async () => db.close(),
  };
}
