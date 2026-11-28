import { loadGatewayConfig } from './src/gateway-config.js';
import { openLedger } from './src/gateway-store.js';
import { createGateway } from './src/payment-gateway.js';
import { createGatewayServer } from './src/gateway-http.js';
import { mockKaspi } from './src/mock-kaspi.js';

process.umask(0o077);
const config = loadGatewayConfig();
const ledger = openLedger(config);
const driver = config.mode === 'mock' ? mockKaspi(ledger) : (await import('./src/bank-kaspi.js')).bankKaspi();
const gateway = createGateway(ledger, driver, config);
const server = createGatewayServer(gateway, config);

async function tick() {
  try {
    await gateway.tick();
  } catch (error) {
    console.error('gateway_worker_error', error.code ?? error.name);
  } finally {
    setTimeout(tick, 2000).unref();
  }
}

server.listen(config.port, '127.0.0.1', () => {
  console.info('gateway_listening', config.port);
  void tick();
});
