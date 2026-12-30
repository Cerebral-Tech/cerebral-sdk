/**
 * `@cerebral/sdk/devnet`: a devnet of cerebral-node for an app's tests, on this
 * machine. It runs in Node on Linux and macOS, and an app's own code never
 * imports it. The package's main entry does not either.
 *
 * It takes the SDK by the package's name and not by a path, so that a test and
 * its app share one copy of it: a `Network` or a reference of another copy is
 * refused.
 */

import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { CerebralError, GatewayClient, networkFromGenesis, type Address, type Network, type TransactionSigner } from '@cerebral/sdk';
import { ed25519Key, p256Key } from './devnet-keys.js';
import { DevnetError, launch, stopFor, type DevnetOptions, type RunningDevnet } from './devnet-process.js';

export { DevnetError } from './devnet-process.js';
export type { DevnetErrorCode, DevnetOptions, DevnetProcess, RunningDevnet } from './devnet-process.js';

/** An account of the devnet with money. Its key was made for the test and is worth nothing elsewhere. */
export interface DevnetAccount {
  readonly address: Address;
  /** Signs as the enclave of a device would. It is a `signer` of `SafeSender`. */
  readonly signer: TransactionSigner;
}

/** A devnet that takes payments. */
export interface Devnet extends RunningDevnet {
  /** The network as its genesis file has it. */
  readonly network: Network;
  /** A client of its gateway, held to `network`. */
  readonly gateway: GatewayClient;
  /** Two accounts of scheme 0 with money of the faucet. */
  readonly accounts: readonly [DevnetAccount, DevnetAccount];
  /** Make another account and have the faucet fund it. The faucet pays once a second. Scheme 1 is that of a phone's keystore, and 0 is taken when not set. */
  newAccount(options?: { scheme?: 0 | 1 }): Promise<DevnetAccount>;
}

/** How long the faucet and its payment may take. */
const FUNDS_MS = 60_000;

/** A new account that nobody has paid yet. */
function makeAccount(scheme: 0 | 1): DevnetAccount {
  const { address, signDigest } = scheme === 1 ? p256Key() : ed25519Key(randomBytes(32));
  return {
    address,
    signer: {
      async sign({ domain, bytes }) {
        const digest = createHash('sha256').update(`${domain}\0`).update(bytes, 'hex').digest();
        return { signer: address, signature: signDigest(digest).toString('hex') };
      },
    },
  };
}

/** The refusals that pass by themselves: the faucet pays one caller once a second, and the gateway takes so many requests a second from one address. */
const WAITS = new Set<unknown>(['faucet_window', 'rate_limited']);

/** Have the faucet pay `account`, and wait until a block holds the payment. The time that it has bounds every request and every pause. */
async function fund(gateway: GatewayClient, account: Address, called: AbortSignal | undefined): Promise<void> {
  const late = AbortSignal.timeout(FUNDS_MS);
  const signal = called ? AbortSignal.any([called, late]) : late;
  let asked = false;
  let refusal: unknown;
  for (;;) {
    try {
      let wait = 200;
      try {
        if (!asked) {
          await gateway.fundAccount(account, { signal });
          asked = true;
        }
        if ((await gateway.getAccount(account, { signal })).exists) return;
      } catch (error) {
        const { reason, retryAfterMs = 1_000 } = CerebralError.is(error) ? (error.details ?? {}) : {};
        if (reason === 'faucet_timeout') {
          asked = true; // the payment may be on its way
        } else if (WAITS.has(reason)) {
          wait = retryAfterMs;
        } else {
          throw error;
        }
        refusal = error;
      }
      await pause(wait, undefined, { signal });
    } catch (error) {
      if (late.aborted) {
        throw new DevnetError('start_failed', `The faucet of the devnet did not fund ${account} in ${FUNDS_MS / 1000} seconds.`, { cause: refusal ?? error });
      }
      const reason = CerebralError.is(error) ? error.details?.reason : undefined;
      throw new DevnetError('start_failed', `The faucet of the devnet did not fund ${account}: ${reason ?? String(error)}.`, { cause: error });
    }
  }
}

/**
 * Start a devnet and wait until it takes payments. Call `stop` when the test is
 * over. When the test process ends without that, the devnet stops too.
 *
 * @throws {DevnetError} when it does not start. Nothing of it is left then.
 * @throws {AggregateError} when it does not start and what was started does not stop: the `DevnetError` of each, the start's first.
 */
export async function startDevnet(options: DevnetOptions = {}): Promise<Devnet> {
  const running = await launch(options);
  try {
    const network = networkFromGenesis(readFileSync(join(running.folder, 'genesis.bin')), running.chainId);
    const gateway = new GatewayClient({ baseUrl: running.gatewayUrl, network });
    const newAccount = async (scheme: 0 | 1 = 0, signal?: AbortSignal): Promise<DevnetAccount> => {
      const account = makeAccount(scheme);
      await fund(gateway, account.address, signal);
      return account;
    };
    const accounts = [await newAccount(0, options.signal), await newAccount(0, options.signal)] as const;
    return { ...running, network, gateway, accounts, newAccount: ({ scheme } = {}) => newAccount(scheme) };
  } catch (error) {
    const why = options.signal?.aborted ? new DevnetError('aborted', 'The start of the devnet was called off.', { cause: error }) : error;
    return stopFor(why, running.stop);
  }
}

/**
 * Start a devnet, do `work` with it and stop it, also when `work` throws.
 *
 * @returns what `work` gives.
 * @throws {DevnetError} when it does not start or stop, what `work` throws, or an `AggregateError` of both when `work` throws and the devnet does not stop.
 */
export async function withDevnet<T>(options: DevnetOptions, work: (devnet: Devnet) => Promise<T>): Promise<T> {
  const devnet = await startDevnet(options);
  let result: T;
  try {
    result = await work(devnet);
  } catch (error) {
    return stopFor(error, devnet.stop);
  }
  await devnet.stop();
  return result;
}
