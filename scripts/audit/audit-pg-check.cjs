/**
 * 项10 真 PG 验收：分区表、脱敏落库、保留清理、查询分页。
 * 连接串由 DSH__AUDIT__PG__URL 注入，不写死。
 */
const { createPgPool } = require('../../packages/platform-core/dist/audit/pg-pool.js');
const { AuditService } = require('../../packages/platform-core/dist/audit/audit.service.js');

const url = process.env.DSH__AUDIT__PG__URL;
if (!url) throw new Error('DSH__AUDIT__PG__URL 必填');

const REDACT_KEYS = ['authorization', 'password', 'token', 'apiKey'];

(async () => {
  const pool = createPgPool(url, 5);
  const svc = new AuditService(pool, { audit: { pg: { redactKeys: REDACT_KEYS, retentionDays: 30 } } });
  const out = {};

  await svc.record({
    actor: 'e2e',
    scope: 'platform',
    action: 'e2e.redact',
    status: 'success',
    payload: {
      authorization: 'Bearer SUPER-SECRET',
      nested: { password: 'p@ss', token: 'tok-123', visible: 'keep-me' },
      OK: 'visible',
    },
  });
  const inserted = await pool.query("SELECT payload FROM audit_events WHERE action = 'e2e.redact' ORDER BY ts DESC LIMIT 1");
  out.redactedPayload = inserted.rows[0]?.payload;
  out.redacted = JSON.stringify(out.redactedPayload).includes('[REDACTED]')
    && !JSON.stringify(out.redactedPayload).includes('SUPER-SECRET')
    && JSON.stringify(out.redactedPayload).includes('keep-me');

  await svc.record({
    actor: 'e2e',
    scope: 'platform',
    action: 'e2e.old',
    status: 'success',
    ts: new Date(Date.now() - 40 * 24 * 3600 * 1000).toISOString(),
    payload: { note: '40 days old' },
  });
  out.pruned = await svc.prune(30);
  const oldLeft = await pool.query("SELECT COUNT(*)::int AS n FROM audit_events WHERE action = 'e2e.old'");
  out.oldRowsLeft = oldLeft.rows[0].n;

  const q = await svc.query({ actor: 'e2e', page: 1, pageSize: 5 });
  out.query = { total: q.total, page: q.page, pageSize: q.pageSize, items: q.items.length };

  const parts = await pool.query(
    "SELECT inhrelid::regclass::text AS name FROM pg_inherits WHERE inhparent = 'audit_events'::regclass ORDER BY 1",
  );
  out.partitions = parts.rows.map((r) => r.name);
  out.parentPartitioned = (await pool.query(
    "SELECT relkind FROM pg_class WHERE oid = 'audit_events'::regclass",
  )).rows[0]?.relkind;
  out.columns = (await pool.query(
    "SELECT column_name FROM information_schema.columns WHERE table_name = 'audit_events' ORDER BY ordinal_position",
  )).rows.map((r) => r.column_name);
  out.ok = out.redacted && out.pruned === 1 && out.oldRowsLeft === 0
    && out.parentPartitioned === 'p' && out.partitions.length >= 4;
  console.log('AUDIT_PG_CHECK ' + JSON.stringify(out));
  await pool.end();
  process.exit(out.ok ? 0 : 1);
})().catch(async (error) => {
  console.error('AUDIT_PG_CHECK_FAIL', error);
  process.exit(1);
});
