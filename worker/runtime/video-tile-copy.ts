export type VideoTileCopy = {
  isEn: boolean;
  statusWaitingLobby: string;
  statusJoining: string;
  statusRecordingActive: string;
  invitedByPrefix: string;
  defaultSubtitle: string;
  cmdExcludeVoice: string;
  cmdResumeInChat: string;
  cmdOffTheRecord: string;
  cmdResumeAlt: string;
  pausedHeadline: string;
  pausedBody: string;
  pausedFooter: string;
  lobbyTitle: string;
  connectingTitle: string;
  pendingSubline: string;
  optOutSubline: string;
  recordingAudio: string;
  speakingSubline: string;
  transcribingSubline: string;
  participantFallback: string;
  lastSpeakerPrefix: string;
  lastSpeakerSuffix: string;
  readyTitle: string;
  readySubline: string;
};

export function buildVideoTileCopy(locale: string): VideoTileCopy {
  const isEn = /^en\b/i.test(locale);
  if (isEn) {
    return {
      isEn: true,
      statusWaitingLobby: 'Waiting in lobby',
      statusJoining: 'Joining meeting…',
      statusRecordingActive: 'Recording active',
      invitedByPrefix: 'Invited by',
      defaultSubtitle: 'Speaker-isolated meeting transcript',
      cmdExcludeVoice: 'Exclude your voice',
      cmdResumeInChat: 'Resume in chat',
      cmdOffTheRecord: 'Off-the-Record in chat',
      cmdResumeAlt: '#continue',
      pausedHeadline: 'OFF THE RECORD · Recording Paused',
      pausedBody: 'Spoken audio and shared screens are discarded in memory and never stored.',
      pausedFooter: 'Send "#resume" in meeting chat to resume',
      lobbyTitle: 'Waiting for host admission…',
      connectingTitle: 'Connecting to meeting…',
      pendingSubline: 'Audio capture remains inactive until admitted to the room',
      optOutSubline: 'Voice excluded · Not recorded or transcribed',
      recordingAudio: 'Recording audio',
      speakingSubline: 'Speaking now · Isolated WebRTC audio track',
      transcribingSubline: 'Isolated WebRTC audio track · Transcribing live',
      participantFallback: 'Participant',
      lastSpeakerPrefix: 'Last speaker',
      lastSpeakerSuffix: 'Listening for next statement',
      readyTitle: 'Listening · Ready for the call',
      readySubline: 'Isolated per-speaker tracks · Outbound microphone muted',
    };
  }
  return {
    isEn: false,
    statusWaitingLobby: 'Wartet im Warteraum',
    statusJoining: 'Tritt Konferenz bei…',
    statusRecordingActive: 'Aufzeichnung aktiv',
    invitedByPrefix: 'Eingeladen von',
    defaultSubtitle: 'Sprechergetrenntes Wortprotokoll',
    cmdExcludeVoice: 'Eigene Stimme ausnehmen',
    cmdResumeInChat: 'Im Chat fortsetzen',
    cmdOffTheRecord: 'Off-the-Record im Chat',
    cmdResumeAlt: '#weiter',
    pausedHeadline: 'OFF THE RECORD · Aufnahme pausiert',
    pausedBody: 'Gesprochenes Audio und geteilte Bildschirme werden sofort verworfen und nicht gespeichert.',
    pausedFooter: 'Mit „#resume“ oder „#weiter“ im Chat fortsetzen',
    lobbyTitle: 'Wartet auf Einlass…',
    connectingTitle: 'Verbindet mit der Konferenz…',
    pendingSubline: 'Tonaufzeichnung startet erst nach Zulassung zum Meeting',
    optOutSubline: 'Stimme ausgenommen · Wird nicht aufgezeichnet oder transkribiert',
    recordingAudio: 'Ton wird aufgezeichnet',
    speakingSubline: 'Spricht gerade · Getrennte WebRTC-Audiospur',
    transcribingSubline: 'Getrennte WebRTC-Audiospur · Live-Erkennung läuft',
    participantFallback: 'Teilnehmer',
    lastSpeakerPrefix: 'Zuletzt gesprochen',
    lastSpeakerSuffix: 'Hört weiter zu',
    readyTitle: 'Hört zu · Bereit für das Gespräch',
    readySubline: 'Getrennte Sprecherspuren · Eigenes Mikrofon dauerhaft stumm',
  };
}
