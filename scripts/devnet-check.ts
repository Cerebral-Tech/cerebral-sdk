/**
 * Send transactions to a running devnet of cerebral-node through the built
 * package, as an app does, and hold what the node says of each to what was
 * asked. scripts/devnet-test.sh starts the devnet and runs this.
 *
 * Usage: node scripts/devnet-check.ts <the gateway's address> <the devnet's genesis.bin>
 *
 * Two accounts of fixed test keys, funded by the devnet's faucet, sign a
 * transaction of every kind but three: `DisputeResolve` is the network
 * arbiter's, whose key this test does not have, and `IdentityAttest` and
 * `NameRegister` are reserved. The node must also refuse, each for the one
 * reason that is wrong with it, a `DisputeResolve` by another account, a
 * transaction for another chain and a reference where none may be. The device's
 * enclave is played here, by Node's own Ed25519.
 */

import { deepEqual, equal, rejects } from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey, sign as ed25519 } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  CerebralClient,
  CerebralError,
  DomainTag,
  ZERO_REFERENCE,
  buildDisputeResolve,
  buildInstantPayment,
  buildMandateCancel,
  buildMandateCollect,
  buildMandateCreate,
  buildProtectedPayment,
  buildRefund,
  buildReversalAccept,
  buildReversalRefuse,
  buildReversalRequest,
  bytesToHex,
  encodeSignedTx,
  encodeTransaction,
  measurements,
  networkFromGenesis,
  randomReference,
  saltedReference,
  transactionId,
  type FetchLike,
  type SignerIntent,
  type Transaction,
  type TransactionReceipt,
} from '@cerebral/sdk';

const [gateway, genesisFile] = process.argv.slice(2);
if (gateway === undefined || genesisFile === undefined) {
  console.error("usage: node scripts/devnet-check.ts <the gateway's address> <the devnet's genesis.bin>");
  process.exit(2);
}

const pause = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** Ask `probe` again until it gives something, for 20 seconds. */
async function eventually<T>(what: string, probe: () => Promise<T | undefined>): Promise<T> {
  for (const end = Date.now() + 20_000; Date.now() < end; await pause(250)) {
    const got = await probe();
    if (got !== undefined) {
      return got;
    }
  }
  throw new Error(`${what}: not in 20 seconds`);
}

/** An account whose key is `seed` 32 times, with the client of an app that holds it. */
class Account {
  readonly address: string;
  /** The nonce of its next transaction. */
  nonce = 0;
  private readonly key;

  constructor(seed: number) {
    const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, seed)]);
    this.key = createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
    this.address = createPublicKey(this.key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  }

  /** The enclave's signature over a transaction's bytes under the tag `domain`. */
  sign(bytes: string, domain: string = DomainTag.Transaction): string {
    const digest = createHash('sha256').update(`${domain}\0`).update(bytes, 'hex').digest();
    return ed25519(null, digest, this.key).toString('hex');
  }

  /** A client of `chainId` whose enclave is this account. All it does not ask the enclave goes to the devnet. */
  client(chainId: string): CerebralClient {
    const enclave: FetchLike = async (url, init) => {
      if (!url.endsWith('/rpc')) {
        return fetch(url, init);
      }
      const { id, method, params } = JSON.parse(init?.body ?? '');
      const results: Record<string, () => unknown> = {
        'enclave.handshake.challenge': () => ({ challenge: 'devnet' }),
        'enclave.handshake.complete': () => ({ token: 'devnet', scopes: ['sign'], ttlSeconds: 3600 }),
        'enclave.sign': () => ({ signer: this.address, signature: this.sign(params.bytes, params.domain) }),
      };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: results[method]?.() }));
    };
    const attestation = { getAttestation: async () => ({ platform: 'android' as const, payload: 'devnet' }) };
    return new CerebralClient({ baseUrl: gateway, chainId, attestation, fetch: enclave });
  }
}

const chainId = await new CerebralClient({ baseUrl: gateway }).getChainId();
const network = networkFromGenesis(readFileSync(genesisFile), chainId);
deepEqual([network.validators.length, network.enabledKinds.length], [4, 10]);
console.log(`the devnet's genesis file is that of chain ${chainId}`);

const [ann, ben] = [new Account(0xa1), new Account(0xb2)];
for (const { address } of [ann, ben]) {
  // The faucet pays one caller once a second.
  await eventually('the faucet', async () => {
    const body = JSON.stringify({ account: address });
    const paid = await fetch(`${gateway}/v1/faucet`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    return paid.status === 202 || undefined;
  });
  await eventually(`the funds of ${address}`, async () => {
    const account = await (await fetch(`${gateway}/v1/accounts/${address}`)).json();
    return account.exists || undefined;
  });
}
const [annsApp, bensApp] = [ann.client(chainId), ben.client(chainId)];
const apps = new Map([[ann, annsApp], [ben, bensApp]]);
const by = (from: Account): { from: string; nonce: number } => ({ from: from.address, nonce: from.nonce });

/** Sign what a builder made and submit it. */
async function submit(from: Account, tx: Transaction): Promise<TransactionReceipt> {
  const app = apps.get(from) as CerebralClient;
  const { signature } = await app.sign({ domain: DomainTag.Transaction, bytes: bytesToHex(encodeTransaction(tx)) });
  return app.submitTx({ raw: bytesToHex(encodeSignedTx({ tx, signature })) });
}

/** Wait for the transaction `id` to commit, and hold the node's record of it to its `kind` and to every value of the intent. */
async function committed(kind: string, id: string, intent: SignerIntent, receipt: TransactionReceipt): Promise<void> {
  equal(receipt.accepted, true, `${kind}: ${receipt.reason} ${receipt.detail}`);
  const told = await eventually(`${kind} ${id}`, async () => {
    const answer = await fetch(`${gateway}/v1/tx/${id}`);
    return answer.ok ? await answer.json() : undefined;
  });
  const { from, nonce, reference = ZERO_REFERENCE, ...asked } = intent as SignerIntent & { reference?: string };
  const nodeForm = (fields: object): Record<string, string> =>
    Object.fromEntries(Object.entries(fields).map(([name, value]) => [name.replace(/[A-Z]/g, '_$&').toLowerCase(), String(value)]));
  deepEqual(
    { kind: told.kind, signer: told.signer, nonce: told.nonce, reference: told.reference ?? ZERO_REFERENCE, fields: nodeForm(told.fields) },
    { kind, signer: from, nonce, reference, fields: nodeForm(asked) },
  );
  console.log(`${kind}: committed at height ${told.height}, every field as asked`);
}

/** Build, sign, submit and see committed: the transaction's id. */
async function send<Intent extends SignerIntent>(
  from: Account,
  kind: string,
  build: (chainId: string, intent: Intent) => Transaction,
  rest: Omit<Intent, 'from' | 'nonce'>,
): Promise<string> {
  const intent = { ...by(from), ...rest } as unknown as Intent;
  const tx = build(chainId, intent);
  await committed(kind, transactionId(tx), intent, await submit(from, tx));
  from.nonce += 1;
  return transactionId(tx);
}

// A transfer in the client's one step, and its refund.
const transfer = { ...by(ann), to: ben.address, amount: '200000', reference: randomReference() };
const paid = transactionId(buildInstantPayment(chainId, transfer));
await committed('instant_payment', paid, transfer, await annsApp.transfer(transfer));
ann.nonce += 1;
const { reference } = saltedReference('INV-2026-0042');
await send(ben, 'refund', buildRefund, { paymentId: paid, to: ann.address, amount: '50000', reference });

// A held payment that its receiver gives back, and one asked back, refused and left to the arbiter.
const held = { to: ben.address, amount: '70000', windowBlocks: 1000 };
const given = await send(ann, 'protected_payment', buildProtectedPayment, held);
await send(ben, 'reversal_accept', buildReversalAccept, { paymentId: given });
const disputed = await send(ann, 'protected_payment', buildProtectedPayment, held);
await send(ann, 'reversal_request', buildReversalRequest, { paymentId: disputed });
await send(ben, 'reversal_refuse', buildReversalRefuse, { paymentId: disputed });

// A debit order: made, collected under and ended.
const mandate = { payee: ben.address, capPerPeriod: '40000', periodBlocks: 1000, termBlocks: 5000 };
const mandateId = await send(ann, 'mandate_create', buildMandateCreate, mandate);
await send(ben, 'mandate_collect', buildMandateCollect, { mandateId, amount: '40000' });
await send(ann, 'mandate_cancel', buildMandateCancel, { mandateId });

// What the node must refuse, each for the one thing that is wrong with it.
const as = (reason: string) => (error: unknown): boolean => CerebralError.is(error) && error.details?.reason === reason;
const resolve = buildDisputeResolve(chainId, { ...by(ann), paymentId: disputed, amountToSender: '70000' });
equal((await submit(ann, resolve)).reason, 'not_arbiter');
const elsewhere = ann.client('ee'.repeat(32));
await rejects(elsewhere.transfer({ ...by(ann), to: ben.address, amount: '1' }), as('wrong_chain'));
const carrying = buildMandateCreate(chainId, { ...by(ann), ...mandate });
carrying.body = { ...carrying.body, reference: randomReference() } as Transaction['body'];
const bytes = bytesToHex(encodeTransaction(carrying));
await rejects(annsApp.sign({ domain: DomainTag.Transaction, bytes }), as('reference_not_zero'));
const past = await annsApp.submitTx({ raw: bytesToHex(encodeSignedTx({ tx: carrying, signature: ann.sign(bytes) })) });
equal(past.reason, 'reference_not_zero');
console.log('refused by the node: not_arbiter, wrong_chain, reference_not_zero');

deepEqual(measurements(), {
  'builder:ok': 14,
  'genesis:ok': 1,
  'node:accepted': 10,
  'node:not_arbiter': 1,
  'node:reference_not_zero': 1,
  'node:wrong_chain': 1,
  'signing:ok': 12,
  'signing:reference_not_zero': 1,
});
console.log('the counts are those of what was sent');
await Promise.all([annsApp, bensApp, elsewhere].map((app) => app.close()));
