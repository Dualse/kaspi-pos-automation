export function mockKaspi(ledger, now = Date.now) {
  return {
    create(row) {
      const operation = ledger.get(`INSERT INTO mock_operations (attempt_id, amount, status, expires_at)
        VALUES (?, ?, 'QrTokenCreated', ?) RETURNING *`, row.id, row.amount, now() + 180_000);
      return { verified: true, operation: operation.id, expiry: operation.expires_at,
        link: 'https://qr.kaspi.kz/stand-' + row.id };
    },
    status(row) {
      const operation = ledger.get('SELECT * FROM mock_operations WHERE id = ?', row.operation_id);
      return { verified: operation?.amount === row.amount && operation?.attempt_id === row.id, status: operation?.status };
    }
  };
}
