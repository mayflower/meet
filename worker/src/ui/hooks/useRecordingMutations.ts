import { useCallback, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  cancelRecording,
  deleteRecording,
  downloadExportFile,
  issueReaderToken,
  linkRecordingInCalendar,
  rejoinRecording,
  retryMailDelivery,
  updateRecordingProtocol,
} from '../api';

/**
 * Shared recording-level mutation state and targeted TanStack Query invalidation,
 * mirroring `useCalendarLedgerActions` so views do not drill global `invalidateQueries()`.
 */
export function useRecordingMutations(
  token: string,
  recordingId: string | null | undefined
) {
  const queryClient = useQueryClient();
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const busyActionRef = useRef(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const invalidateRecordingDetail = useCallback(
    (options?: {
      includeList?: boolean;
      includeCalendar?: boolean;
      includeGlossary?: boolean;
    }) => {
      if (recordingId) {
        void queryClient.invalidateQueries({
          queryKey: ['recordingDetail', token, recordingId],
        });
        void queryClient.invalidateQueries({
          queryKey: ['transcript', token, recordingId],
        });
      } else {
        void queryClient.invalidateQueries({ queryKey: ['recordingDetail'] });
        void queryClient.invalidateQueries({ queryKey: ['transcript'] });
      }
      if (options?.includeList) {
        void queryClient.invalidateQueries({ queryKey: ['recordings'] });
      }
      if (options?.includeCalendar) {
        void queryClient.invalidateQueries({ queryKey: ['calendar'] });
      }
      if (options?.includeGlossary) {
        void queryClient.invalidateQueries({ queryKey: ['glossary'] });
      }
    },
    [queryClient, token, recordingId]
  );

  const runExclusiveAction = useCallback(
    async <T,>(actionKey: string, fn: () => Promise<T>): Promise<T | undefined> => {
      if (!token || !recordingId || busyActionRef.current) return undefined;
      busyActionRef.current = true;
      setActionError(null);
      setBusyAction(actionKey);
      try {
        return await fn();
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
        return undefined;
      } finally {
        busyActionRef.current = false;
        setBusyAction(null);
      }
    },
    [token, recordingId]
  );

  const switchAsrLanguage = useCallback(
    async (nextLang: string) => {
      if (!nextLang || !recordingId) return false;
      const res = await runExclusiveAction('language', async () => {
        await updateRecordingProtocol(token, recordingId, {
          language: nextLang,
        });
        invalidateRecordingDetail({ includeList: true });
        return true;
      });
      return Boolean(res);
    },
    [token, recordingId, runExclusiveAction, invalidateRecordingDetail]
  );

  const saveTitle = useCallback(
    async (nextTitle: string) => {
      const trimmed = nextTitle.trim();
      if (!trimmed || !recordingId) return false;
      const res = await runExclusiveAction('title', async () => {
        await updateRecordingProtocol(token, recordingId, {
          title: trimmed.slice(0, 240),
        });
        invalidateRecordingDetail({ includeList: true });
        return true;
      });
      return Boolean(res);
    },
    [token, recordingId, runExclusiveAction, invalidateRecordingDetail]
  );

  const issueShareUrl = useCallback(async () => {
    if (!recordingId) return null;
    const res = await runExclusiveAction('share', async () => {
      const issued = await issueReaderToken(token, recordingId);
      return `${window.location.origin}/ui#token=${encodeURIComponent(issued.ui_token)}`;
    });
    return res ?? null;
  }, [token, recordingId, runExclusiveAction]);

  const rejoin = useCallback(async () => {
    if (!recordingId) return false;
    const res = await runExclusiveAction('rejoin', async () => {
      await rejoinRecording(token, recordingId);
      invalidateRecordingDetail({ includeList: true });
      return true;
    });
    return Boolean(res);
  }, [token, recordingId, runExclusiveAction, invalidateRecordingDetail]);

  const cancel = useCallback(async () => {
    if (!recordingId) return false;
    const res = await runExclusiveAction('cancel', async () => {
      await cancelRecording(token, recordingId);
      invalidateRecordingDetail({ includeList: true, includeCalendar: true });
      return true;
    });
    return Boolean(res);
  }, [token, recordingId, runExclusiveAction, invalidateRecordingDetail]);

  const remove = useCallback(async () => {
    if (!recordingId) return false;
    const res = await runExclusiveAction('delete', async () => {
      await deleteRecording(token, recordingId);
      queryClient.removeQueries({
        queryKey: ['recordingDetail', token, recordingId],
      });
      queryClient.removeQueries({
        queryKey: ['transcript', token, recordingId],
      });
      void queryClient.invalidateQueries({ queryKey: ['recordings'] });
      void queryClient.invalidateQueries({ queryKey: ['calendar'] });
      return true;
    });
    return Boolean(res);
  }, [token, recordingId, queryClient, runExclusiveAction]);

  const retryMail = useCallback(async () => {
    if (!recordingId) return false;
    const res = await runExclusiveAction('retry-mail', async () => {
      await retryMailDelivery(token, recordingId);
      invalidateRecordingDetail({ includeList: true });
      return true;
    });
    return Boolean(res);
  }, [token, recordingId, runExclusiveAction, invalidateRecordingDetail]);

  const linkInCalendar = useCallback(async () => {
    if (!recordingId) return false;
    const res = await runExclusiveAction('calendar-link', async () => {
      await linkRecordingInCalendar(token, recordingId);
      invalidateRecordingDetail({ includeCalendar: true });
      return true;
    });
    return Boolean(res);
  }, [token, recordingId, runExclusiveAction, invalidateRecordingDetail]);

  const downloadExport = useCallback(
    async (format: 'txt' | 'vtt' | 'json' | 'md') => {
      if (!token || !recordingId) return;
      setActionError(null);
      try {
        await downloadExportFile(token, recordingId, format);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      }
    },
    [token, recordingId]
  );

  return {
    busyAction,
    actionError,
    setActionError,
    runExclusiveAction,
    invalidateRecordingDetail,
    switchAsrLanguage,
    saveTitle,
    issueShareUrl,
    rejoin,
    cancel,
    remove,
    retryMail,
    linkInCalendar,
    downloadExport,
  };
}
