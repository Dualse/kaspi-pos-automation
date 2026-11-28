import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openLedger(config) {
  if (config.dbPath !== ':memory:') mkdirSync(dirname(config.dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(config.dbPath);
  db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  transaction(() => {
    const { user_version: version } = get('PRAGMA user_version');
    if (version === 0) db.exec(readFileSync(new URL('../db/001_gateway.sql', import.meta.url), 'utf8') + '\nPRAGMA user_version=1;');
    else if (version !== 1) throw new Error('Unknown gateway database version');
  });

  const key = Buffer.from(config.sessionKey, 'hex');
  const scope = [config.environment, config.cashier];
  const aad = id => Buffer.from(JSON.stringify([...scope, id]));
  function setSession(value) {
    const id = randomUUID();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aad(id));
    const body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    const ciphertext = Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
    return transaction(() => {
      clearSession();
      run('INSERT INTO sessions VALUES (?, ?, ?, ?, 1)', id, ...scope, ciphertext);
      run(`UPDATE attempts SET next_check = ? WHERE environment = ? AND cashier = ?
        AND operation_id IS NOT NULL AND state <> 'paid'`, Date.now(), ...scope);
      return id;
    });
  }

  function activeSession() {
    const row = get('SELECT * FROM sessions WHERE environment = ? AND cashier = ? AND active = 1', ...scope);
    if (!row) return null;
    const ciphertext = Buffer.from(row.ciphertext, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, ciphertext.subarray(0, 12));
    decipher.setAAD(aad(row.id));
    decipher.setAuthTag(ciphertext.subarray(12, 28));
    const value = JSON.parse(Buffer.concat([decipher.update(ciphertext.subarray(28)), decipher.final()]));
    return { id: row.id, value };
  }

  function clearSession(id = null) {
    const revoked = get(`UPDATE sessions SET ciphertext = NULL, active = 0 WHERE environment = ? AND cashier = ?
      AND active = 1 AND (? IS NULL OR id = ?) RETURNING id`, ...scope, id, id);
    if (revoked) {
      run(`UPDATE attempts SET state = 'review', reason = 'cashier_revoked', revision = revision + 1, next_check = ?
        WHERE session_id = ? AND state = 'pending'`, Date.now(), revoked.id);
    }
  }

  function revokeSession(id = null) {
    transaction(() => clearSession(id));
  }

  function claimLogin(now = Date.now()) {
    const window = 30 * 60_000;
    return Boolean(get(`INSERT INTO login_limits VALUES (?, ?, ?, 1)
      ON CONFLICT (environment, cashier) DO UPDATE SET
        count = CASE WHEN window_since <= ? THEN 1 ELSE count + 1 END,
        window_since = CASE WHEN window_since <= ? THEN excluded.window_since ELSE window_since END
      WHERE window_since <= ? OR count < 3 RETURNING count`, ...scope, now, now - window, now - window, now - window));
  }

  return { get, run, all, transaction, setSession, activeSession, revokeSession, claimLogin, close: () => db.close() };
}
