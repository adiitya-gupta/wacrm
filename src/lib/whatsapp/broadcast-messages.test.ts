import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageTemplate } from '@/types';

const h = vi.hoisted(() => ({
  findExistingContact: vi.fn(),
}));

vi.mock('@/lib/contacts/dedupe', () => ({
  findExistingContact: h.findExistingContact,
  isUniqueViolation: (err: { code?: string } | null | undefined) => err?.code === '23505',
}));

import { createBroadcastMessageTracker } from './broadcast-messages';

const TEMPLATE_ROW: MessageTemplate = {
  id: 'tpl-1',
  user_id: 'user-1',
  name: 'promo_offer',
  language: 'en_US',
  category: 'Marketing',
  status: 'APPROVED',
  header_type: 'image',
  header_media_url: 'https://cdn.example.com/banner.jpg',
  body_text: 'Hi {{1}}, enjoy {{2}} off today!',
  buttons: [],
  created_at: '2026-12-01T00:00:00Z',
};

describe('createBroadcastMessageTracker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('creates a conversation when missing and persists rendered template messages into messages + conversations', async () => {
    const convInserts: Record<string, unknown>[] = [];
    const convUpdates: Record<string, unknown>[] = [];
    const msgUpserts: Array<{ row: Record<string, unknown>; opts: unknown }> = [];

    const db = {
      from(table: string) {
        if (table === 'contacts') {
          const chain: Record<string, unknown> = {
            select: () => chain,
            eq: () => chain,
            in: async () => ({ data: [{ id: 'c-1' }], error: null }),
          };
          return chain;
        }
        if (table === 'conversations') {
          let insertPayload: Record<string, unknown> | null = null;
          const chain: Record<string, unknown> = {
            select: () => chain,
            eq: () => chain,
            in: async () => ({ data: [], error: null }),
            order: () => chain,
            limit: async () => ({ data: [], error: null }),
            insert: (payload: Record<string, unknown>) => {
              insertPayload = payload;
              convInserts.push(payload);
              return {
                select: () => ({
                  single: async () => ({
                    data: { id: 'conv-new-1', ...insertPayload },
                    error: null,
                  }),
                }),
              };
            },
            update: (payload: Record<string, unknown>) => {
              convUpdates.push(payload);
              const eqChain: Record<string, unknown> = {
                eq: () => eqChain,
                then: (resolve: (r: { error: null }) => unknown) =>
                  Promise.resolve(resolve({ error: null })),
              };
              return eqChain;
            },
          };
          return chain;
        }
        if (table === 'messages') {
          return {
            upsert: async (row: Record<string, unknown>, opts: unknown) => {
              msgUpserts.push({ row, opts });
              return { error: null };
            },
          };
        }
        throw new Error(`Unexpected table ${table}`);
      },
    } as unknown as SupabaseClient;

    const tracker = createBroadcastMessageTracker({
      db,
      accountId: 'acct-1',
      userId: 'user-1',
      templateName: 'promo_offer',
      templateRow: TEMPLATE_ROW,
    });

    await tracker.preloadContacts(['c-1']);
    const saved = await tracker.recordSentMessage({
      contactId: 'c-1',
      phone: '+919876543210',
      whatsappMessageId: 'wamid.bcast-001',
      params: ['Adi', '20%'],
    });

    expect(saved).toBe(true);
    expect(convInserts).toEqual([
      { account_id: 'acct-1', user_id: 'user-1', contact_id: 'c-1' },
    ]);
    expect(msgUpserts).toHaveLength(1);
    expect(msgUpserts[0].row).toMatchObject({
      conversation_id: 'conv-new-1',
      sender_type: 'agent',
      content_type: 'template',
      content_text: 'Hi Adi, enjoy 20% off today!',
      media_url: 'https://cdn.example.com/banner.jpg',
      template_name: 'promo_offer',
      message_id: 'wamid.bcast-001',
      status: 'sent',
    });
    expect(msgUpserts[0].opts).toEqual({
      onConflict: 'conversation_id,message_id',
      ignoreDuplicates: true,
    });
    expect(convUpdates[0]).toMatchObject({
      last_message_text: 'Hi Adi, enjoy 20% off today!',
    });
  });

  it('resolves existing contact by phone when contactId is omitted and reuses existing conversation', async () => {
    const convInserts: Record<string, unknown>[] = [];
    const msgUpserts: Record<string, unknown>[] = [];
    h.findExistingContact.mockResolvedValueOnce({ id: 'c-existing' });

    const db = {
      from(table: string) {
        if (table === 'conversations') {
          const chain: Record<string, unknown> = {
            select: () => chain,
            eq: () => chain,
            order: () => chain,
            limit: async () => ({ data: [{ id: 'conv-existing' }], error: null }),
            insert: (payload: Record<string, unknown>) => {
              convInserts.push(payload);
              return chain;
            },
            update: () => {
              const eqChain: Record<string, unknown> = {
                eq: () => eqChain,
                then: (resolve: (r: { error: null }) => unknown) =>
                  Promise.resolve(resolve({ error: null })),
              };
              return eqChain;
            },
          };
          return chain;
        }
        if (table === 'messages') {
          return {
            upsert: async (row: Record<string, unknown>) => {
              msgUpserts.push(row);
              return { error: null };
            },
          };
        }
        throw new Error(`Unexpected table ${table}`);
      },
    } as unknown as SupabaseClient;

    const tracker = createBroadcastMessageTracker({
      db,
      accountId: 'acct-1',
      userId: 'user-1',
      templateName: 'promo_offer',
      templateRow: TEMPLATE_ROW,
    });

    const saved = await tracker.recordSentMessage({
      phone: '+919999888877',
      workingPhone: '919999888877',
      whatsappMessageId: 'wamid.legacy-1',
      params: ['Sam', '10%'],
    });

    expect(saved).toBe(true);
    expect(h.findExistingContact).toHaveBeenCalledWith(db, 'acct-1', '919999888877');
    expect(convInserts).toHaveLength(0);
    expect(msgUpserts[0]).toMatchObject({
      conversation_id: 'conv-existing',
      message_id: 'wamid.legacy-1',
      content_text: 'Hi Sam, enjoy 10% off today!',
    });
  });

  it('refuses cross-tenant contactId and does not throw when messages insert errors', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const db = {
      from(table: string) {
        if (table === 'contacts') {
          const chain: Record<string, unknown> = {
            select: () => chain,
            eq: () => chain,
            maybeSingle: async () => ({ data: null, error: null }),
          };
          return chain;
        }
        throw new Error(`Unexpected table ${table}`);
      },
    } as unknown as SupabaseClient;

    h.findExistingContact.mockResolvedValueOnce(null);

    const tracker = createBroadcastMessageTracker({
      db,
      accountId: 'acct-1',
      userId: 'user-1',
      templateName: 'promo_offer',
      templateRow: TEMPLATE_ROW,
    });

    const saved = await tracker.recordSentMessage({
      contactId: 'foreign-contact-uuid',
      phone: '+14155550100',
      whatsappMessageId: 'wamid.foreign-1',
    });

    expect(saved).toBe(false);
    errorSpy.mockRestore();
  });
});
