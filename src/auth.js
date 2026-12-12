// Users, passwords (scrypt), sessions and roles: ADMIN and STORE_KEEPER.
import crypto from 'node:crypto';
import { newId, nowIso } from './db.js';
import { AppError, bad, forbidden, notFound, text, audit } from './core.js';

export const ROLES = ['ADMIN', 'STORE_KEEPER', 'GATE_OPERATOR'];
const MAX_FAILS = 5;
const LOCK_MINUTES = 15;

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const N = 16384, r = 8, p = 1;
  const hash = crypto.scryptSync(password, salt, 64, { N, r, p }).toString('hex');
  return `scrypt$${N}$${r}$${p}$${salt}$${hash}`;
}

export function verifyPassword(password, stored) {
  const [alg, N, r, p, salt, hash] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const calc = crypto.scryptSync(String(password), salt, 64, { N: Number(N), r: Number(r), p: Number(p) });
  const exp = Buffer.from(hash, 'hex');
  return exp.length === calc.length && crypto.timingSafeEqual(exp, calc);
}

export function passwordProblem(pw, username) {
  const s = String(pw || '');
  if (s.length < 8) return 'Password must be at least 8 characters';
  if (!/[A-Za-z]/.test(s) || !/\d/.test(s)) return 'Password must contain letters and numbers';
  if (username && s.toLowerCase().includes(String(username).toLowerCase())) return 'Password must not contain the user name';
  return null;
}

const DUMMY = hashPassword('dummy-password-1');

function publicUser(u) {
  return u && { id: u.id, username: u.username, name: u.name, role: u.role, active: !!u.active, mustChange: !!u.must_change, lockedUntil: u.locked_until || null, createdAt: u.created_at };
}

export function createUser(store, actor, { username, name, role, password, mustChange = true }) {
  const un = text(username, 'User name', { required: true, max: 32 }).toLowerCase();
  if (!/^[a-z][a-z0-9._-]{2,31}$/.test(un)) throw bad('User name: 3–32 characters, start with a letter; letters, digits, . _ - only', { field: 'username' });
  const nm = text(name, 'Full name', { required: true, max: 80 });
  if (!ROLES.includes(role)) throw bad('Role must be ADMIN, STORE_KEEPER or GATE_OPERATOR', { field: 'role' });
  const prob = passwordProblem(password, un);
  if (prob) throw bad(prob, { field: 'password' });
  if (store.get('SELECT 1 AS x FROM users WHERE username = ?', un)) throw new AppError(409, 'DUPLICATE', 'That user name is already used');
  return store.tx(() => {
    const u = store.put('users', { id: newId(), username: un, name: nm, role, pass_hash: hashPassword(password), active: 1, must_change: mustChange ? 1 : 0, failed_count: 0, locked_until: null, created_at: nowIso(), updated_at: nowIso() });
    audit(store, actor, 'USER_CREATE', 'user', u.id, un, { role });
    return publicUser(u);
  });
}

export function updateUser(store, actor, id, { name, role, active }) {
  const u = store.get('SELECT * FROM users WHERE id = ?', id);
  if (!u) throw notFound('User');
  if (u.id === actor.id && (role !== undefined && role !== u.role || active === false)) throw forbidden('You cannot change your own role or disable yourself');
  const patch = { id, updated_at: nowIso() };
  if (name !== undefined) patch.name = text(name, 'Full name', { required: true, max: 80 });
  if (role !== undefined) { if (!ROLES.includes(role)) throw bad('Bad role'); patch.role = role; }
  if (active !== undefined) patch.active = active ? 1 : 0;
  if (u.role === 'ADMIN' && (patch.role === 'STORE_KEEPER' || patch.active === 0)) {
    const admins = store.get("SELECT COUNT(*) AS n FROM users WHERE role = 'ADMIN' AND active = 1").n;
    if (admins <= 1) throw bad('At least one active Admin is required');
  }
  return store.tx(() => {
    const out = store.put('users', patch);
    if (patch.active === 0 || patch.role) store.run('DELETE FROM sessions WHERE user_id = ?', id);
    audit(store, actor, 'USER_UPDATE', 'user', id, u.username, { name: patch.name, role: patch.role, active: patch.active });
    return publicUser(out);
  });
}

export function resetPassword(store, actor, id, newPassword) {
  const u = store.get('SELECT * FROM users WHERE id = ?', id);
  if (!u) throw notFound('User');
  const prob = passwordProblem(newPassword, u.username);
  if (prob) throw bad(prob, { field: 'password' });
  store.tx(() => {
    store.put('users', { id, pass_hash: hashPassword(newPassword), must_change: u.id === actor.id ? 0 : 1, failed_count: 0, locked_until: null, updated_at: nowIso() });
    store.run('DELETE FROM sessions WHERE user_id = ?', id);
    audit(store, actor, u.id === actor.id ? 'PASSWORD_CHANGE' : 'PASSWORD_RESET', 'user', id, u.username);
  });
}

export function listUsers(store) {
  return store.all('SELECT * FROM users ORDER BY role, username').map(publicUser);
}

// ---------- login / sessions ----------
const tokenHash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

export function login(store, { username, password }, sessionHours) {
  const un = String(username || '').trim().toLowerCase();
  const u = store.get('SELECT * FROM users WHERE username = ?', un);
  if (!u || !u.active) { verifyPassword(String(password || ''), DUMMY); throw new AppError(401, 'AUTH_FAILED', 'Wrong user name or password'); }
  if (u.locked_until && u.locked_until > nowIso()) throw new AppError(423, 'LOCKED', `Too many wrong attempts. Try again after ${u.locked_until.slice(11, 16)}.`);
  if (!verifyPassword(String(password || ''), u.pass_hash)) {
    const fails = u.failed_count + 1;
    const lock = fails >= MAX_FAILS ? new Date(Date.now() + 330 * 60000 + LOCK_MINUTES * 60000).toISOString().replace('Z', '+05:30') : null;
    store.tx(() => {
      store.put('users', { id: u.id, failed_count: lock ? 0 : fails, locked_until: lock, updated_at: nowIso() });
      audit(store, { id: u.id, username: u.username }, lock ? 'LOGIN_LOCKED' : 'LOGIN_FAILED', 'user', u.id, u.username);
    });
    throw new AppError(lock ? 423 : 401, lock ? 'LOCKED' : 'AUTH_FAILED', lock ? `Too many wrong attempts. Account locked for ${LOCK_MINUTES} minutes.` : 'Wrong user name or password');
  }
  const token = crypto.randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + sessionHours * 3600000).toISOString();
  store.tx(() => {
    if (u.failed_count || u.locked_until) store.put('users', { id: u.id, failed_count: 0, locked_until: null, updated_at: nowIso() });
    audit(store, u, 'LOGIN', 'user', u.id, u.username);
  });
  store.run('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)', tokenHash(token), u.id, new Date().toISOString(), expires);
  return { token, expires, user: publicUser(u) };
}

export function sessionUser(store, token) {
  if (!token) return null;
  const s = store.get('SELECT * FROM sessions WHERE token_hash = ?', tokenHash(token));
  if (!s) return null;
  if (s.expires_at < new Date().toISOString()) { store.run('DELETE FROM sessions WHERE token_hash = ?', s.token_hash); return null; }
  const u = store.get('SELECT * FROM users WHERE id = ?', s.user_id);
  return u && u.active ? publicUser(u) : null;
}

export function logout(store, token) {
  store.run('DELETE FROM sessions WHERE token_hash = ?', tokenHash(token));
}

export function requireRole(user, ...roles) {
  if (!user) throw new AppError(401, 'AUTH_REQUIRED', 'Please sign in');
  if (roles.length && !roles.includes(user.role)) throw forbidden();
}
