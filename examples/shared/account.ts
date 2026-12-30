import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { CerebralError, GatewayClient, SafeSender, type Address, type SendOutcome, type TransactionBuilder, type TransactionSigner } from '@cerebral/sdk';
import type { Records } from './store.ts';

/** The network an app is on: its gateway and its chain identifier. */
export interface Net {
  gateway: GatewayClient;
  chainId: string;
}

/** The gateway of CEREBRAL_GATEWAY. The first use of a store notes the chain, and no later one takes another. */
export async function connect(store: Records): Promise<Net> {
  const baseUrl = process.env['CEREBRAL_GATEWAY'] ?? 'http://127.0.0.1:18090';
  const served = (await new GatewayClient({ baseUrl }).getChainStatus()).chainId;
  // With real money, take the identifier from the network's operator (CEREBRAL_CHAIN_ID) and not from the gateway.
  const chainId = store.getItem('chain') ?? process.env['CEREBRAL_CHAIN_ID'] ?? served;
  if (served !== chainId) throw new Error(`The gateway at ${baseUrl} serves another network than the one these records are of. A devnet that was started again is a new network: use a new data folder.`);
  store.setItem('chain', chainId);
  return { gateway: new GatewayClient({ baseUrl, chainId }), chainId };
}

export interface Account {
  address: Address;
  signer: TransactionSigner;
}

/** The account of that name in the store, whose key is made when there is none. */
export function makeAccount(store: Records, name: string): Account {
  if (store.getItem(`key:${name}`) === null) {
    store.setItem(`key:${name}`, generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }).toString());
  }
  return accountOf(store, name);
}

/**
 * The account of that name, by the key that the store holds. It never makes one:
 * after a loss of the file a new key would pass for the old account.
 * FOR A TEST NETWORK ONLY. In a real app the enclave of the device holds the key
 * and signs, and a `CerebralClient` is the signer.
 */
export function accountOf(store: Records, name: string): Account {
  const pem = store.getItem(`key:${name}`);
  if (pem === null) throw new Error('These records hold no account. Run start for a new one. If there was one, its file is lost or was emptied: put it back first.');
  const key = createPrivateKey(pem);
  const address = `00${createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex')}`;
  const signer: TransactionSigner = {
    async sign({ domain, bytes }) {
      const digest = createHash('sha256').update(`${domain}\0`).update(bytes, 'hex').digest();
      return { signer: address, signature: sign(null, digest, key).toString('hex') };
    },
  };
  return { address, signer };
}

/** Have the faucet of a test network pay a new account, once. */
export async function fund(gateway: GatewayClient, account: Address): Promise<void> {
  for (let asked = false; !(await gateway.getAccount(account)).exists; await pause(1_000)) {
    if (asked) continue; // the payment is on its way
    try {
      await gateway.fundAccount(account);
      asked = true;
    } catch (error) {
      const reason = CerebralError.is(error) ? error.details?.reason : undefined;
      asked = reason === 'faucet_timeout'; // it may be on its way all the same
      if (!asked && reason !== 'faucet_window' && reason !== 'rate_limited') throw error; // those two pass by themselves
    }
  }
}

/** The sender of an account. `SafeSender` keeps a payment from being made twice. */
export const senderOf = ({ gateway, chainId }: Net, { address, signer }: Account, store: Records): SafeSender => new SafeSender({ gateway, chainId, from: address, signer, store });

/**
 * Send a payment and wait until a block holds it, for a person who waits at the
 * terminal. Run the same command again after an error: a name is paid once.
 */
export async function pay(sender: SafeSender, name: string, build: TransactionBuilder, minutes = 5): Promise<{ txId: string; height: number }> {
  const end = Date.now() + minutes * 60_000;
  const fail = (why: string): never => {
    throw new Error(`"${name}" ${why}`);
  };
  for (let outcome: SendOutcome = await sender.send(name, build); ; outcome = await sender.resume(name)) {
    const done = outcome.match({
      committed: ({ txId, height }) => ({ txId, height }),
      unknown: ({ reason }) => {
        if (reason === undefined && Date.now() < end) return undefined; // it waits for a block: go on
        return fail(`may still be made (${reason ?? 'no block has taken it yet'}). Run the same command again, and pay in no other way.`);
      },
      refused: ({ reason }) => fail(`is not possible: ${reason}. Nothing was paid.`),
      cannotCommit: () => fail('was not made, since another payment took its place in the queue. Run the same command again.'),
      replaced: () => fail('was replaced by another payment.'),
    });
    if (done !== undefined) return done;
  }
}
