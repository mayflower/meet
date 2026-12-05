import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchAudioSnippetBlobUrl } from '../api';

export interface PlayableTurn {
  id: string;
  streamId: string;
  start: number;
  end: number;
}

export interface UseAudioSnippetPlayerOptions {
  recordingId: string;
  token: string;
  onError: (message: string | null) => void;
}

export function useAudioSnippetPlayer({
  recordingId,
  token,
  onError,
}: UseAudioSnippetPlayerOptions) {
  const [playingTurnId, setPlayingTurnId] = useState<string | null>(null);
  const [loadingAudioTurnId, setLoadingAudioTurnId] = useState<string | null>(
    null
  );
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioBlobUrlRef = useRef<string | null>(null);

  const stopAudio = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
    if (audioBlobUrlRef.current) {
      URL.revokeObjectURL(audioBlobUrlRef.current);
      audioBlobUrlRef.current = null;
    }
    setPlayingTurnId(null);
  }, []);

  useEffect(() => {
    if (!recordingId) return;
    stopAudio();
    return () => {
      stopAudio();
    };
  }, [recordingId, stopAudio]);

  const handlePlaySnippet = useCallback(
    async (turn: PlayableTurn) => {
      if (!token || loadingAudioTurnId) return;
      if (playingTurnId === turn.id && audioRef.current) {
        audioRef.current.pause();
        setPlayingTurnId(null);
        return;
      }
      stopAudio();
      onError(null);
      setLoadingAudioTurnId(turn.id);
      try {
        const url = await fetchAudioSnippetBlobUrl(
          token,
          recordingId,
          turn.streamId,
          turn.start,
          turn.end
        );
        audioBlobUrlRef.current = url;
        const audio = new Audio(url);
        audioRef.current = audio;
        audio.onended = () => setPlayingTurnId(null);
        audio.onerror = () => setPlayingTurnId(null);
        setPlayingTurnId(turn.id);
        await audio.play();
      } catch (err) {
        setPlayingTurnId(null);
        if (
          err &&
          typeof err === 'object' &&
          'name' in err &&
          err.name === 'AbortError'
        ) {
          return;
        }
        onError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingAudioTurnId(null);
      }
    },
    [token, loadingAudioTurnId, playingTurnId, recordingId, stopAudio, onError]
  );

  return {
    playingTurnId,
    loadingAudioTurnId,
    handlePlaySnippet,
  };
}
