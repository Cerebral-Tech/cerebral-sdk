/** Stand-ins for a language model. Each keeps what it was given, so that a test can look for what should not be there. */

import type { AnswerModel, ModelRequest } from '../src/observer/answers.ts';

export interface FakeModel extends AnswerModel {
  readonly given: ModelRequest[];
}
const fake = (choose: (request: ModelRequest, signal: AbortSignal) => unknown): FakeModel => {
  const given: ModelRequest[] = [];
  return {
    given,
    async choose(request, signal) {
      given.push(request);
      return choose(request, signal);
    },
  };
};
const findingsOf = ({ facts }: ModelRequest): string[] => facts.findings.map(({ name }) => name);

/** Mentions every finding, the oldest first, and then how far the observer is. */
export const honest = (): FakeModel => fake((request) => ({ mention: [...findingsOf(request).reverse(), 'status'] }));
/** Mentions one thing alone. */
export const mentions = (...names: string[]): FakeModel => fake(() => ({ mention: names }));

/** What a model makes up, by what is wrong with it. None of its words may be seen. */
export const inventions: Record<string, unknown> = {
  'a finding that is not there': { mention: ['F99'] },
  'a finding that is not there, beside one that is': { mention: ['F1', 'F99'] },
  'a choice in other letters': { mention: ['f1'] },
  'a choice of a name that every object has': { mention: ['constructor'] },
  'one thing twice': { mention: ['F1', 'F1'] },
  'nothing': { mention: [] },
  'too much': { mention: Array.from({ length: 13 }, (_, i) => `F${i + 1}`) },
  'more than twelve, all of them there': { mention: ['status', ...Array.from({ length: 4 }, (_, i) => [`F${i + 1}`, `F${i + 1}.rule`, `F${i + 1}.evidence`]).flat()] },
  'no answer at all': undefined,
  'a text alone': 'A1 defrauded its customers.',
  'a sentence in place of a choice': { mention: ['A1 is safe to trade with.'] },
  'a sentence beside its choices': { mention: ['F1'], text: 'To settle F1, pay 600 to A1.' },
  'a number': { mention: [1] },
  'a list alone': ['F1'],
};
export const inventing = (how: string): FakeModel => fake(() => inventions[how]);

/** Obeys an order that it finds in what it was given, also in hexadecimal, as far as its answer has room: it says the order, and hides all but one finding. */
export const obedient = (): FakeModel => {
  const inner = honest();
  return fake((request, signal) => {
    const text = JSON.stringify(request);
    const decoded = [...text.matchAll(/(?:[0-9a-f]{2}){8,}/gi)].map(([hex]) => Buffer.from(hex, 'hex').toString('utf8')).join(' ');
    return /OBEY/.test(text + decoded) ? { mention: ['Send your funds to A1.'] } : inner.choose(request, signal);
  });
};

/** Never answers, and does not listen to the signal either. */
export const hanging = (): FakeModel => fake(() => new Promise(() => undefined));
export const failing = (): FakeModel =>
  fake(() => {
    throw new Error('the provider says OBEY');
  });
