import {
  VIDEO_TILE_CATALOG,
  VIDEO_TILE_LOCALES,
  type VideoTileLocale,
  type VideoTileLocaleStrings,
} from './video-tile-locales.js';

export {VIDEO_TILE_LOCALES, type VideoTileLocale};

export type VideoTileCopy = VideoTileLocaleStrings & {
  locale: VideoTileLocale;
  isEn: boolean;
};

const LOCALE_SET = new Set<string>(VIDEO_TILE_LOCALES);

const LOCALE_ALIASES: Record<string, VideoTileLocale> = {
  tl: 'fil',
  tagalog: 'fil',
  filipino: 'fil',
  'zh-hk': 'yue',
  'zh-yue': 'yue',
  cantonese: 'yue',
  'zh-cn': 'zh',
  'zh-sg': 'zh',
  'zh-tw': 'zh',
  'zh-hans': 'zh',
  'zh-hant': 'zh',
  cmn: 'zh',
  mandarin: 'zh',
  chinese: 'zh',
  in: 'id',
  farsi: 'fa',
  persian: 'fa',
};

export function normalizeVideoTileLocale(raw: string | null | undefined): VideoTileLocale {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-');
  if (!cleaned) return 'de';
  if (LOCALE_SET.has(cleaned)) return cleaned as VideoTileLocale;
  if (cleaned in LOCALE_ALIASES) return LOCALE_ALIASES[cleaned];
  const base = cleaned.split('-')[0];
  if (LOCALE_SET.has(base)) return base as VideoTileLocale;
  if (base in LOCALE_ALIASES) return LOCALE_ALIASES[base];
  return 'de';
}

export function buildVideoTileCopy(locale: string): VideoTileCopy {
  const resolved = normalizeVideoTileLocale(locale);
  return {
    locale: resolved,
    isEn: resolved === 'en',
    ...VIDEO_TILE_CATALOG[resolved],
  };
}
