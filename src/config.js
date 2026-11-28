import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { tmpdir } from 'node:os';

const identityDir = process.env.KASPI_IDENTITY_DIR ||
  (process.env.NODE_TEST_CONTEXT ? fs.mkdtempSync(path.join(tmpdir(), 'kaspi-identity-')) : null);
if (!identityDir) throw new Error('Missing KASPI_IDENTITY_DIR');
fs.mkdirSync(identityDir, { recursive: true, mode: 0o700 });

function loadOrCreate(file, create) {
  const target = path.join(identityDir, file);
  if (!fs.existsSync(target)) {
    const temp = target + '.' + crypto.randomUUID();
    fs.writeFileSync(temp, JSON.stringify(create()), { mode: 0o600, flag: 'wx' });
    try {
      fs.linkSync(temp, target);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    } finally {
      fs.unlinkSync(temp);
    }
  }
  if (fs.statSync(target).mode & 0o077) throw new Error('Kaspi identity file permissions must be 0600');
  return JSON.parse(fs.readFileSync(target, 'utf8'));
}

const savedPair = loadOrCreate('keypair.json', () => {
  const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
    publicKey: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  };
});
const ecKeyPair = {
  privateKey: crypto.createPrivateKey({ key: Buffer.from(savedPair.privateKey, 'base64'), format: 'der', type: 'pkcs8' }),
  publicKey: crypto.createPublicKey({ key: Buffer.from(savedPair.publicKey, 'base64'), format: 'der', type: 'spki' }),
};
export { ecKeyPair };

// Uncompressed EC public key point (base64)
const pubKeyDer = ecKeyPair.publicKey.export({ type: 'spki', format: 'der' });
const x509B64 = pubKeyDer.toString('base64');
const uncompressedPoint = pubKeyDer.slice(pubKeyDer.length - 65);
const pkB64 = uncompressedPoint.toString('base64');
const pkTagHash = crypto.createHash('md5').update(pkB64).digest('hex');

// ─── Device identity (persisted to device.json) ───

const { deviceId, installId, pinHash } = loadOrCreate('device.json', () => ({
  deviceId: crypto.randomUUID().toUpperCase(),
  installId: crypto.randomUUID().toUpperCase(),
  pinHash: crypto.createHash('md5').update(crypto.randomBytes(16)).digest('hex'),
}));

export const DEVICE = {
  deviceId,
  installId,
  pk: pkB64,
  pkTag: pkTagHash,
  pinHash,
  x509: x509B64,
};

// ─── Kaspi Base URLs ───

export const KASPI_ENTRANCE_URL = 'https://entrance-pay.kaspi.kz';
export const KASPI_MTOKEN_URL = 'https://mtoken.kaspi.kz';
export const KASPI_QRPAY_URL = 'https://qrpay.kaspi.kz';

// ─── App version & device constants ───
// Defaults match a known-good Kaspi Pay client. Override via .env if needed.
// ⚠️ The Kaspi API validates these parameters. Kaspi raises the minimum app version periodically; when it does,
// login fails at the phone step with view.onOpenAlarm.error.code = "OldVersionToUpdate" ("Обновите приложение,
// чтобы войти") for EVERY cashier. Fix: set APP_VERSION/APP_BUILD to the current Kaspi Pay iOS release (App Store
// version + its iOS build number) and restart. Kaspi moved to date-based versions after 4.116 (26.0907, 26.0914, …).
export const APP = {
  version: process.env.APP_VERSION || '26.1029',
  build: process.env.APP_BUILD || '1128',
  platform: process.env.APP_PLATFORM || 'iOS',
  platformVer: process.env.APP_PLATFORM_VER || '18.4',
  locale: process.env.APP_LOCALE || 'ru-RU',
  model: process.env.APP_MODEL || 'iPhone16,2',
  brand: process.env.APP_BRAND || 'Apple',
  deviceName: process.env.APP_DEVICE_NAME || 'iPhone',
  screenW: process.env.APP_SCREEN_W || '430.0',
  screenH: process.env.APP_SCREEN_H || '932.0',
  cfNetwork: process.env.APP_CFNETWORK || 'CFNetwork/3826.400.120',
  darwin: process.env.APP_DARWIN || 'Darwin/24.4.0',
};

export const UA_NATIVE = `Kaspi%20Pay/${APP.build} ${APP.cfNetwork} ${APP.darwin}`;
export const UA_BROWSER = `Mozilla/5.0 (iPhone; CPU iPhone OS ${APP.platformVer.replace('.', '_')} like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148`;

export const ENTRANCE_HEADERS_BASE = {
  Accept: 'application/json, text/plain, */*',
  'Content-Type': 'application/json',
  'Accept-Language': 'ru',
  'Accept-Encoding': 'gzip, deflate, br',
  Origin: KASPI_ENTRANCE_URL,
  'Sec-Fetch-Site': 'same-origin',
  'Sec-Fetch-Mode': 'cors',
  'Sec-Fetch-Dest': 'empty',
  'User-Agent': UA_BROWSER,
};
