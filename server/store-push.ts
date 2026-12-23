import type { DatabaseSync } from 'node:sqlite';
import { rollbackOpenTransaction } from './db-perf.ts';
import { isPushSubscription, type StoredPushDelivery, type StoredPushSubscription } from './push.ts';
import { stringOrNull } from './sql-values.ts';

type PushSubscriptionRecord = {
  subscription: StoredPushSubscription;
  userAgent: string | null;
  createdAt: string;
};

export function createPushRows(db: DatabaseSync) {
  function savePushSubscription(subscription: StoredPushSubscription, userAgent: string | null): void {
    db.prepare(`INSERT INTO push_subscriptions (endpoint, subscription_json, user_agent, created_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET
        subscription_json=excluded.subscription_json, user_agent=excluded.user_agent`)
      .run(subscription.endpoint, JSON.stringify(subscription), userAgent, new Date().toISOString());
  }

  function listPushSubscriptions(): PushSubscriptionRecord[] {
    const rows = db.prepare(`SELECT subscription_json, user_agent, created_at
      FROM push_subscriptions ORDER BY created_at`).all() as Record<string, unknown>[];
    return rows.flatMap(row => {
      if (typeof row.subscription_json !== 'string' || typeof row.created_at !== 'string') return [];
      try {
        const subscription: unknown = JSON.parse(row.subscription_json);
        return isPushSubscription(subscription)
          ? [{ subscription, userAgent: stringOrNull(row.user_agent), createdAt: row.created_at }]
          : [];
      } catch {
        return [];
      }
    });
  }

  function deletePushSubscription(endpoint: string): boolean {
    return db.prepare('DELETE FROM push_subscriptions WHERE endpoint=?').run(endpoint).changes === 1;
  }

  // Per-subscription state lets a failed device retry without duplicating a successful one.
  function listPushDeliveries(): StoredPushDelivery[] {
    const rows = db.prepare(`SELECT delivery_key, endpoint FROM push_subscription_deliveries
      ORDER BY delivery_key, endpoint`).all() as Record<string, unknown>[];
    return rows.flatMap(row => typeof row.delivery_key === 'string' && typeof row.endpoint === 'string'
      ? [{ deliveryKey: row.delivery_key, endpoint: row.endpoint }]
      : []);
  }

  function markPushDelivered(key: string, endpoint: string): void {
    db.prepare(`INSERT OR IGNORE INTO push_subscription_deliveries (delivery_key, endpoint, fired_at)
      VALUES (?, ?, ?)`).run(key, endpoint, new Date().toISOString());
  }

  function prunePushDeliveries(keepKeys: string[]): void {
    const keep = new Set(keepKeys);
    db.exec('BEGIN');
    try {
      for (const delivery of listPushDeliveries()) {
        if (!keep.has(delivery.deliveryKey)) {
          db.prepare('DELETE FROM push_subscription_deliveries WHERE delivery_key=? AND endpoint=?')
            .run(delivery.deliveryKey, delivery.endpoint);
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      rollbackOpenTransaction(db, error);
      throw error;
    }
  }

  return {
    savePushSubscription,
    listPushSubscriptions,
    deletePushSubscription,
    listPushDeliveries,
    markPushDelivered,
    prunePushDeliveries,
  };
}
