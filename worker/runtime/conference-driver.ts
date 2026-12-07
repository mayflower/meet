import type {BrowserContextOptions, Page} from 'playwright';
import type {KeyframeDiagnostics} from '../src/keyframes.js';
import {isTeamsMeeting} from '../src/teams-url.js';
import {isZoomMeeting} from '../src/zoom-url.js';
import {nativeMeetInput} from './browser.js';
import type {PageCaptureSnapshot} from './capture-session.js';
import {MeetBrowser, type MeetBootstrap} from './meet.js';
import {TeamsBrowser, type TeamsBootstrap} from './teams-browser.js';
import type {VideoTilePatch} from './video-tile.js';
import {WebexBrowser, type WebexBrowserBootstrap} from './webex-browser.js';
import {ZoomBrowser, type ZoomBootstrap} from './zoom-browser.js';

export interface DriverInspectState {
  capability: string;
  participation: string;
  reason: string;
  stopped: boolean;
  drained: boolean | null;
  streams: number;
  audio_samples: number;
  active_audio_samples?: number;
  configured_speaker_slots: number | null;
  configured_share_slots: number | null;
  receiver_sources: unknown[];
  participant_sources: PageCaptureSnapshot['participant_sources'];
  data_channels?: unknown[];
  sdp?: PageCaptureSnapshot['sdp'];
  audio_clock?: PageCaptureSnapshot['audio_clock'];
  keyframes?: KeyframeDiagnostics;
  media?: unknown;
}

/**
 * Uniform seam consumed by main.ts across all five conference adapters:
 * Google Meet, Microsoft Teams, Zoom, Webex Browser, and legacy Webex SDK.
 */
export interface ConferenceDriver {
  readonly managesGuestRenewal?: boolean;
  prepare(): Promise<void>;
  waitForReady?(stopped: Promise<void>): Promise<void>;
  join(): Promise<void>;
  inspect(): Promise<DriverInspectState>;
  finalInspect?(): Promise<DriverInspectState>;
  stop(reason: string): Promise<void>;
  updateVideoTile(patch: VideoTilePatch): Promise<void>;
  renewGuest?(guest: unknown): Promise<void>;
}

interface MeetSdkGlobal {
  stop: (reason: string) => Promise<void> | void;
  inspectReceivers: () => Promise<DriverInspectState> | DriverInspectState;
  renewGuest: (guest: unknown) => Promise<void> | void;
  start: (config: {bootstrap: unknown; credential: string; worker_id: string}) => Promise<void>;
  state: DriverInspectState;
}

type MeetSdkWindow = Window & {meetSdk?: MeetSdkGlobal};

export class WebexSdkDriver implements ConferenceDriver {
  readonly managesGuestRenewal = true;

  constructor(
    private readonly page: Page,
    private readonly bootstrap: Record<string, unknown>,
    private readonly credential: string,
    private readonly workerId: string,
  ) {}

  async prepare(): Promise<void> {
    // Legacy SDK page bootstraps itself after navigation.
  }

  async waitForReady(stopped: Promise<void>): Promise<void> {
    await Promise.race([
      this.page.waitForFunction(() => Boolean((window as MeetSdkWindow).meetSdk), undefined, {
        timeout: 30000,
      }),
      stopped,
    ]);
  }

  async join(): Promise<void> {
    await this.page.evaluate(
      (config) => (window as MeetSdkWindow).meetSdk!.start(config),
      {bootstrap: this.bootstrap, credential: this.credential, worker_id: this.workerId},
    );
  }

  async inspect(): Promise<DriverInspectState> {
    return this.page.evaluate(() => (window as MeetSdkWindow).meetSdk!.inspectReceivers());
  }

  async finalInspect(): Promise<DriverInspectState> {
    return this.page.evaluate(() => (window as MeetSdkWindow).meetSdk!.state);
  }

  async stop(reason: string): Promise<void> {
    await this.page.evaluate((r) => (window as MeetSdkWindow).meetSdk?.stop(r), reason);
  }

  async updateVideoTile(_patch: VideoTilePatch): Promise<void> {
    // Legacy SDK page does not render a virtual video tile.
  }

  async renewGuest(guest: unknown): Promise<void> {
    await this.page.evaluate((g) => (window as MeetSdkWindow).meetSdk?.renewGuest(g), guest);
  }
}

export interface DriverLaunchPlan {
  provider: 'google_meet' | 'teams' | 'zoom' | 'webex';
  isWebexBrowser: boolean;
  pageUrl: URL;
  deadline: number;
  browserLocale: string | undefined;
  contextOptions: BrowserContextOptions;
}

export function resolveDriverLaunchPlan(bootstrap: Record<string, any>): DriverLaunchPlan {
  const provider = bootstrap.provider as string;
  if (!['webex', 'google_meet', 'teams', 'zoom'].includes(provider)) {
    throw new Error('Unknown provider');
  }
  const isTeams = provider === 'teams';
  const isMeet = provider === 'google_meet';
  const isZoom = provider === 'zoom';
  const isWebexBrowser = provider === 'webex' && Boolean(bootstrap.webex_browser);
  const pageUrl = new URL(
    isMeet || isTeams || isZoom || isWebexBrowser ? bootstrap.meeting_url : bootstrap.sdk_page_url,
  );
  if (isWebexBrowser && (!pageUrl.hostname.endsWith('.webex.com') || pageUrl.port)) {
    throw new Error('Invalid Webex URL');
  }
  const deadline = Date.parse(bootstrap.deadline);
  if (
    pageUrl.protocol !== 'https:' ||
    pageUrl.username ||
    pageUrl.password ||
    (!isTeams && !isZoom && pageUrl.search) ||
    !Number.isFinite(deadline)
  ) {
    throw new Error('Provider page requires trusted HTTPS and a valid deadline');
  }
  if (
    isMeet &&
    (pageUrl.hostname !== 'meet.google.com' ||
      pageUrl.port ||
      !/^\/(?:meet\/)?[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(pageUrl.pathname))
  ) {
    throw new Error('Invalid Meet URL');
  }
  if (isTeams && !isTeamsMeeting(pageUrl)) throw new Error('Invalid Teams URL');
  if (isZoom && !isZoomMeeting(pageUrl)) throw new Error('Invalid Zoom URL');

  const browserLocale = isMeet
    ? bootstrap.meet.locale
    : isTeams
      ? bootstrap.teams.locale
      : isZoom
        ? bootstrap.zoom.locale
        : undefined;

  const contextOptions: BrowserContextOptions = {
    permissions: [],
    ...(isTeams ? {viewport: null, locale: bootstrap.teams.locale} : {}),
    ...(isZoom
      ? {
          viewport: null,
          locale: bootstrap.zoom.locale,
          ...(bootstrap.zoom.auth_mode === 'account'
            ? {storageState: '/run/zoom/storage-state.json'}
            : {}),
        }
      : {}),
    ...(isWebexBrowser ? {viewport: null, locale: 'en-US'} : {}),
    ...(isMeet
      ? {
          viewport: null,
          locale: bootstrap.meet.locale,
          ...(bootstrap.meet.auth_mode === 'account'
            ? {storageState: '/run/meet/storage-state.json'}
            : {}),
        }
      : {}),
  };

  return {
    provider: provider as DriverLaunchPlan['provider'],
    isWebexBrowser,
    pageUrl,
    deadline,
    browserLocale,
    contextOptions,
  };
}

export function createConferenceDriver(
  page: Page,
  bootstrap: Record<string, any>,
  api: string,
  credential: string,
  workerId: string,
): ConferenceDriver {
  if (bootstrap.provider === 'google_meet') {
    return new MeetBrowser(
      page,
      bootstrap as MeetBootstrap,
      api,
      credential,
      workerId,
      undefined,
      nativeMeetInput(page),
    );
  }
  if (bootstrap.provider === 'teams') {
    return new TeamsBrowser(page, bootstrap as TeamsBootstrap, api, credential, workerId);
  }
  if (bootstrap.provider === 'zoom') {
    return new ZoomBrowser(page, bootstrap as ZoomBootstrap, api, credential, workerId);
  }
  if (bootstrap.provider === 'webex' && bootstrap.webex_browser) {
    return new WebexBrowser(page, bootstrap as WebexBrowserBootstrap, api, credential, workerId);
  }
  return new WebexSdkDriver(page, bootstrap, credential, workerId);
}
