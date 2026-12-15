import { test } from 'node:test';
import assert from 'node:assert/strict';
import { moviezToken } from './moviez';

test('le jeton est lu dans la configuration du lecteur', () => {
  const page = '<script>window.P2 = {"lang": "vf", "subs": 0, "t": "bW92aWV8MTU3MzM2fDB8._E-FgUV8"};</script>';
  assert.equal(moviezToken(page), 'bW92aWV8MTU3MzM2fDB8._E-FgUV8');
});

test('une page d’attente n’a pas de jeton', () => {
  assert.equal(moviezToken('<h2>Intouchables</h2><p>Encodage en cours</p>'), null);
  // Le « t » d'un autre script ne doit pas passer pour celui du lecteur.
  assert.equal(moviezToken('<script>window.P2 = {"lang":"vf"};</script><script>x={"t":"abc"}</script>'), null);
});
