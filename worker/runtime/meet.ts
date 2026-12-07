import type {Locator, Page} from 'playwright';
import {visibleSystemText, visibleSystemTextMatch, type MeetInput} from './browser.js';
import {BrowserCaptureSession, CaptureError as MeetError} from './capture-session.js';
import type {VideoTilePatch} from './video-tile.js';

export type MeetBootstrap = {provider: 'google_meet'; meeting_id: string; attempt_id: string;
  meeting_url: string; deadline: string; lobby_timeout_seconds: number;
  empty_room_timeout_seconds?: number; chat_intro?: string | null;
  enable_keyframes?: boolean;
  invited_by: string | null; invited_by_name: string | null; meeting_title: string | null;
  default_locale: string; asr_language?: string;
  meet: {display_name: string; locale: string; auth_mode: 'guest' | 'account'}};

// Join/admission selectors were reviewed against @vexa/join's Google Meet
// implementation at 18e7ac1d6a0201d1489ce30b12b6f7138067a598 (Apache-2.0).
// Labels: https://support.google.com/meet/answer/9303069 and /15738543 (hl=de/en).
// Camera aktivieren was also observed in the German Meet prejoin UI.
// Only exact English/German actions are used; no broad structural button click.
const actions = {
  join: /^(?:Ask to join|Join now|Teilnahme erbitten|Um Teilnahme bitten|Jetzt teilnehmen|(?:add_to_queue\s*)?(?:Join here too|Auch von hier teilnehmen))$/i,
  withoutMedia: /^(Continue without (?:microphone and camera|camera|microphone)|Ohne (?:Mikrofon und Kamera|Kamera|Mikrofon) fortfahren)$/i,
  leave: /^(Leave call|Leave meeting|Anruf verlassen|Besprechung verlassen)(?: \(.*\))?$/i,
  micOff: /^(Turn off microphone|Mikrofon ausschalten|Mikrofon deaktivieren)(?: \(.*\))?$/i,
  micOn: /^(Turn on microphone|(?:Microphone problem\.\s*)?Show more info(?: about the microphone problem)?|Microphone:\s*Permission needed|Mikrofon einschalten|Mikrofon aktivieren|(?:Mikrofonproblem\.\s*)?Weitere Informationen(?: zum Mikrofonproblem)? anzeigen|Mikrofon:\s*Berechtigung erforderlich)(?: \(.*\))?$/i,
  cameraOff: /^(Turn off camera|Kamera ausschalten|Kamera deaktivieren)(?: \(.*\))?$/i,
  cameraOn: /^(Turn on camera|(?:Camera problem\.\s*)?Show more info(?: about the camera problem)?|Camera:\s*Permission needed|Kamera einschalten|Kamera aktivieren|(?:Kameraproblem\.\s*)?Weitere Informationen(?: zum Kameraproblem)? anzeigen|Kamera:\s*Berechtigung erforderlich)(?: \(.*\))?$/i,
};
const knockJoin = /^(?:Ask to join|Teilnahme erbitten|Um Teilnahme bitten)$/i;
const emptyPrejoin = /Andere Anrufteilnehmer werden gesucht|Looking for others|Außer (?:Ihnen|dir) ist niemand (?:da|hier)|Noch ist niemand (?:sonst )?(?:da|hier)|Niemand sonst ist (?:da|hier)|No one else is here|You[’']re the first one here/i;
const waiting = /Please wait until a meeting host brings you into the call|Asking to be let in|You[’']ll join the call when someone lets you|Someone in the call (?:will|can) let you in|Waiting (?:for the host|to be let in)|Host hasn[’']t joined yet|Um Teilnahme (?:gebeten|bitten)|Teilnahme wird angefragt|Anfrage.*Teilnahme|(?:Sie|Du)\s+(?:können|kannst|nehmen|nimmst)\s+teil(?:nehmen)?,\s*sobald|Jemand.*(?:(?:lässt|lassen)\s+(?:Sie|dich).*(?:ein|teilnehmen)|kann\s+(?:Sie|dich).*einlassen)|Bitte warten(?:\s+Sie)?,\s*bis.*(?:einlässt|eingeladen)|Warten.*(?:Zulassung|Gastgeber|Host|Organisator|einlässt|eingelassen|eingeladen)|Sobald.*(?:zugelassen|teilnehmen|einlässt)|noch nicht eingelassen/i;
const denied = /You (?:can[’']t|cannot) join this video call|denied your request|request to join was denied|not allowed to join|weren[’']t allowed|Anfrage.*abgelehnt|Teilnahme.*(?:abgelehnt|nicht gestattet)|Sie können nicht an diesem Videoanruf teilnehmen/i;
const removed = /removed from (?:the )?(?:call|meeting)|aus (?:der Besprechung|dem (?:Video)?anruf) entfernt/i;
const ended = /^(?:This )?(?:meeting|call) (?:has )?ended\.?$|host(?: has)? ended (?:the )?(?:call|meeting)|(?:meeting|call) (?:has )?ended for everyone|you (?:left|have left) the (?:call|meeting)|(?:Besprechung|Anruf|Videoanruf).*(?:für alle )?beendet|für alle beendet|(?:Sie haben|Du hast) (?:die Besprechung|den (?:Video)?anruf) verlassen/i;
const consentPrompt = /take notes for me|taking notes|Notizen.*(?:zustimmen|Einwilligung)/i;

// Meet can replace the accessible name with a device-state description.
function joinButton(page: Page) {
  return page.getByRole('button', {name: actions.join})
    .or(page.getByRole('button').filter({hasText: actions.join}))
    .or(page.getByRole('menuitem').filter({hasText: actions.join}));
}

function leaveButton(page: Page) {
  return page.getByRole('button', {name: actions.leave}).or(
    page.locator(
      'button[aria-label="Leave call" i], button[aria-label="Leave meeting" i], ' +
      'button[aria-label="Anruf verlassen" i], button[aria-label="Besprechung verlassen" i]',
    ),
  );
}

async function visible(locator: Locator) { return locator.first().isVisible(); }

// Background anchors/badges do not mean that a person must solve a challenge.
async function humanVerificationVisible(page: Page) {
  for (const frame of await page.locator('iframe[src*="/recaptcha/"]').all()) {
    if (!await frame.evaluate(element => element.checkVisibility({checkOpacity: true, checkVisibilityCSS: true}))) continue;
    const path = new URL(await frame.getAttribute('src') ?? '', page.url()).pathname;
    if (/\/recaptcha\/(?:api2|enterprise)\/bframe$/.test(path)) return true;
    if (/\/recaptcha\/(?:api2|enterprise)\/anchor$/.test(path) &&
        await frame.contentFrame().getByRole('checkbox').first().isVisible()) return true;
  }
  return false;
}

export class MeetBrowser {
  private participation = 'joining';
  private reason = '';
  private stopping: Promise<void> | undefined;
  private readonly session: BrowserCaptureSession;
  private drained = false;
  private joinSent = false;
  private chatSent = false;
  private chatAttempts = 0;
  private videoCheckedInCall = false;
  private videoCheckAttempts = 0;
  private fullVideoChecked = false;
  private fullVideoAttempts = 0;
  private rosterOpened = false;
  private chatRestored = false;
  private exitLogged = false;

  constructor(private readonly page: Page, private readonly bootstrap: MeetBootstrap,
    api: string, credential: string, workerId: string,
    assets?: URL,
    private readonly input: MeetInput = {click: locator => locator.click({timeout: 5000}),
      fill: (locator, text) => locator.fill(text, {timeout: 5000})}) {
    this.session = new BrowserCaptureSession(
      page, 'google_meet', bootstrap, api, credential, workerId,
      (reason) => { this.reason = reason; }, assets,
    );
  }

  async prepare() {
    await this.session.prepare();
  }

  async initialize() {
    await this.session.initialize();
  }

  async updateVideoTile(patch: VideoTilePatch) {
    await this.session.updateVideoTile(patch);
  }

  private async dismissSigninTip() {
    const tip = this.page.getByText(/^(Mit Ihrem Google-Konto anmelden|Sign in with your Google Account)$/i);
    const dismiss = this.page.getByRole('button', {name: /^(OK|Got it|Verstanden)$/i});
    if (!await visible(tip) || await dismiss.count() !== 1 || !await visible(dismiss)) return false;
    await this.input.click(dismiss);
    await tip.first().waitFor({state: 'hidden', timeout: 5000});
    return true;
  }

  private async dismissWithoutMedia() {
    let dismissed = false;
    for (let step = 0; step < 2; step++) {
      const button = this.page.getByRole('button', {name: actions.withoutMedia});
      if (!await visible(button)) break;
      await this.input.click(button.first());
      await button.first().waitFor({state: 'hidden', timeout: 5000}).catch(() => {});
      dismissed = true;
    }
    return dismissed;
  }

  private async dismissInfoDialog() {
    const dialog = this.page.getByRole('dialog').or(this.page.getByRole('alertdialog'))
      .filter({hasNotText: consentPrompt});
    if (!await visible(dialog)) return false;
    const choiceOrCancel = dialog.first().getByRole('button', {
      name: /^(?:Cancel|Deny|Reject|Agree|Allow|Turn on|Leave|Remove|Abbrechen|Ablehnen|Zustimmen|Erlauben|Aktivieren|Verlassen|Entfernen)/i,
    });
    if (await visible(choiceOrCancel)) return false;
    const ok = dialog.first().getByRole('button', {name: /^(?:OK|Got it|Verstanden)$/i});
    if (await ok.count() !== 1 || !await visible(ok)) return false;
    await this.input.click(ok.first());
    await ok.first().waitFor({state: 'hidden', timeout: 5000}).catch(() => {});
    return true;
  }

  async join() {
    await this.session.initialize();
    const button = joinButton(this.page);
    const joinDeadline = Date.now() + 30000;
    let otherWaysClicked = false;
    while (!await visible(button)) {
      if (this.stopping) return;
      await this.dismissWithoutMedia()
        .catch(() => { throw new MeetError('join_click_failed'); });
      if (await visible(button)) break;
      if (this.bootstrap.meet.auth_mode === 'guest') {
        const continueAsGuest = this.page.getByRole('button', {
          name: /^(?:Continue as guest|Als Gast fortfahren|Ohne Konto fortfahren)$/i,
        });
        if (await visible(continueAsGuest)) {
          await this.input.click(continueAsGuest.first()).catch(() => {});
          await continueAsGuest.first().waitFor({state: 'hidden', timeout: 5000}).catch(() => {});
          if (await visible(button)) break;
        }
      }
      const switchHere = this.page.getByRole('button', {name: /^(Switch here|Auf dieses Gerät wechseln)$/i})
        .or(this.page.getByRole('button').filter({hasText: /^(Switch here|Auf dieses Gerät wechseln)$/i}));
      const otherWays = this.page.getByRole('button', {name: /^(Other ways to join|Weitere Möglichkeiten zur Teilnahme)$/i});
      if (!otherWaysClicked && await visible(switchHere) && await visible(otherWays)) {
        otherWaysClicked = true;
        await this.input.click(otherWays.first()).catch(() => {});
      }
      if (Date.now() >= joinDeadline) throw new MeetError('join_button_missing');
      await this.page.waitForTimeout(250);
    }
    if (this.stopping) return;
    const name = this.page.locator('input[type="text"]:not([aria-hidden="true"])');
    if (await visible(name)) {
      if (this.bootstrap.meet.auth_mode === 'account') throw new MeetError('auth_session_missing');
      if (await name.count() !== 1) throw new MeetError('join_control_ambiguous');
      try {
        await this.dismissSigninTip();
        await this.dismissWithoutMedia();
        try { await this.input.fill(name, this.bootstrap.meet.display_name); }
        catch (error) {
          // Meet may display this coachmark or permission dialog after the prejoin controls appear.
          if (!await this.dismissSigninTip() && !await this.dismissWithoutMedia()) throw error;
          await this.input.fill(name, this.bootstrap.meet.display_name);
        }
      } catch { throw new MeetError('guest_name_input_failed'); }
    } else if (this.bootstrap.meet.auth_mode === 'guest') {
      throw new MeetError('guest_name_missing');
    }
    // Microphone must strictly be confirmed OFF; virtual live-transcript camera stays ON when available.
    {
      await this.dismissWithoutMedia()
        .catch(() => { throw new MeetError('join_click_failed'); });
      let skipMicOnWait = false;
      const turnOffMic = this.page.getByRole('button', {name: actions.micOff});
      if (await visible(turnOffMic)) {
        const micUnavailable = await this.page.evaluate(async () => {
          const status = await navigator.permissions.query({name: 'microphone' as PermissionName});
          return status.state === 'denied' &&
            !(await navigator.mediaDevices.enumerateDevices()).some(device => device.kind === 'audioinput');
        }).catch(() => false);
        if (micUnavailable) {
          skipMicOnWait = true;
        } else {
          await this.input.click(turnOffMic)
            .catch(() => { throw new MeetError('microphone_state_unconfirmed'); });
        }
      }
      if (!skipMicOnWait) {
        await this.dismissWithoutMedia()
          .catch(() => { throw new MeetError('join_click_failed'); });
        await this.page.getByRole('button', {name: actions.micOn}).first().waitFor({state: 'visible', timeout: 10000})
          .catch(() => { throw new MeetError('microphone_state_unconfirmed'); });
      }

      if (!await visible(this.page.getByRole('button', {name: actions.cameraOff}))) {
        const enableCamera = this.page.getByRole('button', {
          name: /^(Turn on camera|Kamera einschalten|Kamera aktivieren)(?: \(.*\))?$/i,
        });
        if (await visible(enableCamera)) {
          await this.input.click(enableCamera.first()).catch(() => {});
          await this.dismissWithoutMedia().catch(() => {});
        }
      }
      if (await this.page.evaluate(() => [...(window.meetCaptureReceivers?.connections ?? [])]
        .some(pc => pc.getSenders().some(sender => {
          const track = sender.track as (MediaStreamTrack & {__meetVirtualVideo?: boolean}) | null;
          if (!track || track.readyState !== 'live' || !track.enabled) return false;
          return track.kind === 'audio' || !track.__meetVirtualVideo;
        }))).catch(() => false)) {
        throw new MeetError('meet_sending_device_active');
      }
    }
    if (this.stopping) return;
    await this.dismissWithoutMedia()
      .catch(() => { throw new MeetError('join_click_failed'); });
    if (!await visible(button)) {
      const otherWays = this.page.getByRole('button', {name: /^(Other ways to join|Weitere Möglichkeiten zur Teilnahme)$/i});
      if (await visible(otherWays)) {
        await this.input.click(otherWays.first()).catch(() => {});
        await button.first().waitFor({state: 'visible', timeout: 5000}).catch(() => {});
      }
    }
    if (await button.count() !== 1) throw new MeetError('join_control_ambiguous');
    const buttonText = (await button.first().innerText().catch(() => '')).trim();
    const buttonAria = ((await button.first().getAttribute('aria-label').catch(() => '')) ?? '').trim();
    if ((knockJoin.test(buttonText) || knockJoin.test(buttonAria)) && await visible(this.page.getByText(emptyPrejoin))) {
      // Knocking into a cold, completely empty Google Meet space leaves Meet with zero
      // DOM <audio> sinks and stalled Opus header-extension negotiation even after host
      // admission. Stay on prejoin in waiting_admission until a participant enters.
      this.participation = 'waiting_admission';
      while (!this.stopping && !this.reason && await visible(this.page.getByText(emptyPrejoin))) {
        if (await visibleSystemText(this.page, denied)) throw new MeetError('prejoin_denied');
        if (await visibleSystemText(this.page, ended)) throw new MeetError('meeting_ended');
        if (await humanVerificationVisible(this.page)) throw new MeetError('human_verification_required');
        await this.dismissWithoutMedia().catch(() => {});
        await this.page.waitForTimeout(500);
      }
      if (this.stopping || this.reason) return;
      await this.page.waitForTimeout(500);
      if (this.stopping || this.reason) return;
      await this.dismissWithoutMedia().catch(() => {});
      await button.first().waitFor({state: 'visible', timeout: 10000}).catch(() => {});
      if (await button.count() !== 1) throw new MeetError('join_control_ambiguous');
    }
    await this.input.click(button).catch(() => { throw new MeetError('join_click_failed'); });
    this.joinSent = true;
  }

  private async sendChatIntro() {
    const text = this.bootstrap.chat_intro?.trim();
    if (!text) {
      this.chatSent = true;
      return;
    }
    try {
      await this.dismissWithoutMedia().catch(() => {});
      const chatBox = this.page.getByRole('textbox', {
        name: /send a message|nachricht.*senden|chat/i,
      }).or(this.page.locator(
        'textarea[aria-label*="Nachricht" i], textarea[aria-label*="message" i], ' +
        '[contenteditable="true"][aria-label*="Nachricht" i], [contenteditable="true"][aria-label*="message" i]'
      ));
      if (!await visible(chatBox)) {
        const chatToggle = this.page.getByRole('button', {
          name: /^(?:Chat with everyone|Mit allen chatten|Chat|Nachricht an alle|In-call messages|Nachrichten im Anruf)(?:\b|\s|\d|$)/i,
        }).or(this.page.locator('button[data-panel-id="2"]:not([aria-label*="Organisator" i]):not([aria-label*="organizer" i]):not([aria-label*="Host" i]):not([aria-label*="Gastgeber" i])'))
          .and(this.page.locator(':not([aria-expanded="true"]):not([aria-pressed="true"])')).first();
        if (!await visible(chatToggle)) return;
        await chatToggle.click({timeout: 2500}).catch(async () => {
          await chatToggle.evaluate((el: HTMLElement) => el.click()).catch(() => {});
        });
        await chatBox.first().waitFor({state: 'visible', timeout: 2500}).catch(() => {});
      }
      if (!await visible(chatBox)) return;
      await chatBox.first().fill(text, {timeout: 2500});
      const sendBtn = this.page.getByRole('button', {
        name: /^(?:Send a message|Send message|Send|Nachricht senden|Senden)(?:\b|\s|$)/i,
      }).first();
      if (await visible(sendBtn) && await sendBtn.isEnabled().catch(() => false)) {
        await sendBtn.click({timeout: 2000}).catch(() => {});
      } else {
        await chatBox.first().press('Enter', {timeout: 2000}).catch(() => {});
      }
      this.chatSent = true;
    } catch { /* chat intro is non-critical */ }
  }

  private async ensureUncroppedSelfVideo() {
    try {
      const alreadyFull = this.page.locator(
        'button[aria-label*="crop my video" i], ' +
        'button[aria-label*="durch Meet zuschneiden" i], ' +
        'button[aria-label*="Videofeed für andere zuschneiden" i]',
      );
      if ((await alreadyFull.count()) > 0) {
        this.fullVideoChecked = true;
        return;
      }
      const showFullSelector =
        'button[aria-label*="Show my full video" i], ' +
        'button[aria-label*="full video to others" i], ' +
        'button[aria-label*="Vollständigen Videofeed" i], ' +
        'button[aria-label*="ganzen Videofeed" i]';
      let showFullBtn = this.page.locator(showFullSelector).first();
      if ((await showFullBtn.count()) === 0) {
        const selfTile = this.page.locator('[data-self-name]').first();
        if (await visible(selfTile)) {
          await selfTile.hover({timeout: 1200}).catch(() => {});
          showFullBtn = this.page.locator(showFullSelector).first();
        }
      }
      if ((await showFullBtn.count()) > 0) {
        await showFullBtn.evaluate((el: HTMLElement) => el.click()).catch(() => {});
        this.fullVideoChecked = true;
      }
    } catch {
      // non-critical UI hint; retried on next inspect tick
    }
  }

  async inspect() {
    let state: ReturnType<NonNullable<typeof window.meetCapture>['inspect']> | undefined;
    try { state = await this.page.evaluate(() => window.meetCapture?.inspect()); }
    catch { /* navigation may be in progress; classify its origin below */ }
    const url = new URL(this.page.url());
    if (url.origin === 'https://accounts.google.com') this.reason = 'auth_session_missing';
    else if (url.origin !== 'https://meet.google.com') this.reason = 'unexpected_browser_origin';
    if (state?.reason) this.reason = state.reason;
    if (!this.stopping) {
      const hasLeave = await visible(leaveButton(this.page)).catch(() => false);
      const inActiveCallToolbar = this.participation === 'capturing' && hasLeave;
      let matchedExitText: string | null = null;
      if (!inActiveCallToolbar && (matchedExitText = await visibleSystemTextMatch(this.page, denied))) {
        this.reason = this.joinSent ? 'admission_denied' : 'prejoin_denied';
      } else if (!inActiveCallToolbar && (matchedExitText = await visibleSystemTextMatch(this.page, ended))) {
        this.reason = 'meeting_ended';
      } else if (!inActiveCallToolbar && (matchedExitText = await visibleSystemTextMatch(this.page, removed))) {
        this.reason = 'removed';
      } else if (await humanVerificationVisible(this.page)) {
        this.reason = 'human_verification_required';
      } else if (await visible(this.page.getByRole('dialog').filter({hasText: consentPrompt}))) {
        this.reason = 'consent_required';
      } else {
        if (this.joinSent) {
          await this.dismissWithoutMedia().catch(() => {});
          await this.dismissInfoDialog().catch(() => {});
        }
        if (this.participation !== 'capturing' && await visibleSystemText(this.page, waiting)) {
          this.participation = 'waiting_admission';
        } else if (this.joinSent && !await visible(joinButton(this.page))) {
          const hasRtp =
            (state?.streams ?? 0) > 0 ||
            (state?.receiver_sources ?? []).some((r: Record<string, any>) =>
              (r.ssrc?.length ?? 0) > 0 ||
              (r.csrc?.length ?? 0) > 0 ||
              (r.encoded_transform?.frame_count ?? 0) > 0);
          const hasRtpOrDomParticipants =
            hasRtp ||
            (state?.participant_sources?.dom_participants ?? 0) > 0;
          const collectionsChannel = (state?.data_channels ?? []).find(
            (dc: Record<string, any>) => dc.label === 'collections',
          );
          const isPrewarmedLobbyChannel =
            collectionsChannel != null &&
            (collectionsChannel.binary_frames ?? 0) +
              (collectionsChannel.text_frames ?? 0) +
              (collectionsChannel.json_frames ?? 0) === 0 &&
            !hasRtp;
          const hasInCallControls = hasLeave && await visible(
            this.page.locator('[data-panel-id="1"], button[data-panel-id="2"]:not([aria-label*="Organisator" i]):not([aria-label*="organizer" i]):not([aria-label*="Host" i]):not([aria-label*="Gastgeber" i])').or(
              this.page.getByRole('button', {
                name: /^(?:People|Participants|Show everyone|Alle anzeigen|Teilnehmer|Personen|Chat with everyone|Mit allen chatten|In-call messages|Nachrichten im Anruf|Raise hand|Hand heben)(?:\b|\s|\d|$)/i,
              }),
            ),
          );
          if (this.participation === 'capturing' ||
              (hasLeave && !isPrewarmedLobbyChannel && (hasRtpOrDomParticipants || hasInCallControls) &&
                await this.page.locator('[data-self-name], [data-participant-id], [data-requested-participant-id]').count() > 0)) {
            this.participation = 'capturing';
            if (!this.videoCheckedInCall && this.videoCheckAttempts < 6) {
              this.videoCheckAttempts += 1;
              if (await visible(this.page.getByRole('button', {name: actions.cameraOff}))) {
                this.videoCheckedInCall = true;
              } else {
                const enableCamera = this.page.getByRole('button', {
                  name: /^(Turn on camera|Kamera einschalten|Kamera aktivieren)(?: \(.*\))?$/i,
                }).first();
                if (await visible(enableCamera)) {
                  await this.input.click(enableCamera).then(() => {
                    this.videoCheckedInCall = true;
                  }).catch(() => {});
                }
              }
            }
            if (this.videoCheckedInCall && !this.fullVideoChecked && this.fullVideoAttempts < 8) {
              this.fullVideoAttempts += 1;
              await this.ensureUncroppedSelfVideo();
            }
            if (!this.chatSent && this.chatAttempts < 8) {
              this.chatAttempts += 1;
              await this.sendChatIntro();
            }
            if (!this.rosterOpened && (this.chatSent || !this.bootstrap.chat_intro?.trim() || this.chatAttempts >= 3)) {
              this.rosterOpened = true;
              const toggle = this.page.getByRole('button', {
                name: /^(?:People|Participants|Show everyone|Alle anzeigen|Teilnehmer|Personen)(?:\b|\s|\d|$)/i,
              }).or(this.page.locator('[data-panel-id="1"]'))
                .and(this.page.locator(':not([aria-expanded="true"]):not([aria-pressed="true"])')).first();
              if (await visible(toggle)) {
                await this.input.click(toggle).catch(() => {});
              }
            } else if (this.rosterOpened && this.chatSent && this.bootstrap.chat_intro?.trim() && !this.chatRestored) {
              this.chatRestored = true;
              const chatToggle = this.page.getByRole('button', {
                name: /^(?:Chat with everyone|Mit allen chatten|Chat|Nachricht an alle|In-call messages|Nachrichten im Anruf)(?:\b|\s|\d|$)/i,
              }).or(this.page.locator('button[data-panel-id="2"]:not([aria-label*="Organisator" i]):not([aria-label*="organizer" i]):not([aria-label*="Host" i]):not([aria-label*="Gastgeber" i])'))
                .and(this.page.locator(':not([aria-expanded="true"]):not([aria-pressed="true"])')).first();
              if (await visible(chatToggle)) {
                await this.input.click(chatToggle).catch(() => {});
              }
            }
          } else {
            this.participation = 'waiting_admission';
          }
        }
      }
      if (matchedExitText && !this.exitLogged) {
        this.exitLogged = true;
        console.log('[meet-exit] ' + JSON.stringify({reason: this.reason, matched: matchedExitText}));
      }
    }
    return this.session.mergeInspectState(state, {
      participation: this.stopping ? 'ended' : this.participation,
      reason: this.reason || (this.participation === 'capturing' ? 'source_binding_unverified' : ''),
      stopped: Boolean(this.reason || this.stopping),
      drained: this.stopping ? this.drained : null,
    });
  }

  stop(reason: string) {
    return this.stopping ??= (async () => {
      this.drained = await this.session.stopAndDrain();
      if (!['removed', 'meeting_ended', 'admission_denied', 'prejoin_denied'].includes(reason)) {
        await this.dismissInfoDialog().catch(() => {});
        const leave = leaveButton(this.page);
        if (await visible(leave)) await this.input.click(leave.first()).catch(() => { this.reason = 'leave_unconfirmed'; });
      }
    })();
  }
}
