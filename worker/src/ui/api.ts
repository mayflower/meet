import { parseTokenAuthMode } from './auth';
import {
  ApiError,
  apiRequest,
  formatApiErrorDetail,
  normalizeBearerToken,
  normalizeFetchError,
  withDefaultTimeout,
} from './http';
import { getCurrentLang, localeTagForLang, translateStatic } from './i18n';
import { PROVIDER_LABELS } from './navigation';
import type {
  CalendarConnectionInfo,
  CalendarEvent,
  CalendarSyncedEventInfo,
  GlossaryOverview,
  GlossaryScope,
  McpGrantsResponse,
  PreviousSeriesContextResponse,
  ProtocolAskResponse,
  ProtocolSummary,
  Provider,
  RecordingDetail,
  RecordingKeyframe,
  RecordingSummary,
  SourceSummary,
  SummaryTemplateItem,
  SummaryTemplateListResponse,
  SummaryTemplateSection,
  TranscriptExport,
  TranscriptSegment,
} from './types';

export {
  claimRecordingAccess,
  completeEmailMagicLinkIfPresent,
  completeOidcCallbackIfPresent,
  deletePasskey,
  exitReaderModeToAccount,
  getConfiguredAuthProviders,
  getSavedAccountToken,
  isConditionalPasskeySupported,
  isPasskeySupported,
  listPasskeys,
  loadInitialToken,
  loginWithPasskey,
  parseTokenAuthMode,
  registerPasskey,
  saveTokenToStorage,
  startCalendarOAuthConnect,
  startEmailAuth,
  startOidcLogin,
  verifyEmailAuth,
} from './auth';
export { ApiError } from './http';
export {
  ATTRIBUTION_STATUS_LABELS,
  DELIVERY_STATUS_LABELS,
  DELIVERY_SUPPRESSION_REASON_LABELS,
  detectProviderFromUrl,
  getFailureReasons,
  getInstanceInfo,
  KEYFRAME_CAPABILITY_LABELS,
  PARTICIPATION_LABELS,
  PROCESSING_LABELS,
  PROVIDER_LABELS,
  readNavStateFromHash,
  validateMeetingUrlClient,
  writeNavStateToHash,
} from './navigation';

export async function askProtocolArchive(
  token: string,
  payload: {
    question: string;
    recording_id?: string;
    provider?: string;
  },
  signal?: AbortSignal
): Promise<ProtocolAskResponse> {
  return apiRequest<ProtocolAskResponse>(
    '/v1/search/ask',
    token,
    {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    },
    60_000
  );
}

export interface RecordingsFilter {
  provider?: string;
  participation?: string;
  processing?: string;
  q?: string;
  cursor?: string | null;
  limit?: number;
}

export async function fetchRecordings(
  token: string,
  filter: RecordingsFilter
): Promise<{ items: RecordingSummary[]; next_cursor: string | null }> {
  const params = new URLSearchParams({
    limit: String(filter.limit ?? 100),
    order: 'desc',
  });
  if (filter.provider) params.set('provider', filter.provider);
  if (filter.participation) params.set('participation', filter.participation);
  if (filter.processing) params.set('processing', filter.processing);
  if (filter.q && filter.q.trim()) params.set('q', filter.q.trim());
  if (filter.cursor) params.set('cursor', filter.cursor);
  return apiRequest(`/v1/recordings?${params.toString()}`, token);
}

export async function fetchRecordingDetail(
  token: string,
  recordingId: string
): Promise<RecordingDetail> {
  return apiRequest(`/v1/recordings/${encodeURIComponent(recordingId)}`, token);
}

export async function fetchTranscript(
  token: string,
  recordingId: string
): Promise<TranscriptExport> {
  return apiRequest(`/v1/recordings/${encodeURIComponent(recordingId)}/transcript`, token);
}

export async function fetchCalendar(token: string): Promise<{
  events: CalendarEvent[];
  connections?: CalendarConnectionInfo[];
  synced_events?: CalendarSyncedEventInfo[];
}> {
  return apiRequest('/v1/calendar', token);
}

export async function fetchMcpGrants(token: string): Promise<McpGrantsResponse> {
  return apiRequest('/v1/mcp/grants', token);
}

export async function revokeMcpGrant(
  token: string,
  grantId: string
): Promise<{ revoked: boolean; id: string }> {
  return apiRequest(`/v1/mcp/grants/${encodeURIComponent(grantId)}`, token, {
    method: 'DELETE',
  });
}

export async function syncCalendarConnection(
  token: string,
  connectionId: string
): Promise<{
  connection: CalendarConnectionInfo;
  synced_events: CalendarSyncedEventInfo[];
}> {
  return apiRequest(
    `/v1/calendar/oauth/connections/${encodeURIComponent(connectionId)}/sync`,
    token,
    { method: 'POST' }
  );
}

export async function disconnectCalendarConnection(
  token: string,
  connectionId: string
): Promise<{ deleted: boolean; id: string }> {
  return apiRequest(
    `/v1/calendar/oauth/connections/${encodeURIComponent(connectionId)}`,
    token,
    { method: 'DELETE' }
  );
}

export async function updateCalendarConnection(
  token: string,
  connectionId: string,
  payload: {
    skip_private_events?: boolean;
    skip_one_on_one?: boolean;
  }
): Promise<CalendarConnectionInfo> {
  return apiRequest(
    `/v1/calendar/oauth/connections/${encodeURIComponent(connectionId)}`,
    token,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }
  );
}

export async function toggleCalendarSyncedEvent(
  token: string,
  eventId: string,
  enabled: boolean,
  scope: 'event' | 'series' = 'event'
): Promise<CalendarSyncedEventInfo> {
  return apiRequest(
    `/v1/calendar/oauth/events/${encodeURIComponent(eventId)}/toggle`,
    token,
    {
      method: 'POST',
      body: JSON.stringify({ enabled, scope }),
    }
  );
}

export async function fetchCalendarEventPreviousContext(
  token: string,
  eventId: string
): Promise<PreviousSeriesContextResponse> {
  return apiRequest(
    `/v1/calendar/oauth/events/${encodeURIComponent(eventId)}/previous-context`,
    token
  );
}

export async function updateCalendarEventTemplate(
  token: string,
  eventId: string,
  templateId: string | null,
  scope: 'event' | 'series' = 'series'
): Promise<CalendarSyncedEventInfo> {
  return apiRequest(
    `/v1/calendar/oauth/events/${encodeURIComponent(eventId)}/template`,
    token,
    {
      method: 'PATCH',
      body: JSON.stringify({ template_id: templateId, scope }),
    }
  );
}

export async function fetchSummaryTemplates(
  token: string,
  lang?: string
): Promise<SummaryTemplateListResponse> {
  const qs = lang ? `?lang=${encodeURIComponent(lang)}` : '';
  return apiRequest(`/v1/summary-templates${qs}`, token);
}

export async function createSummaryTemplate(
  token: string,
  payload: {
    name: string;
    when_to_use?: string;
    auto_select?: boolean;
    summary_guidance?: string;
    sections: SummaryTemplateSection[];
    slug?: string | null;
  }
): Promise<SummaryTemplateItem> {
  return apiRequest('/v1/summary-templates', token, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function updateSummaryTemplate(
  token: string,
  templateId: string,
  payload: {
    name?: string;
    when_to_use?: string;
    auto_select?: boolean;
    summary_guidance?: string;
    sections?: SummaryTemplateSection[];
  }
): Promise<SummaryTemplateItem> {
  return apiRequest(`/v1/summary-templates/${encodeURIComponent(templateId)}`, token, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export async function deleteSummaryTemplate(
  token: string,
  templateId: string
): Promise<{ deleted: boolean; id: string }> {
  return apiRequest(`/v1/summary-templates/${encodeURIComponent(templateId)}`, token, {
    method: 'DELETE',
  });
}

export async function previewSummaryTemplate(
  token: string,
  payload: {
    recording_id: string;
    name: string;
    when_to_use?: string;
    auto_select?: boolean;
    summary_guidance?: string;
    sections: SummaryTemplateSection[];
  }
): Promise<{ summary: ProtocolSummary }> {
  return apiRequest('/v1/summary-templates/preview', token, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function createRecording(
  token: string,
  payload: {
    meeting_url: string;
    starts_at: string;
    ends_at: string;
    title?: string | null;
    guest_name?: string | null;
    language?: string | null;
    template_id?: string | null;
  }
): Promise<RecordingSummary> {
  const key = 'ui-' + (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()));
  return apiRequest('/v1/recordings', token, {
    method: 'POST',
    headers: { 'Idempotency-Key': key },
    body: JSON.stringify(payload),
  });
}

export async function cancelRecording(
  token: string,
  recordingId: string
): Promise<RecordingSummary> {
  return apiRequest(`/v1/recordings/${encodeURIComponent(recordingId)}/cancel`, token, {
    method: 'POST',
  });
}

export async function deleteRecording(
  token: string,
  recordingId: string
): Promise<{ deleted: boolean; id: string }> {
  return apiRequest(`/v1/recordings/${encodeURIComponent(recordingId)}`, token, {
    method: 'DELETE',
  });
}

export async function rejoinRecording(
  token: string,
  recordingId: string
): Promise<RecordingSummary> {
  return apiRequest(`/v1/recordings/${encodeURIComponent(recordingId)}/rejoin`, token, {
    method: 'POST',
  });
}

export async function retryMailDelivery(
  token: string,
  recordingId: string
): Promise<unknown> {
  return apiRequest(`/v1/recordings/${encodeURIComponent(recordingId)}/delivery/retry`, token, {
    method: 'POST',
  });
}

export async function issueReaderToken(
  token: string,
  recordingId: string
): Promise<{ recording_id: string; reader_token: string; ui_token: string }> {
  return apiRequest(`/v1/recordings/${encodeURIComponent(recordingId)}/reader-token`, token, {
    method: 'POST',
  });
}

export async function linkRecordingInCalendar(
  token: string,
  recordingId: string
): Promise<{
  updated_events: number;
  status: string;
  protocol_url: string | null;
  calendar_link_synced_at?: string;
}> {
  return apiRequest(
    `/v1/recordings/${encodeURIComponent(recordingId)}/calendar-link`,
    token,
    {
      method: 'POST',
    }
  );
}

export async function updateRecordingProtocol(
  token: string,
  recordingId: string,
  payload: {
    title?: string | null;
    language?: string | null;
    notes?: string | null;
    blend_notes_in_summary?: boolean;
    template_id?: string | null;
    summary?: {
      summary: string;
      decisions?: Array<{ text: string; timestamp?: string; offset_seconds?: number }>;
      topics: Array<{ title: string; details: string; timestamp?: string; offset_seconds?: number }>;
      action_items: Array<{
        owner: string;
        task: string;
        due?: string;
        timestamp?: string;
        offset_seconds?: number;
      }>;
    } | null;
    speaker_overrides?: Record<string, string>;
    term_replacements?: Record<string, string>;
    segment_edits?: Record<string, string>;
  }
): Promise<TranscriptExport> {
  return apiRequest(
    `/v1/recordings/${encodeURIComponent(recordingId)}`,
    token,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }
  );
}

export async function fetchGlossary(token: string): Promise<GlossaryOverview> {
  return apiRequest('/v1/glossary', token);
}

export async function upsertGlossaryEntries(
  token: string,
  payload: {
    scope?: GlossaryScope | 'auto';
    term?: string;
    aliases?: string[] | string;
    raw_text?: string;
    replace_aliases?: boolean;
    previous_term_key?: string;
  }
): Promise<GlossaryOverview & { scope: GlossaryScope }> {
  return apiRequest('/v1/glossary/entries', token, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function deleteGlossaryEntry(
  token: string,
  termKey: string,
  scope: GlossaryScope | 'auto' = 'auto'
): Promise<GlossaryOverview & { deleted: boolean; scope: GlossaryScope }> {
  const params = new URLSearchParams({
    term_key: termKey,
    scope,
  });
  return apiRequest(`/v1/glossary/entries?${params.toString()}`, token, {
    method: 'DELETE',
  });
}

export async function generateRecordingSummary(
  token: string,
  recordingId: string,
  templateId?: string | null
): Promise<{ summary: ProtocolSummary }> {
  return apiRequest(
    `/v1/recordings/${encodeURIComponent(recordingId)}/summary`,
    token,
    {
      method: 'POST',
      ...(templateId ? { body: JSON.stringify({ template_id: templateId }) } : {}),
    }
  );
}

export async function fetchAudioSnippetBlobUrl(
  token: string,
  recordingId: string,
  streamId: string | undefined,
  start: number,
  end: number
): Promise<string> {
  const params = new URLSearchParams({
    start: String(Math.max(0, start)),
    end: String(Math.max(start + 0.5, end)),
  });
  if (streamId) {
    params.set('stream_id', streamId);
  }
  let res: Response;
  try {
    res = await fetch(
      `/v1/recordings/${encodeURIComponent(recordingId)}/audio-snippet?${params.toString()}`,
      withDefaultTimeout({
        headers: { Authorization: `Bearer ${normalizeBearerToken(token)}` },
      })
    );
  } catch (err) {
    throw normalizeFetchError(err);
  }
  if (!res.ok) {
    if (res.status === 404 || res.status === 410) {
      throw new ApiError(
        res.status,
        translateStatic(
          'Audio-Ausschnitt nicht verfügbar (Roh-Audio evtl. nach Aufbewahrungsfrist gelöscht).',
          'Audio snippet unavailable (raw audio may have expired under retention policy).'
        )
      );
    }
    throw new ApiError(
      res.status,
      formatApiErrorDetail(res.statusText, res.status, res.headers.get('retry-after'))
    );
  }
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}

export async function fetchKeyframeBlobUrl(
  imagePath: string,
  token?: string
): Promise<string> {
  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer ${normalizeBearerToken(token)}`;
  }
  let res: Response;
  try {
    res = await fetch(imagePath, withDefaultTimeout({ headers }));
  } catch (err) {
    throw normalizeFetchError(err);
  }
  if (!res.ok) {
    throw new ApiError(
      res.status,
      translateStatic('Folie nicht verfügbar.', 'Slide unavailable.')
    );
  }
  const blob = await res.blob();
  return URL.createObjectURL(blob);
}

export async function deleteRecordingKeyframe(
  token: string,
  recordingId: string,
  keyframeId: string
): Promise<void> {
  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer ${normalizeBearerToken(token)}`;
  }
  let res: Response;
  try {
    res = await fetch(
      `/v1/recordings/${encodeURIComponent(recordingId)}/keyframes/${encodeURIComponent(keyframeId)}`,
      withDefaultTimeout({
        method: 'DELETE',
        headers,
      })
    );
  } catch (err) {
    throw normalizeFetchError(err);
  }
  if (!res.ok) {
    let rawDetail: unknown = res.statusText;
    try {
      const err = await res.json();
      if (err?.detail !== undefined) {
        rawDetail = err.detail;
      }
    } catch {
      // ignore empty/non-JSON error bodies
    }
    throw new ApiError(
      res.status,
      formatApiErrorDetail(rawDetail, res.status, res.headers.get('retry-after'))
    );
  }
}

export async function importCalendarPayload(
  token: string,
  rawContent: string
): Promise<{ events: CalendarEvent[] }> {
  const mode = parseTokenAuthMode(token);
  const senderEmail =
    mode.kind === 'operator' && mode.user?.email
      ? mode.user.email
      : 'ui-import@meet.example.org';
  const body = rawContent.includes('BEGIN:VCALENDAR') && !rawContent.toLowerCase().includes('from:')
    ? [
        `From: ${senderEmail}`,
        'To: meet@meet.example.org',
        `X-Meet-Authenticated-Sender: ${senderEmail}`,
        'MIME-Version: 1.0',
        'Content-Type: text/calendar; charset="utf-8"; method=REQUEST',
        '',
        rawContent.trim(),
        '',
      ].join('\r\n')
    : rawContent;

  const headers = new Headers({
    Authorization: `Bearer ${token}`,
    'Content-Type': 'message/rfc822',
  });
  let res: Response;
  try {
    res = await fetch(
      '/v1/calendar/messages',
      withDefaultTimeout({
        method: 'POST',
        headers,
        body,
      })
    );
  } catch (err) {
    throw normalizeFetchError(err);
  }
  if (!res.ok) {
    let rawDetail: unknown = res.statusText;
    try {
      const err = await res.json();
      if (err?.detail !== undefined) rawDetail = err.detail;
    } catch {
      // ignore
    }
    throw new ApiError(
      res.status,
      formatApiErrorDetail(rawDetail, res.status, res.headers.get('retry-after'))
    );
  }
  return (await res.json()) as { events: CalendarEvent[] };
}

export async function fetchExportText(
  token: string,
  recordingId: string,
  format: 'txt' | 'vtt' | 'json' | 'md'
): Promise<string> {
  let res: Response;
  try {
    res = await fetch(
      `/v1/recordings/${encodeURIComponent(recordingId)}/exports/${format}`,
      withDefaultTimeout({
        headers: { Authorization: `Bearer ${normalizeBearerToken(token)}` },
      })
    );
  } catch (err) {
    throw normalizeFetchError(err);
  }
  if (!res.ok) {
    let rawDetail: unknown = res.statusText;
    try {
      const err = await res.json();
      if (err?.detail !== undefined) rawDetail = err.detail;
    } catch {
      // ignore
    }
    throw new ApiError(
      res.status,
      formatApiErrorDetail(rawDetail, res.status, res.headers.get('retry-after'))
    );
  }
  return await res.text();
}

export async function downloadExportFile(
  token: string,
  recordingId: string,
  format: 'txt' | 'vtt' | 'json' | 'md'
): Promise<void> {
  const content = await fetchExportText(token, recordingId, format);
  const mime =
    format === 'md'
      ? 'text/markdown;charset=utf-8'
      : format === 'json'
        ? 'application/json;charset=utf-8'
        : format === 'vtt'
          ? 'text/vtt;charset=utf-8'
          : 'text/plain;charset=utf-8';
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `meet-${recordingId}.${format}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export function formatDurationClock(seconds: number): string {
  const totalSec = Math.max(0, Math.round(Number(seconds) || 0));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function formatWallClockTime(
  offsetSeconds: number,
  timeOriginUtc?: string | null
): string {
  if (timeOriginUtc) {
    const originMs = Date.parse(timeOriginUtc);
    if (Number.isFinite(originMs)) {
      const dt = new Date(
        originMs + Math.max(0, Number(offsetSeconds) || 0) * 1000
      );
      return dt.toLocaleTimeString('de-DE', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
    }
  }
  return formatDurationClock(offsetSeconds);
}

export function getSourceFilterKey(src: SourceSummary): string {
  const pids = (src.signaled_participant_ids || []).filter(Boolean);
  if (pids.length > 1) {
    return `participants:${pids.join(',')}`;
  }
  if (src.signaled_participant_id) {
    return `participant:${src.signaled_participant_id}`;
  }
  if (src.participant_name) {
    return `name:${src.participant_name}`;
  }
  return src.provider_source_id;
}

export function matchesSourceFilter(
  seg: TranscriptSegment,
  filterKey: string
): boolean {
  if (filterKey.startsWith('participants:')) {
    const targetPids = new Set(
      filterKey.slice('participants:'.length).split(',').filter(Boolean)
    );
    const segPid = seg.participant_id || seg.speaker_id;
    return Boolean(segPid && targetPids.has(segPid));
  }
  if (filterKey.startsWith('participant:')) {
    const targetPid = filterKey.slice('participant:'.length);
    const segPid = seg.participant_id || seg.speaker_id;
    return segPid === targetPid;
  }
  if (filterKey.startsWith('name:')) {
    const targetName = filterKey.slice('name:'.length);
    const segName = seg.participant_name || seg.speaker_name;
    return segName === targetName;
  }
  return seg.provider_source_id === filterKey;
}

export function matchesKeyframeSourceFilter(
  kf: RecordingKeyframe,
  filterKey: string
): boolean {
  if (!filterKey || filterKey === 'all') return true;
  if (filterKey.startsWith('participants:')) {
    const targetPids = new Set(
      filterKey.slice('participants:'.length).split(',').filter(Boolean)
    );
    return Boolean(kf.participant_id && targetPids.has(kf.participant_id));
  }
  if (filterKey.startsWith('participant:')) {
    return kf.participant_id === filterKey.slice('participant:'.length);
  }
  if (filterKey.startsWith('name:')) {
    return kf.presenter === filterKey.slice('name:'.length);
  }
  if (filterKey.startsWith('speaker:')) {
    return kf.presenter === filterKey.slice('speaker:'.length);
  }
  if (filterKey.startsWith('source:')) {
    return kf.provider_source_id === filterKey.slice('source:'.length);
  }
  return kf.provider_source_id === filterKey;
}

export function formatDurationHuman(seconds: number): string {
  const totalSec = Math.max(0, Math.round(Number(seconds) || 0));
  if (totalSec === 0) return '0s';
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  if (m === 0) return `${s}s`;
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

export function isProblemRecording(r: RecordingSummary): boolean {
  const reason = r.participation_reason;
  const samples = r.quality?.durable_sample_count || 0;
  const cleanStop =
    !reason ||
    reason === 'normal' ||
    reason === 'room_empty' ||
    reason === 'meeting_ended' ||
    reason === 'source_binding_unverified' ||
    ((reason === 'cancelled' || reason === 'deadline') && samples > 0);
  return r.processing === 'failed' || (r.participation === 'ended' && !cleanStop);
}

export function formatRecordingTitle(rec: {
  title: string | null;
  provider: Provider;
  starts_at: string;
}): string {
  if (rec.title && rec.title.trim()) {
    return rec.title.trim();
  }
  const locale = localeTagForLang(getCurrentLang());
  const dateStr = new Date(rec.starts_at).toLocaleString(locale, {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
  return `${PROVIDER_LABELS[rec.provider] || rec.provider} (${dateStr})`;
}
