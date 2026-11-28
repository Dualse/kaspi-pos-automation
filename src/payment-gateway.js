import { createHmac, randomUUID } from 'node:crypto';
import { uuid } from './gateway-config.js';

const waiting = new Set(['QrTokenCreated', 'QrTokenScanned', 'Wait']);
const closed = new Set(['CancelledByUser', 'CancelledByExternalSource', 'QrTokenDiscarded', 'Expired', 'Rejected']);
const qrPath = /^\/[A-Za-z0-9_-]+\/?$/;
const payPath = /^\/pay\/[A-Za-z0-9_-]+\/?$/;
const checkoutReviewReasons = new Set([
  'amount_mismatch', 'amount_format_unverified', 'amount_zero', 'payment_scope_mismatch', 'invalid_create_response'
]);

export class GatewayError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
  }
}

export function operationId(value) {
  if (Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value) ? value : null;
}

export function amountMatches(value, amount) {
  return typeof value === 'number' && value === amount ||
    typeof value === 'string' && /^\d+(?:\.0{1,2})?$/.test(value) && Number(value) === amount;
}

function checkoutLinks(value) {
  if (typeof value !== 'string' || value.length > 1024) return {};
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) return {};
    if (url.origin === 'https://qr.kaspi.kz' && qrPath.test(url.pathname)) {
      return { qr: url.href, checkout: 'https://pay.kaspi.kz/pay' + url.pathname };
    }
    if (url.origin === 'https://pay.kaspi.kz' && payPath.test(url.pathname)) return { qr: url.href, checkout: url.href };
  } catch {
    // A malformed link is held for reconciliation.
  }
  return {};
}

export function presentAttempt(row, includeLink = true) {
  return {
    attemptId: row.id, orderId: row.order_id, environment: row.environment, cashier: row.cashier,
    amount: row.amount, currency: row.currency, state: row.state, operationId: row.operation_id,
    checkoutUrl: includeLink ? row.checkout_url : null, expiresAt: row.expires_at, revision: row.revision
  };
}

export function createGateway(ledger, driver, config, { now = Date.now, fetcher = fetch, log = console.info } = {}) {
  const scope = [config.environment, config.cashier];
  function attempt(id) {
    return ledger.get('SELECT * FROM attempts WHERE id = ? AND environment = ? AND cashier = ?', id, ...scope);
  }

  function update(row, state, reason, fields = {}) {
    const { operation = row.operation_id, qr = row.qr_url, checkout = row.checkout_url, expiry = row.expires_at,
      sessionId = row.session_id } = fields;
    const next = now() + (state === 'closed' ? 300_000 : state === 'review' ? 30_000 : 5000);
    return ledger.transaction(() => {
      const saved = ledger.get(`UPDATE attempts SET state = ?, reason = ?, operation_id = ?, qr_url = ?,
        checkout_url = ?, expires_at = ?, next_check = ?, session_id = ?, revision = revision + 1
        WHERE id = ? AND revision = ? AND state <> 'paid' RETURNING *`,
      state, reason, operation, qr, checkout, expiry, next, sessionId, row.id, row.revision);
      if (!saved) return attempt(row.id);
      if (state === 'paid') {
        ledger.run(`INSERT INTO webhook_outbox (id, attempt_id, key_id, state, next_try)
          VALUES (?, ?, ?, 'pending', ?)`, randomUUID(), row.id, config.keyId, now());
      }
      return saved;
    });
  }

  async function create(id, input) {
    if (!uuid.test(id) || !uuid.test(input?.orderId ?? '') || input.environment !== config.environment ||
        input.cashier !== config.cashier || input.currency !== 'KZT' ||
        !Number.isSafeInteger(input.amount) || input.amount < 1 || input.amount > 1_000_000) {
      throw new GatewayError(400, 'invalid_attempt');
    }
    let session;
    const claim = ledger.transaction(() => {
      const existing = attempt(id);
      if (existing) {
        if (existing.order_id !== input.orderId || existing.amount !== input.amount) throw new GatewayError(409, 'attempt_conflict');
        return { row: existing, fresh: false };
      }
      if (config.pilot && (input.amount !== 200 || ledger.get(`SELECT 1 FROM attempts
        WHERE order_id <> ? OR state <> 'closed' OR operation_id IS NULL LIMIT 1`, input.orderId))) {
        throw new GatewayError(409, 'pilot_limit');
      }
      if (ledger.get(`SELECT 1 FROM attempts WHERE environment = ? AND order_id = ?
        AND state IN ('creating', 'pending', 'review', 'paid')`, config.environment, input.orderId)) {
        throw new GatewayError(409, 'order_already_has_payment');
      }
      session = driver.requiresSession ? ledger.activeSession() : null;
      if (driver.requiresSession && !session) throw new GatewayError(503, 'cashier_unavailable');
      const at = now();
      const row = ledger.get(`INSERT INTO attempts (id, order_id, environment, cashier, amount, currency,
        state, session_id, created_at, next_check) VALUES (?, ?, ?, ?, ?, 'KZT', 'creating', ?, ?, ?) RETURNING *`,
      id, input.orderId, ...scope, input.amount, session?.id ?? null, at, at + 30_000);
      return { row, fresh: true };
    });
    if (!claim.fresh) return claim.row;
    const { row } = claim;
    const started = now();
    let result;
    try {
      result = await driver.create(row, session?.value);
    } catch {
      result = { reason: 'create_outcome_unknown' };
    }
    if (result.reason === 'session_expired' && session) ledger.revokeSession(session.id);
    if (session && !ledger.get('SELECT 1 FROM sessions WHERE id = ? AND active = 1', session.id)) {
      result = { operation: result.operation, reason: result.reason || 'cashier_revoked' };
    }
    const operation = operationId(result.operation);
    const links = checkoutLinks(result.link);
    const expiry = Number.isSafeInteger(result.expiry) && result.expiry > now() ? result.expiry : null;
    const verified = operation && links.qr && expiry && result.verified;
    let saved;
    try {
      saved = update(row, verified ? 'pending' : 'review', verified ? null : result.reason || 'invalid_create_response',
        { operation, qr: links.qr ?? null, checkout: links.checkout ?? null, expiry });
    } catch (error) {
      if (error.code !== 'ERR_SQLITE_ERROR' || error.errcode !== 2067) throw error;
      saved = update(row, 'review', 'operation_already_linked');
    }
    log({ orderId: row.order_id, attemptId: row.id, code: saved.reason || saved.state, durationMs: now() - started });
    return saved;
  }

  async function reconcile(row) {
    if (row.state === 'paid' || row.next_check > now()) return row;
    if (row.state === 'creating') return update(row, 'review', 'create_outcome_unknown');
    if (!row.operation_id) return row;
    const claimed = ledger.get(`UPDATE attempts SET next_check = ?
      WHERE id = ? AND revision = ? AND next_check <= ? RETURNING *`, now() + 20_000, row.id, row.revision, now());
    if (!claimed) return attempt(row.id);

    const started = now();
    const session = driver.requiresSession ? ledger.activeSession() : null;
    let result;
    try {
      result = driver.requiresSession && !session ? { reason: 'cashier_unavailable' }
        : await driver.status(claimed, session?.value, { knownOperation: true });
    } catch {
      result = { reason: 'status_unavailable' };
    }
    if (result.reason === 'session_expired' && session) ledger.revokeSession(session.id);
    if (session && !ledger.get('SELECT 1 FROM sessions WHERE id = ? AND active = 1', session.id)) {
      result = { reason: result.reason || 'cashier_revoked' };
    }
    let state = 'review';
    let reason = result.reason || 'unverified_status';
    if (result.verified && result.status === 'Processed') {
      state = 'paid';
      reason = null;
    } else if (result.verified && closed.has(result.status)) {
      state = 'closed';
      reason = null;
    } else if (result.verified && waiting.has(result.status)) {
      const expired = row.expires_at !== null && row.expires_at <= now();
      state = !expired && row.checkout_url ? 'pending' : 'review';
      if (expired) reason = 'qr_expired_locally';
      else if (state === 'pending') reason = null;
      else if (checkoutReviewReasons.has(row.reason)) reason = row.reason;
      else reason = 'missing_qr';
    }
    if (row.state === 'closed' && state !== 'paid') state = 'closed';
    const saved = update(claimed, state, reason, { sessionId: session?.id ?? row.session_id });
    if (saved.state !== row.state || saved.reason !== row.reason) {
      log({ orderId: row.order_id, attemptId: row.id, code: saved.reason || saved.state, durationMs: now() - started });
    }
    return saved;
  }

  async function deliver(event) {
    const row = attempt(event.attempt_id);
    if (!row) return;
    const claim = ledger.get(`UPDATE webhook_outbox SET attempts = attempts + 1, next_try = ?
      WHERE id = ? AND state = 'pending' AND next_try <= ? RETURNING *`, now() + 15_000, event.id, now());
    if (!claim) return;
    const started = now();
    const key = Object.hasOwn(config.webhookKeys, claim.key_id) ? config.webhookKeys[claim.key_id] : null;
    const body = JSON.stringify({ id: claim.id, type: 'payment.paid', payment: presentAttempt(row, false) });
    let status = 0;
    let retryAfter = 0;
    if (key) {
      try {
        const response = await fetcher(config.webhookUrl, {
          method: 'POST', body, redirect: 'manual', signal: AbortSignal.timeout(7000),
          headers: {
            'Content-Type': 'application/json',
            'X-Kaspi-Key-Id': claim.key_id,
            'X-Kaspi-Signature': 'sha256=' + createHmac('sha256', key).update(body).digest('hex')
          }
        });
        status = response.status;
        const retry = response.headers.get('retry-after');
        if (retry) retryAfter = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - now();
        await response.body?.cancel();
      } catch {
        // A timed out or lost acknowledgement is safe to retry using the same event ID.
      }
    }
    const acknowledged = status >= 200 && status < 300;
    const transient = key && (status === 0 || status === 429 || status >= 500);
    const state = acknowledged ? 'delivered' : transient && claim.attempts < 12 ? 'pending' : 'failed';
    const backoff = Math.min(3_600_000, Math.max(5000 * 2 ** (claim.attempts - 1), retryAfter || 0));
    ledger.run('UPDATE webhook_outbox SET state = ?, http_status = ?, next_try = ? WHERE id = ? AND attempts = ?',
      state, status, now() + backoff, claim.id, claim.attempts);
    log({ orderId: row.order_id, attemptId: row.id,
      code: key ? 'webhook_' + (status || 'timeout') + '_' + state : 'webhook_key_missing', durationMs: now() - started });
  }

  async function tick() {
    const rows = ledger.all(`SELECT * FROM attempts WHERE environment = ? AND cashier = ? AND next_check <= ?
      AND (state = 'creating' OR (operation_id IS NOT NULL AND state <> 'paid')) ORDER BY next_check LIMIT 20`, ...scope, now());
    const events = ledger.all(`SELECT webhook_outbox.* FROM webhook_outbox JOIN attempts ON attempts.id = attempt_id
      WHERE environment = ? AND cashier = ? AND webhook_outbox.state = 'pending' AND next_try <= ?
      ORDER BY next_try LIMIT 20`, ...scope, now());
    await Promise.all([...rows.map(reconcile), ...events.map(deliver)]);
  }

  return { attempt, create, reconcile, tick, now };
}
