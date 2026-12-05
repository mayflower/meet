import type {Frame, Locator, Page} from 'playwright';
import {readSystemScreenText} from './browser.js';
import {BrowserCaptureSession} from './capture-session.js';
import {MeetError} from './meet.js';
import type {VideoTilePatch} from './video-tile.js';

export type WebexBrowserBootstrap = {provider: 'webex'; meeting_id: string; attempt_id: string;
  meeting_url: string; deadline: string; lobby_timeout_seconds: number;
  empty_room_timeout_seconds?: number; chat_intro?: string | null;
  enable_keyframes?: boolean;
  invited_by: string | null; invited_by_name: string | null; meeting_title: string | null;
  default_locale: string; asr_language?: string;
  webex_browser: {display_name: string}};

// Webex's join-service page embeds the web meeting client at this exact origin.
// Do not interact with arbitrary login, help or advertisement frames.
export class WebexBrowser {
  private readonly session: BrowserCaptureSession;
  private stopping?: Promise<void>;
  private reason = '';
  private joined = false;
  private inCall = false;
  private chatSent = false;
  private chatAttempts = 0;
  private videoCheckedInCall = false;
  private videoCheckAttempts = 0;
  private rosterOpened = false;
  private drained: boolean | null = null;

  constructor(private readonly page: Page, private readonly bootstrap: WebexBrowserBootstrap,
    api: string, credential: string, workerId: string, assets?: URL) {
    this.session = new BrowserCaptureSession(
      page, 'webex', bootstrap, api, credential, workerId,
      reason => { this.reason = reason; }, assets, () => this.frame(),
    );
  }

  private frame(): Frame | undefined {
    const frames = this.page.frames().filter(frame =>
      /^https:\/\/web\.webex\.com\/(?:meeting|guest-join-meeting)(?:[?#]|$)/.test(frame.url()) &&
      !frame.url().includes('preload=true'));
    return frames[frames.length - 1];
  }

  private async click(button: Locator) {
    await button.waitFor({state: 'visible', timeout: 10000});
    if (!await button.isEnabled()) throw new MeetError('webex_action_disabled');
    // Webex custom elements in the cross-origin client accept DOM activation.
    // Each join step below also verifies its resulting visible state.
    await button.evaluate(element => (element as HTMLElement).click());
  }

  async prepare() {
    await this.session.prepare();
  }

  async updateVideoTile(patch: VideoTilePatch) {
    await this.session.updateVideoTile(patch);
  }

  async join() {
    const until = Date.now() + 60000;
    while (Date.now() < until && !this.stopping) {
      const candidate = this.frame();
      if (candidate && await candidate.getByRole('textbox', {name: /^(Name|Your name|Ihr Name)$/i}).isVisible().catch(() => false)) {
        break;
      }
      const joinBrowser = this.page.locator('#broadcom-center-right, #push_download_join_by_browser')
        .or(this.page.getByRole('button', {
          name: /^(Join from (?:this|your) browser|Join from browser|Über diesen Browser beitreten|Im Browser beitreten)$/i,
        }));
      if (await joinBrowser.first().isVisible().catch(() => false)) {
        await joinBrowser.first().evaluate(el => (el as HTMLElement).click()).catch(() => {});
        await new Promise(resolve => setTimeout(resolve, 1000));
        continue;
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    if (this.stopping) return;
    const frame = this.frame();
    if (!frame) throw new MeetError('webex_frame_missing');
    const name = frame.getByRole('textbox', {name: /^(Name|Your name|Ihr Name)$/i});
    await name.waitFor({state: 'visible', timeout: 60000});
    await this.session.initialize();
    for (const label of [/^(Reject|Ablehnen)$/i,
      /^(Continue without microphone and camera|Ohne Mikrofon und Kamera fortfahren)$/i,
      /^(Continue without microphone|Ohne Mikrofon fortfahren)$/i]) {
      const button = frame.getByRole('button', {name: label});
      if (await button.isVisible()) {
        await this.click(button);
        await button.waitFor({state: 'hidden', timeout: 5000});
      }
    }
    await name.fill(this.bootstrap.webex_browser.display_name);
    // Outbound microphone must visibly be muted before requesting admission.
    const unmutedMic = frame.getByRole('button', {
      name: /^(?:Your )?microphone is currently unmuted|^Mute microphone|^(?:Ihr )?Mikrofon.*nicht stummgeschaltet|^Mikrofon stummschalten/i,
    });
    if (await unmutedMic.first().isVisible().catch(() => false)) {
      await this.click(unmutedMic.first()).catch(() => {});
    }
    await frame.getByRole('button', {name: /^(?:Your )?microphone is currently muted|^(?:Ihr )?Mikrofon(?!.*\bnicht\b).*stummgeschaltet/i})
      .waitFor({state: 'visible', timeout: 10000});
    // Enable virtual live-transcript camera if Webex started with video disabled (best-effort).
    const enableVideo = frame.getByRole('button', {
      name: /^Sending video is currently disabled|^(?:Senden von )?Video.*deaktiviert|^Start (?:my )?video|^(?:Eigenes )?Video starten/i,
    });
    if (await enableVideo.first().isVisible().catch(() => false)) {
      await this.click(enableVideo.first()).catch(() => {});
    }
    if (await frame.evaluate(() => [...(window.wortlautMeetReceivers?.connections ?? [])]
      .some(pc => pc.getSenders().some(sender => {
        const track = sender.track as (MediaStreamTrack & {__wortlautVirtualVideo?: boolean}) | null;
        if (!track || track.readyState !== 'live' || !track.enabled) return false;
        return track.kind === 'audio' || !track.__wortlautVirtualVideo;
      }))).catch(() => false)) {
      throw new MeetError('webex_sending_device_active');
    }
    if (this.stopping) return;
    const join = frame.getByRole('button', {name: /^(?:Join meeting(?:\s|$)|Meeting\b.*beitreten)/i});
    await this.click(join);
    this.joined = true;
  }

  private async sendChatIntro(frame: Frame) {
    const text = this.bootstrap.chat_intro?.trim();
    if (!text) {
      this.chatSent = true;
      return;
    }
    try {
      const chatBox = frame.getByRole('textbox', {
        name: /write a message|send a message|enter message|nachricht.*eingeben|nachricht.*schreiben|chat/i,
      }).or(frame.locator('textarea[placeholder*="message" i], textarea[placeholder*="Nachricht" i]'));
      if (!await chatBox.first().isVisible().catch(() => false)) {
        const chatToggle = frame.getByRole('button', {
          name: /^(?:Chat|Open chat|Show chat|Chat öffnen|Chatbereich öffnen|Chat anzeigen)(?:\b|\s|$)/i,
        }).and(frame.locator(':not([aria-expanded="true"]):not([aria-pressed="true"])')).first();
        if (!await chatToggle.isVisible().catch(() => false)) return;
        await this.click(chatToggle).catch(() => {});
        await chatBox.first().waitFor({state: 'visible', timeout: 2500}).catch(() => {});
      }
      if (!await chatBox.first().isVisible().catch(() => false)) return;
      await chatBox.first().fill(text, {timeout: 2500});
      await chatBox.first().press('Enter', {timeout: 2000}).catch(() => {});
      this.chatSent = true;
    } catch { /* chat intro is non-critical */ }
  }

  async inspect() {
    const frame = this.frame();
    const state = await frame?.evaluate(() => window.wortlautMeet?.inspect()).catch(() => undefined);
    if (state?.reason) this.reason = state.reason;
    const sysText = await readSystemScreenText(frame);
    const hasLeave = Boolean(frame && await frame.getByRole('button', {
      name: /^(Leave meeting|Leave|Meeting verlassen|Meeting verlassen oder Meeting für alle beenden|Verlassen)(?:\s|$)/i,
    }).first().isVisible().catch(() => false));
    let participation = 'joining';
    if (!this.inCall && /waiting for (?:the )?host|host.*(?:let you in|admit)|wait.*lobby|in the lobby|Lobby des Meetings|bis der Host Sie einlässt|Warten.*(?:Gastgeber|Host)/i.test(sysText)) {
      participation = 'waiting_admission';
    } else if (!/Verbindung wird hergestellt|Connecting/i.test(sysText) && this.joined && frame && hasLeave) {
      this.inCall = true;
      participation = 'capturing';
      if (!this.videoCheckedInCall && this.videoCheckAttempts < 6) {
        this.videoCheckAttempts += 1;
        const stopVideo = frame.getByRole('button', {
          name: /^Stop video|^Video beenden|^Sending video is currently enabled|^(?:Senden von )?Video(?!.*\bdeaktiviert\b).*aktiviert/i,
        }).first();
        if (await stopVideo.isVisible().catch(() => false)) {
          this.videoCheckedInCall = true;
        } else {
          const enableVideo = frame.getByRole('button', {
            name: /^Sending video is currently disabled|^(?:Senden von )?Video.*deaktiviert|^Start (?:my )?video|^(?:Eigenes )?Video starten/i,
          }).first();
          if (await enableVideo.isVisible().catch(() => false)) {
            await this.click(enableVideo).then(() => {
              this.videoCheckedInCall = true;
            }).catch(() => {});
          }
        }
      }
      if (!this.chatSent && this.chatAttempts < 8) {
        this.chatAttempts += 1;
        await this.sendChatIntro(frame);
      }
      if (!this.rosterOpened && (this.chatSent || !this.bootstrap.chat_intro?.trim() || this.chatAttempts >= 3)) {
        this.rosterOpened = true;
        const toggle = frame.getByRole('button', {
          name: /^(?:Participants|Show participants|Open participants|People|Teilnehmer|Teilnehmer anzeigen|Teilnehmerbereich öffnen|Personen)(?:\b|\s|$)/i,
        }).and(frame.locator(':not([aria-expanded="true"]):not([aria-pressed="true"])')).first();
        if (await toggle.isVisible().catch(() => false)) {
          await this.click(toggle).catch(() => {});
        }
      }
    }
    if (participation !== 'capturing') {
      if (/meeting (?:has )?ended|Meeting.*beendet/i.test(sysText)) this.reason = 'meeting_ended';
      if (/host.*denied|not allowed to join|Beitritt.*abgelehnt/i.test(sysText)) this.reason = 'admission_denied';
    }
    return this.session.mergeInspectState(state, {
      participation: this.stopping ? 'ended' : participation,
      reason: this.reason,
      stopped: Boolean(this.stopping || this.reason),
      drained: this.drained,
    });
  }

  stop(reason: string) {
    return this.stopping ??= (async () => {
      this.reason ||= reason === 'normal' ? '' : reason;
      const frame = this.frame();
      this.drained = await this.session.stopAndDrain(frame);
      const leave = frame?.getByRole('button', {
        name: /^(Leave meeting|Leave|Meeting verlassen|Meeting verlassen oder Meeting für alle beenden|Verlassen)(?:\s|$)/i,
      }).first();
      if (leave && await leave.isVisible()) {
        await this.click(leave).catch(() => {});
        const confirmLeave = frame?.getByRole('button', {name: /^(Leave meeting|Meeting verlassen)$/i}).first();
        if (confirmLeave && await confirmLeave.isVisible().catch(() => false)) {
          await this.click(confirmLeave).catch(() => {});
        }
      }
    })();
  }
}
