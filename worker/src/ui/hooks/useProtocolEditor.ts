import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { generateRecordingSummary, updateRecordingProtocol } from '../api';
import type { ProtocolSummary, SummaryTemplateItem } from '../types';

export interface DecisionDraftRow {
  text: string;
  timestamp: string;
  offset_seconds?: number;
}

export interface TopicDraftRow {
  title: string;
  details: string;
  timestamp: string;
  offset_seconds?: number;
}

export interface ActionItemDraftRow {
  owner: string;
  task: string;
  due: string;
  timestamp: string;
  offset_seconds?: number;
}

export interface ProtocolSummaryEditorController {
  effectiveSelectedTemplateId: string;
  generatingSummary: boolean;
  editingSummary: boolean;
  savingSummary: boolean;
  summaryDraft: string;
  decisionsDraft: DecisionDraftRow[];
  topicsDraft: TopicDraftRow[];
  actionItemsDraft: ActionItemDraftRow[];
  selectTemplate: (templateId: string) => void;
  generateSummary: () => void;
  startEditSummary: () => void;
  cancelEditSummary: () => void;
  saveSummaryDraft: () => void;
  setSummaryDraft: (value: string) => void;
  setDecisionsDraft: React.Dispatch<React.SetStateAction<DecisionDraftRow[]>>;
  setTopicsDraft: React.Dispatch<React.SetStateAction<TopicDraftRow[]>>;
  setActionItemsDraft: React.Dispatch<
    React.SetStateAction<ActionItemDraftRow[]>
  >;
}

interface UseProtocolEditorOptions {
  recordingId: string;
  token: string;
  summary?: ProtocolSummary | null;
  pinnedTemplateId?: string | null;
  summaryTemplates: SummaryTemplateItem[];
  flushPendingNotes: () => Promise<boolean>;
  markCleanAfterSummary: () => void;
  onError: (msg: string | null) => void;
}

/**
 * Cohesive protocol summary editor & generation controller owning template selection,
 * draft state, save/generate locking, and targeted TanStack Query invalidation.
 */
export function useProtocolEditor({
  recordingId,
  token,
  summary,
  pinnedTemplateId,
  summaryTemplates,
  flushPendingNotes,
  markCleanAfterSummary,
  onError,
}: UseProtocolEditorOptions): ProtocolSummaryEditorController {
  const queryClient = useQueryClient();

  const [generatingSummary, setGeneratingSummary] = useState(false);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>(
    () => summary?.template_id || pinnedTemplateId || '__auto__'
  );
  const templateUserPickedRef = useRef(false);
  const [editingSummary, setEditingSummary] = useState(false);
  const [summaryDraft, setSummaryDraft] = useState('');
  const [decisionsDraft, setDecisionsDraft] = useState<DecisionDraftRow[]>([]);
  const [topicsDraft, setTopicsDraft] = useState<TopicDraftRow[]>([]);
  const [actionItemsDraft, setActionItemsDraft] = useState<
    ActionItemDraftRow[]
  >([]);
  const [savingSummary, setSavingSummary] = useState(false);

  const effectiveSelectedTemplateId =
    selectedTemplateId === '__auto__'
      ? '__auto__'
      : summaryTemplates.length > 0 &&
          !summaryTemplates.some((t) => t.id === selectedTemplateId)
        ? '__auto__'
        : selectedTemplateId;

  const latestResetPropsRef = useRef({
    summaryTemplateId: summary?.template_id,
    pinnedTemplateId,
  });
  latestResetPropsRef.current = {
    summaryTemplateId: summary?.template_id,
    pinnedTemplateId,
  };

  useEffect(() => {
    if (!recordingId) return;
    const initial = latestResetPropsRef.current;
    setEditingSummary(false);
    templateUserPickedRef.current = false;
    setSelectedTemplateId(
      initial.summaryTemplateId || initial.pinnedTemplateId || '__auto__'
    );
  }, [recordingId]);

  useEffect(() => {
    if (!templateUserPickedRef.current) {
      setSelectedTemplateId(
        summary?.template_id || pinnedTemplateId || '__auto__'
      );
    }
  }, [summary?.template_id, pinnedTemplateId]);

  const invalidateProtocol = useCallback(() => {
    void queryClient.invalidateQueries({
      queryKey: ['recordingDetail', token, recordingId],
    });
    void queryClient.invalidateQueries({
      queryKey: ['transcript', token, recordingId],
    });
  }, [queryClient, token, recordingId]);

  const selectTemplate = useCallback((templateId: string) => {
    templateUserPickedRef.current = true;
    setSelectedTemplateId(templateId);
  }, []);

  const generateSummary = useCallback(() => {
    if (!token || generatingSummary) return;
    void (async () => {
      onError(null);
      setGeneratingSummary(true);
      try {
        const saved = await flushPendingNotes();
        if (!saved) return;
        await generateRecordingSummary(
          token,
          recordingId,
          effectiveSelectedTemplateId === '__auto__'
            ? undefined
            : effectiveSelectedTemplateId
        );
        setEditingSummary(false);
        markCleanAfterSummary();
        invalidateProtocol();
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      } finally {
        setGeneratingSummary(false);
      }
    })();
  }, [
    token,
    recordingId,
    generatingSummary,
    effectiveSelectedTemplateId,
    flushPendingNotes,
    markCleanAfterSummary,
    invalidateProtocol,
    onError,
  ]);

  const startEditSummary = useCallback(() => {
    onError(null);
    setSummaryDraft(summary?.summary || '');
    setDecisionsDraft(
      (summary?.decisions || []).map((d) => ({
        text: d.text || '',
        timestamp: d.timestamp || '',
        offset_seconds: d.offset_seconds,
      }))
    );
    setTopicsDraft(
      (summary?.topics || []).map((t) => ({
        title: t.title || '',
        details: t.details || '',
        timestamp: t.timestamp || '',
        offset_seconds: t.offset_seconds,
      }))
    );
    const existingItems = (summary?.action_items || []).map((item) => ({
      owner: item.owner || 'Team',
      task: item.task || '',
      due: item.due || '',
      timestamp: item.timestamp || '',
      offset_seconds: item.offset_seconds,
    }));
    setActionItemsDraft(
      existingItems.length > 0
        ? existingItems
        : [{ owner: 'Team', task: '', due: '', timestamp: '' }]
    );
    setEditingSummary(true);
  }, [summary, onError]);

  const cancelEditSummary = useCallback(() => {
    setEditingSummary(false);
  }, []);

  const saveSummaryDraft = useCallback(() => {
    if (!token || savingSummary) return;
    void (async () => {
      onError(null);
      setSavingSummary(true);
      try {
        const cleanedDecisions = decisionsDraft
          .map((d) => {
            const ts = d.timestamp.replace(/\s+/g, ' ').trim();
            return {
              text: d.text.replace(/\s+/g, ' ').trim(),
              ...(ts ? { timestamp: ts } : {}),
              ...(ts && d.offset_seconds != null
                ? { offset_seconds: d.offset_seconds }
                : {}),
            };
          })
          .filter((d) => d.text.length > 0);
        const cleanedTopics = topicsDraft
          .map((t) => {
            const ts = t.timestamp.replace(/\s+/g, ' ').trim();
            return {
              title: t.title.replace(/\s+/g, ' ').trim(),
              details: t.details.replace(/\s+/g, ' ').trim(),
              ...(ts ? { timestamp: ts } : {}),
              ...(ts && t.offset_seconds != null
                ? { offset_seconds: t.offset_seconds }
                : {}),
            };
          })
          .filter((t) => t.title.length > 0 || t.details.length > 0);
        const cleanedActions = actionItemsDraft
          .filter((a) => a.task.trim().length > 0)
          .map((a) => {
            const ts = a.timestamp.replace(/\s+/g, ' ').trim();
            return {
              owner: a.owner.replace(/\s+/g, ' ').trim() || 'Team',
              task: a.task.replace(/\s+/g, ' ').trim(),
              ...(a.due.replace(/\s+/g, ' ').trim()
                ? { due: a.due.replace(/\s+/g, ' ').trim() }
                : {}),
              ...(ts ? { timestamp: ts } : {}),
              ...(ts && a.offset_seconds != null
                ? { offset_seconds: a.offset_seconds }
                : {}),
            };
          });
        await updateRecordingProtocol(token, recordingId, {
          summary: {
            summary: summaryDraft.trim(),
            decisions: cleanedDecisions,
            topics: cleanedTopics,
            action_items: cleanedActions,
          },
        });
        setEditingSummary(false);
        invalidateProtocol();
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      } finally {
        setSavingSummary(false);
      }
    })();
  }, [
    token,
    recordingId,
    savingSummary,
    summaryDraft,
    decisionsDraft,
    topicsDraft,
    actionItemsDraft,
    invalidateProtocol,
    onError,
  ]);

  return {
    effectiveSelectedTemplateId,
    generatingSummary,
    editingSummary,
    savingSummary,
    summaryDraft,
    decisionsDraft,
    topicsDraft,
    actionItemsDraft,
    selectTemplate,
    generateSummary,
    startEditSummary,
    cancelEditSummary,
    saveSummaryDraft,
    setSummaryDraft,
    setDecisionsDraft,
    setTopicsDraft,
    setActionItemsDraft,
  };
}
