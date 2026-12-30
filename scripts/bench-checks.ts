/**
 * Time what the SDK's checks add on this machine: `npm run bench`. The design
 * record, docs/plans/a11-sdk-builders.md, holds a run.
 *
 * Each line is the median of the runs begun in 1.2 seconds, without the first
 * sixth of them, rounded down. The network, its validators' keys and the payment
 * are those of the node's golden vectors.
 */

import { readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import {
  blockHash,
  decodeCommittedBlock,
  encodeBlockPayload,
  encodeCommitEnvelope,
  encodeCommittedBlock,
  type Block,
  type CommitCertificate,
} from '../src/block.js';
import { buildInstantPayment, checkBeforeSigning } from '../src/build.js';
import { bytesToHex, hexToBytes } from '../src/codec.js';
import { networkFromGenesis } from '../src/genesis.js';
import { domainHash } from '../src/hash.js';
import { ed25519PublicKey, ed25519Sign } from '../src/test-helpers.js';
import { decodeSignedTx, decodeTransaction, encodeTransaction, randomReference, verifySignedTx } from '../src/tx.js';

type VectorFile = { vectors: Array<Record<string, unknown> & { name: string }> };
const vector = (file: string, name: string): Record<string, unknown> => {
  const { vectors } = JSON.parse(readFileSync(new URL(`../vectors/node/${file}`, import.meta.url), 'utf8')) as VectorFile;
  return vectors.find((v) => v.name === name) ?? {};
};

const [build] = vector('genesis.json', 'genesis_launch_nonce')['builds'] as [Record<string, string>];
const chainId = build['chain_id'] as string;
const network = networkFromGenesis(hexToBytes(build['genesis_bin_hex'] as string), chainId);
const validators = [0x11, 0x12, 0x13, 0x14]
  .map((byte) => new Uint8Array(32).fill(byte))
  .map((seed) => ({ seed, id: bytesToHex(ed25519PublicKey(seed)) }))
  .sort((a, b) => (a.id < b.id ? -1 : 1));
const payment = decodeSignedTx(hexToBytes(vector('transactions.json', 'tx_instant_payment')['bytes_hex'] as string));
const [payer, payee] = [`00${validators[0]?.id}`, `00${validators[1]?.id}`];
const scheme1 = decodeSignedTx(hexToBytes(vector('transactions_p256.json', 'tx_instant_payment_scheme_1')['bytes_hex'] as string), {
  enabledSchemes: [0, 1],
});
const intent = { from: payer, to: payee, amount: '250', nonce: 3, reference: randomReference() };
const unsigned = encodeTransaction(buildInstantPayment(chainId, intent));

/** A block of `count` payments, certified by the network's four validators. */
function blockOf(count: number): Uint8Array {
  const [parentHash, postRoot] = ['11'.repeat(32), '22'.repeat(32)] as [string, string];
  const transactions = Array.from({ length: count }, () => payment);
  const payload = bytesToHex(encodeBlockPayload({ height: 1n, parentHash, transactions, postRoot }));
  const block: Block = { parent: parentHash, height: 1n, proposerIndex: 0, payload };
  const certificate: CommitCertificate = { chainId, height: 1n, view: 0n, digest: blockHash(block), signers: [] };
  certificate.signers = validators.map(({ seed, id }, index) => {
    const digest = domainHash('cerebral:envelope:v2', encodeCommitEnvelope(certificate, id));
    return { index, signature: bytesToHex(ed25519Sign(seed, digest)) };
  });
  return encodeCommittedBlock({ block, certificate });
}

/** Print the median time of one run of `work`, and how many runs it is of. */
function time(what: string, work: () => unknown): void {
  const runs: number[] = [];
  for (const end = performance.now() + 1200; performance.now() < end; ) {
    const start = performance.now();
    work();
    runs.push(performance.now() - start);
  }
  const counted = runs.slice(Math.floor(runs.length / 6)).sort((a, b) => a - b);
  console.log(`| ${what} | ${(counted[Math.floor(counted.length / 2)] as number).toPrecision(3)} ms | ${counted.length} |`);
}

console.log(`Node ${process.version} on ${process.platform} ${process.arch}, ${cpus()[0]?.model}\n`);
console.log('| Work | Median of one | Runs |\n|---|---|---|');
time('A payment built from an intent', () => buildInstantPayment(chainId, intent));
time('The check before the enclave signs', () => checkBeforeSigning(decodeTransaction(unsigned)));
time('One signature verified', () => verifySignedTx(payment));
time('One scheme 1 signature verified', () => verifySignedTx(scheme1));
const [one, full] = [blockOf(1), blockOf(256)];
time('A block of one payment read and verified', () => decodeCommittedBlock(one, network));
time('A block of 256 payments read and verified', () => decodeCommittedBlock(full, network));
