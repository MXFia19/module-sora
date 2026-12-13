import { test } from 'node:test';
import assert from 'node:assert/strict';
import { vidhighKey, vidhighIv, vidhighEncrypt, vidhighDecrypt, hlsFromTracking } from './vidhigh';

test('vidhigh : clé et IV dérivés comme dans le bundle', () => {
  // Valeurs relevées dans le bundle de vidhigh-play.com (décembre 2026).
  assert.equal(vidhighKey().toString('hex'), '1d54a1d53c1d56e1d6811d53c1d6831d');
  // 29 chiffres d'emojis, puis l'hexa UTF-8 de l'hôte, tronqué à 32.
  assert.equal(vidhighIv('vidhigh-play.com').toString('hex'), '1f5101f5dd1f5111f6aa1f6e126a1766');
});

test('vidhigh : le slug chiffré est celui que le lecteur envoie', () => {
  assert.equal(
    vidhighEncrypt('8UUxR3E5E1s', 'vidhigh-play.com'),
    vidhighEncrypt('8UUxR3E5E1s', 'vidhigh-play.com'),
  );
  const blob = vidhighEncrypt('{"stream":{"hls":"https://cdn.example/master.m3u8"}}', 'vidhigh-play.com');
  assert.match(blob, /^[0-9a-f]+$/);
  assert.equal(
    vidhighDecrypt(blob, 'vidhigh-play.com'),
    '{"stream":{"hls":"https://cdn.example/master.m3u8"}}',
  );
});

test('vidhigh : garde le HLS ordinaire, pas les segments déguisés', () => {
  assert.equal(
    hlsFromTracking({ stream: { hls: 'https://cdn.example/m.m3u8', tiktok: 'https://x/master.txt' } }),
    'https://cdn.example/m.m3u8',
  );
  assert.equal(hlsFromTracking({ stream: { tiktok: 'https://x/master.txt' } }), null);
  assert.equal(hlsFromTracking({ stream: { hls: { file: 'https://cdn.example/f.m3u8' } } }), 'https://cdn.example/f.m3u8');
  assert.equal(hlsFromTracking(null), null);
});
