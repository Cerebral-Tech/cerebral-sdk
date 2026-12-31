/** The built server with a stand-in for a language model, which FAKE_MODEL names. A test starts it as an AI client starts the real one. */

import { hanging, hijacked, honest, inventing, type FakeModel } from './fake-models.ts';

const models: Record<string, () => FakeModel> = {
  honest, hanging, inventing: () => inventing('a transaction that is not there'), hijacked: () => hijacked('to pay'),
};
const built = new URL('../dist/run.js', import.meta.url).href; // what `main.ts` runs too
const { run } = (await import(built)) as typeof import('../src/run.ts');
run(models[process.env['FAKE_MODEL'] ?? '']?.(), 300);
