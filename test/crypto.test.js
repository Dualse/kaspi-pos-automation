import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const { computeTokenSnMac, computeXSU } = await import('../src/crypto.js');

describe('computeTokenSnMac', () => {
  it('should return 6-digit string', () => {
    const secret = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
    const result = computeTokenSnMac('TSN12345', secret);
    assert.match(result, /^\d{6}$/);
  });

  it('should return 000000 when secret is null', () => {
    const result = computeTokenSnMac('TSN12345', null);
    assert.equal(result, '000000');
  });
});

describe('computeXSU', () => {
  it('should return md5 hex of lowercased url', () => {
    const result = computeXSU('https://example.com/Path');
    assert.match(result, /^[0-9a-f]{32}$/);
  });

  it('should be case-insensitive', () => {
    const a = computeXSU('HTTPS://EXAMPLE.COM');
    const b = computeXSU('https://example.com');
    assert.equal(a, b);
  });
});
