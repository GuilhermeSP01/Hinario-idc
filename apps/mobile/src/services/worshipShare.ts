import { log, reportError } from '@hinario/observability';
import { Capacitor } from '@capacitor/core';
import { copyTextToClipboard } from '@/services/shareHymn';
import legacyHymnIds from './legacyWorshipHymnIds.json';

const LEGACY_SEED_VERSION = 0x01;
const ID_SEED_VERSION = 0x02;
const MAX_LEGACY_HYMNS = 100;
const HYMN_ID = /^(?:[0-9]{3,}|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;
export const WEB_SHARE_BASE_URL = 'https://hinario-idc.web.app/';
export const APP_DEEP_LINK_BASE_URL = 'hinarioidc://culto';

/**
 * Calcula um checksum CRC-16 (CCITT-FALSE) de 16 bits para validar
 * offline se a seed não foi corrompida ou truncada.
 */
function computeCrc16(bytes: Uint8Array): number {
  let crc = 0xffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= (bytes[i]! << 8) & 0xffff;
    for (let bit = 0; bit < 8; bit++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc & 0xffff;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(base64Url: string): Uint8Array | null {
  try {
    const cleaned = base64Url.trim().replace(/-/g, '+').replace(/_/g, '/');
    if (!cleaned || /[^A-Za-z0-9+/=]/.test(cleaned)) {
      return null;
    }
    const padLen = (4 - (cleaned.length % 4)) % 4;
    const padded = cleaned + '='.repeat(padLen);
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Versão 2: byte de versão, IDs ASCII separados por vírgulas e CRC-16.
 * IDs são strings para preservar tanto os zeros iniciais quanto os UUIDs.
 */
export function encodeWorshipSeed(hymnIds: string[]): string {
  const ids = [...new Set(hymnIds)];
  if (!ids.length || !ids.every((id) => HYMN_ID.test(id))) {
    throw new Error('Invalid hymn IDs in worship list');
  }

  const payload = new TextEncoder().encode(ids.join(','));
  const bytes = new Uint8Array(1 + payload.length + 2);
  bytes[0] = ID_SEED_VERSION;
  bytes.set(payload, 1);
  const checksumOffset = bytes.length - 2;
  const crc = computeCrc16(bytes.subarray(0, checksumOffset));
  new DataView(bytes.buffer).setUint16(checksumOffset, crc);
  return bytesToBase64Url(bytes);
}

export type DecodedWorshipSeed = { ids: string[]; missingLegacyNumbers: number };

export function decodeWorshipSeed(seed: string): DecodedWorshipSeed | null {
  const bytes = base64UrlToBytes(seed);
  if (!bytes || bytes.length < 6) return null;

  const checksumOffset = bytes.length - 2;
  const view = new DataView(bytes.buffer);
  if (computeCrc16(bytes.subarray(0, checksumOffset)) !== view.getUint16(checksumOffset)) {
    return null;
  }

  if (bytes[0] === ID_SEED_VERSION) {
    const ids = new TextDecoder().decode(bytes.subarray(1, checksumOffset)).split(',');
    if (!ids.every((id) => HYMN_ID.test(id))) return null;
    return { ids: [...new Set(ids)], missingLegacyNumbers: 0 };
  }

  const count = bytes[1]!;
  if (bytes[0] !== LEGACY_SEED_VERSION || count < 1 || count > MAX_LEGACY_HYMNS ||
      checksumOffset !== 2 + count * 2) return null;

  const numbers = new Set<number>();
  for (let index = 0; index < count; index++) {
    const number = view.getUint16(2 + index * 2);
    if (number === 0) return null;
    numbers.add(number);
  }

  // A seed v1 não inclui a versão do catálogo. Use o mapa da release 3,
  // que estava vigente na migração, mesmo quando o número atual mudou.
  const byNumber: Readonly<Partial<Record<number, string>>> = legacyHymnIds;
  const ids = [...numbers].flatMap((number) => {
    const id = byNumber[number];
    return id === undefined ? [] : [id];
  });
  return { ids, missingLegacyNumbers: numbers.size - ids.length };
}

/**
 * Gera o link de compartilhamento de acordo com o ambiente de execução:
 * - No aplicativo nativo (Capacitor): gera o deep link `hinarioidc://culto?c=<seed>` para abrir o app.
 * - No navegador web: gera o link `https://hinario-idc.web.app/?c=<seed>`.
 */
export function buildWorshipShareUrl(seed: string): string {
  const encoded = encodeURIComponent(seed);
  if (Capacitor.isNativePlatform()) {
    return `${APP_DEEP_LINK_BASE_URL}?c=${encoded}`;
  }
  return `${WEB_SHARE_BASE_URL}?c=${encoded}`;
}

export function buildWorshipShareMessage(hymnIds: string[]): {
  seed: string;
  url: string;
  text: string;
} {
  const seed = encodeWorshipSeed(hymnIds);
  const url = buildWorshipShareUrl(seed);
  const text = `Acompanhe os hinos do culto no Hinário IDC: ${url}`;
  return { seed, url, text };
}

/**
 * Extrai o parâmetro `c` (ou `culto`) de uma URL completa ou query string.
 */
export function extractWorshipSeedFromUrl(rawUrlOrSearch: string): string | null {
  if (!rawUrlOrSearch) return null;
  try {
    if (rawUrlOrSearch.startsWith('?')) {
      const params = new URLSearchParams(rawUrlOrSearch);
      return params.get('c') || params.get('culto');
    }
    const parsed = new URL(rawUrlOrSearch);
    return parsed.searchParams.get('c') || parsed.searchParams.get('culto');
  } catch {
    const match = rawUrlOrSearch.match(/[?&](?:c|culto)=([^&#]+)/);
    return match?.[1] ? decodeURIComponent(match[1]) : null;
  }
}

/**
 * Copia apenas o link do culto para a área de transferência.
 */
export async function copyWorshipLink(hymnIds: string[]): Promise<boolean> {
  const { url } = buildWorshipShareMessage(hymnIds);
  try {
    await copyTextToClipboard(url);
    return true;
  } catch (error) {
    reportError('share.failed', error, { kind: 'worship' });
    return false;
  }
}

/**
 * Compartilha o link do culto usando o menu nativo do dispositivo (quando disponível)
 * ou copia para a área de transferência.
 */
export async function shareOrCopyWorshipService(
  hymnIds: string[]
): Promise<'shared' | 'copied' | 'cancelled'> {
  const { text } = buildWorshipShareMessage(hymnIds);

  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
    try {
      await navigator.share({
        title: 'Culto — Hinário IDC',
        text,
      });
      return 'shared';
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return 'cancelled';
      }
      log('share.fallback', { kind: 'worship' });
    }
  }

  try {
    await copyTextToClipboard(text);
    return 'copied';
  } catch (error) {
    reportError('share.failed', error, { kind: 'worship' });
    return 'cancelled';
  }
}
