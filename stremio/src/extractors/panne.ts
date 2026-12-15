/** Coupe-circuit par hébergeur.
 *
 *  Un hôte en panne qui garde la connexion ouverte coûte bien plus cher qu'un
 *  hôte mort : fsvid.lol rend une erreur 522 au bout de 20 s, et comme
 *  French-Stream le cite sur chaque titre, chaque requête payait le délai
 *  entier. Après deux échecs de suite sans réponse, on cesse de l'attendre
 *  pendant quelques minutes ; le premier succès remet le compteur à zéro.
 *
 *  Seule l'ABSENCE de réponse compte. Un 404 ou un fichier supprimé ne dit
 *  rien de l'état de l'hébergeur. */
const SEUIL = 2;
export const PAUSE_MS = 5 * 60 * 1000;

const etat = new Map<string, { echecs: number; jusque: number }>();

export function enPanne(host: string, now = Date.now()): boolean {
  const e = etat.get(host);
  return !!e && e.jusque > now;
}

export function noterSilence(host: string, now = Date.now()): void {
  const e = etat.get(host) ?? { echecs: 0, jusque: 0 };
  e.echecs++;
  if (e.echecs >= SEUIL) e.jusque = now + PAUSE_MS;
  etat.set(host, e);
}

export function noterReponse(host: string): void {
  etat.delete(host);
}
