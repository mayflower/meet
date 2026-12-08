import type { UiLang } from './i18n';

export type Provider = 'google_meet' | 'teams' | 'webex' | 'zoom';

export type ParticipationState =
  | 'scheduled'
  | 'starting'
  | 'preparing'
  | 'joining'
  | 'waiting_admission'
  | 'capturing'
  | 'ended'
  | 'unknown';

export type ProcessingState = 'pending' | 'processing' | 'completed' | 'failed';

export interface RecordingQualitySummary {
  durable_sample_count: number;
  duration_seconds?: number;
  has_audio_gaps: boolean;
  capture_end_unknown: boolean;
  attribution_unknown: boolean;
  incomplete_drain: boolean;
  unprocessed_audio: boolean;
  failed_asr: boolean;
}

export type DeliveryStatus =
  | 'not_configured'
  | 'pending'
  | 'sending'
  | 'delivered'
  | 'partial'
  | 'failed'
  | 'delivery_unknown'
  | 'suppressed';

export interface DeliveryRecipientInfo {
  id: string;
  recipient_email: string;
  recipient_class: 'internal' | 'external';
  source: 'inviter' | 'result_recipient';
  status: 'pending' | 'sending' | 'delivered' | 'failed' | 'delivery_unknown';
  attempts: number;
  smtp_code?: number | null;
  error?: string | null;
  retry_at?: string | null;
  delivered_at?: string | null;
}

export interface DeliveryRecipientCounts {
  total: number;
  pending: number;
  sending: number;
  delivered: number;
  failed: number;
  delivery_unknown: number;
}

export interface DeliveryInfo {
  status: DeliveryStatus | string;
  message_id?: string | null;
  attempts?: number;
  error?: string | null;
  retry_at?: string | null;
  delivered_at?: string | null;
  recipient_counts?: DeliveryRecipientCounts;
  recipients?: DeliveryRecipientInfo[];
  accepted_recipients?: string[];
  refused_codes?: Record<string, number>;
}

export interface RecordingSummary {
  id: string;
  provider: Provider;
  title: string | null;
  guest_name: string | null;
  language?: string;
  owner_email?: string | null;
  starts_at: string;
  ends_at: string;
  participation: ParticipationState;
  processing: ProcessingState;
  processing_error: string | null;
  participation_reason: string | null;
  cancelled_at: string | null;
  audio_deleted_at: string | null;
  transcript_deleted_at: string | null;
  metadata_deleted_at: string | null;
  active_attempt_id: string | null;
  calendar_entry_id: string | null;
  calendar_conflict: boolean;
  recurrence_key: string | null;
  quality?: RecordingQualitySummary;
  delivery?: DeliveryInfo;
}

export interface LiveStatus {
  is_active: boolean;
  paused?: boolean;
  speech_active?: boolean;
  max_audio_level?: number;
  active_speakers?: string[];
  participation: ParticipationState;
  processing: ProcessingState;
  active_streams: number;
  audio_seconds: number;
  active_audio_seconds: number;
  bound_receivers: number;
  bound_named_receivers: number;
  total_receivers: number;
  dom_or_signaled_participants: number;
  named_participants: number;
  dom_participants: number;
  data_channel_count: number;
  sdp_descriptions: number;
  last_heartbeat_at: string | null;
  last_audio_activity: string | null;
}

export interface KeyframeDiagnostics {
  capability: 'disabled' | 'unsupported' | 'unverified' | 'active';
  active_share: boolean;
  evaluated_ticks: number;
  emitted: number;
  uploaded: number;
  dropped_unverified: number;
  dropped_opted_out: number;
  dropped_queue_full: number;
}

export interface RecordingKeyframe {
  id: string;
  captured_at: string;
  offset_seconds: number;
  presenter: string;
  participant_id: string;
  provider_source_id: string;
  width: number;
  height: number;
  image_path: string;
}

export interface AttemptInfo {
  id: string;
  last_heartbeat_at: string | null;
  ended_at: string | null;
  end_reason: string | null;
  diagnostics?: (Record<string, unknown> & { keyframes?: KeyframeDiagnostics }) | null;
  job_name?: string | null;
  job_uid?: string | null;
  pod_uids?: string[] | null;
  process_ended_at?: string | null;
}

export interface AudioStreamInfo {
  stream_id: string;
  epoch: string;
  segmented_until_sample: number;
  segmentation_complete: boolean;
  durable_sample_count: number;
  has_audio_gaps: boolean;
  attribution_unknown: boolean;
  unreadable_audio: boolean;
}

export interface RecordingDetail extends RecordingSummary {
  attempts: AttemptInfo[];
  audio: AudioStreamInfo[];
  ingest: {
    durable_sample_count: number;
    durable_chunk_count: number;
    duration_seconds?: number;
    last_audio_activity: string | null;
  };
  asr: {
    pending: number;
    failed: number;
    completed: number;
    pending_source_seconds: number;
    oldest_pending_seconds: number | null;
  };
  live_status: LiveStatus;
}

export interface SourceSummary {
  provider_source_id: string;
  provider_source_ids?: string[];
  csi: number | null;
  signaled_participant_id: string | null;
  signaled_participant_ids?: string[];
  participant_name: string | null;
  speaker_label: string;
  accepted_seconds: number;
  speech_seconds: number;
  segment_count: number;
  sample_text: string | null;
}

export interface TranscriptSegment {
  id?: string;
  segment_id: string;
  stream_id: string;
  epoch: string;
  provider_source_id: string;
  participant_id?: string | null;
  participant_name?: string | null;
  speaker_id: string | null;
  speaker_name: string | null;
  speaker_label: string;
  attribution_status: string;
  attribution_unknown?: boolean;
  start: number;
  end: number;
  start_sample: number;
  end_sample: number;
  text: string;
  language?: string;
}

export interface ProtocolDecisionItem {
  text: string;
  timestamp?: string;
  offset_seconds?: number;
}

export interface ProtocolTopicItem {
  title: string;
  details: string;
  timestamp?: string;
  offset_seconds?: number;
}

export interface ProtocolActionItem {
  owner: string;
  task: string;
  due?: string;
  timestamp?: string;
  offset_seconds?: number;
}

export interface ProtocolSummary {
  summary: string;
  decisions?: ProtocolDecisionItem[];
  topics: ProtocolTopicItem[];
  action_items: ProtocolActionItem[];
  model?: string;
  generated_at?: string;
  template_id?: string | null;
  template_name?: string | null;
}

export interface SummaryTemplateSection {
  title: string;
  instruction: string;
}

export interface SummaryTemplateItem {
  id: string;
  slug: string;
  name: string;
  when_to_use: string;
  auto_select: boolean;
  summary_guidance: string;
  sections: SummaryTemplateSection[];
  is_builtin: boolean;
  created_by_email: string | null;
  can_edit: boolean;
  created_at: string | null;
  updated_at: string | null;
}

export interface SummaryTemplateListResponse {
  templates: SummaryTemplateItem[];
  can_create: boolean;
}

export interface PauseWindow {
  started_at: string;
  ended_at: string | null;
  offset_seconds: number;
  end_offset_seconds: number | null;
  by?: string | null;
}

export interface OptedOutWindow {
  started_at: string;
  ended_at: string | null;
  offset_seconds: number;
  end_offset_seconds: number | null;
}

export interface TranscriptExport {
  recording_id: string;
  provider: Provider;
  title: string | null;
  guest_name: string | null;
  language?: string;
  detected_languages?: string[];
  participation: ParticipationState;
  participation_reason: string | null;
  processing: ProcessingState;
  processing_error: string | null;
  scheduled_period: { start: string; end: string };
  time_origin_utc?: string | null;
  last_known_audio_utc: string | null;
  audio_available?: boolean;
  summary?: ProtocolSummary | null;
  template_id?: string | null;
  notes?: string;
  blend_notes_in_summary?: boolean;
  speaker_overrides?: Record<string, string>;
  term_replacements?: Record<string, string>;
  opted_out_speakers?: string[];
  calendar_link_synced_at?: string | null;
  calendar_link_error?: string | null;
  calendar_link_provider?: 'google' | 'microsoft' | null;
  quality: {
    no_audio_received: boolean;
    has_audio_gaps: boolean;
    audio_clock_interrupted: boolean;
    capture_end_unknown: boolean;
    attribution_unknown: boolean;
    source_coverage: string;
    incomplete_drain: boolean;
    unprocessed_audio: boolean;
    failed_asr_ranges: Array<{ stream_id: string; start: number; end: number }>;
  };
  sources_summary: SourceSummary[];
  segments: TranscriptSegment[];
  keyframes?: RecordingKeyframe[];
  pause_windows?: PauseWindow[];
  opted_out_windows?: OptedOutWindow[];
}

export interface CalendarEvent {
  uid: string;
  recurrence_id: string;
  sequence: number;
  dtstamp: string;
  organizer: string;
  provider: Provider | null;
  title: string | null;
  status: string;
  reason: string | null;
  starts_at: string | null;
  ends_at: string | null;
  recording_id: string | null;
  recording_ids?: string[];
  recording_participation?: ParticipationState | null;
  recording_processing?: ProcessingState | null;
  protocol_url?: string | null;
}

export interface CalendarConnectionInfo {
  id: string;
  provider: 'google' | 'microsoft';
  account_email: string;
  owner_email: string;
  last_synced_at: string | null;
  sync_error: string | null;
  skip_private_events?: boolean;
  skip_one_on_one?: boolean;
  created_at: string;
}

export type CalendarSkipReason = 'series_muted' | 'private' | 'one_on_one';

export interface CalendarSyncedEventInfo {
  id: string;
  connection_id: string;
  calendar_provider: 'google' | 'microsoft';
  external_event_id: string;
  series_id?: string | null;
  is_private?: boolean;
  attendee_count?: number | null;
  template_id?: string | null;
  title: string | null;
  starts_at: string;
  ends_at: string;
  organizer_email: string | null;
  is_self_organized: boolean;
  meeting_provider: Provider;
  meeting_url: string;
  status: string;
  auto_record: boolean;
  user_override: boolean | null;
  series_auto_record?: boolean | null;
  skip_reason?: CalendarSkipReason | null;
  recording_id: string | null;
  recording_participation: ParticipationState | null;
  recording_processing?: ProcessingState | null;
  protocol_url?: string | null;
  calendar_link_synced_at?: string | null;
  calendar_link_error?: string | null;
  calendar_link_provider?: 'google' | 'microsoft' | null;
}

export interface PreviousSeriesContext {
  previous_recording_id: string;
  title: string | null;
  starts_at: string;
  summary: string | null;
  decisions: ProtocolDecisionItem[];
  action_items: ProtocolActionItem[];
}

export interface PreviousSeriesContextResponse {
  previous: PreviousSeriesContext | null;
}

export interface UserIdentity {
  sub: string;
  email: string;
  name: string;
  isAdmin: boolean;
}

export type AuthMode =
  | { kind: 'unauthenticated' }
  | { kind: 'operator'; token: string; user?: UserIdentity }
  | { kind: 'reader'; token: string; recordingId: string };

export type AuthProviderId = 'oidc' | 'google' | 'entra';

export interface AuthProviderOption {
  id: AuthProviderId;
  label: string;
  issuer: string;
  authorizationEndpoint?: string;
  clientId: string;
  extraParams?: Record<string, string>;
}

export interface InstanceInfo {
  assistantName: string;
  defaultLocale?: UiLang;
  botEmail: string | null;
  oidc?: {
    enabled: boolean;
    issuer: string;
    authorizationEndpoint?: string;
    clientId: string;
    allowedDomains: string[];
    providers?: AuthProviderOption[];
  };
  emailAuth?: {
    enabled: boolean;
    passkeysEnabled: boolean;
  };
  calendarOAuth?: {
    googleEnabled: boolean;
    microsoftEnabled: boolean;
    googleClientId: string;
    microsoftClientId: string;
    microsoftTenantId: string;
  };
  providers: {
    google_meet: boolean;
    google_meet_auth_session: boolean;
    teams: boolean;
    webex: boolean;
    zoom?: boolean;
    zoom_auth_session?: boolean;
  };
  mail: {
    imapEnabled: boolean;
    smtpEnabled: boolean;
    senderAuth: string;
    allowedDomains: string[];
  };
  limits: {
    maxActiveMeetings: number;
    lobbyTimeoutSeconds: number;
    emptyRoomTimeoutSeconds: number;
  };
  retention: {
    audioHours: number;
    transcriptDays: number;
  };
  enable_keyframes?: boolean;
  llmSummaryEnabled?: boolean;
  llmModel?: string;
  asrLanguages?: string[];
  defaultAsrLanguage?: string;
}

export interface PasskeyItem {
  id: string;
  device_label: string;
  transports: string[];
  created_at: string | null;
  last_used_at: string | null;
}

export interface PasswordlessAuthResult {
  token: string;
  expires_at: number;
  user: {
    sub: string;
    email: string;
    name: string;
    is_admin: boolean;
  };
  has_passkeys: boolean;
}

export interface McpGrantItem {
  id: string;
  client_id: string;
  client_name: string;
  owner_email: string | null;
  owner_name: string | null;
  is_operator: boolean;
  scopes: string[];
  created_at: string | null;
  last_used_at: string | null;
  access_expires_at: string | null;
  refresh_expires_at: string | null;
}

export interface McpGrantsResponse {
  endpoint: string;
  grants: McpGrantItem[];
}

export type GlossaryScope = 'global' | 'personal';

export interface GlossaryEntryItem {
  term_key: string;
  term: string;
  aliases: string[];
  source: 'env' | 'custom';
  updated_at: string | null;
}

export interface GlossaryOverview {
  can_edit_global: boolean;
  has_personal_scope: boolean;
  default_scope: GlossaryScope;
  global_entries: GlossaryEntryItem[];
  personal_entries: GlossaryEntryItem[];
  suppressed_env_terms?: string[];
  effective_count: number;
}

export type ProtocolAskStatus = 'answered' | 'no_evidence' | 'indexing_pending';

export type ProtocolAskChunkKind =
  | 'decision'
  | 'action_item'
  | 'summary'
  | 'topic'
  | 'notes'
  | 'slide'
  | 'transcript';

export interface ProtocolAskCitation {
  recording_id: string;
  recording_title: string;
  recording_starts_at: string | null;
  chunk_kind: ProtocolAskChunkKind;
  speaker_label: string | null;
  timestamp: string | null;
  offset_seconds: number | null;
  keyframe_id: string | null;
  excerpt: string;
}

export interface ProtocolAskResponse {
  status: ProtocolAskStatus;
  answer: string;
  citations: ProtocolAskCitation[];
  scanned_capped: boolean;
  lexical_only: boolean;
}

export function formatBotDisplayName(
  recording: { guest_name?: string | null; owner_email?: string | null },
  assistantName = 'mAIstack meet'
): string {
  const base =
    (recording.guest_name || assistantName || 'mAIstack meet').trim() ||
    'mAIstack meet';
  const rawOwner = (recording.owner_email || '').trim();
  if (!rawOwner) return base;
  const local = rawOwner.split('@')[0].trim();
  const tokens = local.split(/[._+]+/).filter(Boolean);
  const inviterName = tokens.length
    ? tokens
        .map((tok) =>
          tok
            .split('-')
            .filter(Boolean)
            .map((seg) => seg.charAt(0).toUpperCase() + seg.slice(1).toLowerCase())
            .join('-')
        )
        .join(' ')
    : local;
  if (!inviterName) return base;
  if (base.toLowerCase().includes(inviterName.toLowerCase()) || base.includes('(')) {
    return base;
  }
  const combined = `${base} (${inviterName})`;
  if (combined.length <= 60) return combined;
  const maxInviter = Math.max(1, 60 - base.length - 3);
  return `${base} (${inviterName.slice(0, maxInviter).trimEnd()})`;
}

declare global {
  interface Window {
    __MEET_BOOT__?: {
      failureReasons?: Record<string, string>;
      instance?: InstanceInfo;
    };
  }
}
