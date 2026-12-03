import { describe, it, expect, vi } from 'vitest';
import type { Contact } from '@/types';
import {
  buildRecipientInsertRows,
  dedupeContactsForBroadcast,
  insertRecipientBatches,
  isMissingAccountIdSchemaError,
  type RecipientInsertRow,
} from './use-broadcast-sending';

function makeContact(id: string, phone: string, name = 'Lead'): Contact {
  return {
    id,
    user_id: 'user-1',
    account_id: 'acct-1',
    phone,
    name,
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-01T00:00:00Z',
  };
}

describe('broadcast recipient batch insertion', () => {
  it('deduplicates contacts by id while preserving order and first template params', () => {
    const c1 = makeContact('c-1', '+919999000001', 'Alice');
    const c2 = makeContact('c-2', '+919999000002', 'Bob');
    const c1Dup = makeContact('c-1', '+919999000001', 'Alice Duplicate');

    const deduped = dedupeContactsForBroadcast([c1, c2, c1Dup]);
    expect(deduped).toHaveLength(2);
    expect(deduped.map((c) => c.id)).toEqual(['c-1', 'c-2']);

    const rows = buildRecipientInsertRows({
      accountId: 'acct-tenant-1',
      broadcastId: 'bc-100',
      contacts: [c1, c2, c1Dup],
      paramsByContact: new Map([
        ['c-1', ['Alice']],
        ['c-2', ['Bob']],
      ]),
    });

    expect(rows).toEqual([
      {
        account_id: 'acct-tenant-1',
        broadcast_id: 'bc-100',
        contact_id: 'c-1',
        status: 'pending',
        template_params: ['Alice'],
      },
      {
        account_id: 'acct-tenant-1',
        broadcast_id: 'bc-100',
        contact_id: 'c-2',
        status: 'pending',
        template_params: ['Bob'],
      },
    ]);
  });

  it('inserts recipients in bounded batches preserving account_id and campaign relationship', async () => {
    const insertedBatches: RecipientInsertRow[][] = [];
    const mockSupabase = {
      from: vi.fn(() => ({
        insert: vi.fn(async (batch: RecipientInsertRow[]) => {
          insertedBatches.push(batch);
          return { error: null };
        }),
      })),
    };

    const contacts = Array.from({ length: 5 }, (_, i) =>
      makeContact(`c-${i}`, `+91999900000${i}`),
    );
    const rows = buildRecipientInsertRows({
      accountId: 'acct-1',
      broadcastId: 'bc-1',
      contacts,
      paramsByContact: new Map(),
    });

    await insertRecipientBatches({
      supabase: mockSupabase as never,
      broadcastId: 'bc-1',
      rows,
      batchSize: 2,
      formatBatchError: (b, err) => `Failed batch ${b}: ${err}`,
    });

    expect(insertedBatches).toHaveLength(3);
    expect(insertedBatches.map((b) => b.length)).toEqual([2, 2, 1]);
    for (const batch of insertedBatches) {
      for (const row of batch) {
        expect(row.account_id).toBe('acct-1');
        expect(row.broadcast_id).toBe('bc-1');
        expect(row.status).toBe('pending');
      }
    }
  });

  it('falls back cleanly without account_id when PostgREST schema cache is stale, keeping all subsequent batches compatible', async () => {
    const insertedBatches: Array<Array<Record<string, unknown>>> = [];
    let firstAttempt = true;

    const mockSupabase = {
      from: vi.fn(() => ({
        insert: vi.fn(async (batch: Array<Record<string, unknown>>) => {
          insertedBatches.push(batch);
          if (firstAttempt) {
            firstAttempt = false;
            return {
              error: {
                code: 'PGRST204',
                message:
                  "Could not find the 'account_id' column of 'broadcast_recipients' in the schema cache",
              },
            };
          }
          return { error: null };
        }),
      })),
    };

    const rows = buildRecipientInsertRows({
      accountId: 'acct-1',
      broadcastId: 'bc-1',
      contacts: [
        makeContact('c-1', '+919999000001'),
        makeContact('c-2', '+919999000002'),
        makeContact('c-3', '+919999000003'),
      ],
      paramsByContact: new Map(),
    });

    await insertRecipientBatches({
      supabase: mockSupabase as never,
      broadcastId: 'bc-1',
      rows,
      batchSize: 2,
      formatBatchError: (b, err) => `Failed batch ${b}: ${err}`,
    });

    // Attempt 1 (batch 1 with account_id) fails -> retries batch 1 without account_id -> batch 2 immediately omits account_id
    expect(insertedBatches).toHaveLength(3);
    expect(insertedBatches[0][0]).toHaveProperty('account_id', 'acct-1');
    expect(insertedBatches[1][0]).not.toHaveProperty('account_id');
    expect(insertedBatches[1][0]).toMatchObject({
      broadcast_id: 'bc-1',
      contact_id: 'c-1',
      status: 'pending',
    });
    expect(insertedBatches[2][0]).not.toHaveProperty('account_id');
    expect(insertedBatches[2][0]).toMatchObject({
      broadcast_id: 'bc-1',
      contact_id: 'c-3',
      status: 'pending',
    });
  });

  it('marks the broadcast failed and throws on non-schema DB errors', async () => {
    const broadcastUpdates: Array<{ payload: Record<string, unknown>; eqCol: string; eqVal: string }> = [];

    const mockSupabase = {
      from: vi.fn((table: string) => {
        if (table === 'broadcast_recipients') {
          return {
            insert: vi.fn(async () => ({
              error: { code: '23503', message: 'violates foreign key constraint' },
            })),
          };
        }
        return {
          update: vi.fn((payload: Record<string, unknown>) => ({
            eq: vi.fn(async (eqCol: string, eqVal: string) => {
              broadcastUpdates.push({ payload, eqCol, eqVal });
              return { error: null };
            }),
          })),
        };
      }),
    };

    const rows = buildRecipientInsertRows({
      accountId: 'acct-1',
      broadcastId: 'bc-fail',
      contacts: [
        makeContact('c-1', '+919999000001'),
        makeContact('c-2', '+919999000002'),
      ],
      paramsByContact: new Map(),
    });

    await expect(
      insertRecipientBatches({
        supabase: mockSupabase as never,
        broadcastId: 'bc-fail',
        rows,
        formatBatchError: (b, err) => `Failed to insert recipient batch ${b}: ${err}`,
      }),
    ).rejects.toThrow('Failed to insert recipient batch 1: violates foreign key constraint');

    expect(broadcastUpdates).toEqual([
      {
        payload: { status: 'failed', failed_count: 2 },
        eqCol: 'id',
        eqVal: 'bc-fail',
      },
    ]);
  });

  it('detects missing account_id schema errors accurately', () => {
    expect(
      isMissingAccountIdSchemaError({
        code: 'PGRST204',
        message: "Could not find the 'account_id' column of 'broadcast_recipients' in the schema cache",
      }),
    ).toBe(true);
    expect(
      isMissingAccountIdSchemaError({
        code: '42703',
        message: 'column "account_id" of relation "broadcast_recipients" does not exist',
      }),
    ).toBe(true);
    expect(
      isMissingAccountIdSchemaError({
        code: '23505',
        message: 'duplicate key value violates unique constraint',
      }),
    ).toBe(false);
  });
});
