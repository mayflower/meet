import assert from 'node:assert/strict';
import {test} from 'node:test';
import fc from 'fast-check';
import {audioFrame, type Chunk} from '../src/chunks';
import {
  isChatOptOutMessage,
  isIgnoredParticipantNameForBot,
  parseChatPauseCommand,
} from '../src/capture-core/chat-control-state';
import {isTeamsMeeting, isTeamsOrigin, sanitizeTeamsDisplayName} from '../src/teams-url';
import {isZoomMeeting, isZoomOrigin} from '../src/zoom-url';

test('fuzz: Zoom URL origin and meeting guards reject lookalikes, credentials, and non-HTTPS', () => {
  fc.assert(
    fc.property(
      fc.constantFrom('http:', 'https:'),
      fc.string({minLength: 1, maxLength: 40}),
      fc.string({maxLength: 12}),
      fc.string({maxLength: 12}),
      fc.oneof(fc.constant(''), fc.integer({min: 1, max: 65535}).map(String)),
      fc.string({maxLength: 60}),
      (protocol, hostPart, user, pass, port, pathPart) => {
        const safeHost = hostPart.replace(/[^a-zA-Z0-9.-]/g, '') || 'example.org';
        const safePath = '/' + pathPart.replace(/[^a-zA-Z0-9/_-]/g, '');
        let url: URL;
        try {
          url = new URL(`${protocol}//${safeHost}${port ? `:${port}` : ''}${safePath}`);
          url.username = user;
          url.password = pass;
        } catch {
          return;
        }
        if (isZoomMeeting(url)) {
          assert.equal(url.protocol, 'https:');
          assert.equal(url.port, '');
          assert.equal(url.username, '');
          assert.equal(url.password, '');
          assert.ok(isZoomOrigin(url));
          assert.ok(url.hostname === 'zoom.us' || url.hostname.endsWith('.zoom.us'));
        }
      },
    ),
    {numRuns: 300},
  );

  // Valid Zoom meeting URLs always pass
  fc.assert(
    fc.property(
      fc.constantFrom('zoom.us', 'us06web.zoom.us', 'eu01web.zoom.us'),
      fc.constantFrom('j', 's', 'wc'),
      fc.integer({min: 100_000_000, max: 99_999_999_999}),
      (host, kind, meetingId) => {
        const path = kind === 'wc' ? `/wc/${meetingId}/join` : `/${kind}/${meetingId}`;
        const url = new URL(`https://${host}${path}`);
        assert.equal(isZoomOrigin(url), true);
        assert.equal(isZoomMeeting(url), true);
      },
    ),
    {numRuns: 100},
  );
});

test('fuzz: Teams URL guards and display-name sanitizer preserve strict invariants', () => {
  fc.assert(
    fc.property(fc.string({maxLength: 200}), (raw) => {
      const sanitized = sanitizeTeamsDisplayName(raw);
      assert.ok(sanitized.length >= 1 && sanitized.length <= 60);
      assert.match(sanitized, /^[\p{L}\p{N}\s'._@-]+$/u);
      assert.ok(!/^[\s-]/.test(sanitized));
      assert.ok(!/[\s-]$/.test(sanitized));
      assert.ok(!sanitized.includes('(') && !sanitized.includes(')'));
      assert.ok(!sanitized.includes('\0'));
    }),
    {numRuns: 400},
  );

  fc.assert(
    fc.property(
      fc.constantFrom(
        'https://teams.microsoft.com',
        'https://teams.live.com',
        'https://teams.cloud.microsoft',
        'https://login.microsoftonline.com',
        'https://teams.microsoft.com.evil.test',
        'http://teams.microsoft.com',
      ),
      fc.string({maxLength: 80}),
      fc.string({maxLength: 10}),
      (origin, rawPath, user) => {
        const cleanPath = '/' + rawPath.replace(/[^a-zA-Z0-9/_%.:@+=~-]/g, '');
        let url: URL;
        try {
          url = new URL(`${origin}${cleanPath}`);
          url.username = user;
        } catch {
          return;
        }
        if (isTeamsMeeting(url)) {
          assert.equal(url.protocol, 'https:');
          assert.equal(url.username, '');
          assert.equal(url.password, '');
          assert.ok(isTeamsOrigin(url));
        }
      },
    ),
    {numRuns: 250},
  );
});

test('fuzz: in-call chat command parsers never throw and keep strict return domains', () => {
  fc.assert(
    fc.property(fc.string({maxLength: 300}), fc.string({maxLength: 80}), (msg, assistantName) => {
      const pauseCmd = parseChatPauseCommand(msg);
      assert.ok(pauseCmd === 'pause' || pauseCmd === 'resume' || pauseCmd === null);
      const optOut = isChatOptOutMessage(msg);
      assert.equal(typeof optOut, 'boolean');
      const ignored = isIgnoredParticipantNameForBot(msg, assistantName || 'mAIstack meet');
      assert.equal(typeof ignored, 'boolean');
    }),
    {numRuns: 400},
  );
});

test('fuzz: audioFrame binary wire framing round-trips metadata and PCM payload losslessly', () => {
  fc.assert(
    fc.property(
      fc.string({minLength: 1, maxLength: 40}),
      fc.string({minLength: 1, maxLength: 40}),
      fc.nat({max: 1_000_000}),
      fc.uint8Array({minLength: 0, maxLength: 1024}),
      (participantName, sourceId, sequence, rawBytes) => {
        const evenLen = rawBytes.length - (rawBytes.length % 2);
        const pcm = rawBytes.subarray(0, evenLen);
        const metadata: Chunk = {
          meeting_id: 'rec-fuzz',
          attempt_id: 'att-fuzz',
          stream_id: 'str-fuzz',
          epoch: 'ep-1',
          sequence,
          start_sample: sequence * 16000,
          sample_count: pcm.length / 2,
          sample_rate: 16000,
          channels: 1,
          encoding: 'pcm_s16le',
          monotonic_origin_ms: 0,
          session_monotonic_origin_ms: 0,
          session_utc_origin: '2026-12-07T00:00:00.000Z',
          provider_source_id: sourceId,
          speaker_id: 'spk-1',
          source_kind: 'speaker',
          attribution_unknown: false,
          participant_name: participantName,
        };
        const buf = audioFrame(metadata, pcm);
        const view = new DataView(buf);
        const jsonLen = view.getUint32(0, false);
        assert.equal(buf.byteLength, 4 + jsonLen + pcm.length);
        const decoded = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, jsonLen)));
        assert.equal(decoded.participant_name, participantName);
        assert.equal(decoded.sequence, sequence);
        assert.deepEqual(new Uint8Array(buf, 4 + jsonLen), pcm);
      },
    ),
    {numRuns: 200},
  );
});
