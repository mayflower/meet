import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ChatControlState} from '../src/capture-core/chat-control-state';
import {SourceBindingRegistry} from '../src/capture-core/source-binding-registry';

test('ChatControlState manages pause windows, opt-out cross-linking, and artifact scrubbing in-process', () => {
  const registry = new SourceBindingRegistry('google_meet', 'mAIstack meet');
  registry.ingestParticipantRecord({
    participant_id: 'spaces/abc/devices/1',
    participant_name: 'Alice Example',
    audio_csis: [10101],
  });
  const roster = registry.asRosterLookup();
  const chat = new ChatControlState('mAIstack meet');

  // Bot self messages are rejected
  assert.equal(
    chat.applyPauseState(true, null, 'mAIstack meet', '2026-12-07T10:00:00.000Z', roster),
    false,
  );
  assert.equal(chat.paused, false);

  // Real participant pauses and resumes
  assert.equal(
    chat.applyPauseState(true, 'spaces/abc/devices/1', null, '2026-12-07T10:01:00.000Z', roster),
    true,
  );
  assert.equal(chat.paused, true);
  assert.equal(chat.snapshot().pause_windows?.[0]?.by, 'Alice Example');

  assert.equal(
    chat.applyPauseState(false, 'spaces/abc/devices/1', null, '2026-12-07T10:02:00.000Z', roster),
    true,
  );
  assert.equal(chat.paused, false);
  assert.equal(chat.snapshot().pause_windows?.[0]?.ended_at, '2026-12-07T10:02:00.000Z');

  // Late opt-out by display name cross-links participant_id AND scrubs pause window `by`
  assert.equal(chat.recordOptOutAuthor(null, 'Alice Example (Host)', roster), true);
  assert.equal(chat.isParticipantOptedOut('spaces/abc/devices/1', null, roster), true);
  assert.equal(chat.snapshot().pause_windows?.[0]?.by, undefined);

  // Opted-out speech windows merge brief gaps <= 2.5s and close after >= 2.0s silence
  chat.sampleOptedOutSpeech(true, 1000, '2026-12-07T10:03:00.000Z');
  chat.sampleOptedOutSpeech(false, 3100, '2026-12-07T10:03:02.100Z');
  assert.equal(chat.snapshot().opted_out_windows?.length, 1);
  assert.equal(chat.snapshot().opted_out_windows?.[0]?.ended_at, '2026-12-07T10:03:00.000Z');
  chat.sampleOptedOutSpeech(true, 4500, '2026-12-07T10:03:02.000Z');
  assert.equal(chat.snapshot().opted_out_windows?.length, 1);
  assert.equal(chat.snapshot().opted_out_windows?.[0]?.ended_at, null);
  chat.closeOpenWindows('2026-12-07T10:03:05.000Z');
  assert.equal(chat.snapshot().opted_out_windows?.[0]?.ended_at, '2026-12-07T10:03:02.000Z');
});

test('SourceBindingRegistry resolves isolated speakers, fails closed on double-talk, and rejects camera tracks', () => {
  const registry = new SourceBindingRegistry('teams', 'mAIstack meet');
  const rosterPayload = JSON.stringify({
    participants: [
      {
        participantId: 'user-alice',
        displayName: 'Alice',
        endpoints: {
          ep1: {
            audio: {mediaStreams: [{sourceId: '1001', type: 'audio'}]},
            video: {mediaStreams: [{sourceId: '2001', type: 'video'}]},
            applicationsharing: {mediaStreams: [{sourceId: '3001', type: 'applicationsharing-video'}]},
          },
        },
      },
      {
        participantId: 'user-bob',
        displayName: 'Bob',
        endpoints: {
          ep2: {
            audio: {mediaStreams: [{sourceId: '1002', type: 'audio'}]},
          },
        },
      },
    ],
  });
  assert.equal(registry.ingestDataMessage(rosterPayload), true);

  // Single speaker CSRC binds cleanly
  const single = registry.resolveAudioReceiver({
    trackId: 't1',
    streamIds: [],
    rawCsrcs: [{source: 1001, timestamp: 1000, rtpTimestamp: 48000, audioLevel: 0.1}],
    rawSsrcs: [],
  });
  assert.equal(single.binding.bound, true);
  assert.equal(single.binding.signaled_participant_id, 'user-alice');
  assert.equal(single.binding.participant_name, 'Alice');

  // Comparable-volume double-talk fails closed and clears sticky previous binding
  const doubleTalk = registry.resolveAudioReceiver({
    trackId: 't1',
    streamIds: [],
    rawCsrcs: [
      {source: 1001, timestamp: 1020, rtpTimestamp: 48960, audioLevel: 0.1},
      {source: 1002, timestamp: 1020, rtpTimestamp: 48960, audioLevel: 0.09},
    ],
    rawSsrcs: [],
    previous: single.binding,
  });
  assert.equal(doubleTalk.binding.bound, false);
  assert.equal(doubleTalk.clearPrevious, true);

  // Camera video CSI (2001) is rejected fail-closed; screen-share CSI (3001) is admitted
  const camOnly = registry.resolveShareCandidate(
    [{receiver: 'cam-rx', mid: '1', trackId: 'vt-cam', streamIds: [], csrcs: [], ssrcs: [2001]}],
    () => false,
  );
  assert.equal(camOnly.kind, 'unverified');

  const slideAdmitted = registry.resolveShareCandidate(
    [{receiver: 'share-rx', mid: '2', trackId: 'vt-share', streamIds: [], csrcs: [], ssrcs: [3001]}],
    () => false,
  );
  assert.equal(slideAdmitted.kind, 'admitted');
  if (slideAdmitted.kind === 'admitted') {
    assert.equal(slideAdmitted.receiver, 'share-rx');
    assert.equal(slideAdmitted.participant_id, 'user-alice');
    assert.equal(slideAdmitted.participant_name, 'Alice');
  }

  // Opted-out presenter is rejected as opted_out
  const slideOptedOut = registry.resolveShareCandidate(
    [{receiver: 'share-rx', mid: '2', trackId: 'vt-share', streamIds: [], csrcs: [], ssrcs: [3001]}],
    (pid) => pid === 'user-alice',
  );
  assert.equal(slideOptedOut.kind, 'opted_out');
});
