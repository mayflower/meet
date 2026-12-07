import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  disconnectCalendarConnection,
  startCalendarOAuthConnect,
  syncCalendarConnection,
  toggleCalendarSyncedEvent,
  updateCalendarConnection,
  updateCalendarEventTemplate,
} from '../api';
import type { CalendarConnectionInfo, CalendarSyncedEventInfo } from '../types';

export type CalendarOAuthProvider = 'google' | 'microsoft';

export interface PendingSeriesToggle {
  ev: CalendarSyncedEventInfo;
  enabled: boolean;
}

/**
 * Shared TanStack Query invalidation for the Calendar + Recording ledger.
 * Centralizes cross-query invalidation so views do not drill manual refresh callbacks.
 */
function useLedgerInvalidation() {
  const queryClient = useQueryClient();

  const invalidateCalendarLedger = () => {
    void queryClient.invalidateQueries({ queryKey: ['calendar'] });
    void queryClient.invalidateQueries({ queryKey: ['recordings'] });
  };

  return { invalidateCalendarLedger };
}

/**
 * Single lock-guarded OAuth connect flow used by FirstRunOnboarding,
 * CalendarWorkspace, and MeetingDetailView (reconnect banner).
 */
export function useCalendarOAuthConnect(fallbackErrorMessage?: string) {
  const [connectingProvider, setConnectingProvider] =
    useState<CalendarOAuthProvider | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  const lockRef = useRef(false);

  const connect = async (
    provider: CalendarOAuthProvider,
    reconnectRecordingId?: string
  ) => {
    if (lockRef.current) return;
    lockRef.current = true;
    setConnectingProvider(provider);
    setConnectError(null);
    try {
      await startCalendarOAuthConnect(provider, reconnectRecordingId);
    } catch (err) {
      setConnectError(
        err instanceof Error
          ? err.message
          : fallbackErrorMessage || String(err)
      );
      setConnectingProvider(null);
      lockRef.current = false;
    }
  };

  const clearError = () => setConnectError(null);

  return { connectingProvider, connectError, connect, clearError };
}

/**
 * Shared calendar event / recurring series toggle + connection mutation state
 * consumed by both RecordingSidebar and CalendarWorkspace.
 */
export function useCalendarLedgerActions(
  token: string,
  options?: {
    onBeforePrompt?: () => void;
    onConnectionReset?: () => void;
    scrollPromptRef?: React.RefObject<HTMLElement | null>;
  }
) {
  const { invalidateCalendarLedger } = useLedgerInvalidation();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingSeriesToggle, setPendingSeriesToggle] =
    useState<PendingSeriesToggle | null>(null);

  const scrollPromptRef = options?.scrollPromptRef;

  useEffect(() => {
    if (!pendingSeriesToggle) return;
    scrollPromptRef?.current?.scrollIntoView({
      behavior: 'smooth',
      block: 'nearest',
    });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPendingSeriesToggle(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pendingSeriesToggle, scrollPromptRef]);

  const toggleSyncedEvent = async (
    ev: CalendarSyncedEventInfo,
    enabled: boolean,
    explicitScope?: 'event' | 'series'
  ) => {
    if (!token) return;
    if (ev.series_id && !explicitScope) {
      setActionError(null);
      options?.onBeforePrompt?.();
      if (pendingSeriesToggle?.ev.id === ev.id && enabled === ev.auto_record) {
        setPendingSeriesToggle(null);
        return;
      }
      setPendingSeriesToggle({ ev, enabled });
      return;
    }
    setActionError(null);
    setPendingSeriesToggle(null);
    setBusyId(`toggle-${ev.id}`);
    try {
      await toggleCalendarSyncedEvent(
        token,
        ev.id,
        enabled,
        explicitScope ?? 'event'
      );
      invalidateCalendarLedger();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const syncConnection = async (connectionId: string) => {
    setActionError(null);
    setPendingSeriesToggle(null);
    options?.onConnectionReset?.();
    setBusyId(`sync-${connectionId}`);
    try {
      await syncCalendarConnection(token, connectionId);
      invalidateCalendarLedger();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const disconnectConnection = async (connectionId: string) => {
    setActionError(null);
    setPendingSeriesToggle(null);
    options?.onConnectionReset?.();
    setBusyId(`disconnect-${connectionId}`);
    try {
      await disconnectCalendarConnection(token, connectionId);
      invalidateCalendarLedger();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const updateConnectionSetting = async (
    conn: CalendarConnectionInfo,
    patch: { skip_private_events?: boolean; skip_one_on_one?: boolean }
  ) => {
    setActionError(null);
    setPendingSeriesToggle(null);
    const key =
      patch.skip_private_events !== undefined
        ? `settings-${conn.id}-private`
        : `settings-${conn.id}-1on1`;
    setBusyId(key);
    try {
      await updateCalendarConnection(token, conn.id, patch);
      invalidateCalendarLedger();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const updateSeriesTemplate = async (
    ev: CalendarSyncedEventInfo,
    nextVal: string
  ) => {
    setActionError(null);
    setBusyId(`tpl-${ev.id}`);
    try {
      await updateCalendarEventTemplate(
        token,
        ev.id,
        nextVal === '__auto__' ? null : nextVal,
        ev.series_id ? 'series' : 'event'
      );
      invalidateCalendarLedger();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return {
    busyId,
    actionError,
    setActionError,
    pendingSeriesToggle,
    setPendingSeriesToggle,
    refreshCalendarLedger: invalidateCalendarLedger,
    toggleSyncedEvent,
    syncConnection,
    disconnectConnection,
    updateConnectionSetting,
    updateSeriesTemplate,
  };
}
