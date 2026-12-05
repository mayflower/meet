import { useCallback, useEffect, useRef, useState } from 'react';
import { deleteRecordingKeyframe, fetchKeyframeBlobUrl } from '../api';
import type { RecordingKeyframe } from '../types';

export interface UseKeyframeBlobsOptions {
  recordingId: string;
  token: string;
  onProtocolUpdated?: () => void;
  onError: (message: string) => void;
}

export function useKeyframeBlobs({
  recordingId,
  token,
  onProtocolUpdated,
  onError,
}: UseKeyframeBlobsOptions) {
  const [keyframeBlobUrls, setKeyframeBlobUrls] = useState<
    Record<string, string>
  >({});
  const [keyframeErrors, setKeyframeErrors] = useState<Record<string, boolean>>(
    {}
  );
  const createdKeyframeUrlsRef = useRef<Map<string, string>>(new Map());
  const inflightKeyframeIdsRef = useRef<Set<string>>(new Set());
  const keyframeErrorsRef = useRef<Set<string>>(new Set());
  const [previewKeyframe, setPreviewKeyframe] =
    useState<RecordingKeyframe | null>(null);
  const [confirmDeleteKeyframe, setConfirmDeleteKeyframe] =
    useState<RecordingKeyframe | null>(null);
  const [deletingKeyframeId, setDeletingKeyframeId] = useState<string | null>(
    null
  );

  const revokeAll = useCallback(() => {
    for (const url of createdKeyframeUrlsRef.current.values()) {
      URL.revokeObjectURL(url);
    }
    createdKeyframeUrlsRef.current.clear();
    inflightKeyframeIdsRef.current.clear();
    keyframeErrorsRef.current.clear();
  }, []);

  useEffect(() => {
    if (!recordingId) return;
    setPreviewKeyframe(null);
    setConfirmDeleteKeyframe(null);
    revokeAll();
    setKeyframeBlobUrls({});
    setKeyframeErrors({});
    return () => {
      revokeAll();
    };
  }, [recordingId, revokeAll]);

  useEffect(() => {
    if (!previewKeyframe) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setPreviewKeyframe(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [previewKeyframe]);

  const requestKeyframeImage = useCallback(
    (kf: RecordingKeyframe) => {
      if (
        createdKeyframeUrlsRef.current.has(kf.id) ||
        inflightKeyframeIdsRef.current.has(kf.id) ||
        keyframeErrorsRef.current.has(kf.id)
      ) {
        return;
      }
      inflightKeyframeIdsRef.current.add(kf.id);
      void fetchKeyframeBlobUrl(kf.image_path, token)
        .then((blobUrl) => {
          createdKeyframeUrlsRef.current.set(kf.id, blobUrl);
          setKeyframeBlobUrls((prev) => ({ ...prev, [kf.id]: blobUrl }));
        })
        .catch(() => {
          keyframeErrorsRef.current.add(kf.id);
          setKeyframeErrors((prev) => ({ ...prev, [kf.id]: true }));
        })
        .finally(() => {
          inflightKeyframeIdsRef.current.delete(kf.id);
        });
    },
    [token]
  );

  const handleConfirmDeleteKeyframe = useCallback(async () => {
    if (!confirmDeleteKeyframe || !token) return;
    const target = confirmDeleteKeyframe;
    setDeletingKeyframeId(target.id);
    try {
      await deleteRecordingKeyframe(token, recordingId, target.id);
      const existingUrl = createdKeyframeUrlsRef.current.get(target.id);
      if (existingUrl) {
        URL.revokeObjectURL(existingUrl);
        createdKeyframeUrlsRef.current.delete(target.id);
      }
      setKeyframeBlobUrls((prev) => {
        const next = { ...prev };
        delete next[target.id];
        return next;
      });
      if (previewKeyframe?.id === target.id) {
        setPreviewKeyframe(null);
      }
      setConfirmDeleteKeyframe(null);
      onProtocolUpdated?.();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingKeyframeId(null);
    }
  }, [
    confirmDeleteKeyframe,
    token,
    recordingId,
    previewKeyframe?.id,
    onProtocolUpdated,
    onError,
  ]);

  return {
    keyframeBlobUrls,
    keyframeErrors,
    previewKeyframe,
    setPreviewKeyframe,
    confirmDeleteKeyframe,
    setConfirmDeleteKeyframe,
    deletingKeyframeId,
    requestKeyframeImage,
    handleConfirmDeleteKeyframe,
  };
}
