import { describe, it, expect, beforeEach, vi } from 'vitest';

const h = vi.hoisted(() => ({
  requireRole: vi.fn(),
  checkRateLimit: vi.fn(),
  sendTemplateMessage: vi.fn(),
  decrypt: vi.fn(),
  recordSentMessage: vi.fn(),
  preloadContacts: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: h.requireRole,
  toErrorResponse: (err: unknown) =>
    Response.json(
      { error: err instanceof Error ? err.message : 'Internal error' },
      { status: 500 }
    ),
}));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: h.checkRateLimit,
  rateLimitResponse: () => Response.json({ error: 'Rate limited' }, { status: 429 }),
  RATE_LIMITS: { broadcast: { limit: 10, windowMs: 60_000 } },
}));

vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTemplateMessage: h.sendTemplateMessage,
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: h.decrypt,
}));

vi.mock('@/lib/whatsapp/broadcast-messages', () => ({
  createBroadcastMessageTracker: () => ({
    preloadContacts: h.preloadContacts,
    recordSentMessage: h.recordSentMessage,
  }),
}));

import { POST } from './route';

describe('POST /api/whatsapp/broadcast — message history tracking', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.checkRateLimit.mockResolvedValue({ success: true });
    h.decrypt.mockReturnValue('meta-token');
    h.preloadContacts.mockResolvedValue(undefined);
    h.recordSentMessage.mockResolvedValue(true);

    const db = {
      from(table: string) {
        if (table === 'whatsapp_config') {
          return {
            select: () => ({
              eq: () => ({
                single: async () => ({
                  data: { phone_number_id: 'pn-1', access_token: 'enc-tok' },
                  error: null,
                }),
              }),
            }),
          };
        }
        if (table === 'message_templates') {
          const chain: Record<string, unknown> = {
            select: () => chain,
            eq: () => chain,
            then: (resolve: (r: { data: unknown[]; error: null }) => unknown) =>
              Promise.resolve(
                resolve({
                  data: [
                    {
                      id: 'tpl-1',
                      user_id: 'user-1',
                      name: 'welcome_promo',
                      language: 'en_US',
                      category: 'Marketing',
                      status: 'approved',
                      body_text: 'Hello {{1}}!',
                      buttons: [],
                    },
                  ],
                  error: null,
                })
              ),
          };
          return chain;
        }
        throw new Error(`Unexpected table ${table}`);
      },
    };

    h.requireRole.mockResolvedValue({
      supabase: db,
      accountId: 'acct-1',
      userId: 'user-1',
    });
  });

  it('persists sent broadcast messages for succeeded recipients and skips failed ones', async () => {
    h.sendTemplateMessage
      .mockResolvedValueOnce({ messageId: 'wamid.ok-1' })
      .mockRejectedValueOnce(new Error('Invalid recipient'));

    const req = new Request('http://localhost/api/whatsapp/broadcast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        template_name: 'welcome_promo',
        template_language: 'en_US',
        recipients: [
          { contactId: 'c-1', phone: '+919999000001', params: ['Alice'] },
          { contactId: 'c-2', phone: '+919999000002', params: ['Bob'] },
        ],
      }),
    });

    const res = await POST(req);
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.sent).toBe(1);
    expect(json.failed).toBe(1);
    expect(h.preloadContacts).toHaveBeenCalledWith(['c-1', 'c-2']);
    expect(h.recordSentMessage).toHaveBeenCalledTimes(1);
    expect(h.recordSentMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        contactId: 'c-1',
        phone: '+919999000001',
        whatsappMessageId: 'wamid.ok-1',
        params: ['Alice'],
      })
    );
  });
});
