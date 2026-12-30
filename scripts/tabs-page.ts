/** The page of scripts/tabs-check.ts: an app that pays through the sender from its tab's own script. */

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
page['ready'] = true;
