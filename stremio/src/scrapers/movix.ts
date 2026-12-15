import { cached } from '../cache';
import { getJson, getText, origin } from '../http';
import { logger } from '../log';
import { audioLabel, toIso639_2 } from '../lang';
import { pickBest, pickByKeywords } from '../match';
import { extractEmbed, withBudget } from '../extractors';
import { recordFailure } from '../failures';
import type { MediaRequest, RawStream, Scraper } from '../types';

/** movix — agrégateur keyé TMDB : son API expose une dizaine de sondes qui
 *  interrogent chacune un site tiers (french-stream, wiflix, purstream,
 *  cpasmal…) et rendent des liens de lecteurs. C'est la source la plus
 *  rentable du lot, et la seule qui n'a besoin d'aucun rapprochement par
 *  titre : l'identifiant Stremio suffit.
 *
 *  Le domaine tourne ; movix.online publie l'adresse courante. */

const log = logger('Movix');

/** Les chemins des sondes ci-dessous viennent du site lui-même : ce sont les
 *  appels de ses pages de lecture (chunks WatchMovie / WatchTv du bundle,
 *  relevés le 2026-11-15). Le backend ouvert qui servait de référence
 *  (`movixcorp/MovixOpenSource`) a été retiré de GitHub par une plainte DMCA
 *  le 2026-09-23. Ne jamais les deviner : `/api/films/download/:id` a
 *  longtemps été écrit `/api/movies/...` ici, et répondait 404 en silence.
 *
 *  Sources volontairement NON branchées, et pourquoi :
 *   - `/api/darkiworld/*` : des liens de téléchargement, pas des flux ; il faut
 *     un identifiant darkiworld qu'on n'a pas, et la route se défend
 *     explicitement des robots.
 *   - `/api/ftv/*` (France TV) : recherche floue par titre sur un catalogue de
 *     replay disjoint de TMDB — « Squid Game » y ramène « Space Game ».
 *   - `POST /api/swiftflow/mp4/resolve` : exige un jeton Turnstile.
 *   - `/api/extract-supervideo` : l'extracteur Supervideo/Dropload du site
 *     vit sur un service koyeb aujourd'hui éteint (« No active service »).
 *   - `iframe_src` des sondes TMDB et IMDB : lecteurvideo.com répond 403 (lien
 *     signé pour le site), frvideosrc.co est un agrégateur qu'on ne lit pas.
 *     Les relever ne ferait qu'allonger le journal des échecs. */
const DISCOVERY_URL = 'https://movix.online/';
const FALLBACK_DOMAIN = 'movix.chat';
const DOMAIN_TTL_MS = 60 * 60 * 1000;

/** Hébergeurs écartés avant même d'être tentés, pour ne pas user le budget du
 *  scraper sur des liens qui n'aboutiront pas.
 *
 *  Cette liste est un piège : elle fige un constat. Le jour où un extracteur
 *  apprend à lire un de ces hôtes, elle continue de le jeter — en silence, et
 *  sans qu'aucun log ne dise qu'on vient de perdre un flux. `kakaflix` et
 *  `coflix` y ont figuré alors qu'ils étaient devenus lisibles (VOE, Byse,
 *  embedseek), et coûtaient deux flux par film.
 *
 *  D'où la règle : chaque entrée porte SA raison, et toute raison qui ne tient
 *  plus sort de la liste. On n'y met que ce qui ne peut pas marcher — jamais
 *  « on ne sait pas encore faire », puisque le chemin générique, lui, saura
 *  peut-être. Le diagnostic des extracteurs (page morte, 403, captcha) rend
 *  déjà les échecs lisibles : les écarter d'avance ne fait gagner que du temps,
 *  pas de la clarté. */
const ECARTES: Array<{ motif: RegExp; raison: string }> = [
  { motif: /\bveev\.\w+/i, raison: 'attestation canvas/WebGL' },
  { motif: /\b(?:listeamed|sandratableother)\.\w+/i, raison: 'interstitiel publicitaire' },
  { motif: /\b(?:younetu|netu|hqq)\.\w+/i, raison: 'hébergeur fermé' },
  { motif: /\buptostream\.link/i, raison: 'domaine à vendre (hébergeur fermé)' },
  { motif: /\b1\.multiup\.us/i, raison: 'domaine parqué (redirige vers ww19.multiup.us)' },
  { motif: /\b(?:upvid\.co|tromcloud\.com|sequoia\.lol)\b/i, raison: 'domaine abandonné, repris par une régie publicitaire' },
  { motif: /\buptobox\.link/i, raison: 'le domaine n\'existe plus' },
  // Lecteurs de la sonde TMDB (« Omega » sur le site) : chaque page est une
  // vérification de sécurité Cloudflare avant tout lecteur.
  { motif: /\bemmmmbed\.\w+/i, raison: 'Turnstile (captcha Cloudflare) devant chaque lecteur' },
  { motif: /\bfembed\.com/i, raison: 'ne répond plus, coûte un délai plein' },
];

export function ecarte(url: string): string | null {
  return ECARTES.find(e => e.motif.test(url))?.raison ?? null;
}

async function currentDomain(): Promise<string> {
  return cached('movix:domain', async () => {
    const html = await getText(DISCOVERY_URL);

    // 1) Le canonical est la source la plus fiable — sauf quand il pointe la
    //    page de redirection elle-même.
    const canonical = html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']https?:\/\/([^/"']+)/i)?.[1]
      ?? html.match(/<link[^>]+href=["']https?:\/\/([^/"']+)[^>]+rel=["']canonical["']/i)?.[1];
    if (canonical && !canonical.includes('movix.online')) {
      log.debug(`domaine via canonical: ${canonical}`);
      return canonical;
    }

    // 2) Sinon, le premier lien movix.<tld> de la page qui n'est ni la page
    //    de redirection ni un lien Telegram.
    for (const m of html.matchAll(/href=["']https?:\/\/(movix\.[a-z0-9.-]+)\//gi)) {
      const candidate = m[1]!;
      if (candidate !== 'movix.online' && !/telegram|t\.me/.test(candidate)) {
        log.debug(`domaine via lien: ${candidate}`);
        return candidate;
      }
    }

    log.warn(`domaine introuvable, repli sur ${FALLBACK_DOMAIN}`);
    return FALLBACK_DOMAIN;
  }, { ttlMs: DOMAIN_TTL_MS });
}

/** Temps laissé à un lecteur, selon ce que la collecte des liens a déjà pris.
 *
 *  Movix rend ses flux en un seul lot : un unique lecteur qui traîne retient
 *  tous les autres, et passé le budget du scraper (25 s) le lot ENTIER est
 *  jeté. C'est arrivé en décembre 2026 — un hôte muet et un hôte lent
 *  suffisaient à ne plus rien rendre, sur tous les titres. */
export function budgetLecteur(ecouleMs: number): number {
  return Math.max(2000, Math.min(9000, 21_000 - ecouleMs));
}

interface Link {
  url: string;
  language: string;
  quality: string;
  /** Site qui a fourni le lien — affiché pour situer la provenance. */
  via: string;
  /** Page d'où le lecteur a été relevé. Plusieurs hébergeurs vérifient le
   *  Referer et refusent un lien réclamé au nom d'un autre site. */
  referer?: string;
}

/** Accumulateur de liens : normalise la langue et la qualité, et
 *  dédoublonne. Les sondes rendent des formes très différentes, c'est ici
 *  qu'elles se rejoignent. */
export class LinkSet {
  private readonly seen = new Set<string>();
  private readonly parents = new Map<string, string>();
  readonly links: Link[] = [];
  /** Flux déjà jouables, rendus tels quels par l'API. KissKH ne donne pas un
   *  lien de lecteur mais un manifeste et ses sous-titres : il n'a rien à
   *  faire dans `links`, qui ne transporte qu'une URL. */
  readonly ready: RawStream[] = [];
  readonly countByVia: Record<string, number> = {};

  /** Déclare la page d'où proviennent les liens d'un site, quand l'API la
   *  donne. À appeler avant les `add` de la même sonde. */
  parent(via: string, pageUrl: unknown): void {
    if (typeof pageUrl !== 'string') return;
    const o = origin(pageUrl);
    if (o) this.parents.set(via, `${o}/`);
  }

  add(url: unknown, language?: unknown, quality?: unknown, via = 'movix'): void {
    if (typeof url !== 'string' || !url.startsWith('http')) return;
    // Marqueur d'épisode absent côté movix : un lecteur qui ne lira rien.
    if (url.includes('void.mp4')) return;
    if (this.seen.has(url)) return;

    this.seen.add(url);
    this.links.push({
      url,
      language: audioLabel(String(language ?? '')),
      quality: normalizeQuality(String(quality ?? '')),
      via,
      referer: this.parents.get(via),
    });
    this.countByVia[via] = (this.countByVia[via] ?? 0) + 1;
  }
}

function normalizeQuality(raw: string): string {
  const q = raw.toUpperCase();
  if (q.includes('4K') || q.includes('2160')) return '4K';
  if (q.includes('1080')) return '1080p';
  if (q.includes('720')) return '720p';
  if (q.includes('480')) return '480p';
  return 'HD';
}

/** Identifiant interne movix, nécessaire à la sonde « Direct ». Les autres
 *  sondes travaillent directement avec l'id TMDB. */
async function internalId(domain: string, tmdbId: string, title: string): Promise<string | null> {
  return cached(`movix:id:${tmdbId}`, async () => {
    const data = await getJson<any>(`https://api.${domain}/api/search?title=${encodeURIComponent(title)}`);
    const hit = (data?.results ?? []).find((r: any) => String(r?.tmdb_id) === String(tmdbId));
    return hit ? String(hit.id) : null;
  }, { shouldCache: v => v !== null });
}

export interface Probe {
  name: string;
  /** null = la sonde ne couvre pas ce type de contenu. */
  url(): string | null;
  collect(json: any, out: LinkSet): void;
}

/** Les sondes de l'API movix. Chacune parle le dialecte du site qu'elle
 *  interroge : la forme des réponses n'est pas homogène, d'où un `collect`
 *  par sonde plutôt qu'un parseur unique. */
export function probes(domain: string, req: MediaRequest, movixId: string | null): Probe[] {
  const api = (p: string) => `https://api.${domain}${p}`;
  const isTv = req.type === 'series';
  const id = req.tmdbId;
  const s = req.season ?? 1;
  const e = req.episode ?? 1;

  return [
    {
      name: 'Direct',
      // `/api/films/...` et non `/api/movies/...` : l'API monte cette route
      // sous « films ». La sonde répondait 404 sur chaque film.
      url: () => !movixId ? null : isTv
        ? api(`/api/series/download/${movixId}/season/${s}/episode/${e}`)
        : api(`/api/films/download/${movixId}`),
      collect: (j, out) => (j?.sources ?? []).forEach((x: any) =>
        out.add(x?.m3u8 ?? x?.src, x?.language, x?.quality, 'movix')),
    },
    {
      // KissKH rend un manifeste HLS et ses sous-titres, pas un lecteur : rien
      // à extraire, le flux est prêt. Il répond 202 le temps de résoudre en
      // arrière-plan — on ne réessaie pas, ce serait au budget du scraper.
      name: 'KissKH',
      url: () => isTv
        ? api(`/api/kisskh/tv/${id}?season=${s}&episode=${e}`)
        : api(`/api/kisskh/movie/${id}`),
      collect: (j, out) => {
        const subtitles = (j?.subtitles ?? [])
          .map((t: any) => ({ lang: toIso639_2(String(t?.lang ?? t?.label ?? '')), url: t?.proxyUrl ?? t?.sourceUrl }))
          .filter((t: any) => typeof t.url === 'string' && t.url.startsWith('http'));

        for (const src of j?.sources ?? []) {
          if (typeof src?.url !== 'string' || !src.url.startsWith('http')) continue;
          out.ready.push({
            url: src.url,
            quality: normalizeQuality(String(src?.quality ?? '')),
            language: audioLabel('VOSTFR'),
            server: `${src?.label ?? 'KissKH'} (kisskh)`,
            container: src?.type === 'hls' || src.url.includes('.m3u8') ? 'hls' : 'mp4',
            subtitles: subtitles.length > 0 ? subtitles : undefined,
          });
        }
      },
    },
    {
      // Voirdrama ne connaît que les séries asiatiques : un 404 y est la
      // réponse normale pour tout le reste, pas un incident.
      name: 'Voirdrama',
      url: () => !isTv ? null : api(`/api/drama/tv/${id}?season=${s}&episode=${e}`),
      collect: (j, out) => (j?.data ?? []).forEach((p: any) =>
        out.add(p?.link, 'VOSTFR', null, 'voirdrama')),
    },
    {
      name: 'TMDB',
      url: () => isTv ? api(`/api/tmdb/tv/${id}?season=${s}&episode=${e}`) : api(`/api/tmdb/movie/${id}`),
      collect: (j, out) => {
        const links = isTv ? j?.current_episode?.player_links : j?.player_links;
        (links ?? []).forEach((p: any) => out.add(p?.decoded_url, p?.language, p?.quality, 'tmdb'));
      },
    },
    {
      name: 'Purstream',
      url: () => isTv ? api(`/api/purstream/tv/${id}/stream?season=${s}&episode=${e}`) : api(`/api/purstream/movie/${id}/stream`),
      collect: (j, out) => (j?.sources ?? []).forEach((x: any) => out.add(x?.url, x?.name, null, 'purstream')),
    },
    {
      name: 'Fstream',
      url: () => isTv ? api(`/api/fstream/tv/${id}/season/${s}`) : api(`/api/fstream/movie/${id}`),
      collect: (j, out) => {
        out.parent('french-stream', j?.search?.bestMatch?.link);
        if (isTv) {
          const ep = j?.episodes?.[String(e)];
          forEachLangGroup(ep?.languages, (lang, p) => out.add(p?.url, lang, p?.quality, 'french-stream'));
        } else {
          forEachLangGroup(j?.players ?? j?.languages, (lang, p) =>
            out.add(p?.url, lang === 'Default' ? 'VF' : lang, p?.quality, 'french-stream'));
        }
      },
    },
    {
      name: 'Wiflix',
      url: () => isTv ? api(`/api/wiflix/tv/${id}/${s}`) : api(`/api/wiflix/movie/${id}`),
      collect: (j, out) => {
        // wiflix change d'enseigne (cinestream.info aujourd'hui) : l'API dit
        // laquelle, la coder en dur serait déjà faux.
        out.parent('wiflix', j?.wiflix_url);
        if (isTv) {
          forEachLangGroup(j?.episodes?.[String(e)], (lang, p) => out.add(p?.url, lang, null, 'wiflix'));
        } else {
          (j?.players?.vf ?? []).forEach((p: any) => out.add(p?.url, 'VF', null, 'wiflix'));
          (j?.players?.vostfr ?? []).forEach((p: any) => out.add(p?.url, 'VOSTFR', null, 'wiflix'));
          forEachLangGroup(j?.links, (lang, p) => out.add(p?.url, lang, null, 'wiflix'));
        }
      },
    },
    {
      name: 'Cpasmal',
      url: () => isTv ? api(`/api/cpasmal/tv/${id}/${s}/${e}`) : api(`/api/cpasmal/movie/${id}`),
      collect: (j, out) => forEachLangGroup(j?.links, (lang, p) => out.add(p?.url, lang, null, 'cpasmal')),
    },
    {
      name: 'Links',
      url: () => isTv ? api(`/api/links/tv/${id}?season=${s}&episode=${e}`) : api(`/api/links/movie/${id}`),
      collect: (j, out) => {
        if (!j?.success) return;
        const rows = Array.isArray(j.data) ? j.data : j.data ? [j.data] : [];
        for (const row of rows) {
          for (const link of row?.links ?? []) {
            out.add(typeof link === 'string' ? link : link?.url, 'VF', null, 'movix');
          }
        }
      },
    },
    {
      name: '1jour1film',
      url: () => isTv ? api(`/api/j1f/tv/${id}/season/${s}`) : api(`/api/j1f/movie/${id}`),
      collect: (j, out) => collectPlayers(j, isTv ? e : null, '1jour1film', out),
    },
    {
      name: 'SwiftFlow',
      url: () => isTv ? api(`/api/swiftflow/tv/${id}/season/${s}`) : api(`/api/swiftflow/movie/${id}`),
      collect: (j, out) => collectPlayers(j, isTv ? e : null, 'swiftflow', out),
    },
    {
      name: 'IMDB',
      url: () => isTv ? api(`/api/imdb/tv/${id}`) : api(`/api/imdb/movie/${id}`),
      collect: (j, out) => {
        if (!isTv) {
          // Films : { player_links: [{ player: 'Dropload', link, is_hd }] }.
          (j?.player_links ?? []).forEach((p: any) => out.add(p?.link, null, null, 'imdb'));
          return;
        }
        const season = j?.series?.[0]?.seasons?.find((x: any) => String(x?.number) === String(s));
        const ep = season?.episodes?.find((x: any) => String(x?.number) === String(e));
        forEachLangGroup(ep?.versions, (lang, v) => {
          (v?.players ?? []).forEach((p: any) => out.add(p?.link, lang, null, 'imdb'));
        });
      },
    },
  ];
}

/** 1jour1film et SwiftFlow partagent leur forme : `players: { vf, vostfr }`
 *  pour un film, `episodes: { "<n>": { vf, vostfr } }` pour une saison. */
function collectPlayers(j: any, episode: number | null, via: string, out: LinkSet): void {
  const groups = episode == null ? j?.players : j?.episodes?.[String(episode)];
  forEachLangGroup(groups, (lang, p) => out.add(p?.url, lang, null, via));
}

/** Frembed : un lecteur keyé TMDB, que le site interroge sur son propre
 *  domaine. Le domaine tourne et sa valeur courante est publiée dans un dépôt
 *  de configuration ; l'API `public/v1` dit si le contenu est disponible, et
 *  le lecteur est alors `film.php` / `serie.php`.
 *
 *  Quand son API rame (500 « Request Timeout » au bout de 30 s, observé le
 *  2026-11-15), elle ne doit retenir personne : délai court, sonde qui tourne
 *  à côté des extractions (voir `resolve`), et mise à l'écart pendant
 *  FREMBED_PAUSE_MS après un silence — seule la première requête paie. */
const FREMBED_CONFIG = 'https://raw.githubusercontent.com/kingofthrone73-dotcom/frembed-config/main/config.json';
const FREMBED_FALLBACK = 'https://frembed.shop';
const FREMBED_TIMEOUT_MS = 2500;
const FREMBED_PAUSE_MS = 10 * 60 * 1000;
let frembedPausedUntil = 0;

async function frembedBase(): Promise<string> {
  return cached('movix:frembed:domain', async () => {
    const cfg = await getJson<any>(FREMBED_CONFIG, { timeoutMs: FREMBED_TIMEOUT_MS });
    const base = [cfg?.main, cfg?.backup].find((u: unknown) => typeof u === 'string' && /^https?:\/\//.test(u));
    return String(base ?? FREMBED_FALLBACK).replace(/\/+$/, '');
  }, { ttlMs: DOMAIN_TTL_MS });
}

async function collectFrembed(req: MediaRequest, out: LinkSet): Promise<void> {
  if (Date.now() < frembedPausedUntil) {
    log.debug('sonde Frembed: en pause (API muette récemment)');
    return;
  }
  const base = await frembedBase();
  const isTv = req.type === 'series';
  const s = req.season ?? 1;
  const e = req.episode ?? 1;
  const check = isTv
    ? `${base}/api/public/v1/tv/${req.tmdbId}?sa=${s}&epi=${e}`
    : `${base}/api/public/v1/movies/${req.tmdbId}`;
  const json = await getJson<any>(check, { timeoutMs: FREMBED_TIMEOUT_MS, retries: 0 });
  if (!json) {
    // Pas de JSON = API en panne ou trop lente, pas « contenu absent ».
    frembedPausedUntil = Date.now() + FREMBED_PAUSE_MS;
    log.debug(`sonde Frembed: API muette, en pause ${FREMBED_PAUSE_MS / 60000} min`);
    return;
  }
  if (json.status !== 200 || !json.result) {
    log.debug('sonde Frembed: contenu indisponible');
    return;
  }
  out.parent('frembed', `${base}/`);
  out.add(isTv
    ? `${base}/api/serie.php?id=${req.tmdbId}&sa=${s}&epi=${e}`
    : `${base}/api/film.php?id=${req.tmdbId}`, 'VF', null, 'frembed');
  log.debug('sonde Frembed: 1 lecteur');
}

/** Parcourt un objet { langue: [entrées] } sans supposer sa forme exacte —
 *  les sondes renvoient tantôt un tableau, tantôt un objet par langue. */
function forEachLangGroup(obj: any, fn: (lang: string, item: any) => void): void {
  if (!obj || typeof obj !== 'object') return;
  for (const [lang, value] of Object.entries(obj)) {
    if (Array.isArray(value)) value.forEach(item => fn(lang, item));
    else if (value && typeof value === 'object') fn(lang, value);
  }
}

/** Sonde anime : movix indexe l'anime à part, par titre, avec une
 *  numérotation qui peut être absolue. */
async function collectAnime(domain: string, req: MediaRequest, out: LinkSet): Promise<void> {
  // Variantes de titre : movix indexe l'anime sous des orthographes
  // inconstantes (avec/sans espaces, titre avant le deux-points).
  const base = req.title.trim();
  const candidates = [...new Set([
    base,
    req.originalTitle?.trim(),
    base.replace(/\s+/g, ''),
    base.includes(':') ? base.split(':')[0]!.trim() : undefined,
  ].filter((x): x is string => Boolean(x)))];

  let animes: any[] = [];
  for (const title of candidates) {
    const url = `https://api.${domain}/anime/search/${encodeURIComponent(title)}?includeSeasons=true&includeEpisodes=true`;
    const parsed = await getJson<any>(url);
    const data = Array.isArray(parsed) ? parsed : (parsed?.data ?? parsed?.results ?? []);
    if (Array.isArray(data) && data.length > 0) {
      animes = data;
      log.debug(`anime trouvé sous « ${title} »`);
      break;
    }
  }
  if (animes.length === 0) return;

  // L'index anime est cherché par titre, donc il peut rendre autre chose que
  // ce qu'on demande. Prendre le premier résultat sans rien vérifier, c'est
  // exactement le travers que `match.ts` existe pour éviter.
  const named = animes.map(a => ({
    title: String(a?.name ?? ''),
    extraTitles: String(a?.alternative_names_string ?? '')
      .split(',').map(t => t.trim()).filter(Boolean),
    raw: a,
  }));
  const picked = pickBest(named, { aliases: req.aliases })
    ?? pickByKeywords(named, req.aliases);

  if (!picked) {
    log.debug(`index anime: aucun des ${animes.length} résultats ne correspond à « ${req.title} »`);
    return;
  }
  const anime = picked.item.raw;

  const links = req.type === 'movie'
    ? movieLinks(anime, req)
    : episodeLinks(anime, req);

  for (const group of links ?? []) {
    for (const player of group?.players ?? []) {
      out.add(player, group?.language, null, 'movix-anime');
    }
  }
}

/** Un film est rangé dans une saison nommée « Film », avec un unique épisode
 *  d'index 1. Le rapprochement saison+épisode ne peut donc rien en tirer : il
 *  cherche la saison 1 et un numéro d'épisode qu'une demande de film n'a pas,
 *  et l'anime était trouvé pour rien. */
function movieLinks(anime: any, req: MediaRequest): any {
  const seasons: any[] = anime?.seasons ?? [];
  const films = seasons.filter(s => /\bfilms?\b/i.test(String(s?.name ?? '')));

  // Chaque épisode d'une saison « Film » est un film ; ailleurs, une fiche qui
  // n'a qu'un seul épisode en tout EST le film.
  const total = seasons.reduce((n, s) => n + (s?.episodes?.length ?? 0), 0);
  const pool = films.length > 0
    ? films.flatMap(s => (s?.episodes ?? []).map((e: any) => ({ season: s, ep: e })))
    : total === 1
      ? seasons.flatMap(s => (s?.episodes ?? []).map((e: any) => ({ season: s, ep: e })))
      : [];

  if (pool.length === 0) {
    log.debug(`index anime: aucun film sur « ${anime?.name} » (${seasons.length} saison(s))`);
    return null;
  }
  if (pool.length === 1) return pool[0]!.ep?.streaming_links ?? null;

  // Plusieurs films sur la fiche : le libellé doit trancher, sinon on ne rend
  // rien plutôt que de servir un autre film de la même franchise.
  const best = pickByKeywords(
    pool.map(x => ({ title: `${x.season?.name ?? ''} ${x.ep?.name ?? ''}`.trim(), raw: x })),
    req.aliases,
  );
  if (!best) {
    log.debug(`index anime: ${pool.length} films, aucun ne correspond à « ${req.title} »`);
    return null;
  }
  return best.item.raw.ep?.streaming_links ?? null;
}

/** Deux rapprochements en un seul passage : saison+épisode d'un côté,
 *  position absolue de l'autre. Le premier prime quand il existe. */
function episodeLinks(anime: any, req: MediaRequest): any {
  let absIndex = 0;
  let exact: any = null;
  let absolute: any = null;

  for (const season of anime?.seasons ?? []) {
    const sNum = Number(String(season?.name ?? '').match(/\d+/)?.[0] ?? 0);
    for (const ep of season?.episodes ?? []) {
      absIndex++;
      if (sNum === (req.season ?? 1) && ep?.index === req.episode) exact = ep?.streaming_links;
      if (req.absoluteEpisode && absIndex === req.absoluteEpisode) absolute = ep?.streaming_links;
    }
  }

  return exact ?? absolute ?? null;
}

async function resolve(req: MediaRequest): Promise<RawStream[]> {
  const debut = Date.now();
  const domain = await currentDomain();
  const movixId = await internalId(domain, req.tmdbId, req.title);
  const out = new LinkSet();

  // Les sondes sont indépendantes : une qui tombe ne doit pas retenir les
  // autres, d'où le Promise.all sur des tâches qui avalent leurs erreurs.
  const runStandard = async () => {
    await Promise.all(probes(domain, req, movixId).map(async probe => {
      const url = probe.url();
      if (!url) return;
      // Les deux compteurs, sinon une sonde qui ne rend que des flux prêts
      // (KissKH) s'annonce à « 0 lien » alors qu'elle vient d'en donner un.
      const avant = out.links.length;
      const avantPrets = out.ready.length;
      try {
        const json = await getJson<any>(url);
        if (json) probe.collect(json, out);
        const liens = out.links.length - avant;
        const prets = out.ready.length - avantPrets;
        log.debug(`sonde ${probe.name}: ${liens} lien(s)${prets > 0 ? ` + ${prets} flux prêt(s)` : ''}`);
      } catch (e) {
        log.debug(`sonde ${probe.name}: ${e instanceof Error ? e.message : e}`);
      }
    }));
  };

  // Frembed ne dépend pas de l'API movix et peut être lent : il remplit son
  // propre ensemble, et n'est attendu qu'à la fin, pendant que les liens des
  // autres sondes sont déjà en cours d'extraction. Il ne lève jamais.
  const fb = new LinkSet();
  const frembedTask = collectFrembed(req, fb).catch(e =>
    log.debug(`sonde Frembed: ${e instanceof Error ? e.message : e}`));

  if (req.anime === true) {
    // Un anime a des chances des deux côtés : on interroge en parallèle.
    await Promise.all([runStandard(), collectAnime(domain, req, out)]);
  } else {
    await runStandard();
    if (out.links.length === 0) {
      log.debug('aucun lien standard — tentative via l\'index anime');
      await collectAnime(domain, req, out);
    }
  }

  if (out.links.length > 0) log.debug(`${out.links.length} lien(s) bruts: ${JSON.stringify(out.countByVia)}`);

  // Ce qu'on affiche dans le journal des échecs pour retrouver le cas.
  const title = `${req.title}${req.year ? ` (${req.year})` : ''}`
    + (req.type === 'series' ? ` S${req.season ?? 1}E${req.episode ?? 1}` : '');

  const extractLinks = async (links: Link[]): Promise<RawStream[]> => {
    const usable = links.filter(l => {
      const raison = ecarte(l.url);
      if (raison) {
        log.debug(`hébergeur écarté (${raison}): ${l.url}`);
        recordFailure({ url: l.url, kind: 'ecarte', reason: raison, source: `Movix · ${l.via}`, title });
        return false;
      }
      return true;
    });

    const resolved = await Promise.all(usable.map(async link => {
      // Un lien déjà direct n'a pas besoin d'extracteur, ni de headers : il est
      // servi tel quel au lecteur, sans passer par le proxy.
      if (/\.(m3u8|mp4)(\?|$)/i.test(link.url)) {
        return [{
          url: link.url,
          quality: link.quality,
          language: link.language,
          server: `direct (${link.via})`,
          container: link.url.includes('.m3u8') ? ('hls' as const) : ('mp4' as const),
        }];
      }

      const ctx = { source: `Movix · ${link.via}`, title };
      const streams = await withBudget(extractEmbed(link.url, link.referer ?? `https://${domain}/`, ctx),
        budgetLecteur(Date.now() - debut), link.url, ctx);
      return streams.map(s => ({
        url: s.url,
        quality: link.quality,
        language: link.language,
        server: `${s.server} (${link.via})`,
        headers: s.headers,
        container: s.url.includes('.m3u8') ? ('hls' as const) : ('mp4' as const),
      }));
    }));
    return resolved.flat();
  };

  const [main, frembed] = await Promise.all([
    extractLinks(out.links),
    frembedTask.then(() => extractLinks(fb.links)),
  ]);

  // Les flux prêts (KissKH) comptent même sans aucun lien de lecteur : avant,
  // l'absence de liens faisait rendre une liste vide et les jetait.
  if (out.links.length + fb.links.length + out.ready.length === 0) log.debug(`aucun lien pour tmdb ${req.tmdbId}`);
  return [...out.ready, ...main, ...frembed];
}

export const movix: Scraper = {
  id: 'movix',
  name: 'Movix',
  language: 'French',
  supports: ['movie', 'series'],
  resolve,
};
