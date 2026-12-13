import * as crypto from 'crypto';
import { request } from '../http';
import { logger } from '../log';
import type { ExtractedStream } from './index';

const log = logger('VidHigh');

/** VidHigh — minochinos.com/embed/<code> redirige (301) vers
 *  callistanise.com/embed/<code>, qui redirige (302) vers
 *  vidhigh-play.com/<slug>. Le slug n'a rien à voir avec le code : seul le
 *  bout de la chaîne de redirections le donne.
 *
 *  La page est une application Vite vide. Son `/api/stream?s=<slug>` ne rend
 *  que le titre et l'habillage. Le lien de lecture vient d'un second appel,
 *  `/api/stream/tracking?c=<slug chiffré>`, qui répond 204 avec le lien signé
 *  dans l'en-tête `x-tracking` (ou, faute d'en-tête, `{ tracking }` en JSON).
 *
 *  Le chiffrement est un AES-128-CBC écrit en clair dans le bundle :
 *  - clé : le code hexadécimal de douze caractères Unicode mis bout à bout,
 *    tronqué à 32 chiffres (le numéro du jour qu'on y ajoute tombe après la
 *    troncature : il ne compte pas) ;
 *  - IV : même chose sur six emojis, suivis de l'hexa UTF-8 du nom d'hôte.
 *
 *  La réponse déchiffrée propose trois sources : `tiktok` et `tiktok_alt`
 *  servent des segments déguisés en PNG sur le CDN de TikTok, qu'un lecteur
 *  HLS ordinaire refuse. `hls` est un HLS normal (segments fMP4), c'est celui
 *  qu'on garde. */

const KEY_CHARS = ['𝕊', '𝔼', '𝕮', '𝚁', '𝔼', '𝚃', '𝓚', '𝓔', '𝓨', '𝟙', '𝟚', '𝟛'];
const SALT_CHARS = ['🔐', '🗝️', '🔑', '🚪', '🛡️', '⚡'];

const hexCodePoints = (chars: string[]) =>
  chars.map(c => c.codePointAt(0)!.toString(16)).join('');

export function vidhighKey(): Buffer {
  return Buffer.from(hexCodePoints(KEY_CHARS).slice(0, 32).padEnd(32, '0'), 'hex');
}

export function vidhighIv(host: string): Buffer {
  const hex = hexCodePoints(SALT_CHARS) + Buffer.from(host, 'utf8').toString('hex');
  return Buffer.from(hex.slice(0, 32).padEnd(32, '0'), 'hex');
}

export function vidhighEncrypt(text: string, host: string): string {
  const c = crypto.createCipheriv('aes-128-cbc', vidhighKey(), vidhighIv(host));
  return Buffer.concat([c.update(text, 'utf8'), c.final()]).toString('hex');
}

export function vidhighDecrypt(hex: string, host: string): string {
  const d = crypto.createDecipheriv('aes-128-cbc', vidhighKey(), vidhighIv(host));
  return Buffer.concat([d.update(Buffer.from(hex, 'hex')), d.final()]).toString('utf8');
}

/** Le lien HLS ordinaire de la réponse déchiffrée, s'il y en a un. */
export function hlsFromTracking(payload: any): string | null {
  const hls = payload?.stream?.hls;
  const url = typeof hls === 'string' ? hls : hls?.file ?? hls?.url;
  return typeof url === 'string' && /^https?:\/\//.test(url) ? url : null;
}

/** Renvoie les flux, une raison (chaîne) quand on sait pourquoi il n'y en a
 *  pas, ou null. `isDead` est la détection des pages « fichier supprimé »
 *  de l'appelant, pour relayer la phrase de l'hébergeur telle quelle. */
export async function extractVidHigh(
  embedUrl: string,
  _referer: string,
  isDead: (html: string) => string | null = () => null,
): Promise<ExtractedStream[] | string | null> {
  const page = await request(embedUrl, { timeoutMs: 12000 });
  if (page.status === 0) return 'hébergeur injoignable';

  let final: URL;
  try { final = new URL(page.url); } catch { return null; }
  const slug = final.pathname.split('/').pop() ?? '';
  const onPlayer = /\/assets\/index-[\w-]+\.js/.test(page.text) && /^[A-Za-z0-9]{6,}$/.test(slug);
  if (!onPlayer) {
    const dead = isDead(page.text);
    if (dead) return `fichier absent : « ${dead} »`;
    log.debug(`la chaîne de redirections n'aboutit pas au lecteur (${final.host})`);
    return null;
  }

  const host = final.host;
  const r = await request(
    `${final.origin}/api/stream/tracking?c=${vidhighEncrypt(slug, host)}&transport=body`,
    { headers: { Accept: 'application/json, text/plain, */*', Referer: final.href }, timeoutMs: 10000 },
  );
  let blob = r.headers?.get?.('x-tracking') ?? null;
  if (!blob && r.status === 200) blob = r.json<{ tracking?: string }>()?.tracking ?? null;
  if (!blob) {
    if (r.status === 404) return 'lecteur introuvable (fichier retiré ?)';
    log.debug(`pas de lien signé pour ${slug} (HTTP ${r.status})`);
    return null;
  }

  let payload: any;
  try {
    payload = JSON.parse(vidhighDecrypt(blob, host));
  } catch (e) {
    log.debug(`déchiffrement échoué pour ${slug}: ${e instanceof Error ? e.message : e}`);
    return 'réponse indéchiffrable (format VidHigh changé ?)';
  }

  const url = hlsFromTracking(payload);
  if (!url) return 'pas de source HLS ordinaire (seulement les segments déguisés de TikTok)';
  return [{ url, server: 'VidHigh', headers: { Referer: `${final.origin}/` } }];
}
