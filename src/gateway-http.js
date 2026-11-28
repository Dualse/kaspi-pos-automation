import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import QRCode from 'qrcode';
import { GatewayError, presentAttempt } from './payment-gateway.js';

const route = /^\/v1\/attempts\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(\/qr)?$/;
const unauthorized = new GatewayError(401, 'unauthorized');
const notFound = new GatewayError(404, 'not_found');

async function readJson(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
    throw new GatewayError(415, 'expected_json');
  }
  let length = 0;
  const parts = [];
  for await (const part of request) {
    length += part.length;
    if (length > 4096) throw new GatewayError(413, 'body_too_large');
    parts.push(part);
  }
  try {
    return JSON.parse(Buffer.concat(parts));
  } catch {
    throw new GatewayError(400, 'invalid_json');
  }
}

export function createGatewayServer(gateway, config) {
  const expected = Buffer.from('Bearer ' + config.token);
  return createServer({ requestTimeout: 15_000, headersTimeout: 5000 }, async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      const path = route.exec(request.url);
      if (!path) throw notFound;
      const supplied = Buffer.from(request.headers.authorization ?? '');
      if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) throw unauthorized;
      const [, id, qr] = path;
      let row;
      if (request.method === 'PUT' && !qr) row = await gateway.create(id, await readJson(request));
      else if (request.method === 'GET') {
        row = gateway.attempt(id);
        if (!row) throw notFound;
        if (qr) {
          if (row.state !== 'pending' || !row.qr_url || row.expires_at <= gateway.now()) throw notFound;
          const png = await QRCode.toBuffer(row.qr_url, { type: 'png', width: 320, errorCorrectionLevel: 'M' });
          response.writeHead(200, { 'Content-Type': 'image/png' });
          return response.end(png);
        }
        row = await gateway.reconcile(row);
      } else throw notFound;
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(presentAttempt(row)));
    } catch (error) {
      if (!(error instanceof GatewayError)) console.error('gateway_internal_error', error.code ?? error.name);
      if (!response.headersSent) {
        response.writeHead(error instanceof GatewayError ? error.status : 500, { 'Content-Type': 'application/json' });
      }
      response.end(JSON.stringify({ error: error instanceof GatewayError ? error.message : 'gateway_internal_error' }));
    }
  });
}
