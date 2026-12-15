import { request, origin, absolute } from '../http';
import { logger } from '../log';
import type { ExtractedStream } from './index';

const log = logger('Moviez');

/** Moviez (api.moviez.ac) — le lecteur maison de French-Stream, indexé par
 *  identifiant TMDB : `/<tmdb>` pour un film, `/serie/<tmdb>/<s>/<e>?lang=vf`
 *  pour un épisode.
 *
 *  La page porte `window.P2 = {"lang":…,"t":"<jeton de 15 min>"}` et son
 *  script, en clair, rend ce jeton à `POST /api/v2/stream` pour recevoir le
 *  manifeste. Rien d'autre n'est exigé, et le manifeste se lit sans Referer.
 *
 *  Elle est LENTE : de 5 à 30 s pour arriver, sans rapport avec le titre. On
 *  la laisse donc finir au-delà du budget d'un lecteur : trop tard pour la
 *  requête en cours, mais le résultat est mémorisé pour la suivante. */
const PAGE_TIMEOUT_MS = 30_000;

export function moviezToken(html: string): string | null {
  return html.match(/\bP2\s*=\s*\{[^<]*?"t"\s*:\s*"([^"]+)"/)?.[1] ?? null;
}

/** Rend une phrase quand la page dit elle-même pourquoi il n'y a rien. */
export async function extractMoviez(embedUrl: string, referer: string): Promise<ExtractedStream | string | null> {
  const page = await request(embedUrl, { headers: { Referer: referer }, timeoutMs: PAGE_TIMEOUT_MS, retries: 0 });
  if (page.status === 0) return 'hébergeur injoignable (réseau coupé ou délai dépassé)';
  if (/Encodage en cours/i.test(page.text)) return 'encodage en cours chez l\'hébergeur, à réessayer plus tard';

  const token = moviezToken(page.text);
  const host = origin(page.url);
  if (!token || !host) return null;

  const res = await request(`${host}/api/v2/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Referer: page.url },
    body: JSON.stringify({ t: token }),
  });
  const hls = res.json<{ hls?: unknown }>()?.hls;
  if (typeof hls !== 'string' || !hls) {
    log.debug(`pas de manifeste pour ${embedUrl} (HTTP ${res.status})`);
    return `l'API ne rend pas de manifeste (HTTP ${res.status})`;
  }
  return { url: absolute(hls, host), server: 'Moviez', headers: {} };
}
