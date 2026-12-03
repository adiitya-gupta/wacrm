import { AiError, type ProviderResult } from '../types'
import { MAX_OUTPUT_TOKENS } from '../defaults'
import {
  mergeConsecutive,
  normalizeUsage,
  providerHttpError,
  toNetworkError,
  type ProviderArgs,
} from './shared'
import { isDeliverableUrl } from '@/lib/webhooks/ssrf'
import { getT } from '@/lib/i18n/translate'

const t = getT('LibErrors')

const PRIVATE_HOST_ALLOWLIST_ENV = 'AI_PROVIDER_ALLOWED_PRIVATE_HOSTS'
const DELIVERABLE_HOST_CACHE_TTL_MS = 60_000
const deliverableHostCache = new Map<string, { ok: boolean; expiresAt: number }>()

function isStaticIpLiteral(hostname: string): boolean {
  const h = normalizeHost(hostname)
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':')
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
}

function allowedPrivateHosts(): Set<string> {
  return new Set(
    (process.env[PRIVATE_HOST_ALLOWLIST_ENV] ?? '')
      .split(',')
      .map(normalizeHost)
      .filter(Boolean),
  )
}

export function normalizeOpenAiCompatibleBaseUrl(baseUrl: string): string {
  const value = baseUrl.trim().replace(/\/+$/, '')
  if (!value) {
    throw new AiError(t('ai.compatBaseUrlRequired'), {
      code: 'invalid_base_url',
      status: 400,
    })
  }

  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new AiError(t('ai.compatBaseUrlInvalid'), {
      code: 'invalid_base_url',
      status: 400,
    })
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AiError(t('ai.compatBaseUrlProtocol'), {
      code: 'invalid_base_url',
      status: 400,
    })
  }

  if (parsed.protocol === 'http:' && !allowedPrivateHosts().has(normalizeHost(parsed.hostname))) {
    throw new AiError(t('ai.compatBaseUrlHttpsRequired', { envVar: PRIVATE_HOST_ALLOWLIST_ENV }), {
      code: 'invalid_base_url',
      status: 400,
    })
  }

  if (parsed.username || parsed.password) {
    throw new AiError(t('ai.compatBaseUrlCredentials'), {
      code: 'invalid_base_url',
      status: 400,
    })
  }

  if (parsed.search || parsed.hash) {
    throw new AiError(t('ai.compatBaseUrlQuery'), {
      code: 'invalid_base_url',
      status: 400,
    })
  }

  const normalized = parsed.toString().replace(/\/+$/, '')
  return normalized.endsWith('/chat/completions') || normalized.includes('/ai/run')
    ? normalized
    : `${normalized}/chat/completions`
}

interface OpenAiCompatibleResponse {
  choices?: { message?: { content?: string } }[]
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
  }
  result?: {
    choices?: { message?: { content?: string } }[]
    response?: string
  }
}

export async function generateOpenAiCompatible(
  args: ProviderArgs,
): Promise<ProviderResult> {
  const { apiKey, model, systemPrompt, messages, timeoutMs, baseUrl, maxTokens } = args
  const normalizedBase = normalizeOpenAiCompatibleBaseUrl(baseUrl ?? '')
  const isCloudflareRun = normalizedBase.includes('/ai/run')
  const endpoint =
    normalizedBase.endsWith('/ai/run') && model.trim()
      ? `${normalizedBase}/${model.trim().replace(/^\/+/, '')}`
      : normalizedBase

  const parsedEndpoint = new URL(endpoint)
  const hostname = normalizeHost(parsedEndpoint.hostname)
  const allowList = allowedPrivateHosts()
  const useHostCache =
    allowList.size === 0 && !isStaticIpLiteral(hostname) && parsedEndpoint.protocol === 'https:'

  let deliverable = false
  if (useHostCache) {
    const cached = deliverableHostCache.get(hostname)
    if (cached && cached.expiresAt > Date.now()) {
      deliverable = cached.ok
    }
  }

  if (!deliverable) {
    try {
      deliverable = await isDeliverableUrl(endpoint, {
        allowPrivateHosts: allowList,
      })
      if (useHostCache && deliverable) {
        deliverableHostCache.set(hostname, {
          ok: true,
          expiresAt: Date.now() + DELIVERABLE_HOST_CACHE_TTL_MS,
        })
      }
    } catch {
      deliverable = false
    }
  }

  if (!deliverable) {
    throw new AiError(t('ai.compatBlockedUrl', { envVar: PRIVATE_HOST_ALLOWLIST_ENV }), {
      code: 'blocked_url',
      status: 400,
    })
  }

  const resolvedMaxTokens = maxTokens ?? MAX_OUTPUT_TOKENS
  const normalizedMessages = [
    { role: 'system', content: systemPrompt },
    ...mergeConsecutive(messages),
  ]
  const payload = isCloudflareRun
    ? {
        messages: normalizedMessages,
        max_tokens: resolvedMaxTokens,
      }
    : {
        model,
        messages: normalizedMessages,
        max_tokens: resolvedMaxTokens,
      }

  let res: Response
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    throw toNetworkError(err)
  }

  if (!res.ok) throw await providerHttpError('OpenAI-compatible provider', res)

  const rawJson = (await res.json().catch(() => null)) as (OpenAiCompatibleResponse & { result?: Record<string, unknown> }) | null
  const data = (rawJson?.result && typeof rawJson.result === 'object' ? rawJson.result : rawJson) as OpenAiCompatibleResponse | null
  const text =
    data?.choices?.[0]?.message?.content ||
    (typeof (rawJson?.result as { response?: unknown })?.response === 'string'
      ? (rawJson?.result as { response: string }).response
      : null)
  if (!text || typeof text !== 'string' || !text.trim()) {
    throw new AiError(t('ai.emptyResponse', { provider: 'OpenAI-compatible provider' }), {
      code: 'empty_response',
    })
  }

  return {
    text,
    usage: normalizeUsage({
      prompt: data?.usage?.prompt_tokens,
      completion: data?.usage?.completion_tokens,
      total: data?.usage?.total_tokens,
    }),
  }
}
