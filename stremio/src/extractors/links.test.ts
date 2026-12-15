import { test } from 'node:test';
import assert from 'node:assert/strict';
import { declaredHlsLinks, firstAlive } from './unpack';

const BASE = 'https://vibuxer.invalid/e/abc';

test('hls4 passe en dernier, quoi qu’en dise la page', () => {
  // La page consomme links.hls4 || links.hls3 || links.hls2, mais hls4 a des trous.
  const page = 'var links={"hls3":"https://cdn.invalid/hls3/x/master.txt",'
    + '"hls2":"https://cdn.invalid/hls2/x/master.m3u8?t=1",'
    + '"hls4":"/stream/tok/x/master.m3u8"};';
  assert.deepEqual(declaredHlsLinks(page, BASE), [
    'https://cdn.invalid/hls2/x/master.m3u8?t=1',
    'https://cdn.invalid/hls3/x/master.txt',
    'https://vibuxer.invalid/stream/tok/x/master.m3u8',
  ]);
});

test('on propose la première variante qui répond', async () => {
  const sert = (ok: string[]) => async (u: string) => (ok.includes(u) ? '#EXTM3U\n' : '<html>404</html>');
  assert.equal(await firstAlive(['a', 'b', 'c'], sert(['b', 'c'])), 'b');
  assert.equal(await firstAlive(['a', 'b'], sert([])), null);
  assert.equal(await firstAlive([], sert([])), null);
  // Une variante qui plante ne doit pas emporter les autres.
  assert.equal(await firstAlive(['a', 'b'], async u => { if (u === 'a') throw new Error('x'); return '#EXTM3U'; }), 'b');
});

test('une variante relative est résolue contre la page', () => {
  assert.deepEqual(
    declaredHlsLinks('var links={"hls4":"/stream/a/master.m3u8"};', BASE),
    ['https://vibuxer.invalid/stream/a/master.m3u8']);
});

test('on retombe sur la variante suivante quand la meilleure est vide', () => {
  // Le lecteur fait pareil : `||` saute une chaîne vide.
  const page = 'var links={"hls4":"","hls3":"https://cdn.invalid/hls3/x/master.txt"};';
  assert.deepEqual(declaredHlsLinks(page, BASE), ['https://cdn.invalid/hls3/x/master.txt']);
});

test('une page sans bloc links ne rend rien', () => {
  assert.deepEqual(declaredHlsLinks('<html>aucun lien</html>', BASE), []);
  assert.deepEqual(declaredHlsLinks('var links={cassé;', BASE), []);
});
