import { z } from 'zod';

const transcriptTurnSchema = z.object({
  role: z.string().trim().max(40).optional(),
  speaker: z.string().trim().max(40).optional(),
  text: z.string().max(8000).nullable().optional(),
  en_text: z.string().max(8000).nullable().optional(),
  indic_text: z.string().max(8000).nullable().optional(),
  content: z.string().max(8000).nullable().optional(),
  timestamp: z.string().max(80).nullable().optional()
}).passthrough();

export const samvaadWebhookSchema = z.object({
  app_id: z.string().trim().max(160).nullable().optional().default(''),
  app_version: z.union([z.number(), z.string()]).nullable().optional(),
  deployment_id: z.string().trim().max(160).nullable().optional().default(''),
  interaction_id: z.string().trim().max(240).nullable().optional(),
  attempt_id: z.string().trim().max(240).nullable().optional(),
  campaign_id: z.string().trim().max(160).nullable().optional(),
  cohort_id: z.string().trim().max(160).nullable().optional(),
  status: z.string().trim().max(60).nullable().optional().default(''),
  completion_status: z.string().trim().max(60).nullable().optional(),
  connectivity_status: z.string().trim().max(60).nullable().optional(),
  next_action_status: z.string().trim().max(80).nullable().optional(),
  failure_reason: z.string().trim().max(500).nullable().optional(),
  user_identifier: z.string().trim().max(160).nullable().optional(),
  user_phone_number: z.string().trim().max(32).nullable().optional().default(''),
  agent_phone_number: z.string().trim().max(32).nullable().optional().default(''),
  duration: z.coerce.number().min(0).max(86_400).nullable().optional().default(0),
  interaction_transcript: z.union([z.array(transcriptTurnSchema), z.string().max(150_000)]).nullable().optional().default([]),
  initial_agent_variables: z.record(z.string(), z.unknown()).nullable().optional(),
  final_agent_variables: z.record(z.string(), z.unknown()).nullable().optional(),
  output_agent_variables: z.record(z.string(), z.unknown()).nullable().optional(),
  channel_info: z.record(z.string(), z.unknown()).nullable().optional(),
  webhook_config: z.record(z.string(), z.unknown()).nullable().optional(),
  start_datetime: z.string().trim().max(80).nullable().optional().default(''),
  end_datetime: z.string().trim().max(80).nullable().optional().default(''),
  executed_at: z.string().trim().max(80).nullable().optional(),
  direction: z.enum(['inbound', 'outbound']).nullable().optional(),
  ended_by: z.string().trim().max(80).nullable().optional(),
  end_reason: z.string().trim().max(120).nullable().optional(),
  transfer_status: z.string().trim().max(80).nullable().optional(),
  transfer_connected: z.boolean().nullable().optional(),
  is_forwarded_call: z.boolean().nullable().optional(),
  parent_interaction_id: z.string().trim().max(240).nullable().optional(),
  forwarded_call: z.union([z.record(z.string(), z.unknown()), z.boolean()]).nullable().optional(),
  forwarded_calls: z.array(z.record(z.string(), z.unknown())).nullable().optional(),
  recording_consent: z.boolean().nullable().optional(),
  recording_url: z.union([z.string().url(), z.literal('')]).nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).nullable().optional()
}).passthrough().superRefine((data, ctx) => {
  const hasInteraction = Boolean(data.interaction_id && String(data.interaction_id).trim());
  const hasAttempt = Boolean(data.attempt_id && String(data.attempt_id).trim());
  const isForwarded = Boolean(data.is_forwarded_call || data.parent_interaction_id);
  if (!hasInteraction && !hasAttempt) {
    ctx.addIssue({
      code: 'custom',
      path: ['interaction_id'],
      message: 'Either interaction_id or attempt_id is required.'
    });
  }
  if (!hasAttempt && !isForwarded) {
    if (!data.app_id) {
      ctx.addIssue({ code: 'custom', path: ['app_id'], message: 'app_id is required for inbound webhooks.' });
    }
    if (!data.deployment_id) {
      ctx.addIssue({ code: 'custom', path: ['deployment_id'], message: 'deployment_id is required for inbound webhooks.' });
    }
    if (!data.user_phone_number || String(data.user_phone_number).length < 4) {
      ctx.addIssue({ code: 'custom', path: ['user_phone_number'], message: 'user_phone_number is required for inbound webhooks.' });
    }
  }
});

export const onStartLookupSchema = z.object({
  caller_phone: z.string().trim().max(32).nullable().optional(),
  user_phone_number: z.string().trim().max(32).nullable().optional(),
  user_identifier: z.string().trim().max(64).nullable().optional(),
  phone_number: z.string().trim().max(32).nullable().optional(),
  phone: z.string().trim().max(32).nullable().optional(),
  from: z.string().trim().max(32).nullable().optional(),
  call_id: z.string().trim().max(160).nullable().optional(),
  attempt_id: z.string().trim().max(240).nullable().optional(),
  interaction_id: z.string().trim().max(240).nullable().optional(),
  call_purpose: z.string().trim().max(300).nullable().optional(),
  purpose: z.string().trim().max(300).nullable().optional(),
  direction: z.string().trim().max(32).nullable().optional(),
  app_id: z.string().trim().max(160).nullable().optional(),
  deployment_id: z.string().trim().max(160).nullable().optional()
}).passthrough();

export const samvaadAnalyticsSyncSchema = z.object({
  org_id: z.string().trim().max(160).optional(),
  workspace_id: z.string().trim().max(160).optional(),
  app_id: z.string().trim().max(160).optional(),
  start_datetime: z.string().trim().max(80).optional(),
  end_datetime: z.string().trim().max(80).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional().default(100),
  offset: z.coerce.number().int().min(0).max(5000).optional().default(0),
  paginate_all: z.boolean().optional().default(true),
  include_transcript: z.boolean().optional().default(true),
  include_recordings: z.boolean().optional().default(false),
  include_debug: z.boolean().optional().default(false),
  trigger_n8n: z.boolean().optional().default(false)
});

