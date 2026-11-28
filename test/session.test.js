import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createEmptySession, sessionFields, applyOrgContext, cashierBinding } from '../src/session.js';

describe('createEmptySession', () => {
  it('should return an object with all fields set to null', () => {
    const session = createEmptySession();
    assert.equal(typeof session, 'object');
    for (const key of sessionFields()) {
      assert.equal(session[key], null, `${key} should be null`);
    }
  });

  it('should return a new object each time', () => {
    const a = createEmptySession();
    const b = createEmptySession();
    assert.notEqual(a, b);
  });
});

describe('sessionFields', () => {
  it('should return an array of strings', () => {
    const fields = sessionFields();
    assert.ok(Array.isArray(fields));
    assert.ok(fields.length > 0);
    for (const f of fields) {
      assert.equal(typeof f, 'string');
    }
  });

  it('should include critical fields', () => {
    const fields = sessionFields();
    assert.ok(fields.includes('processId'));
    assert.ok(fields.includes('tokenSN'));
    assert.ok(fields.includes('profileId'));
    assert.ok(fields.includes('phoneNumber'));
  });
});

describe('applyOrgContext', () => {
  it('should populate session from Current data', () => {
    const session = createEmptySession();
    const data = {
      UserId: 'U123',
      PhoneNumber: '+77001234567',
      Current: {
        ProfileId: 42,
        OrganizationName: 'Test Org',
        OrganizationId: 'ORG1',
        EmpId: 'E1',
        IsCashier: true,
      },
    };
    applyOrgContext(session, data);
    assert.equal(session.userId, 'U123');
    assert.equal(session.phoneNumber, '+77001234567');
    assert.equal(session.profileId, 42);
    assert.equal(session.orgName, 'Test Org');
    assert.equal(session.isCashier, true);
  });

  it('should not overwrite existing values with falsy data', () => {
    const session = createEmptySession();
    session.profileId = 99;
    applyOrgContext(session, { Current: {} });
    assert.equal(session.profileId, 99);
  });
});

describe('cashierBinding', () => {
  it('preserves bank IDs containing letters and supports an authorized profile without an employee ID', () => {
    const session = createEmptySession();
    applyOrgContext(session, { Current: { ProfileId: 42, OrganizationId: 'ORG1', EmpId: 'E1', IsCashier: true } });
    assert.deepEqual(cashierBinding(session), {
      KASPI_PROFILE_ID: '42', KASPI_ORGANIZATION_ID: 'ORG1', KASPI_EMPLOYEE_ID: 'E1'
    });
    assert.deepEqual(cashierBinding({ ...session, empId: null }), {
      KASPI_PROFILE_ID: '42', KASPI_ORGANIZATION_ID: 'ORG1', KASPI_EMPLOYEE_ID: ''
    });
  });

  it('keeps the bank role and organization mandatory', () => {
    assert.throws(() => cashierBinding({ profileId: 42, organizationId: 'ORG1', isCashier: false }), /cashier_role_required/);
    assert.throws(() => cashierBinding({ profileId: 42, isCashier: true }), /cashier_organization_missing/);
    assert.throws(() => cashierBinding({ profileId: 42, organizationId: 'ORG1', empId: 'unexpected\ntext', isCashier: true }),
      /cashier_employee_id_invalid/);
  });
});
