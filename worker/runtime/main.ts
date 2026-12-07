import {randomUUID} from 'node:crypto';
import type {Browser} from 'playwright';
import {shouldStopForEmptyRoom, type KeyframeDiagnostics} from '../src/keyframes.js';
import {launchBrowser} from './browser.js';
import {CaptureError} from './capture-session.js';
import {
  createConferenceDriver,
  resolveDriverLaunchPlan,
  type ConferenceDriver,
} from './conference-driver.js';
import {serviceRequest} from './http.js';

const api = process.env.MEET_API_URL;
const attemptId = process.env.MEET_ATTEMPT_ID;
const credential = process.env.MEET_BOOTSTRAP_CREDENTIAL;
if (!api || !attemptId || !credential) throw new Error('Worker configuration is incomplete');
const workerId = process.env.MEET_WORKER_ID ?? randomUUID();
const headers = {
  Authorization: `Bearer ${credential}`,
  'X-Worker-ID': workerId,
  'Content-Type': 'application/json',
};
let sessionDeadline = Infinity;
async function request(path: string, method = 'GET', body?: unknown, until = sessionDeadline) {
  return serviceRequest(
    new URL(path, api),
    {method, headers, body: body === undefined ? undefined : JSON.stringify(body)},
    until,
  );
}

let claimed = false,
  startupComplete = false;
let startupBrowser: Browser | undefined;

async function run(api: string, credential: string) {
  await request(`/v1/attempts/${attemptId}/claim`, 'POST', {worker_id: workerId});
  claimed = true;
  const bootstrap = await request(`/v1/attempts/${attemptId}/bootstrap`);
  const launch = resolveDriverLaunchPlan(bootstrap);
  let deadline = launch.deadline;
  sessionDeadline = deadline;

  // No ignoreHTTPSErrors, device capture, foreign page selectors or disabled sandbox.
  const browser = await launchBrowser(launch.provider, launch.browserLocale, launch.isWebexBrowser);
  startupBrowser = browser;
  const context = await browser.newContext(launch.contextOptions);
  const page = await context.newPage();
  for (const other of browser.contexts()) {
    if (other !== context) {
      for (const blank of other.pages()) await blank.close().catch(() => {});
    }
  }
  const driver: ConferenceDriver = createConferenceDriver(
    page,
    bootstrap,
    api,
    credential,
    workerId,
  );
  const fallbackKeyframes: KeyframeDiagnostics = {
    capability: bootstrap.enable_keyframes === false ? 'disabled' : 'unsupported',
    active_share: false,
    evaluated_ticks: 0,
    emitted: 0,
    uploaded: 0,
    dropped_unverified: 0,
    dropped_opted_out: 0,
    dropped_queue_full: 0,
  };
  let stopping: Promise<void> | undefined;
  let endReason = 'normal';
  let diagnostics: Record<string, unknown> = {
    capability: 'unverified',
    streams: 0,
    audio_samples: 0,
    drained: null,
    configured_speaker_slots: 0,
    configured_share_slots: 0,
    receiver_sources: [],
    participant_sources: {available: false, total: 0, truncated: false, sources: []},
    data_channels: [],
    keyframes: fallbackKeyframes,
  };
  let signalStop!: () => void;
  let lobbySince: number | undefined;
  let emptySince: number | undefined;
  let lastActiveSamples = 0;
  let lastRtpTimestamp = -Infinity;
  let maxDomParticipants = 0;
  const stopped = new Promise<void>((resolve) => {
    signalStop = resolve;
  });
  async function stop(reason: string) {
    return (stopping ??= (async () => {
      endReason = reason;
      signalStop();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          driver.stop(reason),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Stop deadline exceeded')), 30000);
          }),
        ]);
      } catch {
        endReason = 'browser_end_unconfirmed';
      } finally {
        clearTimeout(timer);
      }
    })());
  }
  const terminate = () => {
    void stop('cancelled');
  };
  process.on('SIGTERM', terminate);
  process.on('SIGINT', terminate);
  // Enforce the deadline during register/join/lobby too, not only after join resolves.
  let deadlineTimer = setTimeout(() => {
    void stop('deadline');
  }, Math.max(0, deadline - Date.now()));
  let guestExpiryTimer: ReturnType<typeof setTimeout> | undefined;
  let renewAt = Infinity,
    guestStopAt = Infinity;
  function scheduleGuest(issued: typeof bootstrap) {
    const expires = Date.parse(issued.guest_expires_at);
    const lifetime = issued.guest.expires_in;
    if (!Number.isFinite(expires) || !Number.isFinite(lifetime) || lifetime <= 30) {
      throw new Error('Guest expiration is invalid');
    }
    renewAt = expires - Math.min(300000, lifetime * 500);
    guestStopAt = expires - Math.min(30000, lifetime * 100);
    clearTimeout(guestExpiryTimer);
    // This remains active while an HTTP renewal or register/join is pending.
    guestExpiryTimer = setTimeout(() => {
      void stop('guest_token_expired');
    }, Math.max(0, guestStopAt - Date.now()));
  }
  let lastMediaLogAt = -Infinity;
  async function monitor() {
    while (!stopping) {
      const state = await driver.inspect();
      await driver.updateVideoTile({participation: state.participation});
      diagnostics = {
        capability: state.capability,
        streams: state.streams,
        configured_speaker_slots: state.configured_speaker_slots,
        configured_share_slots: state.configured_share_slots,
        audio_samples: state.audio_samples,
        active_audio_samples: state.active_audio_samples ?? 0,
        receiver_sources: state.receiver_sources,
        participant_sources: state.participant_sources,
        data_channels: state.data_channels ?? [],
        sdp: state.sdp ?? {
          descriptions: 0,
          audio_sections: 0,
          video_sections: 0,
          ssrc_count: 0,
          cname_count: 0,
          msid_count: 0,
        },
        audio_clock: state.audio_clock,
        keyframes: state.keyframes ?? fallbackKeyframes,
        ...(state.media ? {media: state.media} : {}),
        drained: state.stopped ? state.drained : null,
      };
      if (performance.now() - lastMediaLogAt >= 10_000) {
        lastMediaLogAt = performance.now();
        // One line per 10 s: the time series of receive counters that the
        // single stored status snapshot cannot provide. No names or tokens.
        console.log(
          '[meet-media] ' +
            JSON.stringify({
              participation: state.participation,
              streams: state.streams,
              audio_samples: state.audio_samples,
              active_audio_samples: state.active_audio_samples ?? 0,
              clock: state.audio_clock?.state,
              dom: state.participant_sources?.dom_participants ?? null,
              participants: state.participant_sources?.total ?? null,
              receivers: (
                (state.receiver_sources ?? []) as Array<{
                  track_id?: string;
                  source_state?: string;
                  rtp_stats?: Record<string, unknown>;
                }>
              ).map((r) => ({
                track: r.track_id?.slice(0, 8),
                state: r.source_state,
                ...(r.rtp_stats ?? {}),
              })),
              media: state.media ?? null,
            }),
        );
      }
      if (state.stopped || state.participation === 'ended') {
        await stop(state.reason || 'normal');
        return;
      }
      if (state.participation === 'waiting_admission') {
        lobbySince ??= performance.now();
        if (performance.now() - lobbySince >= bootstrap.lobby_timeout_seconds * 1000) {
          await stop('lobby_timeout');
          return;
        }
      } else {
        lobbySince = undefined;
      }
      if (state.participation === 'capturing') {
        const currentDom = state.participant_sources?.dom_participants ?? 0;
        const activeSamples =
          typeof state.active_audio_samples === 'number'
            ? state.active_audio_samples
            : state.streams > 0
              ? state.audio_samples
              : 0;
        let maxRtpTs = -Infinity;
        for (const recv of (state.receiver_sources ?? []) as Array<{
          csrc?: Array<{timestamp?: number}>;
          ssrc?: Array<{timestamp?: number}>;
        }>) {
          for (const item of [...(recv.csrc ?? []), ...(recv.ssrc ?? [])]) {
            if (
              typeof item.timestamp === 'number' &&
              Number.isFinite(item.timestamp) &&
              item.timestamp > maxRtpTs
            ) {
              maxRtpTs = item.timestamp;
            }
          }
        }
        const rtpAdvanced = maxRtpTs > lastRtpTimestamp;
        if (rtpAdvanced) lastRtpTimestamp = maxRtpTs;
        const evalRes = shouldStopForEmptyRoom({
          nowMs: performance.now(),
          emptySinceMs: emptySince,
          configuredTimeoutSeconds: bootstrap.empty_room_timeout_seconds,
          currentDomParticipants: currentDom,
          maxDomParticipants,
          streams: state.streams ?? 0,
          activeSamples,
          lastActiveSamples,
          rtpAdvanced,
          activeShare: Boolean(state.keyframes?.active_share),
          paused: Boolean(state.participant_sources?.paused),
        });
        maxDomParticipants = evalRes.maxDomParticipants;
        lastActiveSamples = evalRes.lastActiveSamples;
        emptySince = evalRes.emptySinceMs;
        if (evalRes.shouldStop) {
          await stop('room_empty');
          return;
        }
      } else {
        emptySince = undefined;
      }
      if (Date.now() >= renewAt && renewAt < deadline) {
        try {
          const renewed = await request(
            `/v1/attempts/${attemptId}/bootstrap`,
            'GET',
            undefined,
            Math.min(deadline, guestStopAt),
          );
          if (stopping) return;
          await driver.renewGuest?.(renewed.guest);
          scheduleGuest(renewed);
        } catch {
          await stop('guest_renewal_failed');
          return;
        }
      }
      const reported = await request(`/v1/attempts/${attemptId}/status`, 'POST', {
        ...diagnostics,
        participation: state.participation === 'preparing' ? 'joining' : state.participation,
        reason: state.reason,
      });
      if (typeof reported.deadline === 'string') {
        const nextDeadline = Date.parse(reported.deadline);
        if (Number.isFinite(nextDeadline) && nextDeadline > deadline) {
          deadline = nextDeadline;
          sessionDeadline = nextDeadline;
          clearTimeout(deadlineTimer);
          deadlineTimer = setTimeout(() => {
            void stop('deadline');
          }, Math.max(0, deadline - Date.now()));
        }
      }
      const serverOptedOut = Array.isArray(reported.opted_out_speakers)
        ? reported.opted_out_speakers.filter(
            (item: unknown): item is string => typeof item === 'string' && item.trim().length > 0,
          )
        : [];
      if (Array.isArray(reported.live_transcript) || serverOptedOut.length > 0) {
        await driver.updateVideoTile({
          participation: state.participation,
          ...(Array.isArray(reported.live_transcript) ? {segments: reported.live_transcript} : {}),
          ...(serverOptedOut.length > 0 ? {optedOut: serverOptedOut} : {}),
          ...(typeof reported.asr_language === 'string' && reported.asr_language
            ? {asrLanguage: reported.asr_language}
            : {}),
        });
      }
      if (reported.stop_requested) {
        await stop(reported.stop_reason);
        return;
      }
      const pollMs = state.participation === 'capturing' ? 3000 : 5000;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        stopped,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, pollMs);
        }),
      ]);
      clearTimeout(timer);
    }
  }
  startupComplete = true;
  try {
    await driver.prepare();
    if (driver.managesGuestRenewal) scheduleGuest(bootstrap);
    for (let gotoAttempt = 0; ; gotoAttempt += 1) {
      try {
        await Promise.race([
          page.goto(launch.pageUrl.href, {waitUntil: 'domcontentloaded', timeout: 60000}),
          stopped,
        ]);
        break;
      } catch (gotoError) {
        const msg = gotoError instanceof Error ? gotoError.message : '';
        if (stopping || gotoAttempt >= 2 || !/ERR_NETWORK_CHANGED/.test(msg)) throw gotoError;
        await Promise.race([
          new Promise<void>((resolve) => {
            setTimeout(resolve, 1000);
          }),
          stopped,
        ]);
        if (stopping) break;
      }
    }
    if (!stopping) {
      await driver.waitForReady?.(stopped);
      if (!stopping) {
        await Promise.race([Promise.all([driver.join(), monitor()]), stopped]);
      }
    }
  } catch (error) {
    // SDK error messages can contain request URLs or tokens. Log only local code locations.
    const locations =
      error instanceof Error
        ? [
            ...(error.stack ?? '').matchAll(/\/app\/worker\/dist-worker\/[a-zA-Z0-9_./-]+:\d+:\d+/g),
          ].map((match) => match[0])
        : [];
    console.error(JSON.stringify({event: 'worker_failed', locations}));
    await stop(error instanceof CaptureError ? error.reason : 'worker_failed');
    process.exitCode = 1;
  } finally {
    clearTimeout(deadlineTimer);
    clearTimeout(guestExpiryTimer);
    await stopping;
    try {
      const state = driver.finalInspect ? await driver.finalInspect() : await driver.inspect();
      diagnostics = {
        capability: state.capability,
        streams: state.streams,
        configured_speaker_slots: state.configured_speaker_slots,
        configured_share_slots: state.configured_share_slots,
        audio_samples: state.audio_samples,
        active_audio_samples: state.active_audio_samples ?? 0,
        receiver_sources: state.receiver_sources,
        participant_sources: state.participant_sources,
        data_channels: state.data_channels ?? [],
        sdp: state.sdp ?? {
          descriptions: 0,
          audio_sections: 0,
          video_sections: 0,
          ssrc_count: 0,
          cname_count: 0,
          msid_count: 0,
        },
        audio_clock: state.audio_clock,
        drained: state.drained,
        keyframes: state.keyframes ?? diagnostics.keyframes ?? fallbackKeyframes,
        ...((state.media ?? diagnostics.media) ? {media: state.media ?? diagnostics.media} : {}),
      };
    } catch {
      /* preserve last known diagnostics */
    }
    // An SDK event alone is not proof of process termination. Report ended only
    // after Chromium has closed; lost status ACKs can replay the same final report.
    await browser.close();
    if (endReason === 'normal' && diagnostics.drained === false) endReason = 'audio_drain_incomplete';
    try {
      await request(
        `/v1/attempts/${attemptId}/status`,
        'POST',
        {participation: 'ended', reason: endReason, ...diagnostics},
        Date.now() + 60000,
      );
    } catch {
      process.exitCode = 1;
    }
    process.off('SIGTERM', terminate);
    process.off('SIGINT', terminate);
  }
}

try {
  await run(api, credential);
} catch {
  // Startup has not touched a provider. A confirmed browser close can release
  // that claim terminally; later failures still require the normal stop path.
  process.exitCode = 1;
  if (!startupComplete) {
    let closed = true;
    try {
      await startupBrowser?.close();
    } catch {
      closed = false;
    }
    if (claimed && closed) {
      try {
        await request(
          `/v1/attempts/${attemptId}/status`,
          'POST',
          {participation: 'ended', reason: 'worker_startup_failed', drained: true},
          Date.now() + 20000,
        );
      } catch {
        /* Kubernetes process-termination proof remains authoritative. */
      }
    }
  }
}
