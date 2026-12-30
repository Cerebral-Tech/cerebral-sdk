/** The page of scripts/tabs-check.ts: an app that pays through the sender from its tab's own script. */

import { revisions } from '../src/tabs.js';
import { GatewayClient, SafeSender, buildInstantPayment, type SendOutcome } from '../src/index.js';

const page = globalThis as unknown as Record<string, unknown>;
const { chainId, from, to } = (await (await fetch('/setup')).json()) as { chainId: string; from: string; to: string };
const mode = location.hash.slice(1);
if (mode === 'no-revision') {
  Object.defineProperty(globalThis, 'indexedDB', { value: undefined });
}

const sender = new SafeSender({
  gateway: new GatewayClient({ baseUrl: location.origin, readRetries: 1, retryBaseMs: 5, timeoutMs: 2_000, requestsPerSecond: 1e6 }),
  chainId,
  from,
  // The enclave, which is the test's server.
  signer: { sign: async (payload) => (await fetch('/sign', { method: 'POST', body: JSON.stringify(payload) })).json() },
  store: localStorage,
  waitMs: 4_000,
  pollMs: 10,
  settleMs: 60,
  withoutLocks: mode === 'no-locks',
});
const told = (outcome: SendOutcome): unknown => JSON.parse(JSON.stringify(outcome));
/** An error with its cause, since a page hands on its text alone. */
const plain = (error: unknown): never => {
  const { message, cause } = error as Error;
  throw new Error(`${message.slice(0, 90)} Cause: ${String(cause)}`);
};

page['pay'] = async (name: string, amount: string) =>
  told(await sender.send(name, (slot) => buildInstantPayment(chainId, { ...slot, to, amount })).catch(plain));
page['goOn'] = async () => {
  for (const name of await sender.unfinished().catch(plain)) await sender.resume(name).catch(plain);
};
/** Count to `times` in the shared store, one step for each lock, and tell how often the store showed an old number. */
page['count'] = async (name: string, times: number, told: boolean) => {
  const tabs = revisions();
  if (tabs === undefined) throw new Error('this browser has no revisions');
  let old = 0;
  for (let i = 0; i < times; i += 1) {
    await navigator.locks.request(name, async () => {
      const read = (): number => Number(localStorage.getItem(name) ?? 0);
      const { rev } = await tabs.get(name);
      if (read() < rev) old += 1;
      while (told && read() < rev) await new Promise((done) => setTimeout(done, 1));
      const next = read() + 1;
      localStorage.setItem(name, String(next));
      // It tells the others in both cases, so that both take as long.
      await tabs.set(name, { rev: told ? next : Math.max(rev, next), below: 0 });
    });
  }
  return old;
};
page['ready'] = true;
