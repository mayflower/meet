import { formatRecordingTitle, formatWallClockTime } from '../api';
import type { RecordingDetail, TranscriptExport } from '../types';

export type TranslateFn = (
  de: string,
  en: string,
  vars?: Record<string, string | number>
) => string;

/**
 * Synchronously render a live or in-progress recording transcript to Markdown so
 * `navigator.clipboard.writeText()` stays inside the browser's click user-gesture.
 */
export function formatLiveProtocolMarkdown(
  recording: RecordingDetail,
  transcript: TranscriptExport,
  origin: string,
  tr: TranslateFn
): string {
  const singleLine = (val?: string | null) =>
    (val || '').replace(/\s+/g, ' ').trim();
  const timeOriginUtc =
    transcript.time_origin_utc || transcript.scheduled_period?.start;
  const mdLines: string[] = [
    `# ${singleLine(formatRecordingTitle(recording))}`,
    '',
  ];
  const protocolViewUrl = `${origin}/ui#view=meetings&id=${encodeURIComponent(recording.id)}`;
  const formatMdCitation = (item: {
    timestamp?: string;
    offset_seconds?: number;
  }): string => {
    const tsVal = singleLine(item.timestamp);
    if (!tsVal) return '';
    if (
      typeof item.offset_seconds === 'number' &&
      Number.isFinite(item.offset_seconds)
    ) {
      return ` · [\`${tsVal}\`](${protocolViewUrl}&t=${Math.max(0, Math.round(item.offset_seconds))})`;
    }
    return ` · \`${tsVal}\``;
  };

  const sum = transcript.summary;
  const sumText = sum?.summary?.trim() || '';
  const sumDecisions = (sum?.decisions || []).filter((d) => singleLine(d.text));
  const sumTopics = (sum?.topics || []).filter(
    (t) => singleLine(t.title) || singleLine(t.details)
  );
  const sumActions = (sum?.action_items || []).filter((a) => singleLine(a.task));

  if (sumText || sumDecisions.length > 0 || sumTopics.length > 0) {
    mdLines.push(`## ${tr('Zusammenfassung', 'Summary')}`, '');
    if (sumText) {
      mdLines.push(sumText, '');
    }
    if (sumDecisions.length > 0) {
      mdLines.push(`### ${tr('Entscheidungen', 'Decisions')}`, '');
      for (const d of sumDecisions) {
        mdLines.push(`- ${singleLine(d.text)}${formatMdCitation(d)}`);
      }
      mdLines.push('');
    }
    if (sumTopics.length > 0) {
      mdLines.push(
        `### ${tr('Besprochene Themen & Ergebnisse', 'Key Topics & Outcomes')}`,
        ''
      );
      for (const t of sumTopics) {
        const titlePart = singleLine(t.title) || tr('Thema', 'Topic');
        const detailPart = singleLine(t.details);
        const citeSuffix = formatMdCitation(t);
        mdLines.push(
          detailPart
            ? `- **${titlePart}:** ${detailPart}${citeSuffix}`
            : `- **${titlePart}**${citeSuffix}`
        );
      }
      mdLines.push('');
    }
  }

  if (sumActions.length > 0) {
    mdLines.push(`## ${tr('To-Do-Liste', 'To-Do List')}`, '');
    for (const item of sumActions) {
      const owner = singleLine(item.owner) || tr('Team', 'Team');
      const dueVal = singleLine(item.due);
      const dueSuffix = dueVal ? ` _(${tr('Fällig', 'Due')}: ${dueVal})_` : '';
      mdLines.push(
        `- [ ] **${owner}:** ${singleLine(item.task)}${dueSuffix}${formatMdCitation(item)}`
      );
    }
    mdLines.push('');
  }

  const notesVal = (transcript.notes || '').trim();
  if (notesVal) {
    mdLines.push(`## ${tr('Notizen', 'Notes')}`, '', notesVal, '');
  }

  mdLines.push(`## ${tr('Transkript', 'Transcript')}`, '');
  const segs = transcript.segments || [];
  const kfs = transcript.keyframes || [];
  const pauses = transcript.pause_windows || [];
  const optOuts = transcript.opted_out_windows || [];

  if (
    segs.length === 0 &&
    kfs.length === 0 &&
    pauses.length === 0 &&
    optOuts.length === 0
  ) {
    mdLines.push(
      tr(
        '_Noch keine transkribierten Segmente vorhanden._',
        '_No transcribed segments yet._'
      )
    );
  } else {
    const timeline = [
      ...pauses.map((pw) => {
        const startLbl = formatWallClockTime(pw.offset_seconds, timeOriginUtc);
        const endLbl =
          pw.end_offset_seconds != null
            ? formatWallClockTime(pw.end_offset_seconds, timeOriginUtc)
            : tr('laufend', 'ongoing');
        const bySuffix = singleLine(pw.by) ? ` (${singleLine(pw.by)})` : '';
        return {
          offset: pw.offset_seconds,
          rank: 0,
          line: `> **[${startLbl} – ${endLbl}] ${tr('Off-the-Record-Pause', 'Off-the-Record Pause')}${bySuffix}:** ${tr('Aufnahme im Chat pausiert.', 'Recording paused via chat.')}`,
        };
      }),
      ...optOuts.map((ow) => {
        const startLbl = formatWallClockTime(ow.offset_seconds, timeOriginUtc);
        const endLbl =
          ow.end_offset_seconds != null
            ? formatWallClockTime(ow.end_offset_seconds, timeOriginUtc)
            : tr('laufend', 'ongoing');
        return {
          offset: ow.offset_seconds,
          rank: 1,
          line: `> **[${startLbl} – ${endLbl}] (OPTED OUT COMMENT):** ${tr('Beitrag aufgrund von Opt-out nicht aufgezeichnet.', 'Contribution omitted due to opt-out.')}`,
        };
      }),
      ...kfs.map((kf, idx) => {
        const kfTarget = kf.id
          ? `${protocolViewUrl}&keyframe=${encodeURIComponent(kf.id)}`
          : protocolViewUrl;
        const slideSuffix =
          kfs.length > 1 ? ` _(${tr('Folie', 'Slide')} ${idx + 1}/${kfs.length})_` : '';
        return {
          offset: kf.offset_seconds,
          rank: 1,
          line: `> **[${formatWallClockTime(kf.offset_seconds, timeOriginUtc)}] ${tr('Bildschirmfreigabe', 'Screen share')} (${singleLine(kf.presenter)}):** [${protocolViewUrl}](${kfTarget})${slideSuffix}`,
        };
      }),
      ...segs.map((s) => ({
        offset: s.start,
        rank: 2,
        line: `**${singleLine(s.speaker_label)}** (\`${formatWallClockTime(s.start, timeOriginUtc)} – ${formatWallClockTime(s.end, timeOriginUtc)}\`): ${singleLine(s.text)}`,
      })),
    ].sort((a, b) => a.offset - b.offset || a.rank - b.rank);

    for (const item of timeline) {
      mdLines.push(item.line, '');
    }
  }

  return `${mdLines.join('\n').trimEnd()}\n`;
}
