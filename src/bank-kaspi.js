import { KASPI_QRPAY_URL } from './config.js';
import { loggedFetch, signedQrPayHeaders } from './helpers.js';
import { amountMatches, operationId } from './payment-gateway.js';
import { cashierId } from './session.js';

const waiting = new Set(['QrTokenCreated', 'QrTokenScanned', 'Wait']);
const unpaid = new Set(['CancelledByUser', 'CancelledByExternalSource', 'QrTokenDiscarded', 'Expired', 'Rejected']);

function bankAmount(data, expected) {
  const present = value => typeof value === 'string' ? Boolean(value.trim()) : value != null;
  const value = [data.Amount, data.PaymentAmount].find(present);
  const text = typeof value === 'string' &&
    /^(\d{1,3}(?:[ \u00a0\u202f]\d{3})+|\d+)(?:([.,])(\d{1,2}))?(?:\s*(₸|KZT|тг\.?|тенге))?$/iu.exec(value.trim());
  const normalized = text ? text[1].replace(/[ \u00a0\u202f]/g, '') + (text[3] ? '.' + text[3] : '') : value;
  const parsed = Boolean(text) || typeof value === 'number' && Number.isFinite(value);
  return {
    value,
    normalized: parsed && Number.isFinite(Number(normalized)) ? Number(normalized) : null,
    matches: parsed && amountMatches(normalized, expected),
    kzt: data.Currency === 'KZT' || Boolean(text?.[4]),
    failure: !parsed ? 'amount_format_unverified' : amountMatches(normalized, 0) ? 'amount_zero' : 'amount_mismatch'
  };
}

export function bankKaspi(env = process.env, request = loggedFetch, log = console.info) {
  const { KASPI_PROFILE_ID: profile, KASPI_ORGANIZATION_ID: organization, KASPI_EMPLOYEE_ID: employee,
    KASPI_POS_LATITUDE, KASPI_POS_LONGITUDE, KASPI_QR_TIME_OFFSET: timeOffset } = env;
  const latitude = Number(KASPI_POS_LATITUDE);
  const longitude = Number(KASPI_POS_LONGITUDE);
  const pilotZeroQr = env.GATEWAY_PILOT_ONLY === '1' && env.GATEWAY_PILOT_ALLOW_ZERO_QR === '1';
  if (!cashierId(profile) || !cashierId(organization) || employee && !cashierId(employee)) {
    throw new Error('cashier_binding_invalid');
  }
  if (!KASPI_POS_LATITUDE?.trim() || !KASPI_POS_LONGITUDE?.trim() ||
      !Number.isFinite(latitude) || Math.abs(latitude) > 90 ||
      !Number.isFinite(longitude) || Math.abs(longitude) > 180 ||
      timeOffset && !/^[+-](?:0\d|1[0-4]):[0-5]\d$/.test(timeOffset)) {
    throw new Error('cashier_location_invalid');
  }

  function matchesCashier(session) {
    return session?.isCashier === true && cashierId(session.profileId) === profile &&
      cashierId(session.organizationId) === organization && (!employee || cashierId(session.empId) === employee);
  }

  function expiryMillis(value) {
    if (typeof value !== 'string') return null;
    const withOffset = /(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? value : timeOffset && value + timeOffset;
    return withOffset ? Date.parse(withOffset) : null;
  }

  async function call(path, session, body) {
    if (!matchesCashier(session)) return { reason: 'cashier_mismatch' };
    const url = KASPI_QRPAY_URL + path;
    const payload = body && JSON.stringify(body);
    const response = await request(url, {
      body: payload,
      method: payload ? 'POST' : 'GET',
      headers: { ...signedQrPayHeaders(url, { ...session, decryptedSecret: Buffer.from(session.secret, 'base64') }, payload),
        ...(payload && { 'Content-Type': 'application/json' }) }
    });
    if (response.status === 401) return { reason: 'session_expired' };
    if (!response.ok) return { reason: 'bank_http_error' };
    const result = await response.json();
    if (result.StatusCode === -101001) return { reason: 'session_expired' };
    if (result.StatusCode !== 0 || !result.Data) return { reason: 'bank_rejected_request' };
    return { data: result.Data };
  }

  function compatibleScope(data) {
    return (data.ProfileId == null || cashierId(data.ProfileId) === profile) &&
      (data.OrganizationId == null || cashierId(data.OrganizationId) === organization) &&
      (!employee || data.EmpId == null || cashierId(data.EmpId) === employee) && data.IsSandbox !== true &&
      (data.Currency == null || data.Currency === 'KZT');
  }

  function pilotAllowsZero(row, data, amount) {
    if (!pilotZeroQr || row.amount !== 200 || amount.failure !== 'amount_zero') return false;
    const alternate = bankAmount({ PaymentAmount: data.PaymentAmount }, row.amount);
    return alternate.value == null || alternate.matches || alternate.failure === 'amount_zero';
  }

  function logPilot(phase, row, data) {
    if (!pilotZeroQr) return;
    const status = data.Status;
    log({
      event: 'kaspi_pilot_response', phase, attemptId: row.id,
      operationId: operationId(data.QrOperationId ?? data.OperationId ?? data.Id),
      requestedAmount: row.amount,
      amount: bankAmount({ Amount: data.Amount }, row.amount).normalized,
      paymentAmount: bankAmount({ PaymentAmount: data.PaymentAmount }, row.amount).normalized,
      currency: bankAmount(data, row.amount).kzt ? 'KZT' : data.Currency == null ? null : 'other',
      status: waiting.has(status) || unpaid.has(status) || status === 'Processed' ? status : status ? 'unknown' : null
    });
  }

  return {
    requiresSession: true,
    matchesCashier,
    async create(row, session) {
      const result = await call('/v01/qr-token/create', session,
        { PaymentAmount: row.amount, DeviceInterface: 'Pos', Latitude: latitude, Longitude: longitude });
      if (!result.data) return result;
      const data = result.data;
      logPilot('create', row, data);
      const amount = bankAmount(data, row.amount);
      const expiry = expiryMillis(data.ExpireDate);
      if (!compatibleScope(data)) return { operation: data.QrOperationId, expiry, reason: 'payment_scope_mismatch' };
      if (amount.value != null && !amount.matches && !pilotAllowsZero(row, data, amount)) {
        return { operation: data.QrOperationId, expiry, reason: amount.failure };
      }
      return {
        operation: data.QrOperationId, link: data.QrToken, expiry,
        verified: true
      };
    },
    async status(row, session, { knownOperation = false } = {}) {
      const result = await call('/v02/kaspi-qr/status?qrOperationId=' + row.operation_id, session);
      if (!result.data) return result;
      const data = result.data;
      logPilot('status', row, data);
      const echoedId = data.QrOperationId ?? data.OperationId ?? data.Id;
      const reportedId = operationId(echoedId);
      // Kaspi can return Id: 0 when it discards an already identified QR.
      const discarded = knownOperation && operationId(row.operation_id) && data.Status === 'QrTokenDiscarded' && echoedId === 0;
      if (!discarded && reportedId !== row.operation_id) {
        return { verified: false, reason: reportedId ? 'operation_mismatch' : 'operation_unverified' };
      }
      if (!compatibleScope(data)) return { verified: false, reason: 'payment_scope_mismatch' };
      const amount = bankAmount(data, row.amount);
      if (unpaid.has(data.Status)) return { status: data.Status, verified: true };
      if (amount.value != null && !amount.matches && !(waiting.has(data.Status) && pilotAllowsZero(row, data, amount))) {
        return { verified: false, reason: amount.failure };
      }
      if (waiting.has(data.Status)) return { status: data.Status, verified: true };
      if (data.Status !== 'Processed') return { verified: false, reason: 'unverified_status' };
      if (amount.matches && amount.kzt) return { status: data.Status, verified: true };

      const id = Number(row.operation_id);
      if (!Number.isSafeInteger(id) || String(id) !== row.operation_id) return { verified: false, reason: 'details_unavailable' };
      const detail = await call('/v01/kaspi-qr/operations/details', session, { Id: id, OperationMethod: 0 });
      if (!detail.data) return { verified: false, reason: detail.reason === 'session_expired' ? detail.reason : 'details_unavailable' };
      logPilot('details', row, detail.data);
      const detailId = detail.data.QrOperationId ?? detail.data.OperationId ?? detail.data.Id;
      if (detailId != null && operationId(detailId) !== row.operation_id) return { verified: false, reason: 'operation_mismatch' };
      if (!compatibleScope(detail.data)) return { verified: false, reason: 'payment_scope_mismatch' };
      const settledAmount = bankAmount(detail.data, row.amount);
      if (settledAmount.value != null && !settledAmount.matches) return { verified: false, reason: settledAmount.failure };
      if (!amount.matches && !settledAmount.matches) return { verified: false, reason: 'amount_unverified' };
      if (!amount.kzt && !settledAmount.kzt) return { verified: false, reason: 'currency_unverified' };
      return { status: data.Status, verified: true };
    }
  };
}
