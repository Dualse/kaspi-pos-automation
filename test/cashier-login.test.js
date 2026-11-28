import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { loginCashier } from '../src/cashier-login.js';

const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const x509 = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const organization = { ProfileId: 42, OrganizationId: 'ORG1', EmpId: 'E1', OrganizationName: 'Test Organization', IsCashier: true };

async function loginWith(reply) {
  const messages = [
    { meta: { pId: 'synthetic-process' } },
    { view: { code: 'EnterOtp' } },
    { data: { type: 'kpDeviceRegistration' } },
    { success: true, data: { tokenSN: 'synthetic-token', x509 } },
    reply
  ];
  try {
    return await loginCashier('7000000000', async () => '1234', { request: async () => Response.json(messages.shift()) });
  } finally {
    assert.equal(messages.length, 0);
  }
}

test('OTP registration uses successful organization context and preserves IDs for enrollment', async () => {
  const result = await loginWith({ StatusCode: 0, Data: { Current: organization } });
  assert.deepEqual([result.profileId, result.organizationId, result.empId, result.isCashier],
    [42, 'ORG1', 'E1', true]);
});

test('HTTP 200 with no organization or no cashier role gives a specific error', async () => {
  await assert.rejects(loginWith({ StatusCode: -1, Data: {} }), /login_organization_unavailable/);
  await assert.rejects(loginWith({ StatusCode: 0, Data: { Current: { ...organization, IsCashier: false } } }),
    /cashier_role_required/);
});

test('login only spends a slot when local input is valid and stops before the first request at the limit', async () => {
  let claimed = 0;
  let requested = 0;
  const options = {
    claimLogin() { claimed++; return false; },
    request() { requested++; throw new Error('unexpected_request'); }
  };
  await assert.rejects(loginCashier('700123', () => '', options), /invalid_phone/);
  assert.equal(claimed, 0);
  await assert.rejects(loginCashier('7000000000', () => '', options), /login_rate_limited/);
  assert.equal(claimed, 1);
  assert.equal(requested, 0);
});
