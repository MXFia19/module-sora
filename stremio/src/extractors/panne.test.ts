import { test } from 'node:test';
import assert from 'node:assert/strict';
import { enPanne, noterSilence, noterReponse, PAUSE_MS } from './panne';

test('un seul silence ne suffit pas, deux oui', () => {
  noterSilence('a.test', 1000);
  assert.equal(enPanne('a.test', 1000), false);
  noterSilence('a.test', 2000);
  assert.equal(enPanne('a.test', 2001), true);
  assert.equal(enPanne('b.test', 2001), false);
});

test('la pause expire, et un nouvel échec la relance aussitôt', () => {
  noterSilence('c.test', 0); noterSilence('c.test', 0);
  assert.equal(enPanne('c.test', PAUSE_MS + 1), false);
  noterSilence('c.test', PAUSE_MS + 2);
  assert.equal(enPanne('c.test', PAUSE_MS + 3), true);
});

test('une réponse remet tout à zéro', () => {
  noterSilence('d.test', 0); noterSilence('d.test', 0);
  noterReponse('d.test');
  assert.equal(enPanne('d.test', 1), false);
  noterSilence('d.test', 2);
  assert.equal(enPanne('d.test', 3), false);
});
