import {validCsi} from './chat-commands.js';
import {isProtobufSubmessage} from './rtp-sources.js';

export type ProtobufScanResult = {
  ints: number[];
  strings: string[];
  fields: string[];
  submessages: Uint8Array[];
  jsonMatched: boolean;
};

export function unwrapJsonPayloadText(text: string): string | null {
  let trimmed = text.replace(/^\)\]\}'\s*/, '').replace(/^\d+:+/, '').trim();
  if (trimmed.startsWith('POST ') || trimmed.startsWith('HTTP/')) {
    const bodyIdx = trimmed.indexOf('\r\n\r\n');
    if (bodyIdx !== -1) trimmed = trimmed.slice(bodyIdx + 4).trim();
  }
  if (!trimmed || trimmed.length > 262144 || (trimmed[0] !== '{' && trimmed[0] !== '[')) {
    return null;
  }
  return trimmed;
}

export function scanProtobufFields(
  bytes: Uint8Array,
  depth: number,
  tryJson: (text: string) => boolean,
): ProtobufScanResult {
  const ints: number[] = [];
  const strings: string[] = [];
  const fields: string[] = [];
  const submessages: Uint8Array[] = [];
  let jsonMatched = false;

  if (depth > 8 || bytes.byteLength < 2 || bytes.byteLength > 262144) {
    return {ints, strings, fields, submessages, jsonMatched};
  }

  let offset = 0;
  let tags = 0;
  const readVarint = (): number | null => {
    let result = 0;
    let shift = 0;
    while (offset < bytes.byteLength && shift < 64) {
      const b = bytes[offset++];
      result += (b & 0x7f) * 2 ** shift;
      if ((b & 0x80) === 0) return result;
      shift += 7;
    }
    return null;
  };

  while (offset < bytes.byteLength && tags < 512) {
    const tag = readVarint();
    if (tag === null || tag <= 0) break;
    const fieldNo = Math.floor(tag / 8);
    const wireType = tag & 7;
    if (fieldNo < 1 || fieldNo > 536870911) break;
    tags++;
    if (depth === 0 && fields.length < 32) {
      fields.push(`${fieldNo}:${wireType}`);
    }
    if (wireType === 0) {
      const val = readVarint();
      if (val === null) break;
      if (validCsi(val) && val >= 100 && ints.length < 32) ints.push(val);
    } else if (wireType === 1) {
      if (offset + 8 > bytes.byteLength) break;
      offset += 8;
    } else if (wireType === 5) {
      if (offset + 4 > bytes.byteLength) break;
      const val = new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, true);
      offset += 4;
      if (validCsi(val) && val > 0 && ints.length < 32) ints.push(val);
    } else if (wireType === 2) {
      const len = readVarint();
      if (len === null || len < 0 || offset + len > bytes.byteLength) break;
      const slice = bytes.subarray(offset, offset + len);
      offset += len;
      if (len > 0 && len <= 65536 && (slice[0] === 0x7b || slice[0] === 0x5b)) {
        const decoded = new TextDecoder('utf-8', {fatal: false}).decode(slice);
        if (tryJson(decoded)) {
          jsonMatched = true;
          continue;
        }
      }
      if (depth < 8 && len >= 2 && isProtobufSubmessage(slice)) {
        submessages.push(slice);
        continue;
      }
      if (len > 0 && len <= 200) {
        const decoded = new TextDecoder('utf-8', {fatal: false}).decode(slice);
        if (!decoded.includes('\ufffd') && /^[\x20-\x7e\u00a0-\ufffc]+$/.test(decoded)) {
          const trimmed = decoded.trim();
          if (/^\d{3,10}$/.test(trimmed)) {
            const num = Number(trimmed);
            if (validCsi(num) && num >= 100 && ints.length < 32) ints.push(num);
          } else if (trimmed) {
            strings.push(trimmed);
          }
        }
      } else if (depth < 8 && len > 200) {
        submessages.push(slice);
      }
    } else {
      break;
    }
  }

  return {ints, strings, fields, submessages, jsonMatched};
}

export function isProtobufNameCandidate(
  value: string,
  isDeviceId: (s: string) => boolean,
  excludeA?: string | null,
  excludeB?: string | null,
): boolean {
  return (
    value !== excludeA &&
    value !== excludeB &&
    !isDeviceId(value) &&
    value.length >= 2 &&
    value.length <= 120 &&
    !/^\d+$/.test(value) &&
    !/https?:\/\/|googleusercontent\.com/i.test(value) &&
    !/^(?:spaces\/|devices\/|collections\/|conferenceRecords\/|users\/|FID$)/i.test(value) &&
    !/^(?:audio|video|application|text|image)\/[a-z0-9.+-]+$/i.test(value) &&
    !/^[a-z]{2}(?:-[A-Z]{2})?$/.test(value) &&
    !/^[A-Za-z0-9+/=_-]{20,}$/.test(value)
  );
}

export async function decompressPayload(
  bytes: Uint8Array,
  format: 'gzip' | 'deflate',
): Promise<Uint8Array | null> {
  if (typeof DecompressionStream !== 'function') return null;
  try {
    const ds = new DecompressionStream(format);
    const writer = ds.writable.getWriter();
    void writer.write(new Uint8Array(bytes)).catch(() => {});
    void writer.close().catch(() => {});
    const reader = ds.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (total <= 262144) {
      const {done, value} = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      total += value.byteLength;
    }
    if (!total || total > 262144) return null;
    const out = new Uint8Array(total);
    let pos = 0;
    for (const c of chunks) {
      out.set(c, pos);
      pos += c.byteLength;
    }
    return out;
  } catch {
    return null;
  }
}
