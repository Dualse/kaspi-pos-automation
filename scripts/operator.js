import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadGatewayConfig, safeId, uuid } from '../src/gateway-config.js';
import { openLedger } from '../src/gateway-store.js';
import { operationId } from '../src/payment-gateway.js';
import { cashierBinding } from '../src/session.js';

process.umask(0o077);

async function login(ledger, { enroll = false, pilot = false } = {}) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('terminal_required');
  const binding = enroll ? join(process.env.KASPI_IDENTITY_DIR, 'pilot-cashier.env') : null;
  if (binding && existsSync(binding)) throw new Error('pilot_cashier_already_bound');
  const { loginCashier } = await import('../src/cashier-login.js');
  const { bankKaspi } = await import('../src/bank-kaspi.js');
  const configuredDriver = enroll ? null : bankKaspi();
  const masked = new Writable({ write(_chunk, _encoding, next) { next(); } });
  const terminal = createInterface({ input: process.stdin, output: masked, terminal: true, historySize: 0 });
  const cancelled = new AbortController();
  terminal.on('SIGINT', () => cancelled.abort());
  const prompt = async (label, ttl) => {
    process.stdout.write(label);
    try {
      return (await terminal.question('', { signal: AbortSignal.any([cancelled.signal, AbortSignal.timeout(ttl)]) })).trim();
    } finally {
      process.stdout.write('\n');
    }
  };
  try {
    let latitude;
    let longitude;
    if (enroll) {
      latitude = process.env.KASPI_POS_LATITUDE || await prompt('Широта точки продаж: ', 60_000);
      longitude = process.env.KASPI_POS_LONGITUDE || await prompt('Долгота точки продаж: ', 60_000);
      const decimal = /^-?\d{1,3}(?:\.\d{1,9})?$/;
      if (!decimal.test(latitude) || !decimal.test(longitude) || Math.abs(Number(latitude)) > 90 ||
          Math.abs(Number(longitude)) > 180) throw new Error('invalid_sales_point_coordinates');
    }
    const presetPhone = pilot && process.env.KASPI_PILOT_PHONE?.trim();
    const phone = presetPhone || await prompt('Телефон кассира: ', 60_000);
    const value = await loginCashier(phone, ttl => prompt('SMS-код: ', ttl), { claimLogin: ledger.claimLogin });
    const settings = enroll ? {
      ...cashierBinding(value), KASPI_POS_LATITUDE: latitude, KASPI_POS_LONGITUDE: longitude
    } : {};
    const driver = configuredDriver ?? bankKaspi({ ...process.env, ...settings });
    if (!driver.matchesCashier(value)) throw new Error('cashier_mismatch');
    if (binding) {
      const orgName = typeof value.orgName === 'string' && value.orgName.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 120);
      if (!orgName) throw new Error('cashier_organization_name_missing');
      const confirmation = presetPhone ? 'Нажмите Enter, если это ваша организация, или Ctrl+C для отмены.' : 'Введите ДА для продолжения.';
      if (await prompt('Организация Kaspi Pay «' + orgName + '». ' + confirmation + ' ', 60_000) !== (presetPhone ? '' : 'ДА')) {
        throw new Error('pilot_organization_not_confirmed');
      }
      writeFileSync(binding, Object.entries(settings).map(([key, entry]) => key + '=' + entry + '\n').join(''), { flag: 'wx', mode: 0o600 });
    }
    ledger.setSession(value);
    console.info('session_active');
  } finally {
    terminal.close();
  }
}

async function execute(ledger, config) {
  const [command, id, value, evidence] = process.argv.slice(2);
  const scope = [config.environment, config.cashier];
  switch (command) {
    case 'enroll':
      if (!config.pilot) throw new Error('pilot_mode_required');
      return login(ledger, { enroll: true, pilot: true });
    case 'login':
      if (config.mode !== 'kaspi') throw new Error('live_mode_required');
      return login(ledger, { pilot: config.pilot });
    case 'revoke':
      ledger.revokeSession();
      console.info('session_revoked');
      break;
    case 'review': {
      if (id && !uuid.test(id)) throw new Error('invalid_order_id');
      const rows = ledger.all(`SELECT a.order_id, a.id AS attempt_id, a.amount, a.currency, a.state,
        a.operation_id, a.reason, a.evidence_ref, w.id AS event_id, w.state AS delivery, w.attempts, w.http_status
        FROM attempts a LEFT JOIN webhook_outbox w ON w.attempt_id = a.id
        WHERE a.environment = ? AND a.cashier = ? AND
          (a.order_id = ? OR (? IS NULL AND
            (a.state IN ('creating', 'review') OR w.state = 'failed' OR a.state = 'paid' AND EXISTS
              (SELECT 1 FROM attempts b WHERE b.environment = a.environment AND
                b.order_id = a.order_id AND b.id <> a.id AND b.state = 'paid'))))
        ORDER BY a.created_at DESC LIMIT 100`, ...scope, id ?? null, id ?? null);
      console.table(rows.map(row => ({ ...row })));
      break;
    }
    case 'attach': {
      if (!uuid.test(id ?? '') || !operationId(value) || !safeId.test(evidence ?? '') || config.mode !== 'kaspi') {
        throw new Error('invalid_attach_arguments');
      }
      const row = ledger.get(`SELECT * FROM attempts WHERE id = ? AND environment = ? AND cashier = ?
        AND state = 'review' AND operation_id IS NULL`, id, ...scope);
      const session = ledger.activeSession();
      if (!row || !session) throw new Error('attempt_or_session_unavailable');
      const driver = (await import('../src/bank-kaspi.js')).bankKaspi();
      const report = await driver.status({ ...row, operation_id: value }, session.value);
      if (!report.verified || !['Processed', 'CancelledByUser', 'CancelledByExternalSource', 'QrTokenDiscarded', 'Expired', 'Rejected'].includes(report.status)) {
        throw new Error('operation_unverified');
      }
      if (!ledger.get(`UPDATE attempts SET operation_id = ?, evidence_ref = ?, next_check = ?, revision = revision + 1
        WHERE id = ? AND state = 'review' AND operation_id IS NULL RETURNING id`, value, evidence, Date.now(), id)) {
        throw new Error('attempt_changed');
      }
      console.info('operation_attached_for_reconciliation');
      break;
    }
    case 'requeue':
      if (!uuid.test(id ?? '') || !ledger.get(`UPDATE webhook_outbox SET state = 'pending', attempts = 0, next_try = ?
        WHERE id = ? AND state = 'failed' AND attempt_id IN (SELECT id FROM attempts WHERE environment = ? AND cashier = ?) RETURNING id`,
      Date.now(), id, ...scope)) throw new Error('failed_event_not_found');
      console.info('event_requeued');
      break;
    case 'mock-status':
      if (config.mode !== 'mock' || !uuid.test(id ?? '') ||
          !['Processed', 'Expired', 'Wait', 'Unknown'].includes(value)) throw new Error('invalid_mock_arguments');
      ledger.transaction(() => {
        if (!ledger.get('UPDATE mock_operations SET status = ? WHERE attempt_id = ? RETURNING id', value, id)) {
          throw new Error('attempt_not_found');
        }
        ledger.run('UPDATE attempts SET next_check = ? WHERE id = ?', Date.now(), id);
      });
      console.info('mock_status_set');
      break;
    default:
      throw new Error('expected_enroll_login_revoke_review_attach_requeue_or_mock-status');
  }
}

try {
  const config = loadGatewayConfig();
  const ledger = openLedger(config);
  try {
    await execute(ledger, config);
  } finally {
    ledger.close();
  }
} catch (error) {
  const code = error.code ?? error.message;
  console.error(/^[A-Za-z_][A-Za-z0-9_-]*$/.test(code) ? code : 'operator_action_failed');
  process.exitCode = 1;
}
