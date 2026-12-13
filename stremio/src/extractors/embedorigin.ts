import { getText, origin } from '../http';
import { logger } from '../log';
import type { ExtractedStream } from './index';

const log = logger('StreamOrigin');

/** Stream Origin (embedorigin.cc, streamorigin.cc) — une application Next.js.
 *
 *  Depuis décembre 2026, la page /e/<code> porte elle-même ses données de
 *  lecture dans `<script id="so-play" type="application/json">` :
 *    { data: { file_code, hls, mp4, ad, … } } ou { error: "…" }
 *  (l'ancienne API /app/v1/play/<code> répond 404). Tant qu'on n'a pas cliqué
 *  sur lecture, `hls` et `mp4` sont vides et `ad` porte un jeton : le clic
 *  redemande la même page avec ?ad=<jeton>, et c'est cette réponse qui contient
 *  le manifeste. On rejoue ce clic, rien d'autre : pas de captcha, pas de
 *  chiffrement, le jeton est donné en clair à tout visiteur.
 *  Ses segments sont servis par le CDN de TikTok, déguisés en images (un en-tête
 *  PNG de 70 octets), mais le manifeste déclare chaque segment par
 *  EXT-X-BYTERANGE à partir de l'octet 70 : le lecteur saute l'en-tête de
 *  lui-même. Le manifeste se lit sans Referer.
 *
 *  Reconnu au chemin et au domaine : la page ne se distingue de rien d'autre
 *  avant l'exécution de son JS. */

export function isEmbedOriginUrl(url: string): boolean {
  return /^https?:\/\/(?:www\.)?(?:embedorigin|streamorigin)\.[a-z]+\/(?:e|d|v)\/[a-z0-9]{8,}/i.test(url);
}

export function embedOriginCode(url: string): string | null {
  return url.match(/\/(?:e|d|v)\/([a-z0-9]{8,})/i)?.[1] ?? null;
}

export interface StreamOriginPlay {
  file_code?: string;
  title?: string;
  hls?: string;
  mp4?: string;
  /** Jeton du clic sur lecture, quand `hls` et `mp4` sont encore vides. */
  ad?: string;
  subtitles?: Array<{ url?: string; label?: string; lang?: string }>;
  message?: string;
}

/** Données de lecture écrites dans la page (`<script id="so-play">`). Pure,
 *  pour être testée sans réseau. `error` : la phrase du site quand il refuse
 *  (« Video embed restricted… », « This video cannot be played »). */
export function parsePlayPage(html: string): { data: StreamOriginPlay | null; error?: string } | null {
  const m = html.match(/<script[^>]*\bid=["']so-play["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!m) return null;
  try {
    const j = JSON.parse(m[1]!);
    if (!j || typeof j !== 'object') return null;
    return {
      data: j.data && typeof j.data === 'object' ? j.data as StreamOriginPlay : null,
      error: typeof j.error === 'string' ? j.error : undefined,
    };
  } catch {
    return null;
  }
}

/** Ce que la réponse donne à lire : HLS d'abord, MP4 sinon. */
export function streamsFromPlay(data: StreamOriginPlay | null, pageOrigin: string): ExtractedStream[] {
  if (!data) return [];
  const out: ExtractedStream[] = [];
  const headers = { Referer: `${pageOrigin}/` };
  if (typeof data.hls === 'string' && /^https?:\/\//.test(data.hls)) {
    out.push({ url: data.hls, server: 'StreamOrigin', headers });
  }
  if (typeof data.mp4 === 'string' && /^https?:\/\//.test(data.mp4)) {
    out.push({ url: data.mp4, server: 'StreamOrigin MP4', headers });
  }
  return out;
}

/** Rend les flux, ou la raison du refus (`string`) quand le site en donne une. */
export async function extractEmbedOrigin(
  embedUrl: string,
  referer?: string,
): Promise<ExtractedStream[] | string | null> {
  const code = embedOriginCode(embedUrl);
  const host = origin(embedUrl);
  if (!code || !host) return null;
  const page = `${host}/e/${code}`;

  let play = parsePlayPage(await getText(page, { headers: referer ? { Referer: referer } : {} }));
  const token = play?.data && !play.data.hls && !play.data.mp4 ? play.data.ad : undefined;
  if (token) {
    play = parsePlayPage(await getText(`${page}?ad=${encodeURIComponent(token)}`, { headers: { Referer: page } }));
  }
  const out = streamsFromPlay(play?.data ?? null, host);
  if (out.length === 0) {
    const why = play?.error ?? play?.data?.message;
    log.debug(`rien à lire pour ${code}${why ? ` (${why})` : ''}`);
    return why ? String(why) : null;
  }
  return out;
}
