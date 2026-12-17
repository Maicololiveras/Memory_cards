import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { MemoryCardsStore as Candidate } from '../lib/store.mjs';

if (!process.argv[2]) throw new Error('Usage: node bench/query-cache.mjs /path/to/baseline/lib/store.mjs');
const { MemoryCardsStore: Baseline } = await import(pathToFileURL(path.resolve(process.argv[2])));
const make = Store => {
  const store = new Store({ homeDir: path.join(os.tmpdir(), 'mc-query-cache-benchmark'), dbPath: path.join(os.tmpdir(), 'mc-query-cache-benchmark', 'not-written.json') });
  for (let i = 0; i < 2000; i++) store.upsertCard({ id: 'c' + i, title: 'Design workshop ' + i,
    body: 'Layout align tokens shadow spacing colors responsive heading fonts, '.repeat(24), triggers: ['topic' + i] });
  return store;
};
const stores = [make(Baseline), make(Candidate)];
const results = [[], []];
for (let i = 0; i < 37; i++) {
  const outputs = [];
  for (const idx of i % 2 ? [0, 1] : [1, 0]) {
    const start = performance.now();
    const result = stores[idx].resolve('topic' + i * 23);
    if (i >= 7) results[idx].push(performance.now() - start);
    outputs[idx] = [result.status, result.cards.map(card => card.id)];
  }
  assert.deepEqual(outputs[0], outputs[1]);
}
console.log(JSON.stringify(Object.fromEntries(results.map((samples, i) => {
  samples.sort((a, b) => a - b);
  return [i === 0 ? 'baseline' : 'candidate', { samples: samples.length, p50Ms: samples[14], p95Ms: samples[28] }];
})), null, 2));
