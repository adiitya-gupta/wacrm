import type {
  Automation,
  AutomationLogStepResult,
  AutomationStep,
  AutomationTriggerType,
  ConditionStepConfig,
  KeywordMatchTriggerConfig,
  InteractiveReplyTriggerConfig,
  TagTriggerConfig,
  SendMessageStepConfig,
  SendButtonsStepConfig,
  SendListStepConfig,
  SendTemplateStepConfig,
  SendWebhookStepConfig,
  TagStepConfig,
  UpdateContactFieldStepConfig,
  WaitStepConfig,
  CreateDealStepConfig,
  AssignConversationStepConfig,
  HandoverToAiStepConfig,
} from '@/types'
import { supabaseAdmin } from './admin-client'
import { addContactTagIfAbsent } from '@/lib/contacts/tag-write'
import { MAX_TAG_CHAIN_DEPTH, getTagChainDepth } from '@/lib/contacts/tag-chain'
import { engineSendText, engineSendTemplate, engineSendInteractive } from './meta-send'
import { validateInteractivePayload } from '@/lib/whatsapp/interactive'
import { isDeliverableUrl } from '@/lib/webhooks/ssrf'
import { getT } from '@/lib/i18n/translate'
import { loadAiConfig } from '@/lib/ai/config'
import type { AiConfig, ChatMessage } from '@/lib/ai/types'
import {
  resolveEffectiveBusinessProfile,
  resolveEffectiveFlowConfig,
  matchServiceFromCatalog,
  loadOrCreateQualification,
  deserializeFlowState,
  persistFlowState,
  type LeadQualificationRecord,
} from '@/lib/ai/flow-manager'
import {
  dispatchInboundToAiReply,
  type AutoReplyTimingTrace,
} from '@/lib/ai/auto-reply'
import type { MetaCredentials, PreloadedContact } from '@/lib/flows/meta-send'

/** Step errors land in automation_logs and are shown on the logs page. */
const tErr = getT('LibErrors.engine')

// ------------------------------------------------------------
// Public API
// ------------------------------------------------------------

export interface AutomationContext {
  /** Raw message text, for keyword_match + message_content conditions. */
  message_text?: string
  /** Conversation the event belongs to, if any. */
  conversation_id?: string
  /** Arbitrary variables accumulated during execution. */
  vars?: Record<string, unknown>
  /** The tag id that was added, for tag_added trigger. */
  tag_id?: string
  /** Agent the conversation was assigned to, for conversation_assigned. */
  agent_id?: string
  /** Button / list-row id the customer tapped, for interactive_reply. */
  interactive_reply_id?: string
}

export interface AutomationPreloadContext {
  skipOwnershipChecks?: boolean
  conversationVerified?: boolean
  inboundMessageId?: string
  preloadedAutomations?: Automation[]
  preloadedAiConfig?: AiConfig | null
  preloadedCredentials?: MetaCredentials | null
  preloadedContact?: PreloadedContact | null
  preloadedConversation?: {
    assigned_agent_id?: string | null
    ai_autoreply_disabled?: boolean | null
    ai_reply_count?: number | null
  } | null
  preloadedMessages?: ChatMessage[] | null
  preloadedBotMessages?: Array<{ id: string; content_text: string | null; created_at: string }> | null
  preloadedQualification?: LeadQualificationRecord | null
  preloadedKnowledge?: string[] | null
  preloadedQuota?: { allowed: boolean; reason?: string } | null
  preloadedRateLimitOk?: boolean | null
  deferredTasks?: Promise<unknown>[]
  timingTrace?: AutoReplyTimingTrace
}

export interface DispatchInput extends AutomationPreloadContext {
  /** Account-level tenancy key. Drives the lookup of which active
   *  automations to fire — `automations.account_id` is the tenant
   *  isolation after migration 017. Replaces the previous `userId`
   *  field; the per-automation user_id is read off each row when
   *  needed (sender identity for outbound messages, log audit). */
  accountId: string
  triggerType: AutomationTriggerType
  contactId?: string | null
  context?: AutomationContext
  suppressConversationalReplies?: boolean
}

export interface AutomationDispatchResult {
  matchedCount: number
  executedCount: number
  repliedCount: number
  tookOwnershipCount: number
  backgroundOnlyCount: number
}

/**
 * Fire all active automations matching the given trigger for an
 * account.
 *
 * Must never throw — callers use fire-and-forget from the webhook.
 * All errors are caught and logged; per-automation failures are
 * recorded into automation_logs with status='failed'.
 */
export async function runAutomationsForTrigger(
  input: DispatchInput,
): Promise<AutomationDispatchResult> {
  const result: AutomationDispatchResult = {
    matchedCount: 0,
    executedCount: 0,
    repliedCount: 0,
    tookOwnershipCount: 0,
    backgroundOnlyCount: 0,
  }
  try {
    const db = supabaseAdmin()

    // Run tenant ownership guards concurrently before querying automations
    // (unless already verified by the trusted webhook path).
    const skipOwnership = Boolean(input.skipOwnershipChecks)
    if (!skipOwnership && (input.contactId || input.context?.conversation_id)) {
      const [contactCheckRes, convCheckRes] = await Promise.all([
        input.contactId
          ? db
              .from('contacts')
              .select('id')
              .eq('id', input.contactId)
              .eq('account_id', input.accountId)
              .maybeSingle()
          : Promise.resolve(null),
        input.context?.conversation_id
          ? db
              .from('conversations')
              .select('id')
              .eq('id', input.context.conversation_id)
              .eq('account_id', input.accountId)
              .maybeSingle()
          : Promise.resolve(null),
      ])

      if (contactCheckRes) {
        if (contactCheckRes.error) {
          console.error('[automations] contact ownership check failed:', contactCheckRes.error)
          return result
        }
        if (!contactCheckRes.data) {
          console.warn('[automations] contact not in account, refusing dispatch', input.contactId)
          return result
        }
      }

      if (convCheckRes) {
        if (convCheckRes.error) {
          console.error('[automations] conversation ownership check failed:', convCheckRes.error)
          return result
        }
        if (!convCheckRes.data) {
          console.warn(
            '[automations] conversation not in account, refusing dispatch',
            input.context?.conversation_id,
          )
          return result
        }
      }
    }

    let automations: Automation[] | null = null
    if (input.preloadedAutomations) {
      automations = input.preloadedAutomations.filter(
        (a) => a.trigger_type === input.triggerType && a.is_active !== false,
      )
    } else {
      const automationsRes = await db
        .from('automations')
        .select('*')
        .eq('account_id', input.accountId)
        .eq('trigger_type', input.triggerType)
        .eq('is_active', true)
      if (automationsRes.error) {
        console.error('[automations] fetch failed:', automationsRes.error)
        return result
      }
      automations = automationsRes.data as Automation[] | null
    }

    if (!automations || automations.length === 0) return result

    for (const automation of automations) {
      if (!triggerMatches(automation, input.context)) continue
      result.matchedCount++
      try {
        const execOutcome = await executeAutomation(automation, input)
        result.executedCount++
        if (execOutcome?.replied) {
          result.repliedCount++
          result.tookOwnershipCount++
        } else {
          result.backgroundOnlyCount++
        }
      } catch (err) {
        console.error('[automations] execute failed:', automation.id, err)
      }
    }
    return result
  } catch (err) {
    console.error('[automations] dispatch failed:', err)
    return result
  }
}

/**
 * Resume a run that was parked at a wait step. Called from the cron
 * endpoint after it grabs a due `automation_pending_executions` row.
 */
export async function resumePendingExecution(pending: {
  id: string
  automation_id: string
  /** Audit-only; the automation row carries account_id for tenancy. */
  user_id: string
  /** Account-scoped lookups read from the automation row, so this
   *  field is just here to mirror the row shape and keep the cron's
   *  pass-through self-documenting. */
  account_id: string
  contact_id: string | null
  log_id: string | null
  parent_step_id: string | null
  branch: 'yes' | 'no' | null
  next_step_position: number
  context: AutomationContext
  created_at?: string
}): Promise<void> {
  const db = supabaseAdmin()
  const { data: automation, error } = await db
    .from('automations')
    .select('*')
    .eq('id', pending.automation_id)
    .single()

  if (error || !automation) {
    console.error('[automations] resume: missing automation', pending.automation_id, error)
    await markPending(pending.id, 'failed')
    return
  }

  // Safety Gate 1: Check Opt-Out and Human Handoff status
  if (pending.contact_id && pending.context.conversation_id) {
    const { data: conv } = await db
      .from('conversations')
      .select('status, assigned_agent_id, ai_autoreply_disabled')
      .eq('id', pending.context.conversation_id)
      .eq('account_id', pending.account_id)
      .maybeSingle()

    if (conv) {
      if (conv.ai_autoreply_disabled) {
        console.info(`[automations] pending execution ${pending.id} cancelled: contact opted out`)
        await markPending(pending.id, 'cancelled')
        await setLogError(pending.log_id, 'Execution cancelled: contact has opted out')
        return
      }
      if (conv.assigned_agent_id || conv.status === 'pending') {
        console.info(`[automations] pending execution ${pending.id} cancelled: conversation handed off to human`)
        await markPending(pending.id, 'cancelled')
        await setLogError(pending.log_id, 'Execution cancelled: conversation handed off to human agent')
        return
      }
    }

    // Safety Gate 2: Customer Reply Check (cancel follow-ups if customer already replied)
    if (pending.created_at) {
      const { data: replies } = await db
        .from('messages')
        .select('created_at')
        .eq('conversation_id', pending.context.conversation_id)
        .eq('direction', 'inbound')
        .gt('created_at', pending.created_at)
        .limit(1)

      if (replies && replies.length > 0) {
        console.info(`[automations] pending execution ${pending.id} cancelled: customer already replied`)
        await markPending(pending.id, 'cancelled')
        await setLogError(pending.log_id, 'Follow-up reminder cancelled: customer has already replied')
        return
      }
    }

    // Safety Gate 3: WhatsApp 24h Messaging Window Compliance
    const { data: nextStep } = await db
      .from('automation_steps')
      .select('step_type')
      .eq('automation_id', pending.automation_id)
      .eq('position', pending.next_step_position)
      .maybeSingle()

    if (nextStep?.step_type === 'send_message') {
      const { data: lastInbound } = await db
        .from('messages')
        .select('created_at')
        .eq('conversation_id', pending.context.conversation_id)
        .eq('direction', 'inbound')
        .order('created_at', { ascending: false })
        .limit(1)

      if (lastInbound && lastInbound[0]?.created_at) {
        const elapsedMs = Date.now() - new Date(lastInbound[0].created_at).getTime()
        if (elapsedMs > 24 * 60 * 60 * 1000) {
          console.warn(`[automations] pending execution ${pending.id} failed: 24h WhatsApp window expired for send_message`)
          await markPending(pending.id, 'failed')
          await setLogError(
            pending.log_id,
            'Cannot send free-form message outside 24h WhatsApp service window; requires approved template',
          )
          return
        }
      }
    }
  }

  try {
    await runResumed({
      automation: automation as Automation,
      contactId: pending.contact_id,
      context: pending.context ?? {},
      parentStepId: pending.parent_step_id,
      branch: pending.branch,
      startPosition: pending.next_step_position,
      logId: pending.log_id,
      triggerEvent: 'resumed_wait',
    })
    await markPending(pending.id, 'done')
  } catch (err) {
    console.error('[automations] resume failed:', err)
    await markPending(pending.id, 'failed')
  }
}

/** How long a `wait_for_reply` step waits: WhatsApp's 24h service window. */
export const REPLY_WAIT_MS = 24 * 60 * 60 * 1000

export interface AwaitingReplyInput {
  accountId: string
  contactId: string
  /** The inbound that may be the reply. Overwrites the parked run's
   *  message fields so the steps after the wait see the reply. */
  context: Pick<AutomationContext, 'message_text' | 'conversation_id' | 'interactive_reply_id'>
  preload?: AutomationPreloadContext
}

/**
 * Hand an inbound message to the contact's automation run that is parked
 * at a `wait_for_reply` step, if there is one.
 *
 * Returns true when a parked run took the message — the caller then
 * skips the content triggers (`new_message_received`, `keyword_match`,
 * `interactive_reply`) and AI auto-reply for it, the same way a Flow
 * consuming a message suppresses them.
 *
 * Must never throw — it runs inside the webhook's `after()` block.
 */
export async function resumeAwaitingReply(input: AwaitingReplyInput): Promise<boolean> {
  let claimedId: string | null = null
  try {
    const db = supabaseAdmin()
    // Newest first; a park supersedes older waits, so normally there is
    // at most one. The deadline is checked here rather than trusted to
    // the cron sweep, so an expired wait is never resumed even when the
    // cron isn't running.
    const { data: rows, error } = await db
      .from('automation_pending_executions')
      .select('*')
      .eq('account_id', input.accountId)
      .eq('contact_id', input.contactId)
      .eq('status', 'awaiting_reply')
      .gt('run_at', new Date().toISOString())
      .order('created_at', { ascending: false })
      .limit(1)
    if (error) {
      console.error('[automations] awaiting-reply lookup failed:', error)
      return false
    }
    const pending = rows?.[0] as PendingRow | undefined
    if (!pending) return false

    // Claim it. Gated on the CURRENT status so two deliveries racing on
    // the same parked run can't both resume it.
    const { data: claim } = await db
      .from('automation_pending_executions')
      .update({ status: 'running' })
      .eq('id', pending.id)
      .eq('status', 'awaiting_reply')
      .select('id')
      .maybeSingle()
    if (!claim) return false
    claimedId = pending.id

    const preloadedAuto = input.preload?.preloadedAutomations?.find(
      (a) => a.id === pending.automation_id,
    )
    const automation =
      preloadedAuto ??
      (
        await db
          .from('automations')
          .select('*')
          .eq('id', pending.automation_id)
          .eq('account_id', input.accountId)
          .maybeSingle()
      ).data
    if (!automation || !(automation as Automation).is_active) {
      // Paused or deleted while waiting: drop the wait and let the
      // message go through the normal triggers instead.
      await markPending(pending.id, 'expired')
      await setLogError(pending.log_id, tErr('pausedWhileWaitingForReply'))
      return false
    }

    await runResumed({
      automation: automation as Automation,
      contactId: pending.contact_id,
      context: {
        ...(pending.context ?? {}),
        // Always overwrite all three, so a typed reply can't inherit a
        // stale tap id from the message that started the run.
        message_text: input.context.message_text ?? '',
        conversation_id: input.context.conversation_id,
        interactive_reply_id: input.context.interactive_reply_id,
      },
      parentStepId: pending.parent_step_id,
      branch: pending.branch,
      startPosition: pending.next_step_position,
      logId: pending.log_id,
      triggerEvent: 'resumed_reply',
      preload: input.preload,
    })
    await markPending(pending.id, 'done')
    return true
  } catch (err) {
    console.error('[automations] awaiting-reply resume failed:', err)
    if (claimedId) {
      // The message was already taken by the claim; report it consumed so
      // it doesn't ALSO fan out to other automations.
      await markPending(claimedId, 'failed').catch(() => {})
      return true
    }
    return false
  }
}

/**
 * Close out `wait_for_reply` runs whose 24h deadline passed with no
 * reply. Called from the automations cron. Nothing is sent to the
 * customer; the log stays `partial` with an explanatory error_message.
 * Returns how many runs expired.
 */
export async function expireAwaitingReplies(now: Date = new Date()): Promise<number> {
  const db = supabaseAdmin()
  const { data, error } = await db
    .from('automation_pending_executions')
    .update({ status: 'expired' })
    .eq('status', 'awaiting_reply')
    .lte('run_at', now.toISOString())
    .select('id, log_id')
  if (error) {
    console.error('[automations] expire awaiting replies failed:', error)
    return 0
  }
  const rows = (data ?? []) as { id: string; log_id: string | null }[]
  for (const row of rows) {
    await setLogError(row.log_id, tErr('noReplyWithin24h'))
  }
  return rows.length
}

interface PendingRow {
  id: string
  automation_id: string
  contact_id: string | null
  log_id: string | null
  parent_step_id: string | null
  branch: 'yes' | 'no' | null
  next_step_position: number
  context: AutomationContext | null
}

// ------------------------------------------------------------
// Internal execution
// ------------------------------------------------------------

async function executeAutomation(automation: Automation, input: DispatchInput) {
  const db = supabaseAdmin()

  const [{ data: log, error: logErr }, { data: allSteps, error: allStepsErr }] = await Promise.all([
    db
      .from('automation_logs')
      .insert({
        automation_id: automation.id,
        // Tenancy: matches automation.account_id (NOT NULL post-017).
        account_id: automation.account_id,
        // Audit: keeps the historical "author of this automation"
        // pointer so logs still attribute to the right user even
        // after teammates join the account.
        user_id: automation.user_id,
        contact_id: input.contactId ?? null,
        trigger_event: input.triggerType,
        steps_executed: [],
        status: 'failed',
      })
      .select()
      .single(),
    db
      .from('automation_steps')
      .select('*')
      .eq('automation_id', automation.id)
      .order('position', { ascending: true }),
  ])

  if (logErr || !log) {
    console.error('[automations] cannot create log:', logErr)
    return { replied: false }
  }

  const tracker = { replied: false }

  await executeStepsFrom({
    automation,
    contactId: input.contactId ?? null,
    context: input.context ?? {},
    parentStepId: null,
    branch: null,
    startPosition: 0,
    logId: log.id,
    triggerEvent: input.triggerType,
    tracker,
    suppressConversationalReplies: input.suppressConversationalReplies,
    preloadedSteps: !allStepsErr && allSteps ? (allSteps as AutomationStep[]) : undefined,
    preload: input,
  })

  // Atomic counter update via the SQL function from migration 007.
  const counterPromise = Promise.resolve(
    db.rpc('increment_automation_execution_count', {
      p_automation_id: automation.id,
    }),
  ).then(({ error: rpcErr }) => {
    if (rpcErr) {
      console.error('[automations] increment counter failed:', rpcErr)
    }
  })

  if (input.deferredTasks) {
    input.deferredTasks.push(counterPromise)
  } else {
    await counterPromise
  }

  return { replied: tracker.replied }
}

interface ExecuteArgs {
  automation: Automation
  contactId: string | null
  context: AutomationContext
  parentStepId: string | null
  branch: 'yes' | 'no' | null
  startPosition: number
  logId: string | null
  triggerEvent: string
  tracker?: { replied: boolean; interactiveSent?: boolean }
  suppressConversationalReplies?: boolean
  preloadedSteps?: AutomationStep[]
  preload?: AutomationPreloadContext
}

/**
 * How a scope ended. `suspended` means a `wait` / `wait_for_reply` step
 * parked the run: every enclosing scope must stop too, or the steps
 * after a condition would run before the branch's own remaining steps.
 */
type ScopeOutcome = 'completed' | 'suspended' | 'failed'

async function executeStepsFrom(args: ExecuteArgs): Promise<ScopeOutcome> {
  const db = supabaseAdmin()

  let steps: AutomationStep[] | null = null
  let stepsErr: { message: string } | null = null

  if (args.preloadedSteps) {
    steps = args.preloadedSteps
      .filter((s) => {
        if (s.position < args.startPosition) return false
        if (args.parentStepId === null) {
          return (s.parent_step_id ?? null) === null
        }
        return (
          s.parent_step_id === args.parentStepId &&
          (s.branch ?? null) === (args.branch ?? 'yes')
        )
      })
      .sort((a, b) => a.position - b.position)
  } else {
    const baseQuery = db
      .from('automation_steps')
      .select('*')
      .eq('automation_id', args.automation.id)
      .gte('position', args.startPosition)
      .order('position', { ascending: true })

    const scoped =
      args.parentStepId === null
        ? baseQuery.is('parent_step_id', null)
        : baseQuery.eq('parent_step_id', args.parentStepId).eq('branch', args.branch ?? 'yes')

    const res = await scoped
    steps = res.data as AutomationStep[] | null
    stepsErr = res.error
  }

  if (stepsErr) {
    await finalizeLog(args.logId, 'failed', stepsErr.message)
    return 'failed'
  }
  if (!steps || steps.length === 0) {
    if (args.parentStepId === null && args.logId) {
      await finalizeLog(args.logId, 'success', null)
    }
    return 'completed'
  }

  const results: AutomationLogStepResult[] = []
  let status: 'success' | 'partial' | 'failed' = 'success'
  let errorMessage: string | null = null

  for (const step of steps as AutomationStep[]) {
    // `wait` is the suspension point: enqueue and stop processing this
    // scope. The cron endpoint will pick it up later.
    if (step.step_type === 'wait') {
      const cfg = step.step_config as WaitStepConfig
      const ms = waitMs(cfg)
      await db.from('automation_pending_executions').insert({
        automation_id: args.automation.id,
        // Tenancy: account_id required NOT NULL post-017.
        account_id: args.automation.account_id,
        user_id: args.automation.user_id,
        contact_id: args.contactId,
        log_id: args.logId,
        parent_step_id: args.parentStepId,
        branch: args.branch,
        next_step_position: step.position + 1,
        context: args.context,
        run_at: new Date(Date.now() + ms).toISOString(),
        status: 'pending',
      })
      results.push({
        step_id: step.id,
        step_type: step.step_type,
        status: 'success',
        detail: `waiting ${cfg.amount} ${cfg.unit}`,
      })
      return suspend(args, results, errorMessage)
    }

    try {
      if (step.step_type === 'condition') {
        const cfg = step.step_config as ConditionStepConfig
        const taken = await evaluateCondition(cfg, args)
        results.push({
          step_id: step.id,
          step_type: 'condition',
          status: 'success',
          detail: `branch=${taken ? 'yes' : 'no'}`,
        })
        // Recurse into the chosen branch at position 0 (children use their
        // own ordering within the branch scope).
        const branchOutcome = await executeStepsFrom({
          ...args,
          parentStepId: step.id,
          branch: taken ? 'yes' : 'no',
          startPosition: 0,
          logId: args.logId,
        })
        // The branch parked: stop here too. The steps after this
        // condition run when the branch resumes and climbs back out
        // (see runResumed).
        if (branchOutcome === 'suspended') {
          return suspend(args, results, errorMessage)
        }
        if (branchOutcome === 'failed') {
          status = 'failed'
          break
        }
        continue
      }

      if (
        args.suppressConversationalReplies &&
        (step.step_type === 'send_message' ||
          step.step_type === 'send_buttons' ||
          step.step_type === 'send_list' ||
          step.step_type === 'send_template')
      ) {
        results.push({
          step_id: step.id,
          step_type: step.step_type,
          status: 'success',
          detail: 'conversational reply suppressed by conversation ownership policy (AI Agent owns conversation)',
        })
        continue
      }

      if (
        step.step_type === 'handover_to_ai' &&
        args.tracker?.interactiveSent &&
        !args.context.interactive_reply_id
      ) {
        await parkForReply(step, args, step.position)
        results.push({
          step_id: step.id,
          step_type: step.step_type,
          status: 'success',
          detail: 'interactive menu sent; waiting for customer reply before handing over to AI Agent',
        })
        return suspend(args, results, errorMessage)
      }

      const detail = await runStep(step, args)
      if (
        step.step_type === 'send_message' ||
        step.step_type === 'send_buttons' ||
        step.step_type === 'send_list' ||
        step.step_type === 'send_template'
      ) {
        if (args.tracker) {
          args.tracker.replied = true
        }
      }
      if (step.step_type === 'send_buttons' || step.step_type === 'send_list') {
        if (args.tracker) {
          args.tracker.interactiveSent = true
        }
      }
      if (waitsForReply(step)) {
        await parkForReply(step, args)
        results.push({
          step_id: step.id,
          step_type: step.step_type,
          status: 'success',
          detail: `${detail}; waiting for reply`,
        })
        return suspend(args, results, errorMessage)
      }
      results.push({
        step_id: step.id,
        step_type: step.step_type,
        status: 'success',
        detail,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      results.push({
        step_id: step.id,
        step_type: step.step_type,
        status: 'failed',
        detail: msg,
      })
      status = 'failed'
      errorMessage = msg
      break
    }
  }

  if (args.parentStepId === null) {
    await appendResults(args.logId, results, status, errorMessage)
  } else {
    // Nested branch — just append results; parent scope decides final status.
    await appendResults(args.logId, results, null, errorMessage)
  }
  return status === 'failed' ? 'failed' : 'completed'
}

/** Record a parked scope's results and report the suspension upward. */
async function suspend(
  args: ExecuteArgs,
  results: AutomationLogStepResult[],
  errorMessage: string | null,
): Promise<ScopeOutcome> {
  // Only the outermost scope owns the log status (same rule as below).
  await appendResults(
    args.logId,
    results,
    args.parentStepId === null ? 'partial' : null,
    errorMessage,
  )
  return 'suspended'
}

/**
 * Continue a parked run, then climb out of every enclosing condition
 * branch. A run can park inside a branch; once that branch's remaining
 * steps finish, execution has to carry on after the condition that owns
 * it, in the condition's own scope, all the way back to the root.
 */
async function runResumed(args: ExecuteArgs): Promise<void> {
  const db = supabaseAdmin()
  let outcome = await executeStepsFrom(args)
  let owner = args.parentStepId

  while (outcome === 'completed' && owner !== null) {
    const { data: cond } = await db
      .from('automation_steps')
      .select('id, parent_step_id, branch, position')
      .eq('id', owner)
      .eq('automation_id', args.automation.id)
      .maybeSingle()
    if (!cond) {
      // The condition was deleted while the run was parked — nothing
      // left to climb into. What did run, ran successfully.
      await setLogStatus(args.logId, 'success')
      return
    }
    const c = cond as Pick<AutomationStep, 'parent_step_id' | 'branch' | 'position'>
    owner = c.parent_step_id ?? null
    outcome = await executeStepsFrom({
      ...args,
      parentStepId: owner,
      branch: c.branch ?? null,
      startPosition: c.position + 1,
    })
  }

  // A nested scope never sets the log status itself, so a failure there
  // has to be promoted here or the log stays `partial` forever.
  if (outcome === 'failed' && owner !== null) {
    await setLogStatus(args.logId, 'failed')
  }
}

function waitsForReply(step: AutomationStep): boolean {
  if (step.step_type !== 'send_buttons' && step.step_type !== 'send_list') return false
  return (step.step_config as SendButtonsStepConfig).wait_for_reply === true
}

/**
 * Park the run after an interactive send until the contact replies.
 * The newest menu wins: any other run already waiting on this contact
 * is superseded, so a reply can never resume a stale menu.
 */
async function parkForReply(
  step: AutomationStep,
  args: ExecuteArgs,
  nextPosition?: number,
): Promise<void> {
  if (!args.contactId) throw new Error(tErr('needsContact', { step: step.step_type }))
  const db = supabaseAdmin()
  const { error: supErr } = await db
    .from('automation_pending_executions')
    .update({ status: 'superseded' })
    .eq('account_id', args.automation.account_id)
    .eq('contact_id', args.contactId)
    .eq('status', 'awaiting_reply')
  if (supErr) throw new Error(tErr('parkForReplyFailed', { message: supErr.message }))
  const { error } = await db.from('automation_pending_executions').insert({
    automation_id: args.automation.id,
    account_id: args.automation.account_id,
    user_id: args.automation.user_id,
    contact_id: args.contactId,
    log_id: args.logId,
    parent_step_id: args.parentStepId,
    branch: args.branch,
    next_step_position: nextPosition ?? (step.position + 1),
    context: args.context,
    // For awaiting_reply rows run_at is the reply deadline (migration 045).
    run_at: new Date(Date.now() + REPLY_WAIT_MS).toISOString(),
    status: 'awaiting_reply',
  })
  if (error) throw new Error(tErr('parkForReplyFailed', { message: error.message }))
}

async function runStep(step: AutomationStep, args: ExecuteArgs): Promise<string> {
  const db = supabaseAdmin()

  switch (step.step_type) {
    case 'send_message': {
      const cfg = step.step_config as SendMessageStepConfig
      if (!args.contactId) throw new Error(tErr('needsContact', { step: 'send_message' }))
      const text = interpolate(cfg.text, args)
      if (!text.trim()) throw new Error(tErr('emptyText'))
      const conversationId = await resolveConversationId(args)
      const { whatsapp_message_id } = await engineSendText({
        accountId: args.automation.account_id,
        userId: args.automation.user_id,
        conversationId,
        contactId: args.contactId,
        text,
      })
      return `sent via Meta (${whatsapp_message_id})`
    }

    case 'send_buttons':
    case 'send_list': {
      const payload = step.step_config as SendButtonsStepConfig | SendListStepConfig
      if (!args.contactId) throw new Error(tErr('needsContact', { step: step.step_type }))
      // Validate against Meta's limits before the network call so a bad
      // payload surfaces as a clear failed-step detail rather than a raw
      // Meta 400 mid-conversation.
      const check = validateInteractivePayload(payload)
      if (!check.ok) throw new Error(check.error)
      const conversationId = await resolveConversationId(args)
      const { whatsapp_message_id } = await engineSendInteractive({
        accountId: args.automation.account_id,
        userId: args.automation.user_id,
        conversationId,
        contactId: args.contactId,
        payload,
      })
      return `interactive sent via Meta (${whatsapp_message_id})`
    }

    case 'send_template': {
      const cfg = step.step_config as SendTemplateStepConfig
      if (!args.contactId) throw new Error(tErr('needsContact', { step: 'send_template' }))
      if (!cfg.template_name) throw new Error(tErr('needsTemplateName'))
      const conversationId = await resolveConversationId(args)
      // Meta templates use positional {{1}}, {{2}}, … placeholders, so
      // we MUST emit params in strict numeric order. Lexicographic sort
      // of "1", "2", …, "10" yields "1", "10", "2", … which silently
      // scrambles every template with ≥10 variables.
      const params = cfg.variables
        ? Object.keys(cfg.variables)
            .sort((a, b) => {
              const na = Number(a)
              const nb = Number(b)
              const aNum = Number.isFinite(na)
              const bNum = Number.isFinite(nb)
              if (aNum && bNum) return na - nb
              if (aNum) return -1
              if (bNum) return 1
              return a.localeCompare(b)
            })
            .map((k) => String(cfg.variables![k]))
        : []
      const { whatsapp_message_id } = await engineSendTemplate({
        accountId: args.automation.account_id,
        userId: args.automation.user_id,
        conversationId,
        contactId: args.contactId,
        templateName: cfg.template_name,
        language: cfg.language,
        params,
      })
      return `template sent via Meta (${whatsapp_message_id})`
    }

    case 'add_tag': {
      const cfg = step.step_config as TagStepConfig
      if (!args.contactId || !cfg.tag_id) throw new Error(tErr('needsContactAndTag', { step: 'add_tag' }))
      const added = await addContactTagIfAbsent(db, {
        accountId: args.automation.account_id,
        contactId: args.contactId,
        tagId: cfg.tag_id,
      })
      if (!added) return `tag ${cfg.tag_id} already present`

      const depth = getTagChainDepth(args.context)
      if (depth >= MAX_TAG_CHAIN_DEPTH) {
        console.warn('[automations] tag_added chain depth limit reached', {
          automationId: args.automation.id,
          contactId: args.contactId,
          tagId: cfg.tag_id,
          depth,
        })
        return `tag ${cfg.tag_id} added; tag_added dispatch skipped at depth ${depth}`
      }

      await runAutomationsForTrigger({
        accountId: args.automation.account_id,
        triggerType: 'tag_added',
        contactId: args.contactId,
        context: {
          ...args.context,
          tag_id: cfg.tag_id,
          vars: {
            ...(args.context.vars ?? {}),
            _tag_chain_depth: depth + 1,
          },
        },
      })
      return `tag ${cfg.tag_id} added and tag_added dispatched`
    }

    case 'remove_tag': {
      // See add_tag: tenant scoping relies on the runAutomationsForTrigger
      // ownership guard, since contact_tags carries no account_id.
      const cfg = step.step_config as TagStepConfig
      if (!args.contactId || !cfg.tag_id) throw new Error(tErr('needsContactAndTag', { step: 'remove_tag' }))
      await db
        .from('contact_tags')
        .delete()
        .eq('contact_id', args.contactId)
        .eq('tag_id', cfg.tag_id)
      return `tag ${cfg.tag_id} removed`
    }

    case 'assign_conversation': {
      const cfg = step.step_config as AssignConversationStepConfig
      if (!args.contactId) throw new Error(tErr('needsContact', { step: 'assign_conversation' }))
      let agentId = cfg.agent_id
      if (cfg.mode === 'round_robin') {
        // Pick any member of the account. The existing implementation
        // only ever returned the automation's author; preserving that
        // shape until a real round-robin algorithm replaces it.
        const { data: profiles } = await db
          .from('profiles')
          .select('user_id')
          .eq('account_id', args.automation.account_id)
          .limit(1)
        agentId = profiles?.[0]?.user_id
      }
      if (!agentId) return 'no agent resolved'
      await db
        .from('conversations')
        .update({ assigned_agent_id: agentId })
        .eq('account_id', args.automation.account_id)
        .eq('contact_id', args.contactId)
      return `assigned to ${agentId}`
    }

    case 'update_contact_field': {
      const cfg = step.step_config as UpdateContactFieldStepConfig
      if (!args.contactId) throw new Error(tErr('needsContact', { step: 'update_contact_field' }))
      // Resolve workflow variables ({{ vars.* }}, {{ message.text }}) so custom
      // values can be populated dynamically from the triggering context.
      const value = interpolate(cfg.value, args)

      // Custom fields are encoded as `custom:<custom_field_id>`; anything else
      // is a built-in contact column.
      if (cfg.field.startsWith('custom:')) {
        const customFieldId = cfg.field.slice('custom:'.length)
        if (!customFieldId) {
          return `field ${cfg.field} not writable from automations`
        }
        // Defense in depth: the service-role client bypasses RLS, so confirm
        // the field definition belongs to this account before writing.
        const { data: field } = await db
          .from('custom_fields')
          .select('id')
          .eq('id', customFieldId)
          .eq('account_id', args.automation.account_id)
          .maybeSingle()
        if (!field) {
          return `field ${cfg.field} not writable from automations`
        }
        // Upsert on the table's UNIQUE(contact_id, custom_field_id) so repeated
        // runs overwrite rather than duplicate. Tenancy is enforced above and,
        // for the contact side, by the entry-point ownership guard.
        await db
          .from('contact_custom_values')
          .upsert(
            { contact_id: args.contactId, custom_field_id: customFieldId, value },
            { onConflict: 'contact_id,custom_field_id' },
          )
        return `custom field updated`
      }

      const allowed = new Set(['name', 'email', 'company'])
      if (!allowed.has(cfg.field)) {
        return `field ${cfg.field} not writable from automations`
      }
      // Defense in depth: scope the service-role write to the account so
      // a future caller that skips the entry-point ownership guard still
      // cannot write across tenants.
      await db
        .from('contacts')
        .update({ [cfg.field]: value, updated_at: new Date().toISOString() })
        .eq('id', args.contactId)
        .eq('account_id', args.automation.account_id)
      return `${cfg.field} updated`
    }

    case 'create_deal': {
      const cfg = step.step_config as CreateDealStepConfig
      if (!cfg.pipeline_id || !cfg.stage_id) throw new Error(tErr('needsPipelineStage'))
      // Match the account's configured default currency rather than
      // the static `deals.currency` DB default — keeps automation-
      // created deals consistent with the one-currency-per-account
      // rule (issue #218). Fall back to USD if the row is somehow
      // missing the value (pre-021 forks).
      const { data: acct } = await db
        .from('accounts')
        .select('default_currency')
        .eq('id', args.automation.account_id)
        .maybeSingle()
      await db.from('deals').insert({
        // Tenancy + audit, same split as automation_logs above.
        account_id: args.automation.account_id,
        user_id: args.automation.user_id,
        pipeline_id: cfg.pipeline_id,
        stage_id: cfg.stage_id,
        contact_id: args.contactId,
        title: interpolate(cfg.title, args),
        value: cfg.value ?? 0,
        currency: acct?.default_currency ?? 'USD',
        status: 'open',
      })
      return 'deal created'
    }

    case 'send_webhook': {
      const cfg = step.step_config as SendWebhookStepConfig
      if (!cfg.url) throw new Error(tErr('needsUrl'))
      // SSRF guard: the URL and headers are account-controlled and the
      // server makes the request, so refuse any destination that resolves
      // to a private / loopback / link-local / reserved address. Mirrors
      // the webhook_endpoints delivery path (see lib/webhooks/deliver.ts).
      if (!(await isDeliverableUrl(cfg.url))) {
        throw new Error(tErr('destinationNotAllowed'))
      }
      const body = cfg.body_template ? interpolate(cfg.body_template, args) : JSON.stringify(args.context)
      const res = await fetch(cfg.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(cfg.headers ?? {}) },
        body,
        // Do NOT follow redirects — a public URL could 3xx-bounce to an
        // internal address, defeating the guard above. Bound the request
        // so a hung/slow internal host can't tie up the runner.
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      })
      if (!res.ok) throw new Error(tErr('webhookStatus', { status: String(res.status) }))
      return `webhook ${res.status}`
    }

    case 'close_conversation': {
      if (!args.contactId) throw new Error(tErr('needsContact', { step: 'close_conversation' }))
      await db
        .from('conversations')
        .update({ status: 'closed', updated_at: new Date().toISOString() })
        .eq('account_id', args.automation.account_id)
        .eq('contact_id', args.contactId)
      return 'conversation closed'
    }

    case 'handover_to_ai': {
      const cfg = step.step_config as HandoverToAiStepConfig
      const conversationId = await resolveConversationId(args)
      const contactId = args.contactId
      if (!contactId) throw new Error(tErr('needsContact', { step: 'handover_to_ai' }))

      const handoffSummary = cfg.instruction
        ? `Handed over to AI Agent: ${cfg.instruction}`
        : 'Handed over to AI Agent via automation'

      const tapId = args.context.interactive_reply_id
      const msgText = (args.context.message_text || '').trim()

      // Resolve interactive button title from already-loaded steps when available
      let resolvedButtonTitle: string | null = null
      let stepRowsForButtons: Array<{ step_type?: string; step_config?: unknown }> | null =
        args.preloadedSteps ? args.preloadedSteps : null

      // Run conversation handover update, AI config lookup, qualification lookup,
      // and optional button step fetch (only if steps weren't preloaded) in parallel.
      const [, aiConfig, qual, fetchedStepRows] = await Promise.all([
        db
          .from('conversations')
          .update({
            assigned_agent_id: null,
            ai_autoreply_disabled: false,
            ai_reply_count: 0,
            ai_handoff_summary: handoffSummary,
            updated_at: new Date().toISOString(),
          })
          .eq('id', conversationId)
          .eq('account_id', args.automation.account_id),
        args.preload?.preloadedAiConfig !== undefined
          ? Promise.resolve(args.preload.preloadedAiConfig)
          : loadAiConfig(db, args.automation.account_id),
        args.preload?.preloadedQualification
          ? Promise.resolve(args.preload.preloadedQualification)
          : loadOrCreateQualification(
              db,
              args.automation.account_id,
              contactId,
              conversationId,
            ),
        tapId && !stepRowsForButtons
          ? Promise.resolve(
              db
                .from('automation_steps')
                .select('step_type, step_config')
                .eq('automation_id', args.automation.id),
            )
              .then((res) => (res.data as Array<{ step_type?: string; step_config?: unknown }> | null) ?? null)
              .catch((err: unknown) => {
                console.warn('[engine handover_to_ai] failed to resolve button title:', err)
                return null
              })
          : Promise.resolve(null),
      ])

      if (!aiConfig) return 'AI not configured'
      const profile = resolveEffectiveBusinessProfile(aiConfig, args.automation.account_id)
      const flowConfig = resolveEffectiveFlowConfig(aiConfig)

      if (!stepRowsForButtons && fetchedStepRows) {
        stepRowsForButtons = fetchedStepRows
      }
      if (tapId && stepRowsForButtons) {
        for (const s of stepRowsForButtons) {
          const stepCfg = s.step_config as Record<string, unknown> | null
          if (s.step_type === 'send_buttons' || stepCfg?.kind === 'buttons') {
            const buttons = (stepCfg?.buttons as Array<{ id?: string; title?: string }>) || []
            const found = buttons.find((b) => b?.id === tapId)
            if (found?.title) {
              resolvedButtonTitle = found.title
              break
            }
          } else if (s.step_type === 'send_list' || stepCfg?.kind === 'list') {
            const sections = (stepCfg?.sections as Array<{ rows?: Array<{ id?: string; title?: string }> }>) || []
            for (const sec of sections) {
              const found = (sec.rows || []).find((r) => r?.id === tapId)
              if (found?.title) {
                resolvedButtonTitle = found.title
                break
              }
            }
            if (resolvedButtonTitle) break
          }
        }
      }

      // Match order:
      // 1. Direct or normalized tapId match in catalog
      // 2. Resolved button title match
      // 3. Inbound message text match
      const matched =
        (tapId ? matchServiceFromCatalog(tapId, profile.services) : null) ||
        (resolvedButtonTitle ? matchServiceFromCatalog(resolvedButtonTitle, profile.services) : null) ||
        (msgText ? matchServiceFromCatalog(msgText, profile.services) : null)

      const flowState = deserializeFlowState(qual, flowConfig.preset)

      if (matched) {
        flowState.selectedService = matched.id
        flowState.selectedServiceName = matched.name
        if (!flowState.servicesIdentified.includes(matched.name)) {
          flowState.servicesIdentified.push(matched.name)
        }
        flowState.benefitsExplained = false
        flowState.discoveryQuestionsAsked = 0
        flowState.pricingRequested = false
        flowState.consultationRequested = false
        flowState.pricingDiscussed = false
        flowState.pendingBooking = {}
        flowState.currentStage = 'STAGE_B_ACKNOWLEDGE_SERVICE'
      } else {
        const candidateRaw = resolvedButtonTitle || msgText || tapId || ''
        const isExistingValid =
          flowState.selectedService &&
          profile.services.some((s) => s.id === flowState.selectedService)

        if (isExistingValid) {
          console.info('[engine handover_to_ai] preserving existing valid service selection:', {
            accountId: args.automation.account_id,
            existingService: flowState.selectedService,
          })
        } else if (candidateRaw && profile.services.length > 0) {
          const fallback =
            profile.services.find(
              (s) =>
                s.id === 'srv-general-inquiry' ||
                s.name.toLowerCase().includes('general') ||
                s.name.toLowerCase().includes('inquiry'),
            ) || profile.services[0]

          flowState.selectedService = fallback.id
          flowState.selectedServiceName = candidateRaw || fallback.name
          flowState.informationCollected['customer_service_selection'] = candidateRaw
          if (!flowState.servicesIdentified.includes(fallback.name)) {
            flowState.servicesIdentified.push(fallback.name)
          }
          flowState.benefitsExplained = false
          flowState.discoveryQuestionsAsked = 0
          flowState.pricingRequested = false
          flowState.consultationRequested = false
          flowState.pricingDiscussed = false
          flowState.pendingBooking = {}
          flowState.currentStage = 'STAGE_B_ACKNOWLEDGE_SERVICE'

          console.info('[engine handover_to_ai] service selection mapped to fallback:', {
            accountId: args.automation.account_id,
            candidateRaw,
            fallbackId: fallback.id,
            fallbackName: fallback.name,
          })
        } else {
          console.info('[engine handover_to_ai] no service selection provided; initiating discovery:', {
            accountId: args.automation.account_id,
            hasTapId: Boolean(tapId),
            msgLength: msgText.length,
          })
        }
      }
      if (cfg.instruction) {
        flowState.informationCollected['automation_instruction'] = cfg.instruction
      }

      const hasService = Boolean(matched || flowState.selectedService)
      const nextDbState = hasService ? 'LEAD_QUALIFIED' : 'REQUIREMENT_DISCOVERY'
      const willDispatchAi = Boolean(msgText || tapId || resolvedButtonTitle)

      if (!willDispatchAi) {
        await persistFlowState(db, qual.id, flowState, nextDbState)
      }

      if (willDispatchAi) {
        const updatedQualification = {
          ...qual,
          state: nextDbState,
          requested_service: flowState.selectedServiceName || null,
          flow_state: flowState,
        }
        await dispatchInboundToAiReply({
          accountId: args.automation.account_id,
          conversationId,
          contactId,
          configOwnerUserId: args.automation.user_id,
          inboundMessageId: args.preload?.inboundMessageId,
          forceAiReply: true,
          preloadedConfig: aiConfig,
          preloadedContact: args.preload?.preloadedContact,
          preloadedConversation: {
            assigned_agent_id: null,
            ai_autoreply_disabled: false,
            ai_reply_count: 0,
          },
          preloadedCredentials: args.preload?.preloadedCredentials,
          preloadedMessages: args.preload?.preloadedMessages,
          preloadedBotMessages: args.preload?.preloadedBotMessages,
          preloadedQualification: updatedQualification,
          preloadedKnowledge: args.preload?.preloadedKnowledge,
          preloadedQuota: args.preload?.preloadedQuota,
          preloadedRateLimitOk: args.preload?.preloadedRateLimitOk,
          deferredTasks: args.preload?.deferredTasks,
          timingTrace: args.preload?.timingTrace,
        })
        if (args.tracker) {
          args.tracker.replied = true
        }
      }

      return `handed over to AI Agent${flowState.selectedServiceName ? ` (service: ${flowState.selectedServiceName})` : ''}`
    }

    default:
      return `unknown step: ${step.step_type}`
  }
}

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------

/**
 * Pick the conversation a send-type step should use. Prefer the id the
 * webhook handed us (it's the one that just got the inbound message);
 * fall back to the contact's conversation for resumed/wait paths and
 * manual engine POSTs. Throws if none exists — send steps have
 * no meaningful target without a conversation.
 */
async function resolveConversationId(args: ExecuteArgs): Promise<string> {
  const fromCtx = args.context.conversation_id
  if (fromCtx) {
    if (args.preload?.conversationVerified) {
      return fromCtx
    }
    // Re-verify rather than trust the context. Dispatch already checks
    // a caller-supplied id, but a resumed run replays a context that
    // was persisted rows ago, and this is the last point before a
    // service-role write keyed on it (GHSA-m4fx-g6pr-hrw8).
    const { data, error } = await supabaseAdmin()
      .from('conversations')
      .select('id')
      .eq('id', fromCtx)
      .eq('account_id', args.automation.account_id)
      .maybeSingle()
    if (error) throw new Error(getT('LibErrors.send')('conversationLookupFailed', { message: error.message }))
    if (!data?.id) throw new Error(tErr('conversationNotInAccount'))
    return data.id as string
  }
  if (!args.contactId) throw new Error(tErr('noContactForConversation'))
  const { data, error } = await supabaseAdmin()
    .from('conversations')
    .select('id')
    .eq('account_id', args.automation.account_id)
    .eq('contact_id', args.contactId)
    .maybeSingle()
  if (error) throw new Error(getT('LibErrors.send')('conversationLookupFailed', { message: error.message }))
  if (!data?.id) {
    throw new Error(
      tErr(args.triggerEvent === 'tag_added' ? 'tagAddedNoConversation' : 'noConversation'),
    )
  }
  return data.id as string
}

/** Letter, digit or underscore in any script — the "inside a word" test. */
const WORD_CHAR = '[\\p{L}\\p{N}_]'

/**
 * Whole-word keyword test, behind `match_type: 'word'` (issue #409 — a
 * one-letter keyword under `contains` fires on every message containing
 * that letter, e.g. "k" on "thanks").
 *
 * Deliberately NOT `\b`, which is defined against `[A-Za-z0-9_]` and so
 * breaks two cases that matter for WhatsApp traffic:
 *
 *   - A keyword carrying punctuation: `/\bhi!\b/` demands a word character
 *     after the "!", so it never matches "say hi!".
 *   - Any non-Latin script: every character of "안녕" is a non-word
 *     character to `\b`, so `/\b안녕\b/` matches nothing at all.
 *
 * Unicode-aware lookarounds handle both. Note this really is word-based:
 * it won't find "안녕" inside "안녕하세요", because a language that doesn't
 * delimit words with spaces has no word edge there. That's what `contains`
 * is for, and it stays the default.
 *
 * Exported for direct unit testing of the escaping / boundary edges.
 */
export function matchesWholeWord(
  text: string,
  keyword: string,
  caseSensitive = false,
): boolean {
  if (!keyword) return false
  // The keyword is account-supplied free text, so metacharacters have to
  // be literal — otherwise "(" is an unterminated group and RegExp throws.
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(
    `(?<!${WORD_CHAR})${escaped}(?!${WORD_CHAR})`,
    caseSensitive ? 'u' : 'iu',
  )
  return pattern.test(text)
}

export function triggerMatches(automation: Automation, ctx: AutomationContext | undefined): boolean {
  if (automation.trigger_type === 'keyword_match') {
    const cfg = automation.trigger_config as KeywordMatchTriggerConfig
    if (!cfg?.keywords || cfg.keywords.length === 0) return false
    const text = (ctx?.message_text ?? '').toString()
    if (!text) return false
    if (cfg.match_type === 'word') {
      return cfg.keywords.some((raw) =>
        matchesWholeWord(text, raw, cfg.case_sensitive),
      )
    }
    const haystack = cfg.case_sensitive ? text : text.toLowerCase()
    return cfg.keywords.some((raw) => {
      const k = cfg.case_sensitive ? raw : raw.toLowerCase()
      return cfg.match_type === 'exact' ? haystack === k : haystack.includes(k)
    })
  }

  // Match on the tapped button / list-row id (exact). Lets multi-step
  // menus be chained: automation A sends buttons, automation B fires on
  // the reply id and sends the next step.
  if (automation.trigger_type === 'interactive_reply') {
    const cfg = automation.trigger_config as InteractiveReplyTriggerConfig
    const replyId = ctx?.interactive_reply_id
    if (!replyId || !Array.isArray(cfg?.reply_ids) || cfg.reply_ids.length === 0) {
      return false
    }
    return cfg.reply_ids.includes(replyId)
  }

  if (automation.trigger_type === 'tag_added') {
    const cfg = automation.trigger_config as TagTriggerConfig
    const tagId = ctx?.tag_id
    return Boolean(tagId && cfg?.tag_id && cfg.tag_id === tagId)
  }

  return true
}

async function evaluateCondition(cfg: ConditionStepConfig, args: ExecuteArgs): Promise<boolean> {
  const db = supabaseAdmin()
  switch (cfg.subject) {
    case 'tag_presence': {
      if (!args.contactId || !cfg.operand) return false
      // contact_tags has no account_id column (its RLS keys off the parent
      // contact), so tenant scoping here relies on the contact-ownership
      // guard in runAutomationsForTrigger.
      const { count } = await db
        .from('contact_tags')
        .select('id', { count: 'exact', head: true })
        .eq('contact_id', args.contactId)
        .eq('tag_id', cfg.operand)
      return (count ?? 0) > 0
    }
    case 'contact_field': {
      if (!args.contactId || !cfg.operand) return false
      // Scope to the account so the condition can't be turned into a
      // cross-tenant read oracle via the service-role client.
      const { data } = await db
        .from('contacts')
        .select(cfg.operand)
        .eq('id', args.contactId)
        .eq('account_id', args.automation.account_id)
        .maybeSingle()
      const v = (data as Record<string, unknown> | null)?.[cfg.operand]
      return v != null && String(v) === String(cfg.value ?? '')
    }
    case 'message_content': {
      const text = (args.context.message_text ?? '').toString()
      return text.toLowerCase().includes((cfg.value ?? '').toLowerCase())
    }
    case 'time_of_day': {
      // operand form "HH:mm-HH:mm" — true if now is within that window
      // (supports over-midnight ranges like "18:00-09:00").
      const [from, to] = (cfg.operand ?? '').split('-')
      if (!from || !to) return false
      const now = new Date()
      const mins = now.getHours() * 60 + now.getMinutes()
      const parse = (s: string) => {
        const [h, m] = s.split(':').map(Number)
        return (h || 0) * 60 + (m || 0)
      }
      const f = parse(from)
      const t = parse(to)
      return f <= t ? mins >= f && mins < t : mins >= f || mins < t
    }
    default:
      return false
  }
}

function waitMs(cfg: WaitStepConfig): number {
  const unitMs = cfg.unit === 'days' ? 86_400_000 : cfg.unit === 'hours' ? 3_600_000 : 60_000
  return Math.max(1_000, cfg.amount * unitMs)
}

function interpolate(s: string, args: ExecuteArgs): string {
  return s.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_, key) => {
    const [ns, prop] = String(key).split('.')
    if (ns === 'message' && prop === 'text') return String(args.context.message_text ?? '')
    if (ns === 'vars' && prop) return String(args.context.vars?.[prop] ?? '')
    return ''
  })
}

async function appendResults(
  logId: string | null,
  newItems: AutomationLogStepResult[],
  status: 'success' | 'partial' | 'failed' | null,
  errorMessage: string | null,
) {
  if (!logId) return
  const db = supabaseAdmin()
  const { data: existing } = await db
    .from('automation_logs')
    .select('steps_executed, status')
    .eq('id', logId)
    .single()
  const merged = [
    ...((existing?.steps_executed as AutomationLogStepResult[] | undefined) ?? []),
    ...newItems,
  ]
  const update: Record<string, unknown> = { steps_executed: merged }
  // Only overwrite status on the outermost scope — nested branches pass null.
  if (status !== null) {
    update.status = status
  }
  if (errorMessage) update.error_message = errorMessage
  await db.from('automation_logs').update(update).eq('id', logId)
}

async function finalizeLog(
  logId: string | null,
  status: 'success' | 'partial' | 'failed',
  errorMessage: string | null,
) {
  if (!logId) return
  await supabaseAdmin()
    .from('automation_logs')
    .update({ status, error_message: errorMessage })
    .eq('id', logId)
}

/** Status-only update, for when error_message must be left as it is. */
async function setLogStatus(
  logId: string | null,
  status: 'success' | 'partial' | 'failed',
) {
  if (!logId) return
  await supabaseAdmin().from('automation_logs').update({ status }).eq('id', logId)
}

/** Explain why a parked run ended without touching its status. */
async function setLogError(logId: string | null, errorMessage: string) {
  if (!logId) return
  await supabaseAdmin()
    .from('automation_logs')
    .update({ error_message: errorMessage })
    .eq('id', logId)
}

async function markPending(id: string, status: 'done' | 'failed' | 'expired' | 'cancelled') {
  await supabaseAdmin()
    .from('automation_pending_executions')
    .update({ status })
    .eq('id', id)
}
