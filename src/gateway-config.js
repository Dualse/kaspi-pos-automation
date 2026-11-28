export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const safeId = /^[A-Za-z0-9_-]{1,64}$/;
export const secret = /^[a-f0-9]{64}$/;

export function loadGatewayConfig(env = process.env) {
  const {
    GATEWAY_MODE: mode, GATEWAY_ENV: environment, GATEWAY_CASHIER: cashier,
    GATEWAY_TOKEN: token, GATEWAY_DB_PATH: dbPath, GATEWAY_SESSION_KEY: sessionKey,
    GATEWAY_WEBHOOK_URL: webhookUrl, GATEWAY_WEBHOOK_SECRET: webhookSecret,
    GATEWAY_WEBHOOK_KEY_ID: keyId = 'v1'
  } = env;
  const port = Number(env.GATEWAY_PORT || 4180);
  const pilot = env.GATEWAY_PILOT_ONLY === '1';
  const pilotZeroQr = env.GATEWAY_PILOT_ALLOW_ZERO_QR;
  const callback = new URL(webhookUrl || 'http://localhost');
  if (!(mode === 'mock' && environment === 'sandbox' || mode === 'kaspi' && environment === 'live') ||
      !safeId.test(cashier ?? '') || !dbPath ||
      ![token, sessionKey, webhookSecret].every(value => secret.test(value ?? '')) ||
      new Set([token, sessionKey, webhookSecret]).size !== 3 || !safeId.test(keyId) ||
      callback.protocol !== 'http:' || callback.hostname !== '127.0.0.1' || !callback.port ||
      callback.pathname !== '/pay/kaspi/events' || callback.username || callback.password || callback.search || callback.hash ||
      !Number.isInteger(port) || port < 1 || port > 65535 ||
      (env.GATEWAY_PILOT_ONLY && !['0', '1'].includes(env.GATEWAY_PILOT_ONLY)) ||
      (pilotZeroQr && !['0', '1'].includes(pilotZeroQr)) || (pilotZeroQr === '1' && !pilot) ||
      pilot && (mode !== 'kaspi' || !env.KASPI_IDENTITY_DIR?.startsWith('/'))) throw new Error('Invalid gateway configuration');
  const webhookKeys = { [keyId]: webhookSecret };
  if (env.GATEWAY_PREVIOUS_WEBHOOK_KEY_ID || env.GATEWAY_PREVIOUS_WEBHOOK_SECRET) {
    const previous = env.GATEWAY_PREVIOUS_WEBHOOK_KEY_ID;
    if (!safeId.test(previous ?? '') || Object.hasOwn(webhookKeys, previous) ||
        !secret.test(env.GATEWAY_PREVIOUS_WEBHOOK_SECRET ?? '') ||
        [token, sessionKey, webhookSecret].includes(env.GATEWAY_PREVIOUS_WEBHOOK_SECRET)) throw new Error('Invalid previous webhook key');
    Object.defineProperty(webhookKeys, previous, { value: env.GATEWAY_PREVIOUS_WEBHOOK_SECRET });
  }
  return { mode, environment, cashier, token, dbPath, sessionKey, webhookUrl: callback.href, keyId, webhookKeys, port, pilot };
}
