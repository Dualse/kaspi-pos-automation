import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLedger } from '../src/gateway-store.js';
import { createGateway } from '../src/payment-gateway.js';
import { mockKaspi } from '../src/mock-kaspi.js';

const config = {
  environment: 'sandbox', cashier: 'test-1', sessionKey: 'a'.repeat(64), keyId: 'test',
  webhookKeys: { test: 'b'.repeat(64) }, webhookUrl: 'http://127.0.0.1:4175/pay/kaspi/events'
};
const input = { orderId: randomUUID(), environment: 'sandbox', cashier: 'test-1', currency: 'KZT', amount: 150 };

test('response loss after bank acceptance survives restart without creating a second operation', async t => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-recovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const settings = { ...config, dbPath: join(root, 'payments.sqlite') };
  let ledger = openLedger(settings);
  let time = 5000;
  const gateway = () => {
    const mock = mockKaspi(ledger, () => time);
    return createGateway(ledger, {
      ...mock,
      create(row) {
        mock.create(row);
        throw new Error('synthetic lost response');
      }
    }, settings, { now: () => time, log: () => {} });
  };
  const attempt = randomUUID();
  const first = await gateway().create(attempt, input);
  assert.equal(first.state, 'review');
  assert.equal(first.operation_id, null);
  ledger.close();
  ledger = openLedger(settings);
  t.after(() => ledger.close());
  time += 60_000;
  assert.equal((await gateway().create(attempt, input)).state, 'review');
  await assert.rejects(gateway().create(randomUUID(), input), { status: 409 });
  assert.equal(ledger.get('SELECT count(*) AS count FROM mock_operations').count, 1);
  assert.equal(ledger.get('SELECT count(*) AS count FROM webhook_outbox').count, 0);

  const crashed = randomUUID();
  ledger.run(`INSERT INTO attempts (id, order_id, environment, cashier, amount, currency, state, created_at, next_check)
    VALUES (?, ?, 'sandbox', 'test-1', 150, 'KZT', 'creating', ?, ?)`, crashed, randomUUID(), time - 35_000, time - 5000);
  await gateway().tick();
  assert.equal(gateway().attempt(crashed).reason, 'create_outcome_unknown');
});

test('concurrent callers get the same attempt, while identical amounts on different orders get distinct operations', async t => {
  const ledger = openLedger({ ...config, dbPath: ':memory:' });
  t.after(() => ledger.close());
  const mock = mockKaspi(ledger);
  let finish;
  const blocked = new Promise(resolve => { finish = resolve; });
  const gateway = createGateway(ledger, { ...mock, async create(row) { await blocked; return mock.create(row); } },
    config, { log: () => {} });
  const firstId = randomUUID();
  const first = gateway.create(firstId, input);
  assert.equal((await gateway.create(firstId, input)).state, 'creating');
  await assert.rejects(gateway.create(firstId, { ...input, amount: 151 }), { status: 409 });
  await assert.rejects(gateway.create(randomUUID(), input), { status: 409 });
  const second = gateway.create(randomUUID(), { ...input, orderId: randomUUID() });
  finish();
  const [left, right] = await Promise.all([first, second]);
  assert.notEqual(left.operation_id, right.operation_id);
  assert.equal(left.amount, 150);
  assert.equal(right.amount, 150);
  assert.equal(left.state, 'pending');
});

test('local expiry and unknown status hold the operation; verified closure permits retry and late payments are retained', async t => {
  const ledger = openLedger({ ...config, dbPath: ':memory:' });
  t.after(() => ledger.close());
  let time = 5000;
  const clock = () => time;
  const mock = mockKaspi(ledger, clock);
  const gateway = createGateway(ledger, mock, config, { now: clock, log: () => {} });
  const id = randomUUID();
  const row = await gateway.create(id, input);
  time = row.expires_at + 1;
  assert.equal((await gateway.reconcile(gateway.attempt(id))).reason, 'qr_expired_locally');
  await assert.rejects(gateway.create(randomUUID(), input), { status: 409 });
  function setStatus(number, status) {
    ledger.run('UPDATE mock_operations SET status = ? WHERE id = ?', status, number);
    time += 310_000;
  }
  setStatus(row.operation_id, 'Unrecognized');
  assert.equal((await gateway.reconcile(gateway.attempt(id))).state, 'review');
  setStatus(row.operation_id, 'Expired');
  assert.equal((await gateway.reconcile(gateway.attempt(id))).state, 'closed');
  const retry = await gateway.create(randomUUID(), input);
  setStatus(row.operation_id, 'Processed');
  setStatus(retry.operation_id, 'Processed');
  await gateway.reconcile(gateway.attempt(id));
  await gateway.reconcile(gateway.attempt(retry.id));
  assert.equal(ledger.get("SELECT count(*) AS count FROM attempts WHERE state = 'paid'").count, 2);
  assert.equal(ledger.get('SELECT count(*) AS count FROM webhook_outbox').count, 2);
});

test('encrypted sessions, logout during an open payment, and recovery for the same cashier', async t => {
  const root = mkdtempSync(join(tmpdir(), 'gateway-session-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const settings = { ...config, dbPath: join(root, 'ledger.sqlite') };
  const ledger = openLedger(settings);
  t.after(() => ledger.close());
  const marker = 'SYNTHETIC_SECRET_SESSION_MARKER';
  const session = ledger.setSession({ token: marker });
  assert.equal(ledger.activeSession().value.token, marker);
  assert.equal(ledger.get('SELECT ciphertext FROM sessions WHERE id = ?', session).ciphertext.includes(marker), false);
  assert.equal(readFileSync(settings.dbPath + '-wal').includes(Buffer.from(marker)), false);
  assert.ok(ledger.claimLogin());
  assert.ok(ledger.claimLogin());
  assert.ok(ledger.claimLogin());
  assert.equal(ledger.claimLogin(), false);

  const mock = mockKaspi(ledger);
  const gateway = createGateway(ledger, { ...mock, requiresSession: true }, settings, { log: () => {} });
  const row = await gateway.create(randomUUID(), input);
  ledger.revokeSession();
  assert.equal(ledger.activeSession(), null);
  assert.equal(ledger.get('SELECT ciphertext FROM sessions WHERE id = ?', session).ciphertext, null);
  await assert.rejects(gateway.create(randomUUID(), { ...input, orderId: randomUUID() }), { status: 503 });
  ledger.run('UPDATE attempts SET next_check = 0 WHERE id = ?', row.id);
  assert.equal((await gateway.reconcile(gateway.attempt(row.id))).reason, 'cashier_unavailable');
  const replacement = ledger.setSession({ token: 'new_marker' });
  ledger.run("UPDATE mock_operations SET status = 'Processed' WHERE attempt_id = ?", row.id);
  const paid = await gateway.reconcile(gateway.attempt(row.id));
  assert.equal(paid.state, 'paid');
  assert.equal(paid.session_id, replacement);
});

test('outbox records first, signs raw bytes, retries 503, 429 and timeout, exposes permanent failure', async t => {
  const ledger = openLedger({ ...config, dbPath: ':memory:' });
  t.after(() => ledger.close());
  let time = 5000;
  const clock = () => time;
  const mock = mockKaspi(ledger, clock);
  const calls = [];
  const responses = [503, 429, 0, 204, 422, ...Array(12).fill(503)];
  const gateway = createGateway(ledger, mock, config, { now: clock, log: () => {}, async fetcher(url, options) {
    assert.equal(url, config.webhookUrl);
    assert.equal(options.headers['X-Kaspi-Key-Id'], 'test');
    assert.equal(options.headers['X-Kaspi-Signature'],
      'sha256=' + createHmac('sha256', config.webhookKeys.test).update(options.body).digest('hex'));
    const event = JSON.parse(options.body);
    assert.equal(event.payment.checkoutUrl, null);
    assert.ok(ledger.get('SELECT 1 FROM webhook_outbox WHERE id = ?', event.id));
    calls.push(event);
    const status = responses.shift();
    if (status === 0) throw new Error('synthetic_timeout');
    return new Response(null, { status, headers: status === 429 ? { 'Retry-After': '60' } : {} });
  } });
  async function confirm() {
    const row = await gateway.create(randomUUID(), { ...input, orderId: randomUUID() });
    ledger.run("UPDATE mock_operations SET status = 'Processed' WHERE attempt_id = ?", row.id);
    time += 5001;
    await gateway.reconcile(gateway.attempt(row.id));
    return row;
  }
  const row = await confirm();
  for (let i = 0; i < 4; i++) {
    await gateway.tick();
    if (i === 1) assert.ok(ledger.get('SELECT next_try FROM webhook_outbox').next_try >= time + 60_000);
    time += 61_000;
  }
  assert.equal(new Set(calls.map(event => event.id)).size, 1);
  assert.equal(ledger.get('SELECT state FROM webhook_outbox WHERE attempt_id = ?', row.id).state, 'delivered');
  const failed = await confirm();
  await gateway.tick();
  assert.equal(ledger.get('SELECT state FROM webhook_outbox WHERE attempt_id = ?', failed.id).state, 'failed');
  const exhausted = await confirm();
  for (let i = 0; i < 12; i++) {
    await gateway.tick();
    time += 3_600_001;
  }
  assert.deepEqual({ ...ledger.get('SELECT state, attempts FROM webhook_outbox WHERE attempt_id = ?', exhausted.id) },
    { state: 'failed', attempts: 12 });
});

test('live adapter requires the bank operation, exact amount and currency in the configured cashier scope', async () => {
  const { bankKaspi } = await import('../src/bank-kaspi.js');
  const session = {
    tokenSN: 'marker-test-token', secret: Buffer.from('marker-test-secret').toString('base64'),
    isCashier: true, profileId: 18, organizationId: 22, empId: 31
  };
  const data = { QrOperationId: 57, Amount: '150.00', Currency: 'KZT', Status: 'Processed',
    ProfileId: 18, OrganizationId: 22, EmpId: 31, IsSandbox: false };
  let answer = data;
  let requests = 0;
  const driver = bankKaspi({
    KASPI_PROFILE_ID: '18', KASPI_ORGANIZATION_ID: '22', KASPI_EMPLOYEE_ID: '31',
    KASPI_POS_LATITUDE: '43', KASPI_POS_LONGITUDE: '76'
  }, async (url, options) => {
    if (url.endsWith('/operations/details')) {
      assert.deepEqual(JSON.parse(options.body), { Id: 57, OperationMethod: 0 });
      return Response.json({ StatusCode: -99000001 });
    }
    requests++;
    assert.match(url, /qrOperationId=57$/);
    return Response.json({ StatusCode: 0, Data: answer });
  });
  const row = { operation_id: '57', amount: 150 };
  assert.equal((await driver.status(row, session)).verified, true);
  for (const mismatch of [{ QrOperationId: 58 }, { Amount: '150.01' }, { Currency: 'USD' }, { Currency: undefined },
    { IsSandbox: true }, { EmpId: 99 }, { OrganizationId: 99 }, { ProfileId: 99 }]) {
    answer = { ...data, ...mismatch };
    assert.equal((await driver.status(row, session)).verified, false);
  }
  assert.equal((await driver.status(row, { ...session, empId: 99 })).reason, 'cashier_mismatch');
  assert.equal(requests, 9);
});

test('live cashier settings accept text IDs while keeping profile and organization checks', async () => {
  const { bankKaspi } = await import('../src/bank-kaspi.js');
  const driver = bankKaspi({
    KASPI_PROFILE_ID: 'P18', KASPI_ORGANIZATION_ID: 'ORG22', KASPI_EMPLOYEE_ID: '',
    KASPI_POS_LATITUDE: '51.176791', KASPI_POS_LONGITUDE: '71.425677'
  });
  const session = { profileId: 'P18', organizationId: 'ORG22', empId: null, isCashier: true };
  assert.equal(driver.matchesCashier(session), true);
  assert.equal(driver.matchesCashier({ ...session, organizationId: 'ORG23' }), false);
  assert.equal(driver.matchesCashier({ ...session, profileId: 'P19' }), false);
  assert.equal(driver.matchesCashier({ ...session, isCashier: false }), false);
});

test('an unexpected QR hostname holds the operation without publishing a link', async t => {
  const ledger = openLedger({ ...config, dbPath: ':memory:' });
  t.after(() => ledger.close());
  const gateway = createGateway(ledger, {
    create: async () => ({
      operation: 500, verified: true, link: 'https://pay.kaspi.kz.bad.example/pay/500', expiry: Date.now() + 1000
    })
  }, config, { log: () => {} });
  const attempt = await gateway.create(randomUUID(), input);
  assert.equal(attempt.state, 'review');
  assert.equal(attempt.operation_id, '500');
  assert.equal(attempt.checkout_url, null);
  assert.equal(attempt.qr_url, null);
});

test('the live pilot permits replacements for one 200 KZT order after verified closure', async t => {
  const settings = { ...config, environment: 'live', dbPath: ':memory:', pilot: true };
  const ledger = openLedger(settings);
  t.after(() => ledger.close());
  let time = 5000;
  const mock = mockKaspi(ledger, () => time);
  const gateway = createGateway(ledger, mock, settings, { now: () => time, log: () => {} });
  const firstId = randomUUID();
  const request = { ...input, environment: 'live', amount: 200 };
  await assert.rejects(gateway.create(firstId, { ...request, amount: 150 }), { status: 409, message: 'pilot_limit' });
  const first = await gateway.create(firstId, request);
  assert.equal(first.state, 'pending');
  assert.equal((await gateway.create(firstId, request)).operation_id, first.operation_id);
  await assert.rejects(gateway.create(randomUUID(), { ...request, orderId: randomUUID() }), { status: 409, message: 'pilot_limit' });
  ledger.run("UPDATE mock_operations SET status = 'Expired'");
  time += 5001;
  assert.equal((await gateway.reconcile(gateway.attempt(firstId))).state, 'closed');
  await assert.rejects(gateway.create(randomUUID(), { ...request, orderId: randomUUID() }), { status: 409, message: 'pilot_limit' });
  const replacement = await gateway.create(randomUUID(), request);
  assert.equal(replacement.state, 'pending');
  assert.notEqual(replacement.operation_id, first.operation_id);
  await assert.rejects(gateway.create(randomUUID(), request), { status: 409, message: 'pilot_limit' });
  ledger.run("UPDATE mock_operations SET status = 'Expired' WHERE attempt_id = ?", replacement.id);
  time += 5001;
  assert.equal((await gateway.reconcile(gateway.attempt(replacement.id))).state, 'closed');
  const final = await gateway.create(randomUUID(), request);
  ledger.run("UPDATE mock_operations SET status = 'Processed' WHERE attempt_id = ?", final.id);
  time += 5001;
  assert.equal((await gateway.reconcile(gateway.attempt(final.id))).state, 'paid');
  await assert.rejects(gateway.create(randomUUID(), request), { status: 409, message: 'pilot_limit' });
  assert.equal(ledger.get('SELECT count(*) AS count FROM mock_operations').count, 3);
});

test('cashier QR responses may use Id and omit amount until settlement details are available', async () => {
  const { bankKaspi } = await import('../src/bank-kaspi.js');
  const session = { tokenSN: 'synthetic-token', secret: Buffer.from('s').toString('base64'),
    isCashier: true, profileId: 18, organizationId: 22, empId: 31 };
  const checkout = { QrOperationId: 57, QrToken: 'https://qr.kaspi.kz/test-qr', ExpireDate: '2026-12-01T12:00:00+05:00' };
  let createResult = checkout;
  let status = { Id: 57, Status: 'QrTokenCreated' };
  let details = { Id: 57, Amount: '200,00 ₸' };
  let detailsCalls = 0;
  const driver = bankKaspi({
    KASPI_PROFILE_ID: '18', KASPI_ORGANIZATION_ID: '22', KASPI_EMPLOYEE_ID: '31',
    KASPI_POS_LATITUDE: '43', KASPI_POS_LONGITUDE: '76'
  }, async (url, options) => {
    if (url.endsWith('/qr-token/create')) {
      assert.equal(JSON.parse(options.body).PaymentAmount, 200);
      return Response.json({ StatusCode: 0, Data: createResult });
    }
    if (url.endsWith('/operations/details')) {
      detailsCalls++;
      assert.deepEqual(JSON.parse(options.body), { Id: 57, OperationMethod: 0 });
      return Response.json({ StatusCode: 0, Data: details });
    }
    assert.match(url, /qrOperationId=57$/);
    return Response.json({ StatusCode: 0, Data: status });
  });
  const row = { operation_id: '57', amount: 200 };
  assert.equal((await driver.create(row, session)).verified, true);
  for (const amount of ['200,00', '200,00 тг.', '200 тенге', '   ', ' 200,00 ₸ ']) {
    createResult = { ...checkout, Amount: amount };
    assert.equal((await driver.create(row, session)).verified, true, amount);
  }
  createResult = { ...checkout, Amount: 'n/a' };
  assert.equal((await driver.create(row, session)).reason, 'amount_format_unverified');
  createResult = { ...checkout, Amount: '0' };
  assert.equal((await driver.create(row, session)).reason, 'amount_zero');
  createResult = { ...checkout, Amount: 201 };
  assert.deepEqual(await driver.create(row, session), { operation: 57, expiry: Date.parse(checkout.ExpireDate), reason: 'amount_mismatch' });
  assert.deepEqual(await driver.status(row, session), { status: 'QrTokenCreated', verified: true });
  status = { Id: 57, Status: 'QrTokenDiscarded' };
  assert.deepEqual(await driver.status(row, session), { status: 'QrTokenDiscarded', verified: true });
  status = { Id: 0, Status: 'QrTokenDiscarded' };
  assert.equal((await driver.status(row, session)).reason, 'operation_unverified');
  assert.deepEqual(await driver.status(row, session, { knownOperation: true }), { status: 'QrTokenDiscarded', verified: true });
  status = { Id: 0, Status: 'Processed' };
  assert.equal((await driver.status(row, session, { knownOperation: true })).reason, 'operation_unverified');
  assert.equal(detailsCalls, 0);
  status = { Id: 57, Status: 'Processed' };
  assert.deepEqual(await driver.status(row, session), { status: 'Processed', verified: true });
  details = { Id: 58, Amount: '200 ₸' };
  assert.equal((await driver.status(row, session)).reason, 'operation_mismatch');
  details = { Id: 57, Amount: 200 };
  assert.equal((await driver.status(row, session)).reason, 'currency_unverified');
});

test('isolated 200 KZT QR probe logs safe fields and still rejects zero settlement', async () => {
  const { bankKaspi } = await import('../src/bank-kaspi.js');
  const options = {
    KASPI_PROFILE_ID: '18', KASPI_ORGANIZATION_ID: '22',
    KASPI_POS_LATITUDE: '43', KASPI_POS_LONGITUDE: '76',
    GATEWAY_PILOT_ONLY: '1', GATEWAY_PILOT_ALLOW_ZERO_QR: '1'
  };
  const session = { tokenSN: 'PRIVATE_TOKEN_MARKER', secret: Buffer.from('s').toString('base64'),
    isCashier: true, profileId: 18, organizationId: 22 };
  const checkout = { QrOperationId: 57, Amount: 0, QrToken: 'https://qr.kaspi.kz/PRIVATE_QR_MARKER',
    ExpireDate: '2026-12-01T12:00:00+05:00', StatusDesc: 'PRIVATE_DESCRIPTION_MARKER' };
  let reply = checkout;
  const log = [];
  const request = async () => Response.json({ StatusCode: 0, Data: reply });
  const driver = bankKaspi(options, request, line => log.push(line));
  const row = { id: 'synthetic', operation_id: '57', amount: 200 };
  assert.equal((await driver.create(row, session)).verified, true);
  assert.equal((await driver.create({ ...row, amount: 201 }, session)).reason, 'amount_zero');
  assert.equal((await bankKaspi({ ...options, GATEWAY_PILOT_ONLY: '0' }, request).create(row, session)).reason, 'amount_zero');
  reply = { ...checkout, PaymentAmount: 201 };
  assert.equal((await driver.create(row, session)).reason, 'amount_zero');
  reply = { Id: 57, Amount: 0, Status: 'Wait' };
  assert.equal((await driver.status(row, session)).verified, true);
  reply = { ...reply, Status: 'Processed' };
  assert.deepEqual(await driver.status(row, session), { verified: false, reason: 'amount_zero' });
  assert.ok(log.some(line => line.phase === 'create' && line.amount === 0 && line.requestedAmount === 200));
  assert.equal(JSON.stringify(log).includes('PRIVATE_'), false);
});
