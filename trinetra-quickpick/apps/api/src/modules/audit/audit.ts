import type { Q } from '../../db/db.ts';

// Append-only audit trail (the table has UPDATE/DELETE rules that discard changes).
export async function audit(
  q: Q,
  e: { tenantId: string | null; actorId?: string | null; action: string; entity: string; entityId?: string | null; reason?: string | null; data?: unknown; correlationId?: string | null },
) {
  await q.query(
    `INSERT INTO audit_logs(tenant_id, actor_id, action, entity, entity_id, reason, data, correlation_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [e.tenantId, e.actorId ?? null, e.action, e.entity, e.entityId ?? null, e.reason ?? null, JSON.stringify(e.data ?? {}), e.correlationId ?? null],
  );
}

// Transactional outbox: written in the same transaction as the state change,
// published to Socket.IO by the outbox worker after commit (TDR §2, §13).
export async function emit(
  q: Q,
  e: { tenantId: string; branchId?: string | null; orderId?: string | null; type: string; payload?: Record<string, unknown> },
) {
  await q.query(
    `INSERT INTO outbox_events(tenant_id, branch_id, order_id, type, payload) VALUES ($1,$2,$3,$4,$5)`,
    [e.tenantId, e.branchId ?? null, e.orderId ?? null, e.type, JSON.stringify(e.payload ?? {})],
  );
}
