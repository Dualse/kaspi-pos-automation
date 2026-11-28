import { KASPI_QRPAY_URL } from './config.js';
import { loggedFetch, signedQrPayHeaders } from './helpers.js';
import { amountMatches, operationId } from './payment-gateway.js';
import { cashierId } from './session.js';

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
      return {
        operation: data.QrOperationId, link: data.QrToken, expiry: expiryMillis(data.ExpireDate),
        verified: compatibleScope(data) && amountMatches(data.Amount, row.amount)
      };
    },
    async status(row, session) {
      const result = await call('/v02/kaspi-qr/status?qrOperationId=' + row.operation_id, session);
      if (!result.data) return result;
      const data = result.data;
      const reportedId = operationId(data.QrOperationId ?? data.OperationId);
      const waiting = ['QrTokenCreated', 'QrTokenScanned', 'Wait'].includes(data.Status);
      if (reportedId !== row.operation_id) return { verified: false, reason: reportedId ? 'operation_mismatch' : 'operation_unverified' };
      if (!compatibleScope(data)) return { verified: false, reason: 'payment_scope_mismatch' };
      if (!waiting && !amountMatches(data.Amount, row.amount)) return { verified: false, reason: 'amount_unverified' };
      if (!waiting && data.Currency !== 'KZT') return { verified: false, reason: 'currency_unverified' };
      return { status: data.Status, verified: true };
    }
  };
}
