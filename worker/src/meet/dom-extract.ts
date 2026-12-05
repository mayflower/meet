import {UI_CHROME_TEXT_RE, validCsi} from './chat-commands.js';

const MEET_PRESENTATION_SUFFIX_RE =
  /\s*(?:\((?:Presentation|Präsentation)\)|['’]s\s+presentation|\s+is\s+presenting|\s+präsentiert)\s*$/i;

const TILE_OWNER_SELECTOR =
  '[data-participant-id], [data-requested-participant-id], [data-member-id], ' +
  '[data-endpoint-id], [data-user-id], .participants-li[data-participants-row]';

const MATERIAL_ICON_RE = /material-icons|google-symbols|google-material-icons/i;

const ICON_LIGATURE_RE =
  /^(devices|mic|mic_off|mic_none|more_vert|keep|keep_off|keep_outline|push_pin|frame_person|visual_effects|volume_up|volume_off|present_to_all|screen_share|stop_screen_share|zoom_in|open_in_new|open_in_full)$/i;

const ZOOM_SHARE_BANNER_PATTERNS = [
  /You are viewing\s+(.+?)(?:['’]s|s)\s+screen/i,
  /Viewing\s+(.+?)(?:['’]s|s)\s+screen/i,
  /Sie sehen den Bildschirm von\s+(.+?)(?:\s*$|[.!|])/i,
  /(.+?)\s+(?:is sharing|shared)\s+(?:their\s+)?screen/i,
  /(.+?)\s+gibt\s+(?:den\s+)?Bildschirm\s+frei/i,
];

export function extractDomParticipantName(el: Element): string | null {
  const cleanCandidate = (raw: string): string | null => {
    const stripped = raw.replace(MEET_PRESENTATION_SUFFIX_RE, '').trim();
    return stripped && stripped.length >= 2 && stripped.length <= 120 && stripped !== 'fixture'
      ? stripped
      : null;
  };
  for (const attr of ['data-participant-name', 'data-self-name', 'data-display-name']) {
    const val = el.getAttribute(attr)?.trim();
    if (val && val.length <= 200 && val !== 'fixture') return cleanCandidate(val) ?? val;
  }
  if (el.getAttribute('data-cid') === 'calling-participant-stream') {
    const tidName = el.getAttribute('data-tid')?.trim();
    if (
      tidName &&
      tidName.length <= 200 &&
      !/^(?:calling-|video-|stage-|roster-|share-)/i.test(tidName)
    ) {
      return cleanCandidate(tidName) ?? tidName;
    }
  }
  if (el.getAttribute('role') === 'listitem') {
    const aria = el.getAttribute('aria-label')?.trim();
    const cleanedAria = aria ? cleanCandidate(aria) : null;
    if (cleanedAria) return cleanedAria;
  }
  if (el.hasAttribute('data-participants-row') || el.classList.contains('participants-li')) {
    const displayNameEl = el.querySelector('.participants-item__display-name');
    const rawDisplay = (
      displayNameEl?.textContent ||
      el.getAttribute('aria-label')?.split(',')[0] ||
      ''
    ).trim();
    const cleaned = rawDisplay
      .replace(/\s*\((?:Host|Co-host|Gastgeber|Co-Gastgeber|Me|Ich)\)\s*$/i, '')
      .trim();
    if (cleaned && cleaned.length >= 2 && cleaned.length <= 120 && cleaned !== 'fixture') {
      return cleaned;
    }
  }
  const belongsToTile = (node: Element): boolean => {
    const owner = node.closest(TILE_OWNER_SELECTOR);
    return !owner || owner === el;
  };
  const subCandidates = el.querySelectorAll(
    '[data-participant-name], [data-self-name], [data-display-name], ' +
      '[data-tid="roster-person-name"], [data-tid="video-tile-name"], ' +
      '.participants-item__display-name, ' +
      '[class*="participant-name"], [class*="participantName"], [class*="displayName"], [class*="nameplate"]',
  );
  for (const sub of Array.from(subCandidates).slice(0, 16)) {
    if (!belongsToTile(sub)) continue;
    const attrVal = (
      sub.getAttribute('data-participant-name') ||
      sub.getAttribute('data-self-name') ||
      sub.getAttribute('data-display-name') ||
      sub.textContent ||
      ''
    ).trim();
    if (attrVal && attrVal.length <= 200 && attrVal !== 'fixture') {
      return cleanCandidate(attrVal) ?? attrVal;
    }
  }
  for (const np of Array.from(el.querySelectorAll('.notranslate, [jsslot]')).slice(0, 16)) {
    if (
      !belongsToTile(np) ||
      np.children.length > 0 ||
      np.closest('button') ||
      np.closest('[role="tooltip"]')
    ) {
      continue;
    }
    const cls = typeof np.className === 'string' ? np.className : '';
    if (MATERIAL_ICON_RE.test(cls)) continue;
    const txt = (np.textContent || '').trim();
    if (
      txt &&
      !UI_CHROME_TEXT_RE.test(txt) &&
      !/^\d{1,2}:\d{2}(?::\d{2})?$/.test(txt) &&
      !ICON_LIGATURE_RE.test(txt)
    ) {
      const cleaned = cleanCandidate(txt);
      if (cleaned) return cleaned;
    }
  }
  for (const child of Array.from(el.querySelectorAll('span, div, p')).slice(0, 64)) {
    if (
      !belongsToTile(child) ||
      child.children.length > 0 ||
      child.closest('button') ||
      child.closest('[role="tooltip"]') ||
      child.closest('[aria-hidden="true"]')
    ) {
      continue;
    }
    const cls = child.className || '';
    if (typeof cls === 'string' && MATERIAL_ICON_RE.test(cls)) continue;
    const txt = (child.textContent || '').trim();
    if (
      txt &&
      txt.length >= 2 &&
      txt.length <= 120 &&
      txt !== 'fixture' &&
      !UI_CHROME_TEXT_RE.test(txt) &&
      !/^\d{1,2}:\d{2}(?::\d{2})?$/.test(txt) &&
      !ICON_LIGATURE_RE.test(txt)
    ) {
      return cleanCandidate(txt) ?? txt;
    }
  }
  return null;
}

export function parseAttrCsi(raw: string | null): number | null {
  if (!raw || !/^\d+$/.test(raw.trim())) return null;
  const num = Number(raw.trim());
  return validCsi(num) ? num : null;
}

export function extractZoomShareBannerPresenter(
  doc: Document,
): {presenterId: string | null; presenterName: string | null} | null {
  const banners = doc.querySelectorAll(
    '.sharee-sharing-indicator__tip, [class*="sharee-sharing-indicator"], ' +
      '[class*="share-info"], [class*="sharing-banner"], [class*="view-sharing"], ' +
      '[aria-label*="screen" i], [aria-label*="Bildschirm" i]',
  );
  for (const banner of Array.from(banners).slice(0, 32)) {
    const candidates = [banner.getAttribute('aria-label') ?? '', banner.textContent ?? ''];
    for (const raw of candidates) {
      const cleaned = raw.trim().replace(/\s+/g, ' ');
      if (!cleaned || cleaned.length > 240) continue;
      for (const pat of ZOOM_SHARE_BANNER_PATTERNS) {
        const m = pat.exec(cleaned);
        if (m?.[1]) {
          const name = m[1]
            .replace(/\s*\((?:Host|Co-host|Gastgeber|Co-Gastgeber|Organizer|Organisator)\)\s*$/i, '')
            .trim();
          if (name && name.length <= 200) {
            return {presenterId: null, presenterName: name};
          }
        }
      }
    }
  }
  return null;
}
