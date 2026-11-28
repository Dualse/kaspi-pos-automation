import { KASPI_QRPAY_URL } from './config.js';
import { loggedFetch, signedQrPayHeaders } from './helpers.js';
import { amountMatches, operationId } from './payment-gateway.js';
import { cashierId } from './session.js';

const waiting = new Set(['QrTokenCreated', 'QrTokenScanned', 'Wait']);
const unpaid = new Set(['CancelledByUser', 'CancelledByExternalSource', 'QrTokenDiscarded', 'Expired', 'Rejected']);

function bankAmount(data, expected) {
  const value = data.Amount ?? data.PaymentAmount;
  const text = typeof value === 'string' && /^([0-9]+(?:[.,]0{1,2})?)\s*(?:₸|KZT)$/u.exec(value.trim());
  return {
    value,
    matches: amountMatches(text ? text[1].replace(',', '.') : value, expected),
    kzt: data.Currency === 'KZT' || Boolean(text)
  };
}

export function bankKaspi(env = process.env, request = loggedFetch) {
  const { KASPI_PROFILE_ID: profile, KASPI_ORGANIZATION_ID: organization, KASPI_EMPLOYEE_ID: employee,
    KASPI_POS_LATITUDE, KASPI_POS_LONGITUDE, KASPI_QR_TIME_OFFSET: timeOffset } = env;
  const latitude = Number(KASPI_POS_LATITUDE);
  const longitude = Number(KASPI_POS_LONGITUDE);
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

  return {
    requiresSession: true,
    matchesCashier,
    async create(row, session) {
      const result = await call('/v01/qr-token/create', session,
        { PaymentAmount: row.amount, DeviceInterface: 'Pos', Latitude: latitude, Longitude: longitude });
      if (!result.data) return result;
      const data = result.data;
      const amount = bankAmount(data, row.amount);
      if (!compatibleScope(data)) return { operation: data.QrOperationId, reason: 'payment_scope_mismatch' };
      if (amount.value != null && !amount.matches) return { operation: data.QrOperationId, reason: 'amount_mismatch' };
      return {
        operation: data.QrOperationId, link: data.QrToken, expiry: expiryMillis(data.ExpireDate),
        verified: true
      };
    },
    async status(row, session) {
      const result = await call('/v02/kaspi-qr/status?qrOperationId=' + row.operation_id, session);
      if (!result.data) return result;
      const data = result.data;
      const reportedId = operationId(data.QrOperationId ?? data.OperationId ?? data.Id);
      if (reportedId !== row.operation_id) return { verified: false, reason: reportedId ? 'operation_mismatch' : 'operation_unverified' };
      if (!compatibleScope(data)) return { verified: false, reason: 'payment_scope_mismatch' };
      const amount = bankAmount(data, row.amount);
      if (unpaid.has(data.Status)) return { status: data.Status, verified: true };
      if (amount.value != null && !amount.matches) return { verified: false, reason: 'amount_mismatch' };
      if (waiting.has(data.Status)) return { status: data.Status, verified: true };
      if (data.Status !== 'Processed') return { verified: false, reason: 'unverified_status' };
      if (amount.matches && amount.kzt) return { status: data.Status, verified: true };

      const id = Number(row.operation_id);
      if (!Number.isSafeInteger(id) || String(id) !== row.operation_id) return { verified: false, reason: 'details_unavailable' };
      const detail = await call('/v01/kaspi-qr/operations/details', session, { Id: id, OperationMethod: 0 });
      if (!detail.data) return { verified: false, reason: detail.reason === 'session_expired' ? detail.reason : 'details_unavailable' };
      const detailId = detail.data.QrOperationId ?? detail.data.OperationId ?? detail.data.Id;
      if (detailId != null && operationId(detailId) !== row.operation_id) return { verified: false, reason: 'operation_mismatch' };
      if (!compatibleScope(detail.data)) return { verified: false, reason: 'payment_scope_mismatch' };
      const settledAmount = bankAmount(detail.data, row.amount);
      if (settledAmount.value != null && !settledAmount.matches) return { verified: false, reason: 'amount_mismatch' };
      if (!amount.matches && !settledAmount.matches) return { verified: false, reason: 'amount_unverified' };
      if (!amount.kzt && !settledAmount.kzt) return { verified: false, reason: 'currency_unverified' };
      return { status: data.Status, verified: true };
    }
  };
}
