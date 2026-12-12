import { openDb, JOURNALED } from '../src/db.js';
import { createUser } from '../src/auth.js';

export function freshStore() {
  const store = openDb(':memory:');
  const sys = { id: 'SYSTEM', username: 'system' };
  const admin = createUser(store, sys, { username: 'admin1', name: 'Asha Admin', role: 'ADMIN', password: 'Strong-pass-1', mustChange: false });
  const admin2 = createUser(store, sys, { username: 'admin2', name: 'Bala Admin', role: 'ADMIN', password: 'Strong-pass-2', mustChange: false });
  const keeper = createUser(store, sys, { username: 'keeper1', name: 'Kiran Keeper', role: 'STORE_KEEPER', password: 'Strong-pass-3', mustChange: false });
  return { store, admin, admin2, keeper };
}

export function snapshot(store) {
  const out = {};
  for (const t of JOURNALED) out[t] = store.all(`SELECT * FROM ${t} ORDER BY id`).map((r) => ({ ...r }));
  return out;
}

export const d = (offsetDays = 0) => {
  const t = new Date(Date.now() + 330 * 60000 - offsetDays * 86400000);
  return t.toISOString().slice(0, 10);
};
