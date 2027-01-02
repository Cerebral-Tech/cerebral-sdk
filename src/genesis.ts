/**
 * A network read from its genesis file, the one source of a validator set the
 * block readers accept (ADR-010, row "Genesis and membership file"; ADR-011,
 * genesis parameters). The chain identifier is the hash of the genesis bytes
 * under `cerebral:genesis:v1`, so the validators and the enabled kinds read
 * from bytes that hash to the identifier an app trusts are that chain's: a
 * source that hands the app other validators cannot make its bytes hash to it.
 *
 * ```text
 * genesis.bin = genesis, signatures (u64 count, each: authority index u32, signature (scheme u8, 64 bytes))
 * genesis     = format_version u16 = 1, network_name (u64 length, UTF-8),
 *               envelope_version u16, block_payload_version u16,
 *               transaction_version u16, certificate_version u16,
 *               enabled_schemes (u64 count, u8 each),
 *               validators (u64 count, then account, trust u64 each),
 *               initial_ledger (u64 count, then account, balance u128 each),
 *               view_timeout_base_ms u64, view_timeout_max_doublings u64,
 *               retransmit_interval_ms u64, propose_interval_ms u64,
 *               max_block_payload_bytes u32,
 *               registry_authorities (u64 count, account each), registry_threshold u32,
 *               ledger section (fee_account, arbiter, attestation_issuer,
 *               enabled_kinds (u64 count, u8 each), base_fee u128, hold_fee_step u128,
 *               hold_step_blocks u64, max_hold_blocks u64, answer_blocks u64,
 *               max_open_held_per_sender u32, max_auto_per_block u32, max_txs_per_block u32,
 *               max_mandate_blocks u64, max_mandates_per_payer u32),
 *               launch_nonce [32]
 * account     = scheme u8 = 0, key [32], or scheme u8 = 1, key [33] where enabled_schemes holds 1
 * ```
 *
 * The validators and the registry authorities are scheme 0 accounts. The
 * accounts of the initial ledger, the fee account, the arbiter and the
 * attestation issuer are read against the file's own `enabled_schemes`.
 *
 * This is the layout of cerebral-node's `crates/cerebral-state/src/genesis.rs`
 * at the commit `node.generated.ts` names. The signatures of the registry
 * authorities are read for their form and not verified: they sign the chain
 * identifier, which the app trusts already and the file's own hash must equal.
 */

import type { Network } from './block.js';
import { DecodeError, Reader, SCHEME_ED25519, SCHEME_P256, SIGNATURE_BYTES, bytesToHex } from './codec.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import { HashTag, domainHash } from './hash.js';
import { checkChainId } from './intent.js';
import { measured } from './measure.js';
import {
  ACCOUNT_BYTES,
  BLOCK_PAYLOAD_VERSION,
  COMMIT_CERTIFICATE_VERSION,
  ENVELOPE_VERSION,
  GENESIS_FORMAT_VERSION,
  MAX_FRAME_BYTES,
  MAX_GENESIS_ACCOUNTS,
  MAX_GENESIS_ENABLED_KINDS,
  MAX_GENESIS_SCHEMES,
  MAX_GENESIS_VALIDATORS,
  MAX_NETWORK_NAME_BYTES,
  MAX_REGISTRY_AUTHORITIES,
} from './node.generated.js';
import { TX_VERSION } from './tx.js';
import type { ChainId } from './types.js';

/** The two lists of key schemes a genesis file may hold (ADR-010 rule CS4, the node's `EnabledSchemes::from_list`). */
const SCHEME_LISTS: readonly string[] = [`${SCHEME_ED25519}`, `${SCHEME_ED25519},${SCHEME_P256}`];

/**
 * The networks {@link networkFromGenesis} returned, each frozen whole: the only
 * networks the block readers accept. Private to this module, which the package
 * does not export, so no code outside the package can add a network to it; a
 * second copy of the package in one process keeps its own.
 */
export const GENESIS_NETWORKS = new WeakSet<Network>();

/**
 * Read a network from its `genesis.bin` and check that its hash is `chainId`,
 * the chain identifier the app holds from its configuration or its operator.
 * The validators and the enabled kinds come from the file, so a block reader
 * given the result checks a certificate against that chain's validators alone.
 *
 * A network that enables signature scheme 1 beside scheme 0, as a devnet and
 * the testnet do (rule CS4), holds accounts of both: a validator signs under
 * scheme 0 on every network. The list is the network's `enabledSchemes`, which
 * the block readers take.
 *
 * Each call is counted under `genesis`: `ok`, or the refusal's reason (see
 * `measurements`).
 *
 * @param genesisBin The bytes of the network's `genesis.bin`.
 * @param chainId The chain identifier the app trusts, 32 bytes hex.
 * @throws {CerebralError} `invalid_argument`: `details.reason` `bad_genesis_encoding`
 *   for bytes the node's genesis decoder refuses, `unsupported_network` for a
 *   network on versions or key schemes this SDK does not read, or `wrong_chain`
 *   when the genesis bytes hash to another chain identifier.
 */
export function networkFromGenesis(genesisBin: Uint8Array, chainId: ChainId): Network {
  return measured('genesis', () => readNetwork(genesisBin, chainId));
}

function readNetwork(genesisBin: Uint8Array, chainId: ChainId): Network {
  const expected = checkChainId(chainId, 'chainId');
  if (!(genesisBin instanceof Uint8Array)) {
    throw CerebralError.invalidArgument('A genesis file is read from a Uint8Array; decode hex with hexToBytes first.');
  }
  if (genesisBin.length > MAX_FRAME_BYTES) {
    throw badGenesis(`a genesis file of ${genesisBin.length} bytes is over its limit of ${MAX_FRAME_BYTES}`);
  }
  const { genesis, genesisBytes } = decodeGenesisBin(genesisBin);
  checkSupported(genesis);
  const actual = bytesToHex(domainHash(HashTag.Genesis, genesisBytes));
  if (actual !== expected) {
    throw refused(
      'wrong_chain',
      `The genesis file is that of chain ${actual}, not of ${expected} (wrong_chain): its validators would certify another chain's blocks. Take the file from the operator of the configured network.`,
    );
  }
  // Frozen whole, so no later write puts another chain or validator into a network the readers accept.
  const network: Network = Object.freeze({
    chainId: expected,
    validators: Object.freeze(genesis.validators.map((validator) => Object.freeze(validator))),
    enabledKinds: Object.freeze(genesis.enabledKinds),
    enabledSchemes: Object.freeze([...genesis.schemes]),
  });
  GENESIS_NETWORKS.add(network);
  return network;
}

/** What the SDK takes from a genesis file. */
interface Genesis {
  /** Each version the network speaks beside the one this SDK reads. */
  versions: ReadonlyArray<{ what: string; got: number; want: number }>;
  schemes: Uint8Array;
  validators: Array<{ id: string; trust: bigint }>;
  enabledKinds: number[];
}

/** A `genesis.bin` decoded, with the bytes of it that its chain identifier hashes: all but the signatures. */
function decodeGenesisBin(genesisBin: Uint8Array): { genesis: Genesis; genesisBytes: Uint8Array } {
  const r = new Reader(genesisBin);
  try {
    const genesis = readGenesis(r);
    const genesisBytes = genesisBin.subarray(0, genesisBin.length - r.remaining());
    r.seq(MAX_REGISTRY_AUTHORITIES, 4 + SIGNATURE_BYTES, 'genesis signatures', () => {
      r.u32('genesis signature authority');
      r.ed25519Signature('genesis signature');
    });
    r.finish('genesis file');
    return { genesis, genesisBytes };
  } catch (error) {
    if (error instanceof DecodeError) {
      throw badGenesis(error.message);
    }
    throw error;
  }
}

/** The genesis fields in the node's order. A field the SDK has no use for is read past, under the node's checks of it. */
function readGenesis(r: Reader): Genesis {
  r.version(GENESIS_FORMAT_VERSION, 'genesis format version');
  checkUtf8(r.varBytes(MAX_NETWORK_NAME_BYTES, 'genesis network name'));
  const versions = [
    { what: 'envelope', got: r.u16('genesis envelope version'), want: ENVELOPE_VERSION },
    { what: 'block payload', got: r.u16('genesis block payload version'), want: BLOCK_PAYLOAD_VERSION },
    { what: 'transaction', got: r.u16('genesis transaction version'), want: TX_VERSION },
    { what: 'certificate', got: r.u16('genesis certificate version'), want: COMMIT_CERTIFICATE_VERSION },
  ];
  const schemes = r.varBytes(MAX_GENESIS_SCHEMES, 'genesis schemes');
  // As the node does: a list that names no scheme set is read as scheme 0 alone, and refused afterwards.
  const p256 = schemes.join() === `${SCHEME_ED25519},${SCHEME_P256}`;
  const validators = r.seq(MAX_GENESIS_VALIDATORS, ACCOUNT_BYTES + 8, 'genesis validators', () => ({
    id: bytesToHex(r.ed25519Key('genesis validator')),
    trust: r.u64('genesis validator trust'),
  }));
  r.seq(MAX_GENESIS_ACCOUNTS, ACCOUNT_BYTES + 16, 'genesis initial ledger', () => {
    r.account('genesis account', p256);
    r.u128('genesis balance');
  });
  r.take(4 * 8 + 4, 'genesis timing');
  r.seq(MAX_REGISTRY_AUTHORITIES, ACCOUNT_BYTES, 'genesis registry authorities', () => {
    r.ed25519Key('genesis registry authority');
  });
  r.u32('genesis registry threshold');
  r.account('genesis fee account', p256);
  r.account('genesis arbiter', p256);
  r.account('genesis attestation issuer', p256);
  const enabledKinds = [...r.varBytes(MAX_GENESIS_ENABLED_KINDS, 'genesis enabled kinds')];
  r.take(2 * 16 + 3 * 8 + 3 * 4 + 8 + 4, 'genesis ledger section');
  r.take(32, 'genesis launch nonce');
  return { versions, schemes, validators, enabledKinds };
}

/** Refuse a network whose blocks this SDK could not read. */
function checkSupported({ versions, schemes }: Genesis): void {
  for (const { what, got, want } of versions) {
    if (got !== want) {
      throw unsupported(`its ${what} version is ${got}, and this SDK reads version ${want}`);
    }
  }
  if (!SCHEME_LISTS.includes(schemes.join())) {
    throw unsupported(`it enables the key schemes [${schemes.join(', ')}], and this SDK reads [0] and [0, 1]`);
  }
}

/** Refuse a name that is not UTF-8, by a function every JavaScript engine has: older engines of React Native have no `TextDecoder`. */
function checkUtf8(name: Uint8Array): void {
  try {
    decodeURIComponent(bytesToHex(name).replace(/../g, '%$&'));
  } catch {
    throw badGenesis('the network name is not UTF-8');
  }
}

function badGenesis(detail: string): CerebralError {
  return refused('bad_genesis_encoding', `The node would refuse this genesis file (bad_genesis_encoding): ${detail}.`, detail);
}

function unsupported(detail: string): CerebralError {
  return refused('unsupported_network', `This SDK does not read this network's blocks (unsupported_network): ${detail}.`, detail);
}

function refused(reason: string, message: string, detail?: string): CerebralError {
  return new CerebralError(CerebralErrorCode.InvalidArgument, message, { details: { reason, detail } });
}
