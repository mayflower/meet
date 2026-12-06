import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {extname, join, normalize} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {build} from 'vite';

const MIME_BY_EXT: Record<string, string> = {
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

test('Web-UI renders live Off-the-Record paused banner, inline chat markers & pause windows, search/speaker filters, and Markdown copy', async () => {
  const workerRoot = fileURLToPath(new URL('..', import.meta.url));
  const uiDistDir = join(workerRoot, 'dist', 'ui');
  if (!existsSync(join(uiDistDir, 'app.js'))) {
    await build({
      root: workerRoot,
      configFile: fileURLToPath(new URL('../vite.ui.config.ts', import.meta.url)),
      logLevel: 'silent',
    });
  }

  const recordingId = randomUUID();
  let livePaused = true;
  let recordingLanguage = 'auto';
  const languagePatches: string[] = [];

  const bootPayload = {
    failureReasons: {},
    instance: {
      assistantName: 'Meet',
      defaultLocale: 'de',
      botEmail: null,
      providers: {
        google_meet: true,
        google_meet_auth_session: false,
        teams: true,
        webex: true,
        zoom: true,
      },
      mail: {imapEnabled: false, smtpEnabled: false, senderAuth: 'gateway', allowedDomains: []},
      limits: {maxActiveMeetings: 15, lobbyTimeoutSeconds: 600, emptyRoomTimeoutSeconds: 300},
      retention: {audioHours: 24, transcriptDays: 30},
      oidc: {enabled: false, issuer: '', clientId: 'meet', allowedDomains: []},
      calendarOAuth: {
        googleEnabled: false,
        microsoftEnabled: false,
        googleClientId: '',
        microsoftClientId: '',
        microsoftTenantId: 'common',
      },
      privacyUrl: '/privacy',
      enable_keyframes: true,
      llmSummaryEnabled: false,
      llmModel: '',
    },
  };

  const uiHtml = `<!DOCTYPE html>
<html lang="de" data-theme="dark" data-astryx-theme="stone">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>meet UI Test</title>
  <link rel="stylesheet" href="/sdk/ui/app.css">
</head>
<body>
  <div id="root"></div>
  <script>window.__MEET_BOOT__ = ${JSON.stringify(bootPayload)};</script>
  <script type="module" src="/sdk/ui/app.js"></script>
</body>
</html>`;

  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (u.pathname === '/ui') {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(uiHtml);
      return;
    }
    if (u.pathname.startsWith('/sdk/ui/')) {
      const rel = normalize(u.pathname.slice('/sdk/ui/'.length)).replace(/^(\.\.(\/|\\|$))+/, '');
      const fullPath = join(uiDistDir, rel);
      try {
        const bytes = await readFile(fullPath);
        res.writeHead(200, {
          'Content-Type': MIME_BY_EXT[extname(fullPath)] ?? 'application/octet-stream',
        });
        res.end(bytes);
      } catch {
        res.writeHead(404);
        res.end();
      }
      return;
    }
    if (u.pathname === '/health/ready') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({status: 'ready'}));
      return;
    }
    if (u.pathname === '/v1/mcp/grants') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({endpoint: 'http://127.0.0.1/mcp', grants: []}));
      return;
    }
    if (u.pathname === '/v1/calendar') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({events: [], connections: [], synced_events: []}));
      return;
    }
    if (u.pathname === '/v1/recordings' && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          items: [
            {
              id: recordingId,
              provider: 'google_meet',
              title: 'Architektur-Runde Q4',
              guest_name: 'meet',
              language: recordingLanguage,
              owner_email: 'elena.rostova@example.org',
              starts_at: '2026-11-15T10:00:00Z',
              ends_at: '2026-11-15T10:30:00Z',
              participation: 'capturing',
              processing: 'processing',
              processing_error: null,
              participation_reason: null,
              cancelled_at: null,
              audio_deleted_at: null,
              transcript_deleted_at: null,
              metadata_deleted_at: null,
              active_attempt_id: randomUUID(),
              calendar_entry_id: null,
              calendar_conflict: false,
              recurrence_key: null,
            },
          ],
          next_cursor: null,
        }),
      );
      return;
    }
    if (u.pathname === `/v1/recordings/${recordingId}` && req.method === 'PATCH') {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(Buffer.from(ch));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as {language?: string};
      if (typeof body.language === 'string') {
        recordingLanguage = body.language;
        languagePatches.push(body.language);
      }
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({recording_id: recordingId, language: recordingLanguage, segments: []}));
      return;
    }
    if (u.pathname === `/v1/recordings/${recordingId}`) {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          id: recordingId,
          provider: 'google_meet',
          title: 'Architektur-Runde Q4',
          guest_name: 'meet',
          language: recordingLanguage,
          starts_at: '2026-11-15T10:00:00Z',
          ends_at: '2026-11-15T10:30:00Z',
          participation: 'capturing',
          processing: 'processing',
          processing_error: null,
          participation_reason: null,
          cancelled_at: null,
          audio_deleted_at: null,
          transcript_deleted_at: null,
          metadata_deleted_at: null,
          active_attempt_id: randomUUID(),
          calendar_entry_id: null,
          calendar_conflict: false,
          recurrence_key: null,
          attempts: [],
          audio: [],
          ingest: {durable_sample_count: 160000, durable_chunk_count: 2, last_audio_activity: '2026-11-15T10:02:00Z'},
          asr: {pending: 0, failed: 0, completed: 2, pending_source_seconds: 0, oldest_pending_seconds: null},
          live_status: {
            is_active: true,
            paused: livePaused,
            speech_active: !livePaused,
            max_audio_level: !livePaused ? 0.42 : 0,
            active_speakers: !livePaused ? ['Elena Rostova'] : [],
            participation: 'capturing',
            processing: 'processing',
            active_streams: 2,
            audio_seconds: 60,
            active_audio_seconds: 40,
            bound_receivers: 2,
            bound_named_receivers: 2,
            total_receivers: 2,
            dom_or_signaled_participants: 2,
            named_participants: 2,
            dom_participants: 2,
            data_channel_count: 1,
            sdp_descriptions: 2,
            last_heartbeat_at: '2026-11-15T10:02:05Z',
            last_audio_activity: '2026-11-15T10:02:00Z',
          },
        }),
      );
      return;
    }
    if (u.pathname === `/v1/recordings/${recordingId}/transcript`) {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          recording_id: recordingId,
          provider: 'google_meet',
          title: 'Architektur-Runde Q4',
          guest_name: 'meet',
          language: recordingLanguage,
          detected_languages: ['German', 'Japanese'],
          participation: 'capturing',
          participation_reason: null,
          processing: 'processing',
          processing_error: null,
          scheduled_period: {start: '2026-11-15T10:00:00Z', end: '2026-11-15T10:30:00Z'},
          time_origin_utc: '2026-11-15T10:00:00Z',
          last_known_audio_utc: '2026-11-15T10:02:00Z',
          audio_available: false,
          summary: null,
          notes: '',
          quality: {
            no_audio_received: false,
            has_audio_gaps: false,
            audio_clock_interrupted: false,
            capture_end_unknown: false,
            attribution_unknown: false,
            source_coverage: 'bound',
            incomplete_drain: false,
            unprocessed_audio: false,
            failed_asr_ranges: [],
          },
          sources_summary: [
            {
              provider_source_id: `google_meet:${recordingId}:receiver:1`,
              csi: 101,
              signaled_participant_id: 'alice-1',
              participant_name: 'Elena Rostova',
              speaker_label: 'Elena Rostova',
              accepted_seconds: 20,
              speech_seconds: 18,
              segment_count: 1,
              sample_text: 'Willkommen zur Architektur-Runde.',
            },
            {
              provider_source_id: `google_meet:${recordingId}:receiver:2`,
              csi: 102,
              signaled_participant_id: 'bob-2',
              participant_name: 'Marcus Chen',
              speaker_label: 'Marcus Chen',
              accepted_seconds: 20,
              speech_seconds: 16,
              segment_count: 1,
              sample_text: 'Nach der Pause machen wir weiter.',
            },
          ],
          segments: [
            {
              segment_id: 'seg-1',
              stream_id: 's1',
              epoch: 'e1',
              provider_source_id: `google_meet:${recordingId}:receiver:1`,
              participant_id: 'alice-1',
              participant_name: 'Elena Rostova',
              speaker_id: 'alice-1',
              speaker_name: 'Elena Rostova',
              speaker_label: 'Elena Rostova',
              attribution_status: 'bound',
              start: 10,
              end: 16,
              start_sample: 160000,
              end_sample: 256000,
              text: 'Willkommen zur Architektur-Runde.',
            },
            {
              segment_id: 'seg-2',
              stream_id: 's2',
              epoch: 'e1',
              provider_source_id: `google_meet:${recordingId}:receiver:2`,
              participant_id: 'bob-2',
              participant_name: 'Marcus Chen',
              speaker_id: 'bob-2',
              speaker_name: 'Marcus Chen',
              speaker_label: 'Marcus Chen',
              attribution_status: 'bound',
              start: 80,
              end: 86,
              start_sample: 1280000,
              end_sample: 1376000,
              text: 'Nach der Pause machen wir weiter.',
            },
          ],
          keyframes: [],
          pause_windows: [
            {
              started_at: '2026-11-15T10:00:35Z',
              ended_at: '2026-11-15T10:01:15Z',
              offset_seconds: 35,
              end_offset_seconds: 75,
              by: 'Elena Rostova',
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as {port: number}).port}`;

  const browser = await chromium.launch({headless: true, chromiumSandbox: true});
  try {
    const context = await browser.newContext({
      permissions: ['clipboard-read', 'clipboard-write'],
    });
    const page = await context.newPage();
    await page.goto(`${baseUrl}/ui#token=meet-read-${recordingId}.readerfixturetoken`);

    // 1. Live Off-the-Record paused banner renders in DE and never contradicts with green "Zeichnet live auf" / "Hört aktiv zu"
    const liveBanner = page.locator('#live-status-banner');
    await liveBanner.waitFor({state: 'visible', timeout: 10000});
    const bannerTextDe = await liveBanner.innerText();
    assert.ok(
      bannerTextDe.includes('Off the Record — Aufnahme im Konferenz-Chat pausiert'),
      `Expected paused banner in DE, got: ${bannerTextDe}`,
    );
    assert.ok(bannerTextDe.includes('#resume'));
    await page.getByText('Pausiert (Off the Record)').waitFor({state: 'visible', timeout: 5000});
    assert.equal(await page.getByText('Zeichnet live auf').count(), 0);
    await page.locator('[data-testid="transcript-paused-footer"]').waitFor({state: 'visible', timeout: 5000});
    assert.equal(await page.getByText('Hört aktiv zu').count(), 0);

    // 2. Verify inline chronological order in #transcript-view:
    //    seg-1 (10s) -> pause-0 (35s) -> seg-2 (80s)
    const txView = page.locator('#transcript-view');
    await txView.waitFor({state: 'visible', timeout: 10000});
    const txText = await txView.innerText();
    assert.ok(txText.includes('Off-the-Record-Pause'));

    const idxSeg1 = txText.indexOf('Willkommen zur Architektur-Runde.');
    const idxPause = txText.indexOf('Off-the-Record-Pause');
    const idxSeg2 = txText.indexOf('Nach der Pause machen wir weiter.');
    assert.ok(
      idxSeg1 >= 0 && idxSeg1 < idxPause && idxPause < idxSeg2,
      `Expected chronological ordering seg1 < pause < seg2, indices: ${[idxSeg1, idxPause, idxSeg2].join(', ')}`,
    );

    // 3. Verify live Markdown copy includes Off-the-Record-Pause
    await page.getByRole('button', {name: 'Markdown kopieren'}).click();
    await page.getByRole('button', {name: 'Markdown kopiert!'}).waitFor({timeout: 3000});
    const copiedMd = await page.evaluate(() => navigator.clipboard.readText());
    assert.ok(copiedMd.includes('Off-the-Record-Pause (Elena Rostova):'));

    // 4. Verify search filtering + <mark class="wl-search-hit"> highlighting on transcript turns
    const searchInput = page.locator('input[type="search"], input[placeholder*="suchen"], input[placeholder*="Search"]').first();
    await searchInput.fill('Architektur-Runde');
    assert.equal(await page.locator('#seg-seg-1 mark.wl-search-hit').innerText(), 'Architektur-Runde');
    assert.equal(await page.locator('#seg-seg-2').count(), 0);
    await searchInput.fill('');

    // 5. Switch livePaused -> false and verify next poll transitions banner to active voice recording!
    livePaused = false;
    await page.waitForFunction(
      () => {
        const el = document.getElementById('live-status-banner');
        return Boolean(
          el &&
            el.innerText.includes('Ton wird aufgezeichnet') &&
            el.innerText.includes('Elena Rostova'),
        );
      },
      undefined,
      {timeout: 8000},
    );

    // 6. Operator mode: verify ASR language switcher displays all 30 Qwen3-ASR languages + detected languages
    //    and PATCHes /v1/recordings/{id} live when switched to Japanese!
    const opPage = await context.newPage();
    await opPage.goto(`${baseUrl}/ui#token=operator-secret-token`);
    await opPage.getByRole('button', {name: 'Architektur-Runde Q4'}).click();
    const langWrap = opPage.locator('#recording-asr-language-switcher');
    await langWrap.waitFor({state: 'visible', timeout: 10000});
    await opPage.getByText('Erkannt: Deutsch, Japanisch').waitFor({state: 'visible', timeout: 10000});
    await langWrap.getByRole('combobox').click();
    await opPage.getByRole('option', {name: /Japanisch \(日本語\)/}).click();
    await opPage.waitForFunction(() => document.getElementById('recording-asr-language-switcher')?.innerText.includes('Japanisch'));
    assert.deepEqual(languagePatches, ['Japanese']);
    await opPage.close();

    await context.close();
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Web-UI automatically refetches settled transcript summary and 1-click Google Calendar reconnect banner when detailQuery finishes after transcriptQuery', async () => {
  const workerRoot = fileURLToPath(new URL('..', import.meta.url));
  const uiDistDir = join(workerRoot, 'dist', 'ui');
  if (!existsSync(join(uiDistDir, 'app.js'))) {
    await build({
      root: workerRoot,
      configFile: fileURLToPath(new URL('../vite.ui.config.ts', import.meta.url)),
      logLevel: 'silent',
    });
  }

  const recordingId = randomUUID();
  let backendCompleted = false;

  const bootPayload = {
    failureReasons: {},
    instance: {
      assistantName: 'Meet',
      defaultLocale: 'de',
      botEmail: null,
      providers: {
        google_meet: true,
        google_meet_auth_session: false,
        teams: true,
        webex: true,
        zoom: true,
      },
      mail: {imapEnabled: false, smtpEnabled: false, senderAuth: 'gateway', allowedDomains: []},
      limits: {maxActiveMeetings: 15, lobbyTimeoutSeconds: 600, emptyRoomTimeoutSeconds: 300},
      retention: {audioHours: 24, transcriptDays: 30},
      oidc: {enabled: false, issuer: '', clientId: 'meet', allowedDomains: []},
      calendarOAuth: {
        googleEnabled: true,
        microsoftEnabled: false,
        googleClientId: 'google-client-123',
        microsoftClientId: '',
        microsoftTenantId: 'common',
      },
      privacyUrl: '/privacy',
      enable_keyframes: true,
      llmSummaryEnabled: true,
      llmModel: 'qwen3.8:latest',
    },
  };

  const uiHtml = `<!DOCTYPE html>
<html lang="de" data-theme="dark" data-astryx-theme="stone">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>meet UI Completion Race Test</title>
  <link rel="stylesheet" href="/sdk/ui/app.css">
</head>
<body>
  <div id="root"></div>
  <script>window.__MEET_BOOT__ = ${JSON.stringify(bootPayload)};</script>
  <script type="module" src="/sdk/ui/app.js"></script>
</body>
</html>`;

  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (u.pathname === '/ui') {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(uiHtml);
      return;
    }
    if (u.pathname.startsWith('/sdk/ui/')) {
      const rel = normalize(u.pathname.slice('/sdk/ui/'.length)).replace(/^(\.\.(\/|\\|$))+/, '');
      const fullPath = join(uiDistDir, rel);
      try {
        const bytes = await readFile(fullPath);
        res.writeHead(200, {
          'Content-Type': MIME_BY_EXT[extname(fullPath)] ?? 'application/octet-stream',
        });
        res.end(bytes);
      } catch {
        res.writeHead(404);
        res.end();
      }
      return;
    }
    if (u.pathname === '/health/ready') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({status: 'ready'}));
      return;
    }
    if (u.pathname === '/v1/mcp/grants') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({endpoint: 'http://127.0.0.1/mcp', grants: []}));
      return;
    }
    if (u.pathname === '/v1/glossary') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          entries: [],
          builtin_terms: [],
          effective_terms: [],
          effective_replacements: {},
          effective_count: 0,
          can_manage_global: true,
        }),
      );
      return;
    }
    if (u.pathname === '/v1/calendar') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          events: [],
          connections: [
            {
              id: randomUUID(),
              provider: 'google',
              account_email: 'alex@example.org',
              owner_email: 'alex@example.org',
              last_synced_at: '2026-11-18T13:45:00Z',
              sync_error: null,
              created_at: '2026-11-09T14:53:33Z',
            },
          ],
          synced_events: [],
        }),
      );
      return;
    }
    if (u.pathname === '/v1/recordings' && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          items: [
            {
              id: recordingId,
              provider: 'google_meet',
              title: 'Gruppe-DEV Zweekly',
              guest_name: 'meet',
              language: 'de',
              owner_email: 'alex@example.org',
              starts_at: '2026-11-18T13:00:00Z',
              ends_at: '2026-11-18T14:00:00Z',
              participation: 'ended',
              processing: backendCompleted ? 'completed' : 'processing',
              processing_error: null,
              participation_reason: 'room_empty',
              cancelled_at: null,
              audio_deleted_at: null,
              transcript_deleted_at: null,
              metadata_deleted_at: null,
              active_attempt_id: null,
              calendar_entry_id: null,
              calendar_conflict: false,
              recurrence_key: null,
            },
          ],
          next_cursor: null,
        }),
      );
      return;
    }
    if (u.pathname === `/v1/recordings/${recordingId}` && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          id: recordingId,
          provider: 'google_meet',
          meeting_url: 'https://meet.google.com/zweekly-room',
          title: 'Gruppe-DEV Zweekly',
          guest_name: 'meet',
          language: 'de',
          owner_email: 'alex@example.org',
          starts_at: '2026-11-18T13:00:00Z',
          ends_at: '2026-11-18T14:00:00Z',
          participation: 'ended',
          processing: backendCompleted ? 'completed' : 'processing',
          processing_error: null,
          participation_reason: 'room_empty',
          cancelled_at: null,
          audio_deleted_at: null,
          transcript_deleted_at: null,
          metadata_deleted_at: null,
          active_attempt_id: null,
          calendar_entry_id: null,
          calendar_conflict: false,
          recurrence_key: null,
          attempts: [],
          audio: [],
          ingest: {durable_sample_count: 160000, finalized_gap_count: 0},
          delivery: null,
        }),
      );
      return;
    }
    if (u.pathname === `/v1/recordings/${recordingId}/transcript` && req.method === 'GET') {
      const done = backendCompleted;
      // Flip backendCompleted right AFTER the initial pre-completion transcript fetch returns!
      if (!backendCompleted) {
        backendCompleted = true;
      }
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          recording_id: recordingId,
          provider: 'google_meet',
          title: 'Gruppe-DEV Zweekly',
          language: 'de',
          participation: 'ended',
          participation_reason: 'room_empty',
          processing: done ? 'completed' : 'processing',
          processing_error: null,
          scheduled_period: {start: '2026-11-18T13:00:00Z', end: '2026-11-18T14:00:00Z'},
          time_origin_utc: '2026-11-18T13:00:00Z',
          last_known_audio_utc: '2026-11-18T13:44:45Z',
          audio_available: true,
          summary: done
            ? {
                summary: 'Automatisch erstellte Zusammenfassung des Zweekly.',
                decisions: [
                  {
                    text: 'Glossar wird instanzweit aktiviert.',
                    timestamp: '14:00:05',
                    offset_seconds: 5,
                  },
                ],
                topics: [
                  {
                    title: 'Glossar',
                    details: 'Neuer Glossar-Editor vorgestellt.',
                    timestamp: '14:00:05',
                    offset_seconds: 5,
                  },
                ],
                action_items: [],
                model: 'qwen3.8:latest',
                generated_at: '2026-11-18T13:45:19Z',
              }
            : null,
          calendar_link_synced_at: null,
          calendar_link_error: done ? 'insufficient_calendar_write_scope' : null,
          calendar_link_provider: done ? 'google' : null,
          quality: {
            no_audio_received: false,
            has_audio_gaps: false,
            audio_clock_interrupted: false,
            capture_end_unknown: false,
            attribution_unknown: false,
            source_coverage: 'verified',
            incomplete_drain: false,
            unprocessed_audio: false,
            failed_asr_ranges: [],
          },
          sources_summary: [],
          segments: [
            {
              id: 'seg-1',
              stream_id: randomUUID(),
              start: 5,
              end: 9,
              text: 'Kurzes Update zum Glossar-Editor.',
              speaker_label: 'Alex Weber',
              participant_name: 'Alex Weber',
              attribution_unknown: false,
            },
          ],
          keyframes: [],
          pause_windows: [],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const browser = await chromium.launch({headless: true});
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`${baseUrl}/ui#view=meetings&id=${recordingId}&token=operator-secret-token`);

    // Initial /transcript returned processing='processing' & summary=null, then flipped backendCompleted=true.
    // On the next detailQuery poll (~3s), detailQuery sees 'completed' and MUST immediately refetch /transcript!
    await page.getByText('Automatisch erstellte Zusammenfassung des Zweekly.').waitFor({
      state: 'visible',
      timeout: 8000,
    });
    await page.getByText('Entscheidungen', {exact: true}).waitFor({
      state: 'visible',
      timeout: 5000,
    });
    await page.getByText('Glossar wird instanzweit aktiviert.').waitFor({
      state: 'visible',
      timeout: 5000,
    });
    const citationChip = page.locator('.wl-citation-chip', {hasText: '14:00:05'}).first();
    await citationChip.waitFor({state: 'visible', timeout: 5000});
    await citationChip.click();
    await page.locator('#seg-seg-1.wl-turn-cited').waitFor({
      state: 'visible',
      timeout: 5000,
    });
    await page.getByRole('button', {name: 'Google Kalender neu verbinden'}).waitFor({
      state: 'visible',
      timeout: 5000,
    });

    await context.close();
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Web-UI fixes glossary tab/count mismatch (#15), merged multi-ID speaker filtering (#16), and wall-clock duration (#18)', async () => {
  const workerRoot = fileURLToPath(new URL('..', import.meta.url));
  const uiDistDir = join(workerRoot, 'dist', 'ui');
  if (!existsSync(join(uiDistDir, 'app.js'))) {
    await build({
      root: workerRoot,
      configFile: fileURLToPath(new URL('../vite.ui.config.ts', import.meta.url)),
      logLevel: 'silent',
    });
  }
  const recordingId = randomUUID();
  const bootPayload = {
    failureReasons: {},
    instance: {
      assistantName: 'Meet',
      defaultLocale: 'de',
      botEmail: null,
      providers: {
        google_meet: true,
        google_meet_auth_session: false,
        teams: true,
        webex: false,
        zoom: false,
      },
      mail: {imapEnabled: false, smtpEnabled: false, senderAuth: 'gateway', allowedDomains: []},
      limits: {maxActiveMeetings: 15, lobbyTimeoutSeconds: 600, emptyRoomTimeoutSeconds: 300},
      retention: {audioHours: 24, transcriptDays: 30},
      oidc: {enabled: false, issuer: '', clientId: 'meet', allowedDomains: []},
      calendarOAuth: {
        googleEnabled: false,
        microsoftEnabled: false,
        googleClientId: '',
        microsoftClientId: '',
        microsoftTenantId: 'common',
      },
      privacyUrl: '/privacy',
      enable_keyframes: true,
      llmSummaryEnabled: false,
      llmModel: 'qwen3.8:latest',
    },
  };
  const uiHtml = `<!DOCTYPE html>
<html lang="de" data-theme="dark" data-astryx-theme="stone">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>meet UI Issues #15 #16 #18 Test</title>
  <link rel="stylesheet" href="/sdk/ui/app.css">
</head>
<body>
  <div id="root"></div>
  <script>window.__MEET_BOOT__ = ${JSON.stringify(bootPayload)};</script>
  <script type="module" src="/sdk/ui/app.js"></script>
</body>
</html>`;

  const personalGlossaryEntries: Array<{
    term_key: string;
    term: string;
    aliases: string[];
    source: string;
    editable: boolean;
  }> = [];
  const glossaryUpsertPayloads: Array<Record<string, unknown>> = [];
  let editedSegA1Text = 'Erster Beitrag am Mikrofon.';

  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (u.pathname === '/ui') {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(uiHtml);
      return;
    }
    if (u.pathname.startsWith('/sdk/ui/')) {
      const rel = normalize(u.pathname.slice('/sdk/ui/'.length)).replace(/^(\.\.(\/|\\|$))+/, '');
      const fullPath = join(uiDistDir, rel);
      try {
        const bytes = await readFile(fullPath);
        res.writeHead(200, {
          'Content-Type': MIME_BY_EXT[extname(fullPath)] ?? 'application/octet-stream',
        });
        res.end(bytes);
      } catch {
        res.writeHead(404);
        res.end();
      }
      return;
    }
    if (u.pathname === '/health/ready') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({status: 'ready'}));
      return;
    }
    if (u.pathname === '/v1/auth/me') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          authenticated: true,
          kind: 'user',
          is_admin: false,
          sub: 'sub-user',
          email: 'clara@example.org',
          name: 'Ingrid',
          oidc_enabled: true,
          providers: {google_meet: true, teams: true, webex: false, zoom: false},
          calendar_oauth: {google: true, microsoft: false},
          assistant_name: 'meet',
          default_locale: 'de',
          features: {llm_summary: false, keyframes: true, email_delivery: false, mcp_oauth: true},
          limits: {
            max_concurrent_recordings: 3,
            max_recording_minutes: 240,
            lobby_timeout_seconds: 300,
            audio_retention_hours: 24,
            transcript_retention_days: 30,
          },
        }),
      );
      return;
    }
    if (u.pathname === '/v1/mcp/grants') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({endpoint: 'http://127.0.0.1/mcp', grants: []}));
      return;
    }
    if (u.pathname === '/v1/calendar') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({events: [], connections: [], synced_events: []}));
      return;
    }
    if (u.pathname === '/v1/glossary' && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          can_edit_global: false,
          has_personal_scope: true,
          default_scope: 'personal',
          global_entries: [
            {term_key: 'meet', term: 'meet', aliases: [], source: 'team', editable: false},
            {term_key: 'acmepay', term: 'AcmePay', aliases: ['AcmiPay'], source: 'team', editable: false},
          ],
          personal_entries: personalGlossaryEntries,
          suppressed_env_terms: [],
          effective_count: 2 + personalGlossaryEntries.length,
        }),
      );
      return;
    }
    if (u.pathname === '/v1/glossary/entries' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const parsed = JSON.parse(body || '{}') as {term?: string; aliases?: string[]};
      glossaryUpsertPayloads.push(parsed);
      const term = String(parsed.term || '').trim();
      if (term) {
        personalGlossaryEntries.push({
          term_key: term.toLowerCase(),
          term,
          aliases: Array.isArray(parsed.aliases) ? parsed.aliases : [],
          source: 'custom',
          editable: true,
        });
      }
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          scope: 'personal',
          can_edit_global: false,
          has_personal_scope: true,
          default_scope: 'personal',
          global_entries: [
            {term_key: 'meet', term: 'meet', aliases: [], source: 'team', editable: false},
            {term_key: 'acmepay', term: 'AcmePay', aliases: ['AcmiPay'], source: 'team', editable: false},
          ],
          personal_entries: personalGlossaryEntries,
          suppressed_env_terms: [],
          effective_count: 2 + personalGlossaryEntries.length,
        }),
      );
      return;
    }
    if (u.pathname === `/v1/recordings/${recordingId}` && req.method === 'PATCH') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const parsed = JSON.parse(body || '{}') as {segment_edits?: Record<string, string>};
      if (parsed.segment_edits?.['seg-a1']) {
        editedSegA1Text = parsed.segment_edits['seg-a1'];
      }
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({recording_id: recordingId}));
      return;
    }
    if (u.pathname === '/v1/recordings' && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          items: [
            {
              id: recordingId,
              provider: 'google_meet',
              title: 'Live 3-Spur Meeting',
              guest_name: 'meet',
              language: 'de',
              owner_email: 'clara@example.org',
              starts_at: '2026-11-19T09:00:00Z',
              ends_at: '2026-11-19T10:00:00Z',
              participation: 'capturing',
              processing: 'pending',
              processing_error: null,
              participation_reason: null,
              cancelled_at: null,
              audio_deleted_at: null,
              transcript_deleted_at: null,
              metadata_deleted_at: null,
              active_attempt_id: null,
              calendar_entry_id: null,
              calendar_conflict: false,
              recurrence_key: null,
              quality: {
                durable_sample_count: 3 * 57 * 60 * 16000,
                duration_seconds: 57 * 60,
                has_audio_gaps: false,
                capture_end_unknown: true,
                attribution_unknown: false,
                incomplete_drain: false,
                unprocessed_audio: false,
                failed_asr: false,
              },
            },
          ],
          next_cursor: null,
        }),
      );
      return;
    }
    if (u.pathname === `/v1/recordings/${recordingId}` && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          id: recordingId,
          provider: 'google_meet',
          title: 'Live 3-Spur Meeting',
          guest_name: 'meet',
          language: 'de',
          owner_email: 'clara@example.org',
          starts_at: '2026-11-19T09:00:00Z',
          ends_at: '2026-11-19T10:00:00Z',
          participation: 'capturing',
          processing: 'pending',
          processing_error: null,
          participation_reason: null,
          cancelled_at: null,
          audio_deleted_at: null,
          transcript_deleted_at: null,
          metadata_deleted_at: null,
          active_attempt_id: null,
          calendar_entry_id: null,
          calendar_conflict: false,
          recurrence_key: null,
          attempts: [],
          audio: [],
          ingest: {
            durable_sample_count: 3 * 57 * 60 * 16000,
            durable_chunk_count: 2052,
            duration_seconds: 57 * 60,
            last_audio_activity: '2026-11-19T09:57:00Z',
          },
          asr: {pending: 0, failed: 0, completed: 2, pending_source_seconds: 0, oldest_pending_seconds: null},
          live_status: {
            is_active: true,
            paused: false,
            speech_active: true,
            max_audio_level: 0.12,
            active_speakers: ['Person E'],
            participation: 'capturing',
            processing: 'pending',
            active_streams: 3,
            audio_seconds: 57 * 60,
            active_audio_seconds: 1200,
            bound_receivers: 3,
            bound_named_receivers: 3,
            total_receivers: 3,
            dom_or_signaled_participants: 4,
            named_participants: 4,
            dom_participants: 4,
            data_channel_count: 1,
            sdp_descriptions: 1,
            last_heartbeat_at: '2026-11-19T09:57:00Z',
            last_audio_activity: '2026-11-19T09:57:00Z',
          },
          delivery: null,
        }),
      );
      return;
    }
    if (u.pathname === `/v1/recordings/${recordingId}/transcript` && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          recording_id: recordingId,
          provider: 'google_meet',
          title: 'Live 3-Spur Meeting',
          guest_name: 'meet',
          language: 'de',
          participation: 'capturing',
          participation_reason: null,
          processing: 'pending',
          processing_error: null,
          scheduled_period: {start: '2026-11-19T09:00:00Z', end: '2026-11-19T10:00:00Z'},
          time_origin_utc: '2026-11-19T09:00:00Z',
          last_known_audio_utc: '2026-11-19T09:57:00Z',
          audio_available: true,
          summary: null,
          notes: '',
          quality: {
            no_audio_received: false,
            has_audio_gaps: false,
            audio_clock_interrupted: false,
            capture_end_unknown: true,
            attribution_unknown: false,
            source_coverage: 'unknown',
            incomplete_drain: false,
            unprocessed_audio: false,
            failed_asr_ranges: [],
          },
          sources_summary: [
            {
              provider_source_id: `google_meet:${recordingId}:receiver:0`,
              provider_source_ids: [
                `google_meet:${recordingId}:receiver:0`,
                `google_meet:${recordingId}:receiver:2`,
              ],
              csi: 101,
              signaled_participant_id: 'devices/person-a-mic',
              signaled_participant_ids: ['devices/person-a-mic', 'devices/person-a-share'],
              participant_name: 'Person A',
              speaker_label: 'Person A',
              accepted_seconds: 120,
              speech_seconds: 60,
              segment_count: 2,
              sample_text: 'Erster Beitrag am Mikrofon.',
            },
            {
              provider_source_id: `google_meet:${recordingId}:receiver:1`,
              provider_source_ids: [`google_meet:${recordingId}:receiver:1`],
              csi: 102,
              signaled_participant_id: 'devices/person-e',
              signaled_participant_ids: ['devices/person-e'],
              participant_name: 'Person E',
              speaker_label: 'Person E',
              accepted_seconds: 0,
              speech_seconds: 0,
              segment_count: 0,
              sample_text: null,
            },
          ],
          segments: [
            {
              segment_id: 'seg-a1',
              stream_id: 'st-0',
              epoch: 'ep-0',
              provider_source_id: `google_meet:${recordingId}:receiver:0`,
              participant_id: 'devices/person-a-mic',
              participant_name: 'Person A',
              speaker_id: 'devices/person-a-mic',
              speaker_name: 'Person A',
              speaker_label: 'Person A',
              attribution_status: 'verified',
              start: 5,
              end: 35,
              start_sample: 80000,
              end_sample: 560000,
              text: editedSegA1Text,
            },
            {
              segment_id: 'seg-a2',
              stream_id: 'st-2',
              epoch: 'ep-2',
              provider_source_id: `google_meet:${recordingId}:receiver:2`,
              participant_id: 'devices/person-a-share',
              participant_name: 'Person A',
              speaker_id: 'devices/person-a-share',
              speaker_name: 'Person A',
              speaker_label: 'Person A',
              attribution_status: 'verified',
              start: 40,
              end: 70,
              start_sample: 640000,
              end_sample: 1120000,
              text: 'Zweiter Beitrag über Screenshare.',
            },
          ],
          keyframes: [],
          pause_windows: [],
          opted_out_windows: [
            {
              started_at: '2026-11-19T09:00:36Z',
              ended_at: '2026-11-19T09:00:39Z',
              offset_seconds: 36,
              end_offset_seconds: 39,
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const browser = await chromium.launch({headless: true});
  try {
    const context = await browser.newContext();
    const page = await context.newPage();

    // #18: Detail header shows 57m (wall-clock), NOT 171m (3x summed sample count), and banner uses "Audiospuren zugeordnet"
    await page.goto(`${baseUrl}/ui#view=meetings&id=${recordingId}&token=user-session-token`);
    await page.getByText('· 57m').waitFor({state: 'visible', timeout: 5000});
    assert.equal(await page.getByText('171m').count(), 0);
    await page.getByText('Audiospuren zugeordnet: 3/3').waitFor({state: 'visible', timeout: 5000});
    await page.locator('[data-testid="opted-out-comment-row"]').getByText('Auf Wunsch ausgenommen').waitFor({
      state: 'visible',
      timeout: 5000,
    });

    // #16: Clicking merged multi-ID speaker chip "Person A" keeps turns from BOTH participant IDs visible
    await page.locator('.wl-speaker-chip', {hasText: 'Person A'}).click();
    await page.getByText('Erster Beitrag am Mikrofon.').waitFor({state: 'visible', timeout: 5000});
    await page.getByText('Zweiter Beitrag über Screenshare.').waitFor({state: 'visible', timeout: 5000});

    // #15: Sidebar glossary badge shows 2 with breakdown tooltip and opens directly onto populated Team Glossary
    const glossaryBadge = page.locator('span[title="0 persönlich · 2 Team"]');
    await glossaryBadge.waitFor({state: 'visible', timeout: 5000});
    await page.getByRole('button', {name: /Glossar/}).click();
    await page.getByText('AcmePay').waitFor({state: 'visible', timeout: 5000});

    // Switching to empty Personal tab explains active Team Glossary terms and links back to Team Glossary
    await page.getByText('Persönlich (0)', {exact: true}).click();
    await page
      .getByRole('heading', {name: 'Noch keine persönlichen Glossarbegriffe hinterlegt'})
      .waitFor({
        state: 'visible',
        timeout: 5000,
      });
    await page.getByRole('button', {name: 'Team-Glossar anzeigen (2)'}).click();
    await page.getByText('AcmePay').waitFor({state: 'visible', timeout: 5000});

    // Active learning: inline turn edit proposes 1-click Glossary entry and refreshes sidebar count
    await page.goto(`${baseUrl}/ui#view=meetings&id=${recordingId}&token=user-session-token`);
    await page.getByText('Erster Beitrag am Mikrofon.').waitFor({state: 'visible', timeout: 5000});
    await page.locator('#seg-seg-a1').getByRole('button', {name: 'Sprecher oder Text korrigieren'}).click();
    await page.locator('#seg-seg-a1 textarea').fill('Erster Beitrag am FireHOL.');
    await page.locator('#seg-seg-a1').getByRole('button', {name: 'Speichern'}).click();
    const learnBar = page.locator('[data-testid="glossary-learn-bar"]');
    await learnBar.waitFor({state: 'visible', timeout: 5000});
    await learnBar.getByRole('button', {name: /Mikrofon.*FireHOL/}).click();
    await page.locator('span[title="1 persönlich · 2 Team"]').waitFor({state: 'visible', timeout: 5000});
    assert.deepEqual(glossaryUpsertPayloads, [
      {scope: 'auto', term: 'FireHOL', aliases: ['Mikrofon']},
    ]);

    await context.close();
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Web-UI renders Microsoft Entra ID and Google sign-in options and sends selected provider in PKCE exchange', async () => {
  const workerRoot = fileURLToPath(new URL('..', import.meta.url));
  const uiDistDir = join(workerRoot, 'dist', 'ui');
  if (!existsSync(join(uiDistDir, 'app.js'))) {
    await build({
      root: workerRoot,
      configFile: fileURLToPath(new URL('../vite.ui.config.ts', import.meta.url)),
      logLevel: 'silent',
    });
  }
  const exchangeBodies: Array<Record<string, unknown>> = [];

  const bootPayload = {
    failureReasons: {},
    instance: {
      assistantName: 'Meet',
      defaultLocale: 'de',
      botEmail: null,
      providers: {google_meet: true, teams: true, webex: false, zoom: false},
      mail: {imapEnabled: false, smtpEnabled: false, senderAuth: 'gateway', allowedDomains: []},
      limits: {maxActiveMeetings: 15, lobbyTimeoutSeconds: 600, emptyRoomTimeoutSeconds: 300},
      retention: {audioHours: 24, transcriptDays: 30},
      oidc: {
        enabled: true,
        issuer: 'https://login.microsoftonline.com/common/v2.0',
        authorizationEndpoint: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
        clientId: 'entra-client-ui',
        allowedDomains: ['acme.example.org'],
        providers: [
          {
            id: 'entra',
            label: 'Microsoft (Entra ID)',
            issuer: 'https://login.microsoftonline.com/common/v2.0',
            authorizationEndpoint: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
            clientId: 'entra-client-ui',
            extraParams: {prompt: 'select_account'},
          },
          {
            id: 'google',
            label: 'Google',
            issuer: 'https://accounts.google.com',
            authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
            clientId: 'google-client-ui',
            extraParams: {prompt: 'select_account', hd: 'acme.example.org'},
          },
        ],
      },
      privacyUrl: '/privacy',
    },
  };

  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/ui' || url.pathname === '/auth/callback') {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(`<!DOCTYPE html><html lang="de"><head><meta charset="utf-8"><link rel="stylesheet" href="/ui-assets/app.css"></head><body><div id="root"></div><script>window.__MEET_BOOT__=${JSON.stringify(bootPayload)};</script><script type="module" src="/ui-assets/app.js"></script></body></html>`);
      return;
    }
    if (url.pathname.startsWith('/ui-assets/')) {
      const rel = normalize(url.pathname.slice('/ui-assets/'.length));
      const fullPath = join(uiDistDir, rel);
      void readFile(fullPath).then(
        (buf) => {
          res.writeHead(200, {'Content-Type': MIME_BY_EXT[extname(fullPath)] || 'application/octet-stream'});
          res.end(buf);
        },
        () => {
          res.writeHead(404);
          res.end();
        },
      );
      return;
    }
    if (url.pathname === '/health/ready') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({status: 'ok'}));
      return;
    }
    if (url.pathname === '/v1/auth/oidc/config') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          enabled: true,
          providers: [
            {
              id: 'entra',
              label: 'Microsoft (Entra ID)',
              authorization_endpoint: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
              client_id: 'entra-client-ui',
              extra_params: {prompt: 'select_account'},
            },
            {
              id: 'google',
              label: 'Google',
              authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
              client_id: 'google-client-ui',
              extra_params: {prompt: 'select_account', hd: 'acme.example.org'},
            },
          ],
        }),
      );
      return;
    }
    if (url.pathname === '/v1/auth/oidc/exchange' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(Buffer.from(c)));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        exchangeBodies.push(body);
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(
          JSON.stringify({
            token: 'meet-user-test.sig',
            user: {
              sub: 'google:123',
              email: 'alice@acme.example.org',
              name: 'Alice',
              is_admin: false,
            },
          }),
        );
      });
      return;
    }
    if (url.pathname === '/v1/auth/me') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          kind: 'user',
          sub: 'google:123',
          email: 'alice@acme.example.org',
          name: 'Alice',
          is_admin: false,
        }),
      );
      return;
    }
    if (url.pathname === '/v1/recordings') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({items: []}));
      return;
    }
    if (url.pathname === '/v1/glossary') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({effective_count: 0, global_entries: [], personal_entries: []}));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const browser = await chromium.launch({headless: true, chromiumSandbox: true});
  try {
    const context = await browser.newContext({viewport: {width: 1280, height: 800}});
    const page = await context.newPage();

    let capturedAuthUrl = '';
    await page.route('https://accounts.google.com/**', async (route) => {
      capturedAuthUrl = route.request().url();
      const parsed = new URL(capturedAuthUrl);
      const state = parsed.searchParams.get('state') || '';
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: `<script>window.location.replace(${JSON.stringify(`${baseUrl}/auth/callback?code=g-code-99&state=${encodeURIComponent(state)}`)});</script>`,
      });
    });

    await page.goto(`${baseUrl}/ui`);
    await page
      .locator('[data-testid="auth-provider-btn-entra"]')
      .getByRole('button', {name: 'Mit Microsoft (Entra ID) anmelden'})
      .waitFor({state: 'visible', timeout: 5000});
    const googleBtn = page
      .locator('[data-testid="auth-provider-btn-google"]')
      .getByRole('button', {name: 'Mit Google anmelden'});
    await googleBtn.waitFor({state: 'visible', timeout: 5000});

    const exchangeDone = page.waitForResponse(
      (res) => res.url().includes('/v1/auth/oidc/exchange') && res.status() === 200,
      {timeout: 5000},
    );
    await googleBtn.click();
    await exchangeDone;
    await page.waitForURL(`${baseUrl}/ui`, {timeout: 5000});

    assert.ok(capturedAuthUrl.startsWith('https://accounts.google.com/o/oauth2/v2/auth'));
    const authParams = new URL(capturedAuthUrl).searchParams;
    assert.equal(authParams.get('client_id'), 'google-client-ui');
    assert.equal(authParams.get('hd'), 'acme.example.org');
    assert.equal(authParams.get('prompt'), 'select_account');
    assert.equal(exchangeBodies.length, 1);
    assert.equal(exchangeBodies[0].provider, 'google');
    assert.equal(exchangeBodies[0].code, 'g-code-99');

    await context.close();
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Web-UI hybrid notes scratchpad autosaves, preserves open state on toggle, and flushes before summary regeneration (#40)', async () => {
  const workerRoot = fileURLToPath(new URL('..', import.meta.url));
  const uiDistDir = join(workerRoot, 'dist', 'ui');
  await build({
    root: workerRoot,
    configFile: fileURLToPath(new URL('../vite.ui.config.ts', import.meta.url)),
    logLevel: 'silent',
  });

  const recordingId = randomUUID();
  let storedNotes = '';
  let storedBlend = true;
  const events: Array<{kind: string; payload?: Record<string, unknown>}> = [];

  const bootPayload = {
    failureReasons: {},
    instance: {
      assistantName: 'Meet',
      defaultLocale: 'de',
      botEmail: null,
      providers: {
        google_meet: true,
        google_meet_auth_session: false,
        teams: false,
        webex: false,
        zoom: false,
      },
      mail: {imapEnabled: false, smtpEnabled: false, senderAuth: 'gateway', allowedDomains: []},
      limits: {maxActiveMeetings: 15, lobbyTimeoutSeconds: 600, emptyRoomTimeoutSeconds: 300},
      retention: {audioHours: 24, transcriptDays: 30},
      oidc: {enabled: false, issuer: '', clientId: 'meet', allowedDomains: []},
      calendarOAuth: {
        googleEnabled: false,
        microsoftEnabled: false,
        googleClientId: '',
        microsoftClientId: '',
        microsoftTenantId: 'common',
      },
      privacyUrl: '/privacy',
      enable_keyframes: true,
      llmSummaryEnabled: true,
      llmModel: 'qwen3.8:latest',
    },
  };
  const uiHtml = `<!DOCTYPE html>
<html lang="de" data-theme="dark" data-astryx-theme="stone">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>meet Hybrid Notes Test</title>
  <link rel="stylesheet" href="/sdk/ui/app.css">
</head>
<body>
  <div id="root"></div>
  <script>window.__MEET_BOOT__ = ${JSON.stringify(bootPayload)};</script>
  <script type="module" src="/sdk/ui/app.js"></script>
</body>
</html>`;

  const makeTranscript = () => ({
    recording_id: recordingId,
    provider: 'google_meet',
    title: 'Architektur-Review',
    guest_name: 'meet',
    language: 'de',
    participation: 'ended',
    participation_reason: 'normal',
    processing: 'completed',
    processing_error: null,
    scheduled_period: {start: '2026-11-28T10:00:00Z', end: '2026-11-28T10:30:00Z'},
    time_origin_utc: '2026-11-28T10:00:00Z',
    last_known_audio_utc: '2026-11-28T10:25:00Z',
    audio_available: false,
    summary: {
      summary: 'Initiale Zusammenfassung.',
      decisions: [],
      topics: [],
      action_items: [],
      model: 'qwen3.8:latest',
      generated_at: '2026-11-28T10:31:00Z',
    },
    notes: storedNotes,
    blend_notes_in_summary: storedBlend,
    speaker_overrides: {},
    term_replacements: {},
    opted_out_speakers: [],
    quality: {
      no_audio_received: false,
      has_audio_gaps: false,
      audio_clock_interrupted: false,
      capture_end_unknown: false,
      attribution_unknown: false,
      source_coverage: 'verified',
      incomplete_drain: false,
      unprocessed_audio: false,
      failed_asr_ranges: [],
    },
    sources_summary: [],
    segments: [
      {
        id: 'seg-1',
        stream_id: randomUUID(),
        start: 10,
        end: 15,
        text: 'Wir prüfen das DB-Lock-Risiko vor dem Rollout.',
        speaker_label: 'Alice',
        participant_name: 'Alice',
        attribution_unknown: false,
      },
    ],
    keyframes: [],
    pause_windows: [],
    opted_out_windows: [],
  });

  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (u.pathname === '/ui') {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(uiHtml);
      return;
    }
    if (u.pathname.startsWith('/sdk/ui/')) {
      const rel = normalize(u.pathname.slice('/sdk/ui/'.length)).replace(/^(\.\.(\/|\\|$))+/, '');
      const fullPath = join(uiDistDir, rel);
      try {
        const bytes = await readFile(fullPath);
        res.writeHead(200, {
          'Content-Type': MIME_BY_EXT[extname(fullPath)] ?? 'application/octet-stream',
        });
        res.end(bytes);
      } catch {
        res.writeHead(404);
        res.end();
      }
      return;
    }
    if (u.pathname === '/health/ready') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({status: 'ready'}));
      return;
    }
    if (u.pathname === '/v1/recordings' && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({items: [], next_cursor: null}));
      return;
    }
    if (u.pathname === `/v1/recordings/${recordingId}` && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          id: recordingId,
          provider: 'google_meet',
          title: 'Architektur-Review',
          guest_name: 'meet',
          language: 'de',
          starts_at: '2026-11-28T10:00:00Z',
          ends_at: '2026-11-28T10:30:00Z',
          participation: 'ended',
          processing: 'completed',
          processing_error: null,
          participation_reason: 'normal',
          cancelled_at: null,
          audio_deleted_at: null,
          transcript_deleted_at: null,
          metadata_deleted_at: null,
          active_attempt_id: null,
          calendar_entry_id: null,
          calendar_conflict: false,
          recurrence_key: null,
          attempts: [],
          audio: [],
          ingest: {
            durable_sample_count: 160000,
            durable_chunk_count: 2,
            duration_seconds: 10,
            last_audio_activity: '2026-11-28T10:25:00Z',
          },
          delivery: null,
          live_status: null,
          opted_out_speakers: [],
        }),
      );
      return;
    }
    if (u.pathname === `/v1/recordings/${recordingId}/transcript` && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(makeTranscript()));
      return;
    }
    if (u.pathname === `/v1/recordings/${recordingId}` && req.method === 'PATCH') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const parsed = JSON.parse(body || '{}') as {
        notes?: string;
        blend_notes_in_summary?: boolean;
      };
      if (typeof parsed.notes === 'string') storedNotes = parsed.notes;
      if (typeof parsed.blend_notes_in_summary === 'boolean') {
        storedBlend = parsed.blend_notes_in_summary;
      }
      events.push({kind: 'patch', payload: parsed});
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(makeTranscript()));
      return;
    }
    if (u.pathname === `/v1/recordings/${recordingId}/summary` && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const parsedBody = body ? (JSON.parse(body) as Record<string, unknown>) : {};
      events.push({
        kind: 'summary',
        payload: {
          notesAtCall: storedNotes,
          blendAtCall: storedBlend,
          templateIdAtCall: parsedBody.template_id ?? null,
        },
      });
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({summary: makeTranscript().summary}));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const browser = await chromium.launch({headless: true, chromiumSandbox: true});
  try {
    const context = await browser.newContext({viewport: {width: 1280, height: 800}});
    const page = await context.newPage();
    await page.goto(`${baseUrl}/ui#view=meetings&id=${recordingId}&token=operator-secret-token`);

    const openBtn = page.getByRole('button', {name: 'Notizen hinzufügen…'});
    await openBtn.waitFor({state: 'visible', timeout: 5000});
    await openBtn.click();

    const textarea = page.locator('[data-testid="protocol-notes-textarea"]');
    await textarea.waitFor({state: 'visible', timeout: 5000});

    // Toggling the blend switch inside the notes section must NOT collapse the empty textarea
    await textarea.focus();
    const blendToggle = page.locator('[data-testid="blend-notes-switch"] input[type="checkbox"]');
    const toggleResp = page.waitForResponse(
      (res) => res.url().includes(`/v1/recordings/${recordingId}`) && res.request().method() === 'PATCH',
      {timeout: 5000},
    );
    await blendToggle.click({force: true});
    await toggleResp;
    assert.equal(storedBlend, false);
    assert.equal(await textarea.isVisible(), true);

    // Re-enable blend toggle, type notes, and immediately click Regenerate before debounce expires
    const toggleBack = page.waitForResponse(
      (res) => res.url().includes(`/v1/recordings/${recordingId}`) && res.request().method() === 'PATCH',
      {timeout: 5000},
    );
    await blendToggle.click({force: true});
    await toggleBack;
    assert.equal(storedBlend, true);

    await textarea.fill('- DB-Lock-Risiko vor Rollout klären');
    const summaryDone = page.waitForResponse(
      (res) => res.url().includes(`/v1/recordings/${recordingId}/summary`) && res.status() === 200,
      {timeout: 5000},
    );
    await page.getByRole('button', {name: 'Zusammenfassung aktualisieren'}).click();
    await summaryDone;

    // Notes PATCH must have flushed BEFORE POST /summary saw them, deduplicated to 1 PATCH,
    // and Auto / Series mode must NOT force an explicit template_id="default" override.
    const summaryEv = events.find((e) => e.kind === 'summary');
    assert.ok(summaryEv);
    assert.equal(summaryEv.payload?.notesAtCall, '- DB-Lock-Risiko vor Rollout klären');
    assert.equal(summaryEv.payload?.blendAtCall, true);
    assert.equal(summaryEv.payload?.templateIdAtCall, null);
    const notePatches = events.filter(
      (e) => e.kind === 'patch' && e.payload?.notes === '- DB-Lock-Risiko vor Rollout klären',
    );
    assert.equal(notePatches.length, 1);

    await context.close();
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Web-UI calendar workspace supports skip-private/1:1 switches and recurring series toggle scope (#35)', async () => {
  const workerRoot = fileURLToPath(new URL('..', import.meta.url));
  const uiDistDir = join(workerRoot, 'dist', 'ui');
  await build({
    root: workerRoot,
    configFile: fileURLToPath(new URL('../vite.ui.config.ts', import.meta.url)),
    logLevel: 'silent',
  });

  const connId = randomUUID();
  const seriesEvId = randomUUID();
  const privateEvId = randomUUID();
  const prevRecId = randomUUID();
  let skipPrivate = false;
  let skipOneOnOne = false;
  let seriesAutoRecord = true;
  const recordedCalls: Array<{kind: string; body: Record<string, unknown>}> = [];

  const bootPayload = {
    failureReasons: {},
    instance: {
      assistantName: 'Meet',
      defaultLocale: 'de',
      botEmail: null,
      providers: {
        google_meet: true,
        google_meet_auth_session: false,
        teams: false,
        webex: false,
        zoom: false,
      },
      mail: {imapEnabled: false, smtpEnabled: false, senderAuth: 'gateway', allowedDomains: []},
      limits: {maxActiveMeetings: 15, lobbyTimeoutSeconds: 600, emptyRoomTimeoutSeconds: 300},
      retention: {audioHours: 24, transcriptDays: 30},
      oidc: {enabled: false, issuer: '', clientId: 'meet', allowedDomains: []},
      calendarOAuth: {
        googleEnabled: true,
        microsoftEnabled: false,
        googleClientId: 'g-cal-id',
        microsoftClientId: '',
        microsoftTenantId: 'common',
      },
      privacyUrl: '/privacy',
      enable_keyframes: true,
      llmSummaryEnabled: false,
      llmModel: '',
    },
  };
  const uiHtml = `<!DOCTYPE html>
<html lang="de" data-theme="dark" data-astryx-theme="stone">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>meet Calendar Series Test</title>
  <link rel="stylesheet" href="/sdk/ui/app.css">
</head>
<body>
  <div id="root"></div>
  <script>window.__MEET_BOOT__ = ${JSON.stringify(bootPayload)};</script>
  <script type="module" src="/sdk/ui/app.js"></script>
</body>
</html>`;

  const futureStart = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
  const futureEnd = new Date(Date.now() + 2.5 * 3600 * 1000).toISOString();
  const futureStart2 = new Date(Date.now() + 4 * 3600 * 1000).toISOString();
  const futureEnd2 = new Date(Date.now() + 4.5 * 3600 * 1000).toISOString();

  const makeCalendar = () => ({
    events: [],
    connections: [
      {
        id: connId,
        provider: 'google',
        account_email: 'alice@example.org',
        owner_email: 'alice@example.org',
        last_synced_at: new Date().toISOString(),
        sync_error: null,
        skip_private_events: skipPrivate,
        skip_one_on_one: skipOneOnOne,
        created_at: new Date().toISOString(),
      },
    ],
    synced_events: [
      {
        id: seriesEvId,
        connection_id: connId,
        calendar_provider: 'google',
        external_event_id: 'g-daily-1',
        series_id: 'g-series-daily',
        is_private: false,
        attendee_count: 4,
        title: 'Scrum Daily',
        starts_at: futureStart,
        ends_at: futureEnd,
        organizer_email: 'alice@example.org',
        is_self_organized: true,
        meeting_provider: 'google_meet',
        meeting_url: 'https://meet.google.com/ser-ui-test',
        status: 'confirmed',
        auto_record: seriesAutoRecord,
        user_override: null,
        series_auto_record: seriesAutoRecord ? null : false,
        skip_reason: seriesAutoRecord ? null : 'series_muted',
        recording_id: null,
        recording_participation: null,
      },
      {
        id: privateEvId,
        connection_id: connId,
        calendar_provider: 'google',
        external_event_id: 'g-priv-1',
        series_id: null,
        is_private: true,
        attendee_count: 2,
        title: 'Privates 1:1',
        starts_at: futureStart2,
        ends_at: futureEnd2,
        organizer_email: 'alice@example.org',
        is_self_organized: true,
        meeting_provider: 'google_meet',
        meeting_url: 'https://meet.google.com/prv-ui-test',
        status: 'confirmed',
        auto_record: !skipPrivate && !skipOneOnOne,
        user_override: null,
        series_auto_record: null,
        skip_reason: skipPrivate ? 'private' : skipOneOnOne ? 'one_on_one' : null,
        recording_id: null,
        recording_participation: null,
      },
    ],
  });

  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (u.pathname === '/ui') {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(uiHtml);
      return;
    }
    if (u.pathname.startsWith('/sdk/ui/')) {
      const rel = normalize(u.pathname.slice('/sdk/ui/'.length)).replace(/^(\.\.(\/|\\|$))+/, '');
      const fullPath = join(uiDistDir, rel);
      try {
        const bytes = await readFile(fullPath);
        res.writeHead(200, {
          'Content-Type': MIME_BY_EXT[extname(fullPath)] ?? 'application/octet-stream',
        });
        res.end(bytes);
      } catch {
        res.writeHead(404);
        res.end();
      }
      return;
    }
    if (u.pathname === '/health/ready') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({status: 'ready'}));
      return;
    }
    if (u.pathname === '/v1/recordings' && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({items: [], next_cursor: null}));
      return;
    }
    if (u.pathname === '/v1/calendar' && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(makeCalendar()));
      return;
    }
    if (u.pathname === `/v1/calendar/oauth/connections/${connId}` && req.method === 'PATCH') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const parsed = JSON.parse(body || '{}') as {
        skip_private_events?: boolean;
        skip_one_on_one?: boolean;
      };
      if (typeof parsed.skip_private_events === 'boolean') skipPrivate = parsed.skip_private_events;
      if (typeof parsed.skip_one_on_one === 'boolean') skipOneOnOne = parsed.skip_one_on_one;
      recordedCalls.push({kind: 'patch_conn', body: parsed});
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(makeCalendar().connections[0]));
      return;
    }
    if (u.pathname === `/v1/calendar/oauth/events/${seriesEvId}/toggle` && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const parsed = JSON.parse(body || '{}') as {enabled?: boolean; scope?: string};
      seriesAutoRecord = Boolean(parsed.enabled);
      recordedCalls.push({kind: 'toggle_ev', body: parsed});
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(makeCalendar().synced_events[0]));
      return;
    }
    if (
      u.pathname === `/v1/calendar/oauth/events/${seriesEvId}/previous-context` &&
      req.method === 'GET'
    ) {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          previous: {
            previous_recording_id: prevRecId,
            title: 'Scrum Daily',
            starts_at: new Date(Date.now() - 24 * 3600 * 1000).toISOString(),
            summary: 'Team abgestimmt auf Release-Planung.',
            decisions: [{text: 'Rollout am Donnerstag 10:00 Uhr'}],
            action_items: [{owner: 'Alice', task: 'Release-Notes finalisieren', due: 'Mittwoch'}],
          },
        }),
      );
      return;
    }
    if (u.pathname === `/v1/recordings/${prevRecId}` && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          id: prevRecId,
          provider: 'google_meet',
          title: 'Scrum Daily',
          guest_name: 'meet',
          language: 'de',
          starts_at: new Date(Date.now() - 24 * 3600 * 1000).toISOString(),
          ends_at: new Date(Date.now() - 23.5 * 3600 * 1000).toISOString(),
          participation: 'ended',
          processing: 'completed',
          processing_error: null,
          participation_reason: 'normal',
          cancelled_at: null,
          audio_deleted_at: null,
          transcript_deleted_at: null,
          metadata_deleted_at: null,
          active_attempt_id: null,
          calendar_entry_id: null,
          calendar_conflict: false,
          recurrence_key: null,
          attempts: [],
          audio: [],
          ingest: {durable_sample_count: 16000, durable_chunk_count: 1, duration_seconds: 1, last_audio_activity: null},
          delivery: null,
          live_status: null,
          opted_out_speakers: [],
        }),
      );
      return;
    }
    if (u.pathname === `/v1/recordings/${prevRecId}/transcript` && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          recording_id: prevRecId,
          provider: 'google_meet',
          title: 'Scrum Daily',
          guest_name: 'meet',
          language: 'de',
          participation: 'ended',
          participation_reason: 'normal',
          processing: 'completed',
          processing_error: null,
          scheduled_period: {
            start: new Date(Date.now() - 24 * 3600 * 1000).toISOString(),
            end: new Date(Date.now() - 23.5 * 3600 * 1000).toISOString(),
          },
          last_known_audio_utc: null,
          audio_available: false,
          summary: {
            summary: 'Team abgestimmt auf Release-Planung.',
            decisions: [{text: 'Rollout am Donnerstag 10:00 Uhr'}],
            topics: [],
            action_items: [{owner: 'Alice', task: 'Release-Notes finalisieren', due: 'Mittwoch'}],
          },
          sources_summary: [],
          segments: [],
          keyframes: [],
          quality: {
            no_audio_received: false,
            has_audio_gaps: false,
            audio_clock_interrupted: false,
            capture_end_unknown: false,
            attribution_unknown: false,
            source_coverage: 'verified',
            incomplete_drain: false,
            unprocessed_audio: false,
            failed_asr_ranges: [],
          },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const browser = await chromium.launch({headless: true, chromiumSandbox: true});
  try {
    const context = await browser.newContext({viewport: {width: 1280, height: 800}});
    const page = await context.newPage();
    await page.goto(`${baseUrl}/ui#view=calendar&token=operator-secret-token`);

    // 1. Toggle skip-private switch on Google Calendar connection
    const skipPrivInput = page.locator('[data-testid="skip-private-switch-google"] input[type="checkbox"]');
    await skipPrivInput.waitFor({state: 'attached', timeout: 5000});
    const patchDone = page.waitForResponse(
      (res) => res.url().includes(`/v1/calendar/oauth/connections/${connId}`) && res.request().method() === 'PATCH',
      {timeout: 5000},
    );
    await skipPrivInput.click({force: true});
    await patchDone;
    assert.equal(skipPrivate, true);
    await page
      .locator('tr', {hasText: 'Privates 1:1'})
      .getByText('Privat', {exact: true})
      .waitFor({state: 'visible', timeout: 5000});

    // 2. Toggle recurring Scrum Daily -> opens series scope prompt -> Escape cancels cleanly
    const dailyRow = page.locator('tr', {hasText: 'Scrum Daily'}).first();
    await dailyRow.waitFor({state: 'visible', timeout: 5000});
    await dailyRow.locator('input[type="checkbox"]').click({force: true});

    const prompt = page.locator('[data-testid="series-toggle-prompt"]');
    await prompt.waitFor({state: 'visible', timeout: 5000});
    await page.keyboard.press('Escape');
    await prompt.waitFor({state: 'hidden', timeout: 5000});

    // Re-open series prompt and pick "Diese & künftige (Serie)"
    await dailyRow.locator('input[type="checkbox"]').click({force: true});
    await prompt.waitFor({state: 'visible', timeout: 5000});

    const toggleDone = page.waitForResponse(
      (res) => res.url().includes(`/v1/calendar/oauth/events/${seriesEvId}/toggle`) && res.status() === 200,
      {timeout: 5000},
    );
    await page.locator('[data-testid="series-toggle-series-btn"] button').click();
    await toggleDone;

    const toggleCall = recordedCalls.find((c) => c.kind === 'toggle_ev');
    assert.ok(toggleCall);
    assert.equal(toggleCall.body.enabled, false);
    assert.equal(toggleCall.body.scope, 'series');
    await dailyRow.getByText('Serie aus', {exact: true}).waitFor({state: 'visible', timeout: 5000});

    // 3. Expand "Letzte Sitzung" context card on recurring event (#38), verify content & Escape
    await page.locator(`[data-testid="previous-context-btn-${seriesEvId}"] button`).click();
    const prevCard = page.locator('[data-testid="previous-series-context-card"]');
    await prevCard.waitFor({state: 'visible', timeout: 5000});
    await prevCard.getByText('Rollout am Donnerstag 10:00 Uhr').waitFor({state: 'visible', timeout: 5000});
    await prevCard.getByText('Release-Notes finalisieren').waitFor({state: 'visible', timeout: 5000});
    await page.keyboard.press('Escape');
    await prevCard.waitFor({state: 'hidden', timeout: 5000});

    // 4. Home dashboard upcoming calendar preview shows skip-reason badges + "Letzte Sitzung" card
    await page.goto(`${baseUrl}/ui#view=meetings&token=operator-secret-token`);
    const upcomingSection = page.locator('#upcoming-calendar-section');
    await upcomingSection.waitFor({state: 'visible', timeout: 5000});
    await upcomingSection
      .locator('tr', {hasText: 'Scrum Daily'})
      .getByText('Serie aus', {exact: true})
      .waitFor({state: 'visible', timeout: 5000});
    await upcomingSection
      .locator('tr', {hasText: 'Privates 1:1'})
      .getByText('Privat', {exact: true})
      .waitFor({state: 'visible', timeout: 5000});
    await upcomingSection.locator(`[data-testid="home-previous-context-btn-${seriesEvId}"] button`).click();
    const homePrevCard = upcomingSection.locator('[data-testid="previous-series-context-card"]');
    await homePrevCard.waitFor({state: 'visible', timeout: 5000});
    await homePrevCard.locator('[data-testid="previous-series-open-btn"] button').click();
    await page.waitForFunction((id) => window.location.hash.includes(id), prevRecId, {timeout: 5000});

    await context.close();
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Web-UI templates workspace supports duplicate, dry-run preview, creation, and recording template regeneration (#34)', async () => {
  const workerRoot = fileURLToPath(new URL('..', import.meta.url));
  const uiDistDir = join(workerRoot, 'dist', 'ui');
  await build({
    root: workerRoot,
    configFile: fileURLToPath(new URL('../vite.ui.config.ts', import.meta.url)),
    logLevel: 'silent',
  });

  const recId = randomUUID();
  const customTplId = randomUUID();
  let templates: Array<Record<string, unknown>> = [
    {
      id: 'default',
      slug: 'default',
      name: 'Standard-Protokoll',
      when_to_use: 'Allgemeine Besprechungen.',
      auto_select: false,
      summary_guidance: '',
      sections: [],
      is_builtin: true,
      created_by_email: null,
      can_edit: false,
      created_at: null,
      updated_at: null,
    },
    {
      id: 'scrum_daily',
      slug: 'scrum_daily',
      name: 'Scrum Daily',
      when_to_use: 'Tägliche Standups mit Blocker-Liste.',
      auto_select: false,
      summary_guidance: 'Fokus auf Sprint-Fortschritt.',
      sections: [
        {title: 'Blocker & Abhängigkeiten', instruction: 'Liste alle Hindernisse auf.'},
      ],
      is_builtin: true,
      created_by_email: null,
      can_edit: false,
      created_at: null,
      updated_at: null,
    },
  ];
  let activeSummary: Record<string, unknown> = {
    summary: 'Initiale Standard-Zusammenfassung.',
    decisions: [],
    topics: [{title: 'Allgemein', details: 'Status besprochen.'}],
    action_items: [],
    template_id: 'default',
    template_name: 'Standard-Protokoll',
  };
  const calls: Array<{kind: string; body: Record<string, unknown>}> = [];

  const bootPayload = {
    failureReasons: {},
    instance: {
      assistantName: 'Meet',
      defaultLocale: 'de',
      botEmail: null,
      providers: {
        google_meet: true,
        google_meet_auth_session: false,
        teams: false,
        webex: false,
        zoom: false,
      },
      mail: {imapEnabled: false, smtpEnabled: false, senderAuth: 'gateway', allowedDomains: []},
      limits: {maxActiveMeetings: 15, lobbyTimeoutSeconds: 600, emptyRoomTimeoutSeconds: 300},
      retention: {audioHours: 24, transcriptDays: 30},
      oidc: {enabled: false, issuer: '', clientId: 'meet', allowedDomains: []},
      calendarOAuth: {
        googleEnabled: false,
        microsoftEnabled: false,
        googleClientId: '',
        microsoftClientId: '',
        microsoftTenantId: 'common',
      },
      privacyUrl: '/privacy',
      enable_keyframes: true,
      llmSummaryEnabled: true,
      llmModel: 'qwen3.8:latest',
    },
  };
  const uiHtml = `<!DOCTYPE html>
<html lang="de" data-theme="dark" data-astryx-theme="stone">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>meet Templates Test</title>
  <link rel="stylesheet" href="/sdk/ui/app.css">
</head>
<body>
  <div id="root"></div>
  <script>window.__MEET_BOOT__ = ${JSON.stringify(bootPayload)};</script>
  <script type="module" src="/sdk/ui/app.js"></script>
</body>
</html>`;

  const recItem = {
    id: recId,
    provider: 'google_meet',
    title: 'Team Daily Standup',
    guest_name: 'meet',
    language: 'de',
    starts_at: '2026-11-29T09:00:00Z',
    ends_at: '2026-11-29T09:15:00Z',
    participation: 'ended',
    processing: 'completed',
    processing_error: null,
    participation_reason: 'normal',
    cancelled_at: null,
    audio_deleted_at: null,
    transcript_deleted_at: null,
    metadata_deleted_at: null,
    active_attempt_id: null,
    calendar_entry_id: null,
    calendar_conflict: false,
    recurrence_key: null,
    attempts: [],
    audio: [],
    ingest: {durable_sample_count: 160000, durable_chunk_count: 2, duration_seconds: 10, last_audio_activity: null},
    delivery: null,
    live_status: null,
    opted_out_speakers: [],
  };

  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (u.pathname === '/ui') {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(uiHtml);
      return;
    }
    if (u.pathname.startsWith('/sdk/ui/')) {
      const rel = normalize(u.pathname.slice('/sdk/ui/'.length)).replace(/^(\.\.(\/|\\|$))+/, '');
      const fullPath = join(uiDistDir, rel);
      try {
        const bytes = await readFile(fullPath);
        res.writeHead(200, {
          'Content-Type': MIME_BY_EXT[extname(fullPath)] ?? 'application/octet-stream',
        });
        res.end(bytes);
      } catch {
        res.writeHead(404);
        res.end();
      }
      return;
    }
    if (u.pathname === '/health/ready') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({status: 'ready'}));
      return;
    }
    if (u.pathname === '/v1/recordings' && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({items: [recItem], next_cursor: null}));
      return;
    }
    if (u.pathname === `/v1/recordings/${recId}` && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(recItem));
      return;
    }
    if (u.pathname === `/v1/recordings/${recId}/transcript` && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          recording_id: recId,
          provider: 'google_meet',
          title: 'Team Daily Standup',
          guest_name: 'meet',
          language: 'de',
          participation: 'ended',
          participation_reason: 'normal',
          processing: 'completed',
          processing_error: null,
          scheduled_period: {start: '2026-11-29T09:00:00Z', end: '2026-11-29T09:15:00Z'},
          time_origin_utc: '2026-11-29T09:00:00Z',
          last_known_audio_utc: '2026-11-29T09:10:00Z',
          audio_available: false,
          summary: activeSummary,
          template_id: null,
          sources_summary: [],
          segments: [
            {
              id: 'seg-tpl-1',
              stream_id: randomUUID(),
              start: 5,
              end: 10,
              text: 'API-Deployment ist wegen Migration blockiert.',
              speaker_label: 'Alice',
              participant_name: 'Alice',
              attribution_unknown: false,
            },
          ],
          keyframes: [],
          quality: {
            no_audio_received: false,
            has_audio_gaps: false,
            audio_clock_interrupted: false,
            capture_end_unknown: false,
            attribution_unknown: false,
            source_coverage: 'verified',
            incomplete_drain: false,
            unprocessed_audio: false,
            failed_asr_ranges: [],
          },
        }),
      );
      return;
    }
    if (u.pathname === `/v1/recordings/${recId}/summary` && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const parsed = JSON.parse(body || '{}') as {template_id?: string};
      calls.push({kind: 'regen_summary', body: parsed});
      const chosen = templates.find((t) => t.id === parsed.template_id);
      activeSummary = {
        summary: 'Sprint-Blocker zusammengefasst.',
        decisions: [],
        topics: [{title: 'Blocker & Abhängigkeiten', details: 'Migration offen.'}],
        action_items: [],
        template_id: parsed.template_id || 'default',
        template_name: (chosen?.name as string) || 'Scrum Daily',
      };
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({summary: activeSummary}));
      return;
    }
    if (u.pathname === '/v1/summary-templates' && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({templates, can_create: true}));
      return;
    }
    if (u.pathname === '/v1/summary-templates/preview' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const parsed = JSON.parse(body || '{}') as Record<string, unknown>;
      calls.push({kind: 'preview', body: parsed});
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          summary: {
            summary: 'Vorschau-Ergebnis für Entwurf.',
            decisions: [{text: 'Rollout am Freitag freigegeben'}],
            topics: [{title: 'Blocker & Abhängigkeiten', details: 'Live-Preview-Treffer.'}],
            action_items: [{owner: 'Alice', task: 'Smoke-Test abschließen', due: 'morgen'}],
            template_id: 'preview',
            template_name: String(parsed.name || 'Draft'),
          },
        }),
      );
      return;
    }
    if (u.pathname === '/v1/summary-templates' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const parsed = JSON.parse(body || '{}') as Record<string, unknown>;
      calls.push({kind: 'create_tpl', body: parsed});
      const created = {
        id: customTplId,
        slug: 'mein-daily',
        name: parsed.name,
        when_to_use: parsed.when_to_use || '',
        auto_select: Boolean(parsed.auto_select),
        summary_guidance: parsed.summary_guidance || '',
        sections: parsed.sections || [],
        is_builtin: false,
        created_by_email: 'alice@example.org',
        can_edit: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      templates = [...templates, created];
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(created));
      return;
    }
    if (u.pathname === `/v1/summary-templates/${customTplId}` && req.method === 'DELETE') {
      calls.push({kind: 'delete_tpl', body: {id: customTplId}});
      templates = templates.filter((t) => t.id !== customTplId);
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({deleted: true, id: customTplId}));
      return;
    }
    if (u.pathname === '/v1/calendar' && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({events: [], connections: [], synced_events: []}));
      return;
    }
    if (u.pathname === '/v1/glossary' && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({can_edit_global: true, has_personal_scope: false, default_scope: 'global', global_entries: [], personal_entries: [], effective_count: 0}));
      return;
    }
    if (u.pathname === '/v1/mcp/grants' && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({endpoint: '/mcp', grants: []}));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const browser = await chromium.launch({headless: true, chromiumSandbox: true});
  try {
    const context = await browser.newContext({viewport: {width: 1280, height: 800}});
    const page = await context.newPage();

    // 1. Open Templates workspace, duplicate Scrum Daily, run dry-run preview, save new template
    await page.goto(`${baseUrl}/ui#view=templates&token=operator-secret-token`);
    await page.locator('[data-testid="duplicate-template-btn-scrum_daily"] button').click();
    const editor = page.locator('[data-testid="template-editor-form"]');
    await editor.waitFor({state: 'visible', timeout: 5000});

    await page.locator('[data-testid="template-name-input"] input').fill('Mein Team Daily');
    const previewDone = page.waitForResponse(
      (res) => res.url().includes('/v1/summary-templates/preview') && res.status() === 200,
      {timeout: 5000},
    );
    await page.locator('[data-testid="template-preview-btn"] button').click();
    await previewDone;
    await page
      .locator('[data-testid="template-preview-result"]')
      .getByText('Live-Preview-Treffer.')
      .waitFor({state: 'visible', timeout: 5000});
    await page
      .locator('[data-testid="template-preview-result"]')
      .getByText('Rollout am Freitag freigegeben')
      .waitFor({state: 'visible', timeout: 5000});
    await page
      .locator('[data-testid="template-preview-result"]')
      .getByText('Smoke-Test abschließen')
      .waitFor({state: 'visible', timeout: 5000});

    const createDone = page.waitForResponse(
      (res) => res.url().endsWith('/v1/summary-templates') && res.request().method() === 'POST',
      {timeout: 5000},
    );
    await page.locator('[data-testid="save-template-btn"] button').click();
    await createDone;
    assert.equal(calls.find((c) => c.kind === 'create_tpl')?.body.name, 'Mein Team Daily');

    // Verify two-step AlertDialog delete confirmation works without instant deletion on first click
    await page.getByRole('button', {name: 'Löschen'}).click();
    assert.equal(calls.some((c) => c.kind === 'delete_tpl'), false);
    const confirmDeleteBtn = page.getByRole('button', {name: 'Dauerhaft löschen'});
    await confirmDeleteBtn.waitFor({state: 'visible', timeout: 5000});
    const deleteDone = page.waitForResponse(
      (res) =>
        res.url().includes(`/v1/summary-templates/${customTplId}`) &&
        res.request().method() === 'DELETE',
      {timeout: 5000},
    );
    await confirmDeleteBtn.click();
    await deleteDone;
    assert.equal(calls.some((c) => c.kind === 'delete_tpl'), true);

    // 2. Open recording detail, switch template dropdown to Scrum Daily, confirm overwrite AlertDialog & regenerate summary
    await page.goto(`${baseUrl}/ui#view=meetings&id=${recId}&token=operator-secret-token`);
    const selectorTrigger = page.locator('[data-testid="summary-template-selector"] button');
    await selectorTrigger.waitFor({state: 'visible', timeout: 5000});
    await selectorTrigger.click();
    await page.getByRole('option', {name: 'Scrum Daily'}).click();

    const regenDone = page.waitForResponse(
      (res) => res.url().includes(`/v1/recordings/${recId}/summary`) && res.status() === 200,
      {timeout: 5000},
    );
    await page.locator('[data-testid="regenerate-summary-btn"] button').click();
    await page.getByRole('alertdialog').getByRole('button', {name: 'Neu erstellen'}).click();
    await regenDone;

    const regenCall = calls.find((c) => c.kind === 'regen_summary');
    assert.ok(regenCall);
    assert.equal(regenCall.body.template_id, 'scrum_daily');
    await page.getByText('Sprint-Blocker zusammengefasst.').waitFor({state: 'visible', timeout: 5000});

    await context.close();
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Web-UI stateless Ask AI Q&A box (#37): gating, archive/single citation jumps, plain-text rendering & abstention', async () => {
  const workerRoot = fileURLToPath(new URL('..', import.meta.url));
  const uiDistDir = join(workerRoot, 'dist', 'ui');
  await build({
    root: workerRoot,
    configFile: fileURLToPath(new URL('../vite.ui.config.ts', import.meta.url)),
    logLevel: 'silent',
  });

  const recId = randomUUID();
  let llmSummaryEnabled = true;
  const askCalls: Array<{question: string; recording_id?: string; provider?: string}> = [];

  const renderHtml = () => {
    const bootPayload = {
      failureReasons: {},
      instance: {
        assistantName: 'Meet',
        defaultLocale: 'de',
        botEmail: null,
        providers: {
          google_meet: true,
          google_meet_auth_session: false,
          teams: true,
          webex: false,
          zoom: false,
        },
        mail: {imapEnabled: false, smtpEnabled: false, senderAuth: 'gateway', allowedDomains: []},
        limits: {maxActiveMeetings: 15, lobbyTimeoutSeconds: 600, emptyRoomTimeoutSeconds: 300},
        retention: {audioHours: 24, transcriptDays: 30},
        oidc: {enabled: false, issuer: '', clientId: 'meet', allowedDomains: []},
        calendarOAuth: {
          googleEnabled: false,
          microsoftEnabled: false,
          googleClientId: '',
          microsoftClientId: '',
          microsoftTenantId: 'common',
        },
        privacyUrl: '/privacy',
        enable_keyframes: true,
        llmSummaryEnabled,
        llmModel: 'gpt-4o-mini',
      },
    };
    return `<!DOCTYPE html>
<html lang="de" data-theme="dark" data-astryx-theme="stone">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>meet Ask AI E2E (#37)</title>
  <link rel="stylesheet" href="/static/ui/app.css">
</head>
<body>
  <div id="root"></div>
  <script>window.__MEET_BOOT__ = ${JSON.stringify(bootPayload)};</script>
  <script type="module" src="/static/ui/app.js"></script>
</body>
</html>`;
  };

  const recordingObj = {
    id: recId,
    meeting_url: 'https://meet.google.com/abc-defg-hij',
    provider: 'google_meet',
    title: 'Architektur-Sync',
    starts_at: '2026-11-28T10:00:00Z',
    ends_at: '2026-11-28T10:30:00Z',
    participation: 'ended',
    processing: 'completed',
    participation_reason: 'normal',
    transcript_available: true,
    audio_available: false,
    owner_email: 'alice@example.org',
    quality: {
      durable_sample_count: 16000,
      source_coverage: 'verified',
      incomplete_drain: false,
      unprocessed_audio: false,
      failed_asr_ranges: [],
    },
  };

  const server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const path = reqUrl.pathname;
    if (path === '/ui') {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(renderHtml());
      return;
    }
    if (path.startsWith('/static/ui/')) {
      const rel = path.slice('/static/ui/'.length);
      const filePath = join(uiDistDir, rel);
      if (existsSync(filePath)) {
        const ct = rel.endsWith('.js')
          ? 'application/javascript; charset=utf-8'
          : rel.endsWith('.css')
            ? 'text/css; charset=utf-8'
            : 'application/octet-stream';
        res.writeHead(200, {'Content-Type': ct});
        res.end(await readFile(filePath));
        return;
      }
    }
    if (path === '/health/live') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({status: 'ok'}));
      return;
    }
    if (path === '/v1/auth/me') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({kind: 'operator', is_admin: true, email: 'alice@example.org'}));
      return;
    }
    if (path === '/v1/calendar') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({events: [], connections: [], synced_events: []}));
      return;
    }
    if (path === '/v1/summary-templates') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({templates: []}));
      return;
    }
    if (path === '/v1/recordings' && req.method === 'GET') {
      const q = (reqUrl.searchParams.get('q') || '').trim();
      const items = q ? [] : [recordingObj];
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({items, next_cursor: null}));
      return;
    }
    if (path === `/v1/recordings/${recId}` && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(recordingObj));
      return;
    }
    if (path === `/v1/recordings/${recId}/transcript` && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          recording: recordingObj,
          recording_id: recId,
          title: 'Architektur-Sync',
          starts_at: '2026-11-28T10:00:00Z',
          audio_available: false,
          summary: {
            summary: 'Migration 0034 wird am Freitag ausgerollt.',
            decisions: [{text: 'Rollout am Freitag', timestamp: '10:01:00'}],
            topics: [],
            action_items: [],
          },
          notes: '',
          blend_notes_in_summary: true,
          sources_summary: [],
          segments: [
            {
              id: 'seg-1',
              stream_id: randomUUID(),
              start: 60,
              end: 75,
              text: 'Wir rollen Migration 0034 am Freitag aus.',
              speaker_label: 'Alice',
              participant_name: 'Alice',
              attribution_unknown: false,
            },
          ],
          keyframes: [],
          pause_windows: [],
          opted_out_windows: [],
          quality: {
            durable_sample_count: 16000,
            has_audio_gaps: false,
            capture_end_unknown: false,
            attribution_unknown: false,
            incomplete_drain: false,
            unprocessed_audio: false,
            failed_asr: false,
          },
        }),
      );
      return;
    }
    if (path === '/v1/search/ask' && req.method === 'POST') {
      let raw = '';
      req.on('data', (chunk) => {
        raw += String(chunk);
      });
      req.on('end', () => {
        const body = JSON.parse(raw) as {
          question: string;
          recording_id?: string;
          provider?: string;
        };
        askCalls.push(body);
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        if (body.question.includes('Unbekannt')) {
          res.end(
            JSON.stringify({
              status: 'no_evidence',
              answer: '',
              citations: [],
              scanned_capped: false,
              lexical_only: false,
            }),
          );
          return;
        }
        if (body.recording_id) {
          res.end(
            JSON.stringify({
              status: 'answered',
              answer: 'Die Checkliste steht in den Notizen.',
              citations: [
                {
                  recording_id: recId,
                  recording_title: 'Architektur-Sync',
                  recording_starts_at: '2026-11-28T10:00:00+00:00',
                  chunk_kind: 'notes',
                  speaker_label: null,
                  timestamp: null,
                  offset_seconds: null,
                  keyframe_id: null,
                  excerpt: 'Checkliste im Repo aktualisieren.',
                },
              ],
              scanned_capped: false,
              lexical_only: false,
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            status: 'answered',
            answer: 'Rollout am Freitag. [Injected](https://evil.example) <img src=x>',
            citations: [
              {
                recording_id: recId,
                recording_title: 'Architektur-Sync',
                recording_starts_at: '2026-11-28T10:00:00+00:00',
                chunk_kind: 'transcript',
                speaker_label: 'Alice',
                timestamp: '10:01:00',
                offset_seconds: 60,
                keyframe_id: null,
                excerpt: 'Wir rollen Migration 0034 am Freitag aus.',
              },
            ],
            scanned_capped: false,
            lexical_only: false,
          }),
        );
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const browser = await chromium.launch({headless: true});
  try {
    const context = await browser.newContext({viewport: {width: 1280, height: 800}});
    const page = await context.newPage();

    // 1. Feature disabled -> Ask AI controls are completely absent
    llmSummaryEnabled = false;
    await page.goto(`${baseUrl}/ui#view=meetings&token=operator-secret-token`);
    await page.getByRole('button', {name: 'Architektur-Sync'}).waitFor({state: 'visible', timeout: 5000});
    assert.equal(await page.locator('[data-testid="ask-ai-toggle-btn"]').count(), 0);

    // 2. Read-only share link with llmSummaryEnabled=true -> Ask AI controls absent in TranscriptTab
    llmSummaryEnabled = true;
    await page.goto('about:blank');
    await page.goto(
      `${baseUrl}/ui#view=meetings&id=${recId}&token=meet-read-${recId}.sig123456`,
    );
    await page
      .getByText('Wir rollen Migration 0034 am Freitag aus.')
      .waitFor({state: 'visible', timeout: 5000});
    assert.equal(await page.locator('[data-testid="ask-ai-toggle-btn"]').count(), 0);

    // 3. Archive view: Ask AI stays visible even when title filter narrows rows to 0;
    //    plain-text answer prevents link/HTML injection; citation navigates to cited recording
    await page.goto('about:blank');
    await page.goto(`${baseUrl}/ui#view=meetings&token=operator-secret-token`);
    await page.getByRole('button', {name: 'Architektur-Sync'}).waitFor({state: 'visible', timeout: 5000});

    await page.locator('#title-search input').fill('kein-treffer-xyz');
    await page.waitForTimeout(400);
    const archiveToggle = page.locator('[data-testid="ask-ai-toggle-btn"] button').first();
    await archiveToggle.waitFor({state: 'visible', timeout: 5000});
    await archiveToggle.click();

    await page
      .locator('[data-testid="ask-ai-input"] input')
      .fill('Wann wird Migration 0034 ausgerollt?');
    const archiveAskDone = page.waitForResponse(
      (res) => res.url().endsWith('/v1/search/ask') && res.status() === 200,
      {timeout: 5000},
    );
    await page.locator('[data-testid="ask-ai-submit-btn"] button').first().click();
    await archiveAskDone;

    const archiveResult = page.locator('[data-testid="ask-ai-result"]');
    await archiveResult
      .getByText('KI-Antwort — anhand des Protokolls prüfen')
      .waitFor({state: 'visible', timeout: 5000});
    await archiveResult
      .getByText('Rollout am Freitag. [Injected](https://evil.example) <img src=x>')
      .waitFor({state: 'visible', timeout: 5000});
    // Plain-text rendering invariant: no <a> or <img> rendered from answer text
    assert.equal(await archiveResult.locator('a').count(), 0);
    assert.equal(await archiveResult.locator('img').count(), 0);

    const archiveCitation = page.locator('[data-testid="ask-ai-citation"]').first();
    await archiveCitation.getByText('10:01:00').waitFor({state: 'visible', timeout: 5000});
    await archiveCitation.click();

    // Navigated to recording detail view
    await page
      .getByText('Wir rollen Migration 0034 am Freitag aus.')
      .waitFor({state: 'visible', timeout: 5000});

    // 4. Single-recording Q&A sends recording_id, clicking notes citation expands #protocol-notes
    const detailToggle = page.locator('[data-testid="ask-ai-toggle-btn"] button').first();
    await detailToggle.waitFor({state: 'visible', timeout: 5000});
    await detailToggle.click();

    await page.locator('[data-testid="ask-ai-input"] input').fill('Wo ist die Checkliste?');
    const singleAskDone = page.waitForResponse(
      (res) => res.url().endsWith('/v1/search/ask') && res.status() === 200,
      {timeout: 5000},
    );
    await page.locator('[data-testid="ask-ai-submit-btn"] button').first().click();
    await singleAskDone;
    assert.equal(askCalls[askCalls.length - 1]?.recording_id, recId);

    // Notes started collapsed (notes: ""), clicking the notes citation must expand the textarea
    assert.equal(await page.locator('#protocol-notes textarea').count(), 0);
    const notesCitation = page.locator('[data-testid="ask-ai-citation"]').first();
    await notesCitation.getByText('Notizen').waitFor({state: 'visible', timeout: 5000});
    await notesCitation.click();
    await page.locator('#protocol-notes textarea').waitFor({state: 'visible', timeout: 5000});

    // 5. no_evidence renders abstention cleanly
    await page.locator('[data-testid="ask-ai-input"] input').fill('Unbekannt Thema?');
    const abstainDone = page.waitForResponse(
      (res) => res.url().endsWith('/v1/search/ask') && res.status() === 200,
      {timeout: 5000},
    );
    await page.locator('[data-testid="ask-ai-submit-btn"] button').first().click();
    await abstainDone;
    await page
      .locator('[data-testid="ask-ai-result"]')
      .getByText('Keine ausreichenden Belege in den zugänglichen Protokollen gefunden.')
      .waitFor({state: 'visible', timeout: 5000});

    await context.close();
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Web-UI DiagnosticsTab renders suppressed, partial, delivered, and not_configured states and hides retry for non-admin OIDC users', async () => {
  const workerRoot = fileURLToPath(new URL('..', import.meta.url));
  const uiDistDir = join(workerRoot, 'dist', 'ui');
  if (!existsSync(join(uiDistDir, 'app.js'))) {
    await build({
      root: workerRoot,
      configFile: fileURLToPath(new URL('../vite.ui.config.ts', import.meta.url)),
      logLevel: 'silent',
    });
  }

  const recId = randomUUID();
  let currentDelivery: Record<string, unknown> = {
    status: 'suppressed',
    error: 'failed_join',
    delivered_at: null,
  };

  const bootPayload = {
    failureReasons: {},
    instance: {
      assistantName: 'Meet',
      defaultLocale: 'de',
      botEmail: null,
      providers: {
        google_meet: true,
        google_meet_auth_session: false,
        teams: true,
        webex: true,
        zoom: true,
      },
      mail: {imapEnabled: false, smtpEnabled: true, senderAuth: 'gateway', allowedDomains: []},
      limits: {maxActiveMeetings: 15, lobbyTimeoutSeconds: 600, emptyRoomTimeoutSeconds: 300},
      retention: {audioHours: 24, transcriptDays: 30},
      oidc: {
        enabled: true,
        issuer: 'https://idp.example.org',
        clientId: 'meet',
        allowedDomains: ['acme.example.org'],
      },
      calendarOAuth: {
        googleEnabled: false,
        microsoftEnabled: false,
        googleClientId: '',
        microsoftClientId: '',
        microsoftTenantId: 'common',
      },
      privacyUrl: '/privacy',
      enable_keyframes: true,
      llmSummaryEnabled: false,
      llmModel: null,
    },
  };

  const uiHtml = `<!DOCTYPE html>
<html lang="de" data-theme="dark" data-astryx-theme="stone">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>meet Delivery Diagnostics Test</title>
  <link rel="stylesheet" href="/sdk/ui/app.css">
</head>
<body>
  <div id="root"></div>
  <script>window.__MEET_BOOT__ = ${JSON.stringify(bootPayload)};</script>
  <script type="module" src="/sdk/ui/app.js"></script>
</body>
</html>`;

  const makeRecordingObj = () => ({
    id: recId,
    provider: 'google_meet',
    title: 'Delivery Diag Sync',
    guest_name: null,
    starts_at: '2026-12-03T10:00:00Z',
    ends_at: '2026-12-03T10:30:00Z',
    participation: 'ended',
    processing: 'completed',
    processing_error: null,
    participation_reason: 'normal',
    cancelled_at: null,
    audio_deleted_at: null,
    transcript_deleted_at: null,
    metadata_deleted_at: null,
    active_attempt_id: null,
    calendar_entry_id: null,
    calendar_conflict: false,
    recurrence_key: null,
    delivery: currentDelivery,
    attempts: [],
    audio: [],
    ingest: {durable_sample_count: 16000, durable_chunk_count: 1, last_audio_activity: null},
    asr: {
      pending: 0,
      failed: 0,
      completed: 1,
      pending_source_seconds: 0,
      oldest_pending_seconds: null,
    },
    live_status: {
      is_active: false,
      participation: 'ended',
      processing: 'completed',
      active_streams: 0,
      audio_seconds: 1,
      active_audio_seconds: 1,
      bound_receivers: 0,
      bound_named_receivers: 0,
      total_receivers: 0,
      dom_or_signaled_participants: 0,
      named_participants: 0,
      dom_participants: 0,
      data_channel_count: 0,
      sdp_descriptions: 0,
      last_heartbeat_at: null,
      last_audio_activity: null,
    },
  });

  const server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = reqUrl.pathname;
    if (path === '/ui') {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(uiHtml);
      return;
    }
    if (path.startsWith('/sdk/ui/')) {
      const rel = normalize(path.slice('/sdk/ui/'.length)).replace(/^(\.\.(\/|\\|$))+/, '');
      const fullPath = join(uiDistDir, rel);
      try {
        const bytes = await readFile(fullPath);
        res.writeHead(200, {
          'Content-Type': MIME_BY_EXT[extname(fullPath)] ?? 'application/octet-stream',
        });
        res.end(bytes);
      } catch {
        res.writeHead(404);
        res.end();
      }
      return;
    }
    if (path === '/health/live') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({status: 'ok'}));
      return;
    }
    if (path === '/health/ready') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({status: 'ready'}));
      return;
    }
    if (path === '/v1/auth/me') {
      const auth = String(req.headers.authorization ?? '');
      const isUser = auth.includes('meet-user-');
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify(
          isUser
            ? {kind: 'user', is_admin: false, sub: 'sub-alice', email: 'alice@acme.example.org'}
            : {kind: 'operator', is_admin: true, email: 'admin@acme.example.org'},
        ),
      );
      return;
    }
    if (path === '/v1/calendar') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({events: [], connections: [], synced_events: []}));
      return;
    }
    if (path === '/v1/summary-templates') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({templates: []}));
      return;
    }
    if (path === '/v1/recordings' && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({items: [makeRecordingObj()], next_cursor: null}));
      return;
    }
    if (path === `/v1/recordings/${recId}` && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(makeRecordingObj()));
      return;
    }
    if (path === `/v1/recordings/${recId}/transcript` && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(
        JSON.stringify({
          recording: makeRecordingObj(),
          recording_id: recId,
          title: 'Delivery Diag Sync',
          starts_at: '2026-12-03T10:00:00Z',
          audio_available: false,
          summary: null,
          notes: '',
          blend_notes_in_summary: true,
          sources_summary: [],
          segments: [],
          keyframes: [],
          pause_windows: [],
          opted_out_windows: [],
          quality: {
            durable_sample_count: 16000,
            has_audio_gaps: false,
            capture_end_unknown: false,
            attribution_unknown: false,
            incomplete_drain: false,
            unprocessed_audio: false,
            failed_asr: false,
          },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const nonAdminPayload = Buffer.from(
    JSON.stringify({
      sub: 'sub-alice',
      email: 'alice@acme.example.org',
      name: 'Alice',
      is_admin: false,
      exp: Math.floor(Date.now() / 1000) + 3600,
    }),
  ).toString('base64url');
  const nonAdminToken = `meet-user-${nonAdminPayload}.fakesig`;

  const browser = await chromium.launch({headless: true});
  try {
    const context = await browser.newContext({viewport: {width: 1280, height: 800}});
    const page = await context.newPage();

    const openDiag = async (token: string) => {
      await page.goto('about:blank');
      await page.goto(`${baseUrl}/ui#view=meetings&id=${recId}&token=${token}`);
      await page
        .getByRole('tab', {name: /Diagnose|Diagnostics/})
        .waitFor({state: 'visible', timeout: 8000});
      await page.getByRole('tab', {name: /Diagnose|Diagnostics/}).click();
    };

    // 1. Suppressed state renders localized label + suppression reason without retry button
    await openDiag('operator-secret-token');
    await page
      .getByText('Unterdrückt (kein Versand) (Beitritt fehlgeschlagen)')
      .waitFor({state: 'visible', timeout: 5000});
    assert.equal(await page.locator('#retry-mail-btn').count(), 0);

    // 2. Partial state as admin shows recipient table + retry button
    currentDelivery = {
      status: 'partial',
      error: 'smtp_5xx',
      delivered_at: '2026-12-03T10:35:00Z',
      recipient_counts: {
        total: 2,
        pending: 0,
        sending: 0,
        delivered: 1,
        failed: 1,
        delivery_unknown: 0,
      },
      recipients: [
        {
          id: 'r1',
          recipient_email: 'alice@acme.example.org',
          recipient_class: 'internal',
          source: 'inviter',
          status: 'delivered',
          attempts: 1,
          smtp_code: null,
          error: null,
          retry_at: null,
          delivered_at: '2026-12-03T10:35:00Z',
        },
        {
          id: 'r2',
          recipient_email: 'bob@partner.example.org',
          recipient_class: 'external',
          source: 'inviter',
          status: 'failed',
          attempts: 1,
          smtp_code: 550,
          error: 'smtp_5xx',
          retry_at: null,
          delivered_at: null,
        },
      ],
    };
    await openDiag('operator-secret-token');
    await page.getByText(/Teilweise zugestellt \(1\/2\)/).waitFor({state: 'visible', timeout: 5000});
    await page.getByText('bob@partner.example.org').waitFor({state: 'visible', timeout: 5000});
    assert.equal(await page.locator('#retry-mail-btn').count(), 1);

    // 3. Non-admin OIDC user sees own entry only and retry button is HIDDEN even when failed
    currentDelivery = {
      status: 'partial',
      error: 'smtp_5xx',
      delivered_at: '2026-12-03T10:35:00Z',
      recipients: [
        {
          id: 'r1',
          recipient_email: 'alice@acme.example.org',
          recipient_class: 'internal',
          source: 'inviter',
          status: 'failed',
          attempts: 1,
          smtp_code: 550,
          error: 'smtp_5xx',
          retry_at: null,
          delivered_at: null,
        },
      ],
    };
    await openDiag(nonAdminToken);
    await page.getByText('Eigene E-Mail-Zustellung').waitFor({state: 'visible', timeout: 5000});
    await page
      .getByRole('group', {name: 'Table'})
      .getByText('alice@acme.example.org')
      .waitFor({state: 'visible', timeout: 5000});
    assert.equal(await page.locator('#retry-mail-btn').count(), 0);

    // 4. Delivered & not_configured states render cleanly
    currentDelivery = {status: 'delivered', error: null, delivered_at: '2026-12-03T10:35:00Z'};
    await openDiag('operator-secret-token');
    await page.getByText('Zugestellt').first().waitFor({state: 'visible', timeout: 5000});

    currentDelivery = {status: 'not_configured'};
    await openDiag('operator-secret-token');
    await page.getByText('Nicht konfiguriert').waitFor({state: 'visible', timeout: 5000});

    await context.close();
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Web-UI 30-language Globe switcher lazy-loads FR/JA/AR chunks, switches dir="rtl" for Arabic, and has zero horizontal overflow', async () => {
  const workerRoot = fileURLToPath(new URL('..', import.meta.url));
  const uiDistDir = join(workerRoot, 'dist', 'ui');
  if (!existsSync(join(uiDistDir, 'app.js'))) {
    await build({
      root: workerRoot,
      configFile: fileURLToPath(new URL('../vite.ui.config.ts', import.meta.url)),
      logLevel: 'silent',
    });
  }

  const fetchedChunks: string[] = [];
  const bootPayload = {
    failureReasons: {},
    instance: {
      assistantName: 'Meet',
      defaultLocale: 'de',
      botEmail: null,
      providers: {
        google_meet: true,
        google_meet_auth_session: false,
        teams: true,
        webex: true,
        zoom: true,
      },
      mail: {imapEnabled: false, smtpEnabled: false, senderAuth: 'gateway', allowedDomains: []},
      limits: {maxActiveMeetings: 15, lobbyTimeoutSeconds: 600, emptyRoomTimeoutSeconds: 300},
      retention: {audioHours: 24, transcriptDays: 30},
      oidc: {enabled: false, issuer: '', clientId: 'meet', allowedDomains: []},
      calendarOAuth: {
        googleEnabled: false,
        microsoftEnabled: false,
        googleClientId: '',
        microsoftClientId: '',
        microsoftTenantId: 'common',
      },
      privacyUrl: '/privacy',
      enable_keyframes: true,
      llmSummaryEnabled: false,
      llmModel: '',
    },
  };

  const uiHtml = `<!DOCTYPE html>
<html lang="de" dir="ltr" data-theme="dark" data-astryx-theme="stone">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>meet 30-Language Switcher Test</title>
  <link rel="stylesheet" href="/sdk/ui/app.css">
</head>
<body>
  <div id="root"></div>
  <script>window.__MEET_BOOT__ = ${JSON.stringify(bootPayload)};</script>
  <script type="module" src="/sdk/ui/app.js"></script>
</body>
</html>`;

  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (u.pathname === '/ui') {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(uiHtml);
      return;
    }
    if (u.pathname.startsWith('/sdk/ui/')) {
      const rel = normalize(u.pathname.slice('/sdk/ui/'.length)).replace(/^(\.\.(\/|\\|$))+/, '');
      if (rel.startsWith('chunk-') && rel.endsWith('.js')) {
        fetchedChunks.push(rel);
      }
      const fullPath = join(uiDistDir, rel);
      try {
        const bytes = await readFile(fullPath);
        res.writeHead(200, {
          'Content-Type': MIME_BY_EXT[extname(fullPath)] ?? 'application/octet-stream',
        });
        res.end(bytes);
      } catch {
        res.writeHead(404);
        res.end();
      }
      return;
    }
    if (u.pathname === '/health/ready') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({status: 'ready'}));
      return;
    }
    if (u.pathname === '/v1/recordings') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({items: [], next_cursor: null}));
      return;
    }
    if (u.pathname === '/v1/calendar') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({events: [], connections: [], synced_events: []}));
      return;
    }
    if (u.pathname === '/v1/summary-templates') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({items: []}));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as {port: number}).port}`;

  const browser = await chromium.launch({headless: true, chromiumSandbox: true});
  try {
    const context = await browser.newContext({viewport: {width: 1440, height: 900}});
    const page = await context.newPage();
    await page.goto(`${baseUrl}/ui#token=operator-secret-token`);

    const switcher = page.locator('[data-testid="language-switcher"]');
    await switcher.waitFor({state: 'visible', timeout: 10000});

    // Switch to Japanese (ja) -> lazy loads chunk-ja.js
    await switcher.getByRole('button').click();
    await page.getByRole('option', {name: /日本語/}).click();
    await page.waitForFunction(() => document.documentElement.lang === 'ja', undefined, {timeout: 10000});
    assert.equal(await page.evaluate(() => document.documentElement.dir), 'ltr');
    await page.getByText('録音と議事録').first().waitFor({state: 'visible', timeout: 5000});
    assert.ok(fetchedChunks.includes('chunk-ja.js'), `Expected chunk-ja.js to be lazy-loaded, got: ${fetchedChunks}`);

    // Switch to Arabic (ar) -> lazy loads chunk-ar.js and activates RTL
    await switcher.getByRole('button').click();
    await page.getByRole('option', {name: /العربية/}).click();
    await page.waitForFunction(
      () => document.documentElement.lang === 'ar' && document.documentElement.dir === 'rtl',
      undefined,
      {timeout: 10000},
    );
    await page.getByText('التسجيلات والمحاضر').first().waitFor({state: 'visible', timeout: 5000});
    assert.ok(fetchedChunks.includes('chunk-ar.js'), `Expected chunk-ar.js to be lazy-loaded, got: ${fetchedChunks}`);

    // Assert zero horizontal overflow in Arabic RTL on desktop and mobile viewports
    const desktopOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    assert.ok(desktopOverflow <= 1, `Expected 0 horizontal overflow on desktop RTL, got ${desktopOverflow}px`);

    await page.setViewportSize({width: 390, height: 844});
    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    assert.ok(mobileOverflow <= 1, `Expected 0 horizontal overflow on mobile RTL, got ${mobileOverflow}px`);

    await context.close();
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Web-UI renders first-run onboarding (2-step activation, inline toggle, dismiss/replay, and compact calendar prompt)', async () => {
  const workerRoot = fileURLToPath(new URL('..', import.meta.url));
  const uiDistDir = join(workerRoot, 'dist', 'ui');
  if (!existsSync(join(uiDistDir, 'app.js'))) {
    await build({
      root: workerRoot,
      configFile: fileURLToPath(new URL('../vite.ui.config.ts', import.meta.url)),
      logLevel: 'silent',
    });
  }

  const eventId = randomUUID();
  const connId = randomUUID();
  const recId = randomUUID();
  const futureStart = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const futureEnd = new Date(Date.now() + 90 * 60 * 1000).toISOString();

  let scenario: 'empty_unconnected' | 'empty_connected' | 'has_recording_unconnected' = 'empty_unconnected';
  let syncedAutoRecord = false;
  const toggleCalls: Array<{id: string; enabled: boolean}> = [];

  const bootPayload = {
    failureReasons: {},
    instance: {
      assistantName: 'mAIstack meet',
      defaultLocale: 'de',
      botEmail: null,
      providers: {
        google_meet: true,
        google_meet_auth_session: false,
        teams: true,
        webex: true,
        zoom: true,
      },
      mail: {imapEnabled: false, smtpEnabled: false, senderAuth: 'gateway', allowedDomains: []},
      limits: {maxActiveMeetings: 15, lobbyTimeoutSeconds: 600, emptyRoomTimeoutSeconds: 300},
      retention: {audioHours: 24, transcriptDays: 30},
      oidc: {enabled: false, issuer: '', clientId: 'meet', allowedDomains: []},
      calendarOAuth: {
        googleEnabled: true,
        microsoftEnabled: true,
        googleClientId: 'google-client-id',
        microsoftClientId: 'ms-client-id',
        microsoftTenantId: 'common',
      },
      privacyUrl: '/privacy',
      enable_keyframes: true,
      llmSummaryEnabled: true,
      llmModel: 'qwen3.8:latest',
    },
  };

  const uiHtml = `<!DOCTYPE html>
<html lang="de" data-theme="dark" data-astryx-theme="stone">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>mAIstack meet Onboarding Test</title>
  <link rel="stylesheet" href="/sdk/ui/app.css">
</head>
<body>
  <div id="root"></div>
  <script>window.__MEET_BOOT__ = ${JSON.stringify(bootPayload)};</script>
  <script type="module" src="/sdk/ui/app.js"></script>
</body>
</html>`;

  const makeSyncedEvent = () => ({
    id: eventId,
    connection_id: connId,
    provider: 'google',
    external_event_id: 'ext-1',
    title: 'Kunden-Kickoff Q2',
    starts_at: futureStart,
    ends_at: futureEnd,
    meeting_url: 'https://meet.google.com/abc-defg-hij',
    meeting_provider: 'google_meet',
    auto_record: syncedAutoRecord,
    recording_id: null,
    series_id: null,
    recurrence_key: null,
    is_private: false,
    attendee_count: 4,
    template_id: null,
    template_source: null,
  });

  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (u.pathname === '/ui') {
      res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'});
      res.end(uiHtml);
      return;
    }
    if (u.pathname.startsWith('/sdk/ui/')) {
      const rel = normalize(u.pathname.slice('/sdk/ui/'.length)).replace(/^(\.\.(\/|\\|$))+/, '');
      const fullPath = join(uiDistDir, rel);
      try {
        const bytes = await readFile(fullPath);
        res.writeHead(200, {
          'Content-Type': MIME_BY_EXT[extname(fullPath)] ?? 'application/octet-stream',
        });
        res.end(bytes);
      } catch {
        res.writeHead(404);
        res.end();
      }
      return;
    }
    if (u.pathname === '/health/ready') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({status: 'ready'}));
      return;
    }
    if (u.pathname === '/v1/summary-templates') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify({items: []}));
      return;
    }
    if (u.pathname === '/v1/calendar') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      if (scenario === 'empty_connected') {
        res.end(
          JSON.stringify({
            events: [],
            connections: [
              {
                id: connId,
                provider: 'google',
                account_email: 'alex.weber@mayflower.de',
                owner_email: 'alex.weber@mayflower.de',
                last_synced_at: new Date().toISOString(),
                sync_error: null,
                created_at: new Date().toISOString(),
              },
            ],
            synced_events: [makeSyncedEvent()],
          }),
        );
      } else {
        res.end(JSON.stringify({events: [], connections: [], synced_events: []}));
      }
      return;
    }
    if (u.pathname === `/v1/calendar/oauth/events/${eventId}/toggle` && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(Buffer.from(ch));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as {enabled?: boolean};
      syncedAutoRecord = Boolean(body.enabled);
      toggleCalls.push({id: eventId, enabled: syncedAutoRecord});
      res.writeHead(200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(makeSyncedEvent()));
      return;
    }
    if (u.pathname === '/v1/recordings' && req.method === 'GET') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      if (scenario === 'has_recording_unconnected') {
        res.end(
          JSON.stringify({
            items: [
              {
                id: recId,
                provider: 'google_meet',
                title: 'Sprint Review #42',
                guest_name: 'mAIstack meet',
                language: 'de',
                owner_email: 'alex.weber@mayflower.de',
                starts_at: '2026-11-18T10:00:00Z',
                ends_at: '2026-11-18T10:30:00Z',
                participation: 'ended',
                processing: 'completed',
                processing_error: null,
                participation_reason: 'room_empty',
                cancelled_at: null,
                audio_deleted_at: null,
                transcript_deleted_at: null,
                metadata_deleted_at: null,
                active_attempt_id: null,
                calendar_entry_id: null,
                calendar_conflict: false,
                recurrence_key: null,
              },
            ],
            next_cursor: null,
          }),
        );
      } else {
        res.end(JSON.stringify({items: [], next_cursor: null}));
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as {port: number}).port}`;

  const browser = await chromium.launch({headless: true, chromiumSandbox: true});
  try {
    const context = await browser.newContext({viewport: {width: 1440, height: 900}});
    const page = await context.newPage();

    // 1. Empty state without calendar connection -> full 2-step onboarding (0/2)
    await page.goto(`${baseUrl}/ui#token=operator-secret-token`);
    const onboarding = page.locator('[data-testid="onboarding-first-run"]');
    await onboarding.waitFor({state: 'visible', timeout: 10000});
    await onboarding.getByText('0/2', {exact: true}).waitFor({state: 'visible', timeout: 5000});
    await onboarding.getByRole('button', {name: 'Google Calendar verbinden'}).waitFor({state: 'visible'});
    await onboarding.getByRole('button', {name: 'Microsoft 365 verbinden'}).waitFor({state: 'visible'});

    // Dismiss persists to localStorage and reveals replay button
    await onboarding.getByRole('button', {name: 'Ausblenden'}).click();
    await onboarding.waitFor({state: 'hidden', timeout: 5000});
    assert.equal(await page.evaluate(() => window.localStorage.getItem('meet_onboarding_dismissed')), '1');
    await page.getByRole('button', {name: 'Erste Schritte anzeigen'}).click();
    await onboarding.waitFor({state: 'visible', timeout: 5000});

    // 2. Empty state with connected calendar + upcoming meeting -> Step 1 done (1/2) & inline Switch toggles Step 2 -> 2/2
    scenario = 'empty_connected';
    await page.evaluate(() => window.localStorage.removeItem('meet_onboarding_dismissed'));
    await page.reload();
    await onboarding.waitFor({state: 'visible', timeout: 10000});
    await onboarding.getByText('Verbunden', {exact: true}).waitFor({state: 'visible', timeout: 5000});
    await onboarding.getByText('alex.weber@mayflower.de').waitFor({state: 'visible', timeout: 5000});
    await onboarding.getByText('1/2', {exact: true}).waitFor({state: 'visible', timeout: 5000});
    await onboarding.getByText('Kunden-Kickoff Q2').waitFor({state: 'visible', timeout: 5000});

    const recordSwitch = onboarding.getByRole('switch', {name: 'Aufnehmen'});
    await recordSwitch.click();
    await onboarding.getByText('2/2', {exact: true}).waitFor({state: 'visible', timeout: 5000});
    assert.deepEqual(toggleCalls, [{id: eventId, enabled: true}]);

    // 3. Recordings present without connected calendar -> compact 1-click calendar strip
    scenario = 'has_recording_unconnected';
    await page.reload();
    const compactStrip = page.locator('[data-testid="onboarding-compact-strip"]');
    await compactStrip.waitFor({state: 'visible', timeout: 10000});
    await compactStrip.getByRole('button', {name: 'Google Calendar'}).waitFor({state: 'visible'});
    await compactStrip.getByRole('button', {name: 'Microsoft 365'}).waitFor({state: 'visible'});
    await page.getByRole('button', {name: 'Sprint Review #42'}).waitFor({state: 'visible', timeout: 5000});

    await context.close();
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
