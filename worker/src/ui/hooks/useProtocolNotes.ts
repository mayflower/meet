import { useCallback, useEffect, useRef, useState } from 'react';
import { updateRecordingProtocol } from '../api';

export interface UseProtocolNotesOptions {
  recordingId: string;
  token: string;
  isOperator: boolean;
  notes: string;
  blendNotesInSummary: boolean;
  onProtocolUpdated?: () => void;
  onError: (message: string) => void;
}

export function useProtocolNotes({
  recordingId,
  token,
  isOperator,
  notes,
  blendNotesInSummary,
  onProtocolUpdated,
  onError,
}: UseProtocolNotesOptions) {
  const [notesDraft, setNotesDraft] = useState(notes);
  const [notesExpanded, setNotesExpanded] = useState(
    () => notes.trim().length > 0
  );
  const [blendNotes, setBlendNotes] = useState(blendNotesInSummary);
  const [savingBlendToggle, setSavingBlendToggle] = useState(false);
  const [notesSaveState, setNotesSaveState] = useState<
    'idle' | 'saving' | 'saved' | 'error'
  >('idle');
  const [notesDirtySinceSummary, setNotesDirtySinceSummary] = useState(false);

  const notesTimerRef = useRef<number | null>(null);
  const notesFocusedRef = useRef(false);
  const lastSavedNotesRef = useRef(notes);
  const pendingLocalNotesRef = useRef<string | null>(null);
  const pendingLocalNotesAtRef = useRef(0);
  const prevServerNotesRef = useRef(notes);
  const latestServerNotesRef = useRef(notes);
  latestServerNotesRef.current = notes;
  const notesDraftRef = useRef(notes);
  notesDraftRef.current = notesDraft;
  const activeRecordingIdRef = useRef(recordingId);
  activeRecordingIdRef.current = recordingId;
  const notesSaveSeqRef = useRef(0);
  const inFlightNotesSaveRef = useRef<{
    seq: number;
    recId: string;
    value: string;
    promise: Promise<boolean>;
  } | null>(null);
  const latestTokenRef = useRef(token);
  latestTokenRef.current = token;
  const latestIsOperatorRef = useRef(isOperator);
  latestIsOperatorRef.current = isOperator;
  const latestOnProtocolUpdatedRef = useRef(onProtocolUpdated);
  latestOnProtocolUpdatedRef.current = onProtocolUpdated;
  const notesSectionRef = useRef<HTMLElement | null>(null);

  const latestInitialRef = useRef({ notes, blendNotesInSummary });
  latestInitialRef.current = { notes, blendNotesInSummary };

  useEffect(() => {
    const initial = latestInitialRef.current;
    if (notesTimerRef.current !== null) {
      window.clearTimeout(notesTimerRef.current);
      notesTimerRef.current = null;
    }
    notesSaveSeqRef.current += 1;
    notesFocusedRef.current = false;
    setNotesDraft(initial.notes);
    lastSavedNotesRef.current = initial.notes;
    pendingLocalNotesRef.current = null;
    pendingLocalNotesAtRef.current = 0;
    prevServerNotesRef.current = initial.notes;
    setNotesExpanded(initial.notes.trim().length > 0);
    setBlendNotes(initial.blendNotesInSummary);
    setNotesSaveState('idle');
    setNotesDirtySinceSummary(false);

    return () => {
      if (notesTimerRef.current !== null) {
        window.clearTimeout(notesTimerRef.current);
        notesTimerRef.current = null;
      }
      const pendingNotes = notesDraftRef.current;
      const inflight = inFlightNotesSaveRef.current;
      const alreadySavingSame =
        inflight !== null &&
        inflight.recId === recordingId &&
        inflight.value === pendingNotes;
      if (
        latestTokenRef.current &&
        latestIsOperatorRef.current &&
        pendingNotes !== lastSavedNotesRef.current &&
        !alreadySavingSame
      ) {
        void updateRecordingProtocol(latestTokenRef.current, recordingId, {
          notes: pendingNotes,
        })
          .then(() => {
            latestOnProtocolUpdatedRef.current?.();
          })
          .catch(() => {});
      }
    };
  }, [recordingId]);

  useEffect(() => {
    if (pendingLocalNotesRef.current !== null) {
      if (notes === pendingLocalNotesRef.current) {
        pendingLocalNotesRef.current = null;
        pendingLocalNotesAtRef.current = 0;
        prevServerNotesRef.current = notes;
        return;
      }
      if (Date.now() - pendingLocalNotesAtRef.current < 15_000) {
        return;
      }
      pendingLocalNotesRef.current = null;
      pendingLocalNotesAtRef.current = 0;
    }
    const serverChanged = notes !== prevServerNotesRef.current;
    prevServerNotesRef.current = notes;
    const hasUnsavedLocalDraft =
      notesDraftRef.current !== lastSavedNotesRef.current;
    if (
      serverChanged &&
      !notesFocusedRef.current &&
      !hasUnsavedLocalDraft &&
      notes !== lastSavedNotesRef.current
    ) {
      setNotesDraft(notes);
      lastSavedNotesRef.current = notes;
      if (notes.trim().length > 0) {
        setNotesExpanded(true);
      }
    }
  }, [notes]);

  useEffect(() => {
    setBlendNotes(blendNotesInSummary);
  }, [blendNotesInSummary]);

  const saveNotesNow = useCallback(
    async (value: string): Promise<boolean> => {
      if (!token || !isOperator) return true;
      if (notesTimerRef.current !== null) {
        window.clearTimeout(notesTimerRef.current);
        notesTimerRef.current = null;
      }
      if (value === lastSavedNotesRef.current) {
        if (value === latestServerNotesRef.current) {
          pendingLocalNotesRef.current = null;
          pendingLocalNotesAtRef.current = 0;
        }
        return true;
      }
      const targetRecId = recordingId;
      const inflight = inFlightNotesSaveRef.current;
      if (
        inflight &&
        inflight.recId === targetRecId &&
        inflight.value === value
      ) {
        return inflight.promise;
      }
      const seq = ++notesSaveSeqRef.current;
      pendingLocalNotesRef.current = value;
      pendingLocalNotesAtRef.current = Date.now();
      setNotesSaveState('saving');
      const savePromise = (async (): Promise<boolean> => {
        try {
          await updateRecordingProtocol(token, targetRecId, { notes: value });
          if (
            activeRecordingIdRef.current !== targetRecId ||
            seq !== notesSaveSeqRef.current
          ) {
            return true;
          }
          lastSavedNotesRef.current = value;
          pendingLocalNotesAtRef.current = Date.now();
          setNotesSaveState('saved');
          setNotesDirtySinceSummary(true);
          onProtocolUpdated?.();
          return true;
        } catch (err) {
          if (
            activeRecordingIdRef.current === targetRecId &&
            seq === notesSaveSeqRef.current
          ) {
            setNotesSaveState('error');
            onError(err instanceof Error ? err.message : String(err));
          }
          return false;
        } finally {
          if (inFlightNotesSaveRef.current?.seq === seq) {
            inFlightNotesSaveRef.current = null;
          }
        }
      })();
      inFlightNotesSaveRef.current = {
        seq,
        recId: targetRecId,
        value,
        promise: savePromise,
      };
      return savePromise;
    },
    [token, isOperator, recordingId, onProtocolUpdated, onError]
  );

  const handleNotesChange = useCallback(
    (value: string) => {
      if (value === latestServerNotesRef.current) {
        pendingLocalNotesRef.current = null;
        pendingLocalNotesAtRef.current = 0;
      } else {
        pendingLocalNotesRef.current = value;
        pendingLocalNotesAtRef.current = Date.now();
      }
      setNotesDraft(value);
      setNotesSaveState('idle');
      if (notesTimerRef.current !== null) {
        window.clearTimeout(notesTimerRef.current);
      }
      notesTimerRef.current = window.setTimeout(() => {
        notesTimerRef.current = null;
        void saveNotesNow(value);
      }, 800);
    },
    [saveNotesNow]
  );

  const handleToggleBlendNotes = useCallback(
    async (checked: boolean) => {
      if (!token || !isOperator || savingBlendToggle) return;
      setBlendNotes(checked);
      setSavingBlendToggle(true);
      try {
        await updateRecordingProtocol(token, recordingId, {
          blend_notes_in_summary: checked,
        });
        setNotesDirtySinceSummary(true);
        onProtocolUpdated?.();
      } catch (err) {
        setBlendNotes(!checked);
        onError(err instanceof Error ? err.message : String(err));
      } finally {
        setSavingBlendToggle(false);
      }
    },
    [token, isOperator, savingBlendToggle, recordingId, onProtocolUpdated, onError]
  );

  const flushPendingNotes = useCallback(async (): Promise<boolean> => {
    if (notesDraftRef.current !== lastSavedNotesRef.current) {
      return saveNotesNow(notesDraftRef.current);
    }
    return true;
  }, [saveNotesNow]);

  const markCleanAfterSummary = useCallback(() => {
    setNotesDirtySinceSummary(false);
  }, []);

  const focusNotesSection = useCallback(() => {
    setNotesExpanded(true);
    window.requestAnimationFrame(() => {
      const el =
        notesSectionRef.current ?? document.getElementById('protocol-notes');
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  }, []);

  return {
    notesSectionRef,
    notesFocusedRef,
    notesDraftRef,
    lastSavedNotesRef,
    notesDraft,
    notesExpanded,
    setNotesExpanded,
    blendNotes,
    savingBlendToggle,
    notesSaveState,
    notesDirtySinceSummary,
    saveNotesNow,
    flushPendingNotes,
    handleNotesChange,
    handleToggleBlendNotes,
    markCleanAfterSummary,
    focusNotesSection,
  };
}
