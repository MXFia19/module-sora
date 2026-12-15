import { getText, request, origin, absolute } from '../http';
import { cached } from '../cache';
import { logger } from '../log';
import { recordFailure, hostOf } from '../failures';
import type { FailureContext } from '../failures';
import { unpackAll, findMediaUrl, declaredHlsLinks, firstAlive } from './unpack';
import { extractEmbed4me, resolveEmbedseek } from './embed4me';
import { extractUqload } from './uqload';
import { extractEmbedOrigin } from './embedorigin';
import { extractVidHigh } from './vidhigh';
import { extractMoviez } from './moviez';
import { enPanne, noterSilence, noterReponse } from './panne';
import { extractFsvid, decodeFsvid } from './fsvid';
import { extractByse, isBysePage, byseFailure } from './byse';
import { extractHgCloud, isHgCloudPage } from './hgcloud';
import { extractBlinkflux, isBlinkfluxPage } from './blinkflux';
import { extractFirestream, isFirestreamPage } from './firestream';
import { extractVidsonic } from './vidsonic';
import { extractXshotcok } from './xshotcok';
import {
  extractVoe, extractStreamtape, extractSendvid, extractVidmoly, extractSibnet, decodeVoe,
} from './voe';
import { extractYourUpload, extractMailru, extractVidara, extractLulustream, luluEmbedUrl } from './misc';

const log = logger('Extract');

export interface ExtractedStream {
  url: string;
  /** Nom de l'hébergeur, pour l'affichage. */
  server: string;
  /** Headers exigés à la lecture — c'est eux qui déclenchent le proxy. */
  headers: Record<string, string>;
}

/** Table des hébergeurs. Chaque entrée : comment reconnaître le lien, et
 *  comment en tirer l'URL. Ajouter un hébergeur = ajouter une ligne, et les
 *  trois scrapers anime en profitent d'un coup — c'est tout l'intérêt d'avoir
 *  sorti ça des modules, où le même VOE était recopié quatre fois. */
interface Host {
  name: string;
  match: RegExp;
  /** Un hébergeur peut rendre plusieurs variantes (Mail.ru publie ses
   *  qualités séparément) : le tableau évite de choisir à sa place. */
  extract(embedUrl: string, referer: string): Promise<ExtractedStream | ExtractedStream[] | null>;
  /** Adresse actuelle du lecteur quand les sources citent un domaine mort
   *  (luluvdo.com -> lplaygo.com) : le repli générique lit celle-là, sinon il
   *  ne rapporte que « injoignable » au lieu de ce que dit la vraie page. */
  canonical?(embedUrl: string): string;
}

/** Un extracteur nommé qui SAIT pourquoi il n'y a rien à lire (fichier retiré,
 *  lecteur refusé) le dit en jetant celle-ci : la raison va telle quelle au
 *  journal des échecs, et le repli générique — qui n'en apprendrait pas plus —
 *  n'est pas tenté. */
export class NoStream extends Error {}

const HOSTS: Host[] = [
  {
    name: 'VOE',
    match: /voe\.sx|voe\.network|\bvoe\b|lancewhosedifficult/i,
    async extract(embedUrl, referer) {
      const url = await extractVoe(embedUrl, referer);
      return url ? { url, server: 'VOE', headers: { Referer: embedUrl } } : null;
    },
  },
  {
    name: 'Streamtape',
    match: /streamtape/i,
    async extract(embedUrl, referer) {
      const url = await extractStreamtape(embedUrl, referer);
      return url ? { url, server: 'Streamtape', headers: { Referer: 'https://streamtape.com/' } } : null;
    },
  },
  {
    name: 'Vidmoly',
    match: /vidmoly/i,
    async extract(embedUrl) {
      const url = await extractVidmoly(embedUrl);
      return url ? { url, server: 'Vidmoly', headers: { Referer: 'https://vidmoly.biz/' } } : null;
    },
  },
  {
    name: 'Sendvid',
    match: /sendvid/i,
    async extract(embedUrl, referer) {
      const url = await extractSendvid(embedUrl, referer);
      return url ? { url, server: 'Sendvid', headers: { Referer: embedUrl } } : null;
    },
  },
  {
    name: 'Sibnet',
    match: /sibnet\.ru/i,
    async extract(embedUrl) {
      const url = await extractSibnet(embedUrl);
      return url ? { url, server: 'Sibnet', headers: { Referer: embedUrl } } : null;
    },
  },
  {
    name: 'Lplayer',
    match: /lplayer|embed4me|embedseek|neocine|seekplayer|flemmix|p2pstream|upns?\.(?:pro|live|one)|\.upn\.one/i,
    async extract(embedUrl) {
      // Depuis novembre 2026 la famille ne sert plus la vidéo elle-même :
      // /api/public/resolve renvoie vers un autre lecteur (turboembed.com
      // aujourd'hui), qu'on confie au reste de la chaîne. On le demande
      // d'abord : l'ancienne API ne répond plus que « Cannot GET /api/ ».
      //
      // Un membre de la famille peut être hors service d'une façon qui coûte
      // cher : lpayer.embed4me.com se redirige vers lui-même en 308 à l'infini
      // et son API ne répond plus (36 s perdues par lien). Sa page se lit sans
      // suivre les redirections, en une fraction de seconde : on le constate là.
      const pageUrl = embedUrl.replace(/#.*$/, '');
      const page = await request(pageUrl, { redirect: 'manual', timeoutMs: 8000, retries: 0 });
      if (page.status === 0) throw new NoStream('hébergeur injoignable (réseau coupé ou délai dépassé)');
      const loc = page.headers.get('location');
      if (page.status >= 300 && page.status < 400 && loc && absolute(loc, pageUrl) === pageUrl) {
        throw new NoStream(`le lecteur se redirige vers lui-même (HTTP ${page.status} en boucle) : hors service`);
      }
      const hop = await resolveEmbedseek(embedUrl);
      if (hop?.gone) throw new NoStream(`fichier retiré (« ${hop.gone} »)`);
      if (hop?.next) {
        const next = (await extractOnce(hop.next, embedUrl, 1))[0];
        if (next) return next;
        throw new NoStream(`renvoie vers ${hostOf(hop.next)}${hop.nextHost ? ` (${hop.nextHost})` : ''}, qu'on ne sait pas lire`);
      }
      const r = await extractEmbed4me(embedUrl);
      if (r) return { url: r.url, server: 'Lplayer', headers: r.headers };
      return null;
    },
  },
  {
    name: 'YourUpload',
    match: /yourupload/i,
    extract: (embedUrl, referer) => extractYourUpload(embedUrl, referer),
  },
  {
    name: 'Fsvid',
    // vidzy.cc est le même exploitant : même obfuscation, et le leurre des
    // deux pointe le même fichier sur s1.fsvid.lol. En revanche vidzy.ORG
    // n'a rien à voir — c'est un enrobage qui encadre une iframe — et le
    // router ici lui coûtait son flux.
    match: /fsvid\.|vidzy\.cc/i,
    extract: (embedUrl, referer) => extractFsvid(embedUrl, referer),
  },
  {
    name: 'Lulustream',
    match: /luluvdo|lulustream|luluvid|lulu\.st|lplaygo|luplaylu/i,
    extract: (embedUrl, referer) => extractLulustream(embedUrl, referer),
    canonical: luluEmbedUrl,
  },
  {
    // uqload n'accepte d'être intégré que depuis sa liste de sites : avec un
    // autre Referer il rend « Video embed restricted ». extractUqload retente
    // sans Referer, ce qu'il accepte.
    name: 'Uqload',
    match: /uqload\./i,
    extract: (embedUrl, referer) => extractUqload(embedUrl, referer),
  },
  {
    // Stream Origin : données de lecture dans la page, livrées au clic sur lecture.
    name: 'StreamOrigin',
    match: /(?:embedorigin|streamorigin)\.[a-z]+\/(?:e|d|v)\//i,
    async extract(embedUrl, referer) {
      const r = await extractEmbedOrigin(embedUrl, referer);
      if (typeof r === 'string') throw new NoStream(`le site refuse : « ${r} »`);
      return r;
    },
  },
  {
    // Moviez : lecteur maison de French-Stream, page lente mais flux fiables.
    name: 'Moviez',
    match: /\/\/api\.moviez\.[a-z]+\//i,
    async extract(embedUrl, referer) {
      const r = await extractMoviez(embedUrl, referer);
      if (typeof r === 'string') throw new NoStream(r);
      return r;
    },
  },
  {
    // VidHigh : minochinos -> callistanise -> vidhigh-play, lien signé livré chiffré.
    name: 'VidHigh',
    match: /(?:minochinos|callistanise|vidhigh-play)\.[a-z]+\//i,
    async extract(embedUrl, referer) {
      const r = await extractVidHigh(embedUrl, referer, pageMorte);
      if (typeof r === 'string') throw new NoStream(r);
      return r;
    },
  },
  {
    name: 'Vidara',
    match: /\bvidaraa?\b|vidara\.(to|so|cc|net|org)/i,
    extract: (embedUrl, referer) => extractVidara(embedUrl, referer),
  },
  {
    name: 'Mail.ru',
    match: /my\.mail\.ru/i,
    extract: embedUrl => extractMailru(embedUrl),
  },
];

/** Pages qui annoncent elles-mêmes qu'il n'y a rien à extraire.
 *
 *  Sans ça, un fichier supprimé et un hébergeur qu'on ne sait pas lire
 *  produisent le même « rien extrait », et on passe des heures à chercher un
 *  bug là où il n'y en a pas — c'est arrivé assez souvent pour mériter ces
 *  quinze lignes. Les motifs sont ceux que les hébergeurs écrivent en clair
 *  dans le corps de leur page ; on relaie leur phrase telle quelle. */
const PAGES_MORTES: RegExp[] = [
  /File is no longer available as it expired or has been deleted/i,
  /No such file/i,
  /\bFile (?:was|has been) deleted\b/i,
  /Video (?:not found|does not exist|was deleted|is unavailable)/i,
  /This (?:domain|website) is for sale/i,
  /file (?:not found|was deleted)/i,
  /File was locked by administrator/i,
  // L'uploader a limité l'intégration à une liste de sites : rien à lire sans
  // se faire passer pour l'un d'eux, ce qu'on ne fait pas.
  /Video embed restricted for this domain[^<\n]*/i,
];

export function pageMorte(html: string): string | null {
  for (const re of PAGES_MORTES) {
    const m = re.exec(html);
    if (m) return m[0];
  }
  return null;
}

/** Pourquoi une extraction n'a rien donné. Rempli au point exact où elle
 *  abandonne, parce que c'est le seul endroit qui le sait : plus haut, un
 *  fichier supprimé et un lecteur inconnu se ressemblent (« rien extrait »). */
interface Why { reason?: string }

/** Repli générique : la page contient soit l'URL en clair, soit un bloc packé
 *  qui la contient. Couvre Vidhide et toute la famille qui partage ce lecteur,
 *  sans avoir à les nommer une par une. */
async function extractGeneric(
  embedUrl: string,
  referer: string,
  depth = 0,
  why: Why = {},
): Promise<ExtractedStream | ExtractedStream[] | null> {
  // L'URL d'arrivée, pas celle de départ : plusieurs façades ne sont qu'une
  // 302 vers le vrai lecteur (kokoflix.lol/chamber_go.php -> bysesayeveum.com
  // /e/<code>). Le client suit la redirection tout seul, mais si on garde
  // l'URL de départ, les extracteurs qui lisent un code dans le chemin
  // cherchent dans « chamber_go.php » et ne trouvent rien.
  const first = await request(embedUrl, { headers: { Referer: referer } });
  // `fetch` rend l'URL sans son fragment. Or toute la famille embedseek porte
  // l'identifiant de la vidéo APRÈS le dièse (bll.embedseek.com/#6fvwj) :
  // adopter l'URL rendue reviendrait à l'effacer. On ne la prend donc que
  // lorsqu'elle désigne vraiment une autre page.
  const sansFragment = embedUrl.replace(/#.*$/, '');
  let page = first.url && first.url !== sansFragment ? first.url : embedUrl;
  let html = first.text;
  if (!html) {
    why.reason = first.status
      ? `réponse vide (HTTP ${first.status})`
      : 'hébergeur injoignable (réseau coupé ou délai dépassé)';
    return null;
  }
  if (page !== embedUrl) log.debug(`redirection suivie -> ${page}`);

  // Un corps d'erreur n'est pas une page de lecteur. Le dire ici évite de
  // ranger « l'hébergeur est tombé » avec « on ne sait pas lire cette page ».
  if (!first.ok) {
    log.debug(`${page} : l'hébergeur répond HTTP ${first.status} — rien à extraire`);
    why.reason = `l'hébergeur répond HTTP ${first.status}`;
    return null;
  }

  // Coquille de redirection. VOE renouvelle ses domaines de façade en
  // permanence (rebeccapracticeloss.com, kokoflix.lol/osaka_go.php…) et les
  // reconnaître par leur nom est une course perdue : la page, elle, est
  // toujours la même — un <title>Redirecting…</title> et un saut vers le
  // vrai lecteur. On la suit, et le domaine du jour n'a plus d'importance.
  const jump = html.match(
    /location\s*\.\s*(?:href\s*=|replace\s*\(|assign\s*\()\s*['"](https?:\/\/[^'"]+)['"]/i);
  if (jump?.[1] && html.length < 4000) {
    log.debug(`coquille de redirection -> ${jump[1]}`);
    page = jump[1];
    html = await getText(page, { headers: { Referer: referer } });
    if (!html) {
      why.reason = `redirection vers ${hostOf(page)} restée sans réponse`;
      return null;
    }
  }

  // Coquille « Page is loading » dont le saut est calculé par un main.js
  // obfusqué : on ne peut pas le lire, on rejoue le saut sur ses miroirs.
  if (isHgCloudPage(html)) {
    const hg = await extractHgCloud(page, referer);
    if (hg) {
      log.debug(`hgcloud reconnu sur ${page}`);
      return hg;
    }
    why.reason = 'page de saut StreamHG : aucun miroir ne sert la vidéo (fichier retiré ou serveur en panne)';
    return null;
  }

  // Coquille de 1,6 Ko qui ne charge son lecteur qu'en JS. Deux familles ont
  // cette tête, et elles se distinguent à leur titre. Les reconnaître par la
  // page plutôt que par le domaine est ce qui évite la course perdue d'avance
  // — filemoon.sx, bysebuho.com et gn1r5n.org servent la même application.
  if (html.length < 4000 && /assets\/index-[\w.-]+\.js/.test(html)) {
    if (isBysePage(html)) {
      const byse = await extractByse(page, referer);
      if (byse) {
        log.debug(`byse reconnu sur ${page}`);
        return byse;
      }
      const raison = byseFailure(page);
      if (raison) { why.reason = raison; return null; }
    }

    const seek = await extractEmbed4me(page);
    if (seek) {
      log.debug(`embedseek reconnu sur ${page}`);
      return { ...seek, server: 'Embedseek' };
    }
  }

  // Lecteur maison qui garde son URL côté serveur et ne la rend que contre le
  // bloc chiffré de sa propre page. Reconnu à ce bloc, pas au domaine.
  if (isBlinkfluxPage(html)) {
    const blink = await extractBlinkflux(page, html);
    if (blink) {
      log.debug(`blinkflux reconnu sur ${page}`);
      return blink;
    }
  }

  // Le lecteur d'arrivée est très souvent un VOE, dont l'URL est chiffrée et
  // qu'aucune regex générique ne trouverait.
  // Trois façons d'obtenir l'URL, et elles ne se valent pas. Le déchiffrement
  // VOE et le bloc `links` de la page sont des identifications positives : la
  // page dit elle-même que c'est là. La recherche de la première URL de média,
  // elle, devine — et c'est la seule qui a besoin du garde-fou d'extension,
  // sans quoi elle rendrait des pages HTML et des images. L'appliquer aux
  // trois écartait les manifestes servis en `.txt`, ce que fait hls3.
  // FireStream ne met rien dans sa page : juste un jeton à rendre à son API.
  if (isFirestreamPage(html)) {
    const fire = await extractFirestream(page, html);
    if (fire) {
      log.debug(`firestream reconnu sur ${page}`);
      return fire;
    }
  }

  // VidSonic écrit son URL dans la page, en hexadécimal coupé puis inversé.
  // Identification positive : on ne rend rien tant que le décodage ne donne
  // pas une URL, donc pas de faux positif à craindre sur les autres pages.
  const sonic = extractVidsonic(html);
  if (sonic) {
    log.debug(`vidsonic reconnu sur ${page}`);
    return sonic;
  }

  const voe = decodeVoe(html);
  const depacke = unpackAll(html);

  // fsvid, reconnu à sa page et non à son domaine. vidzy.org sert tantôt un
  // enrobage, tantôt le lecteur fsvid lui-même : l'aiguiller par son nom
  // revenait à choisir la mauvaise moitié du temps. Le déchiffrement, lui,
  // est une identification positive — il exige la charge utile ET les
  // constantes du XOR, et ne rend que ce qui commence par http.
  const fsv = decodeFsvid(html, page);
  if (fsv) {
    log.debug(`fsvid reconnu sur ${page}`);
    return { url: fsv, server: 'Fsvid', headers: { Referer: `${origin(page)}/` } };
  }

  // xshotcok (clone hxfile) : le bloc dépaqueté ne porte qu'une charge utile
  // chiffrée, et les fonctions de déchiffrement écrites dans la page sont des
  // leurres vides. On retrouve la clé sans exécuter leur JS.
  const xshot = extractXshotcok(depacke, page);
  if (xshot) {
    log.debug(`xshotcok reconnu sur ${page}`);
    return xshot;
  }

  const declares = voe ? [] : declaredHlsLinks(`${html}\n${depacke}`, page);
  const declare = await firstAlive(declares, u =>
    getText(u, { headers: { Referer: `${origin(page)}/` }, timeoutMs: 5000, retries: 0 }));
  if (declares.length > 0 && !declare) {
    why.reason = 'la page marche, mais aucun de ses serveurs vidéo ne répond';
    return null;
  }
  const devine = findMediaUrl(html) ?? findMediaUrl(depacke);

  const url = voe ?? declare ?? (devine && looksLikeMedia(devine) ? devine : null);

  if (!url) {
    // Page d'enrobage : rien à extraire, juste un cadre autour du vrai
    // lecteur (vidzy.org encadre un embed vidzy.cc). On le suit une fois.
    // Petite page et iframe unique : une vraie page de lecteur en a
    // plusieurs, dont des publicités qu'on ne veut surtout pas suivre.
    // Un mur anti-robot n'est pas une extraction ratée, et le dire évite de
    // chercher un bug de notre côté. mixdrop met désormais un reCAPTCHA v3
    // devant la résolution de son URL : la page se charge normalement, mais
    // le lien ne s'obtient qu'en postant un jeton qu'aucun client sans
    // navigateur ne peut produire.
    const mort = pageMorte(html);
    if (mort) {
      log.debug(`${page} : l'hébergeur répond « ${mort} » — rien à extraire`);
      why.reason = `fichier absent : « ${mort} »`;
      return null;
    }

    const mur = /recaptcha\/api\.js|grecaptcha\.execute|challenges\.cloudflare\.com\/turnstile|hcaptcha\.com\/1\/api\.js/.exec(html);
    if (mur) {
      log.debug(`${page} : protégé par un captcha (${mur[0].split('/')[0]}) — rien à extraire sans navigateur`);
      why.reason = `protégé par un captcha (${mur[0].split('/')[0]})`;
      return null;
    }

    const frames = [...html.matchAll(/<iframe[^>]+src=["']([^"']+)["']/gi)].map(m => m[1]!);
    if (depth < 1 && html.length < 8000 && frames.length === 1) {
      const inner = absolute(frames[0]!.replace(/&amp;/g, '&'), page);
      log.debug(`enrobage -> ${inner}`);
      const found = (await extractOnce(inner, page, depth + 1))[0] ?? null;
      if (!found) why.reason = `cadre vers ${hostOf(inner)} : rien extrait`;
      return found;
    }
    why.reason = 'lecteur non reconnu (aucune URL de flux trouvée dans la page)';
    return null;
  }

  const host = origin(page);
  const name = page.match(/https?:\/\/(?:www\.)?([^/]+)/i)?.[1] ?? 'direct';
  return { url, server: voe ? 'VOE' : name, headers: { Referer: host ? `${host}/` : referer } };
}

/** Marqueurs de fichier absent servis par certains hébergeurs à la place d'une
 *  erreur : l'URL a la bonne forme mais ne contient aucune vidéo.
 *
 *  Le dernier n'est pas une erreur mais un piège : fsvid.lol pose cette URL en
 *  clair dans sa page pour que la vraie, chiffrée, passe inaperçue. Elle ne
 *  devrait plus jamais arriver ici puisque cet hébergeur a son extracteur,
 *  mais une filature qui se termine en cul-de-sac vaut mieux qu'un flux mort
 *  proposé à l'utilisateur. */
const PLACEHOLDER = /novideo|void\.mp4|no_video|deleted|\/troll\/master\.m3u8/i;

/** Une URL n'est retenue que si elle est absolue et ne porte pas un marqueur
 *  de fichier absent. Un lien relatif (`/embed/novideo.mp4`) a bien
 *  l'extension attendue mais n'est pas joignable, et le servir donnerait une
 *  entrée qui échoue à la lecture — pire que ne rien proposer. */
export function isPlayable(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  return !PLACEHOLDER.test(url);
}

/** Exigence supplémentaire pour le repli générique UNIQUEMENT : l'URL doit
 *  porter une extension de média.
 *
 *  Le repli ramasse la première URL plausible d'une page qu'il ne connaît
 *  pas ; sans ce garde-fou il rendrait des pages HTML et des images. Un
 *  extracteur nommé, lui, sait ce qu'il a extrait — et l'exiger de lui coûtait
 *  cher : Streamtape sert ses vidéos sur `/get_video?id=…`, sans extension,
 *  et chacun de ses flux était jeté après avoir été correctement extrait. */
export function looksLikeMedia(url: string): boolean {
  return /\.(m3u8|mp4)(\?|$)/i.test(url);
}

/** Durée de mémorisation d'une extraction. Courte : les URLs rendues sont
 *  signées et expirent. Elle sert surtout à l'intérieur d'une même requête,
 *  où deux sources tombent régulièrement sur le même lecteur. */
const EXTRACT_TTL_MS = 5 * 60 * 1000;

/** Résout un lien d'embed en flux jouables. Ne jette jamais : un hébergeur
 *  cassé ne doit retirer que sa propre entrée de la liste.
 *
 *  Mémorisé par URL d'embed : sur un film, nakanime, anime-sama et voir-anime
 *  pointent souvent le MÊME lecteur, et voir-anime le pointe deux fois (une
 *  fiche VF, une fiche VOSTFR). Sans ça la même page de 125 Ko est téléchargée
 *  et déchiffrée autant de fois qu'il y a de sources qui la citent. La
 *  déduplication des appels en vol de `cached` couvre le cas concurrent, qui
 *  est le cas normal ici. */
export function extractEmbed(
  embedUrl: string,
  referer: string,
  ctx?: FailureContext,
): Promise<ExtractedStream[]> {
  return cached(`extract:${embedUrl}`, () => extractOnce(embedUrl, referer, 0, ctx), {
    ttlMs: EXTRACT_TTL_MS,
  });
}

async function extractOnce(
  embedUrl: string,
  referer: string,
  depth = 0,
  ctx?: FailureContext,
): Promise<ExtractedStream[]> {
  const host = HOSTS.find(h => h.match.test(embedUrl));
  const domaine = hostOf(embedUrl);
  const why: Why = {};
  // Seul l'appel de premier niveau consigne l'échec : un cadre suivi
  // (enrobage) est un détail de l'extraction de la page qui le contient.
  const fail = (reason: string) => {
    if (depth === 0) recordFailure({ url: embedUrl, kind: 'echec', extractor: host?.name ?? 'générique', reason, ...ctx });
    if (reason.includes('hébergeur injoignable')) noterSilence(domaine); else noterReponse(domaine);
  };
  if (enPanne(domaine)) {
    log.debug(`${domaine} ne répond plus — on ne l'attend pas`);
    if (depth === 0) recordFailure({ url: embedUrl, kind: 'ecarte', extractor: host?.name ?? 'générique', reason: 'hébergeur en panne : ne répond plus depuis plusieurs essais, remis à plus tard', ...ctx });
    return [];
  }
  try {
    let result = host
      ? await host.extract(embedUrl, referer)
      : await extractGeneric(embedUrl, referer, depth, why);

    // Un extracteur nommé qui rend zéro n'est pas le dernier mot : l'hébergeur
    // sert parfois une variante de page qu'il ne reconnaît pas (vidzy.org
    // bascule entre un enrobage et un lecteur fsvid), et le chemin générique
    // sait aussi lire les pages qui annoncent un fichier supprimé — sans quoi
    // « rien extrait » couvre indifféremment une vidéo morte et un hébergeur
    // qu'on ne sait pas lire. Une requête de plus, uniquement sur échec.
    if (!result && host) result = await extractGeneric(host.canonical?.(embedUrl) ?? embedUrl, referer, depth, why);

    if (!result) {
      log.debug(`rien extrait de ${embedUrl}${host ? ` (${host.name})` : ''}`);
      const reason = why.reason ?? 'rien extrait';
      fail(host ? `${host.name} : ${reason}` : reason);
      return [];
    }

    const playable = (Array.isArray(result) ? result : [result]).filter(r => isPlayable(r.url));

    if (playable.length === 0) {
      log.debug(`aucune URL jouable depuis ${embedUrl}`);
      fail('URL extraite mais inutilisable (relative, ou marqueur de fichier absent)');
    } else noterReponse(domaine);
    return playable;
  } catch (e) {
    if (e instanceof NoStream) {
      log.debug(`rien à lire sur ${embedUrl} : ${e.message}`);
      fail(host ? `${host.name} : ${e.message}` : e.message);
      return [];
    }
    const msg = e instanceof Error ? e.message : String(e);
    log.debug(`échec ${embedUrl}: ${msg}`);
    fail(`erreur pendant l'extraction : ${msg}`);
    return [];
  }
}

/** Résout plusieurs embeds en parallèle, en ignorant les échecs. */
/** Budget d'un lecteur. Un extracteur enchaîne parfois deux ou trois requêtes
 *  (VOE redirige, YourUpload résout sa redirection) : sans plafond, un seul
 *  hôte qui traîne consomme le budget entier du scraper, et la source rend
 *  zéro flux alors qu'elle en avait déjà résolu huit. */
export const EMBED_BUDGET_MS = 15_000;

export async function extractAll(
  embeds: Array<{ url: string; lang: string }>,
  referer: string,
  ctx?: FailureContext,
): Promise<Array<ExtractedStream & { lang: string }>> {
  const out = await Promise.all(embeds.map(async e => {
    const streams = await withBudget(extractEmbed(e.url, referer, ctx), EMBED_BUDGET_MS, e.url, ctx);
    return streams.map(s => ({ ...s, lang: e.lang }));
  }));
  return out.flat();
}

/** Rend un tableau vide au lieu de faire attendre : un lecteur perdu vaut
 *  mieux que toute la source perdue. */
export function withBudget(
  p: Promise<ExtractedStream[]>,
  ms: number,
  label: string,
  ctx?: FailureContext,
): Promise<ExtractedStream[]> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    p,
    new Promise<ExtractedStream[]>(resolve => {
      timer = setTimeout(() => {
        log.debug(`abandon de ${label} après ${ms}ms`);
        recordFailure({ url: label, kind: 'budget', reason: `abandonné après ${Math.round(ms / 1000)} s`, ...ctx });
        resolve([]);
      }, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
