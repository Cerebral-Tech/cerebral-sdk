import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  blockHash,
  decodeCommittedBlock,
  encodeBlockPayload,
  encodeCommitEnvelope,
  encodeCommittedBlock,
  type BlockPayload,
  type CommitCertificate,
  type Network,
} from './block.js';
import { DecodeError, Reader, Writer, bytesToHex, hexToBytes } from './codec.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import { networkFromGenesis } from './genesis.js';
import { domainHash } from './hash.js';
import { measurements, resetMeasurements } from './measure.js';
import {
  MAX_FRAME_BYTES,
  MAX_GENESIS_ACCOUNTS,
  MAX_GENESIS_ENABLED_KINDS,
  MAX_GENESIS_SCHEMES,
  MAX_GENESIS_VALIDATORS,
  MAX_NETWORK_NAME_BYTES,
  MAX_REGISTRY_AUTHORITIES,
} from './node.generated.js';
import { encodeTransaction } from './tx.js';
import { ed25519PublicKey, ed25519Sign, p256Account } from './test-helpers.js';

// A fixture made on its first use inside a test, so this file loads before the code it tests exists
// (the brief's rule 7, tests first); a fixture whose making throws throws again at each use.
const once = <T>(make: () => T): (() => T) => {
  let made: { value: T } | undefined;
  return () => (made ??= { value: make() }).value;
};

const read = (name: string): { chain_id: string; vectors: Array<Record<string, unknown> & { name: string }> } =>
  JSON.parse(readFileSync(new URL(`../vectors/node/${name}`, import.meta.url), 'utf8'));
const genesis = read('genesis.json');
const consensus = read('consensus.json');
const nonces = genesis.vectors.find((v) => v.name === 'genesis_launch_nonce') as Record<string, unknown>;
const builds = nonces['builds'] as Array<Record<string, string>>;
const source = nonces['source_toml'] as string;

/** The node's first genesis.bin build with another list of key schemes, under the chain identifier its genesis bytes then have. */
function withSchemes(schemes: number[]): { bin: Uint8Array; chainId: string } {
  const build = builds[0] as Record<string, string>;
  const bin = hexToBytes(build['genesis_bin_hex'] as string);
  const genesisEnd = (build['genesis_hex'] as string).length / 2;
  // The list follows the u16 format version, the network name (a u64 length, then its bytes) and four u16 versions. The
  // build holds a u64 count of 1 and the byte 0.
  const listAt = 2 + 8 + Number(new DataView(bin.buffer, bin.byteOffset + 2, 8).getBigUint64(0, true)) + 4 * 2;
  const w = new Writer();
  w.raw(bin.slice(0, listAt));
  w.u64(BigInt(schemes.length));
  w.raw(Uint8Array.from(schemes));
  w.raw(bin.slice(listAt + 8 + 1, genesisEnd));
  const chainId = bytesToHex(domainHash('cerebral:genesis:v1', w.bytes()));
  w.raw(bin.slice(genesisEnd));
  return { bin: w.bytes(), chainId };
}

function reason(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return (error as { details?: { reason?: unknown } }).details?.reason;
  }
  return undefined;
}

describe('networkFromGenesis: a network read from the node genesis file whose hash is its chain identifier', () => {
  it('reads both genesis.bin builds of the node under their own chain identifiers, with the validators of their source and the kinds of their ledger section', () => {
    // The source's validators, read from its text apart from the decoder.
    const validators = [...source.matchAll(/\[\[validators\]\]\nid = "([0-9a-f]{64})"\ntrust = (\d+)\n/g)].map((m) => ({
      id: m[1] as string,
      trust: BigInt(m[2] as string),
    }));
    // The kinds, read by hand from the node's own encoding of the section that both files hold: three accounts, then a
    // u64 count and a byte for each kind.
    const section = genesis.vectors.find((v) => v.name === 'genesis_ledger_section')?.['bytes_hex'] as string;
    const kinds = [...hexToBytes(section)].slice(3 * 33 + 8, 3 * 33 + 8 + Number(new DataView(hexToBytes(section).buffer).getBigUint64(3 * 33, true)));
    expect(kinds).toEqual([1]);
    expect(validators.length).toBeGreaterThan(0);
    expect(builds).toHaveLength(2);
    for (const build of builds) {
      expect(build['genesis_hex']).toContain(section);
      const network = networkFromGenesis(hexToBytes(build['genesis_bin_hex'] as string), build['chain_id'] as string);
      expect(network.chainId).toBe(build['chain_id']);
      expect(network.validators).toEqual(validators);
      expect(network.enabledKinds).toEqual(kinds);
      expect(network.enabledSchemes).toEqual([0]);
    }
  });

  it("refuses a file under another chain's identifier, and a file changed by one byte, as wrong_chain", () => {
    const [first, second] = builds as [Record<string, string>, Record<string, string>];
    const bin = hexToBytes(first['genesis_bin_hex'] as string);
    expect(reason(() => networkFromGenesis(bin, second['chain_id'] as string))).toBe('wrong_chain');
    // The network name's first letter (after the u16 version and the u64 length) changed to another letter.
    const changed = bin.slice();
    changed[10] = (changed[10] as number) === 0x61 ? 0x62 : 0x61;
    expect(reason(() => networkFromGenesis(changed, first['chain_id'] as string))).toBe('wrong_chain');
    // Control: the file as built reads under its own identifier.
    expect(reason(() => networkFromGenesis(bin, first['chain_id'] as string))).toBeUndefined();
  });

  it('refuses bytes the node genesis decoder refuses: trailing, cut short, or the genesis without its signatures', () => {
    const first = builds[0] as Record<string, string>;
    const bin = hexToBytes(first['genesis_bin_hex'] as string);
    for (const bytes of [new Uint8Array([...bin, 0]), bin.slice(0, -1), hexToBytes(first['genesis_hex'] as string)]) {
      expect(reason(() => networkFromGenesis(bytes, first['chain_id'] as string))).toBe('bad_genesis_encoding');
    }
  });
});

describe('the block readers take a network only from networkFromGenesis (S2)', () => {
  const first = builds[0] as Record<string, string>;
  const network = once(() => networkFromGenesis(hexToBytes(first['genesis_bin_hex'] as string), first['chain_id'] as string));
  const committed = hexToBytes(consensus.vectors.find((v) => v.name === 'committed_block')?.['bytes_hex'] as string);

  it("c2_verifies the node's committed block against the network of its genesis file", () => {
    expect(consensus.chain_id).toBe(first['chain_id']);
    expect(decodeCommittedBlock(committed, network()).block.height).toBeGreaterThan(0n);
  });

  it('c2_refuses the same validators and chain identifier handed over any other way', () => {
    const copied: Network = { ...network(), validators: [...network().validators] };
    expect(reason(() => decodeCommittedBlock(committed, copied))).toBe('network_not_from_genesis');
  });

  it('c2_cannot be changed after networkFromGenesis returns it: no other chain or validator set enters a network the readers accept', () => {
    const stranger = { id: 'ab'.repeat(32), trust: 1n };
    const writable = network() as unknown as { chainId: string; validators: unknown[]; enabledKinds: number[] };
    expect(() => {
      writable.chainId = 'ee'.repeat(32);
    }).toThrow(TypeError);
    expect(() => {
      writable.validators = [stranger];
    }).toThrow(TypeError);
    expect(() => writable.validators.push(stranger)).toThrow(TypeError);
    expect(() => {
      (writable.validators[0] as { id: string }).id = stranger.id;
    }).toThrow(TypeError);
    expect(() => writable.enabledKinds.push(0x40)).toThrow(TypeError);
    expect(() => (network().enabledSchemes as number[]).push(1)).toThrow(TypeError);
    // Control: the network reads the node's committed block as before.
    expect(decodeCommittedBlock(committed, network()).block.height).toBeGreaterThan(0n);
  });

  it('c2_cs4_reads a block certified on a network that enables both key schemes, as the devnet and the testnet do', () => {
    const { bin, chainId } = withSchemes([0, 1]);
    const both = networkFromGenesis(bin, chainId);
    const payload: BlockPayload = { height: 1n, parentHash: 'aa'.repeat(32), transactions: [], postRoot: 'bb'.repeat(32) };
    const block = { parent: payload.parentHash, height: 1n, proposerIndex: 0, payload: bytesToHex(encodeBlockPayload(payload)) };
    const certificate: CommitCertificate = { chainId, height: 1n, view: 0n, digest: blockHash(block), signers: [] };
    // The build's four validators are the keys of the test seeds 0x11 to 0x14. Three of them sign.
    const keys = [0x11, 0x12, 0x13, 0x14].map((byte) => new Uint8Array(32).fill(byte)).map((seed) => ({ seed, id: bytesToHex(ed25519PublicKey(seed)) }));
    keys.sort((a, b) => (a.id < b.id ? -1 : 1));
    expect(both.validators.map((v) => v.id).sort()).toEqual(keys.map((k) => k.id));
    certificate.signers = keys.slice(0, 3).map(({ seed, id }, index) => ({
      index,
      signature: bytesToHex(ed25519Sign(seed, domainHash('cerebral:envelope:v2', encodeCommitEnvelope(certificate, id)))),
    }));
    expect(decodeCommittedBlock(encodeCommittedBlock({ block, certificate }), both)).toEqual({ block, certificate, payload });
  });
});

describe('networkFromGenesis: a network on versions or key schemes this SDK does not read', () => {
  const first = builds[0] as Record<string, string>;
  const bin = hexToBytes(first['genesis_bin_hex'] as string);
  // After the u16 format version, the network name (a u64 length, then its bytes), then four u16 versions,
  // then the enabled schemes (a u64 count, then one byte each).
  const nameLength = Number(new DataView(bin.buffer, bin.byteOffset + 2, 8).getBigUint64(0, true));
  const versionsAt = 10 + nameLength;
  const schemesAt = versionsAt + 8 + 8;

  it.each([
    ['envelope', 0],
    ['block payload', 2],
    ['transaction', 4],
    ['certificate', 6],
  ])('refuses a %s version other than the one it reads as unsupported_network', (what, offset) => {
    const changed = bin.slice();
    changed[versionsAt + offset] = 3;
    expect(reason(() => networkFromGenesis(changed, first['chain_id'] as string))).toBe('unsupported_network');
    expect(() => networkFromGenesis(changed, first['chain_id'] as string)).toThrow(
      `This SDK does not read this network's blocks (unsupported_network): its ${what} version is 3, and this SDK reads version 2.`,
    );
  });

  it('cs4_refuses a list of key schemes without Ed25519 (scheme 0) as unsupported_network', () => {
    expect(bin[schemesAt]).toBe(0);
    const changed = bin.slice();
    changed[schemesAt] = 1;
    expect(reason(() => networkFromGenesis(changed, first['chain_id'] as string))).toBe('unsupported_network');
  });

  it('cs4_reads a network that enables scheme 1 beside scheme 0, as the devnet and the testnet do, and refuses every list the node refuses', () => {
    const both = withSchemes([0, 1]);
    const alone = networkFromGenesis(bin, first['chain_id'] as string);
    expect(networkFromGenesis(both.bin, both.chainId)).toEqual({ ...alone, chainId: both.chainId, enabledSchemes: [0, 1] });
    // Control: the list as built, written the same way, gives the file as built.
    expect(withSchemes([0])).toEqual({ bin, chainId: first['chain_id'] });
    for (const list of [[], [1], [1, 0], [0, 0], [0, 2], [0, 1, 1], [0, 1, 2]]) {
      const changed = withSchemes(list);
      expect(reason(() => networkFromGenesis(changed.bin, changed.chainId)), `[${list}]`).toBe('unsupported_network');
      expect(() => networkFromGenesis(changed.bin, changed.chainId)).toThrow(
        `(unsupported_network): it enables the key schemes [${list.join(', ')}], and this SDK reads [0] and [0, 1].`,
      );
    }
  });
});

describe('networkFromGenesis: a genesis file that holds accounts of scheme 1', () => {
  /** The file of `withSchemes(schemes)` with its first ledger account, or its fee account, replaced by a scheme 1 account. */
  function withP256Account(schemes: number[], which: 'initial ledger' | 'fee account'): { bin: Uint8Array; chainId: string } {
    const { bin } = withSchemes(schemes);
    const view = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
    const u64 = (at: number): number => Number(view.getBigUint64(at, true));
    const schemesAt = 10 + u64(2) + 8;
    const validatorsAt = schemesAt + 8 + u64(schemesAt);
    const accountsAt = validatorsAt + 8 + u64(validatorsAt) * (33 + 8);
    const authoritiesAt = accountsAt + 8 + u64(accountsAt) * (33 + 16) + 4 * 8 + 4;
    const feeAt = authoritiesAt + 8 + u64(authoritiesAt) * 33 + 4;
    const at = which === 'fee account' ? feeAt : accountsAt + 8;
    const account = hexToBytes(p256Account(new Uint8Array(32).fill(0x31)).address);
    const changed = new Uint8Array([...bin.slice(0, at), ...account, ...bin.slice(at + 33)]);
    // All but the authority signatures, a u64 count of one and 4 + 65 bytes, is what the chain identifier hashes.
    const signatures = 8 + 4 + 65;
    return { bin: changed, chainId: bytesToHex(domainHash('cerebral:genesis:v1', changed.slice(0, -signatures))) };
  }

  it.each(['initial ledger', 'fee account'] as const)('cs4_reads a scheme 1 account in the %s against the list of the file', (which) => {
    const both = withP256Account([0, 1], which);
    expect(networkFromGenesis(both.bin, both.chainId).enabledSchemes).toEqual([0, 1]);
    const alone = withP256Account([0], which);
    expect(reason(() => networkFromGenesis(alone.bin, alone.chainId))).toBe('bad_genesis_encoding');
    expect(() => networkFromGenesis(alone.bin, alone.chainId)).toThrow('scheme_disabled');
  });

  it("cs4_the block readers take the schemes of the network's genesis file", () => {
    const keys = [0x11, 0x12, 0x13, 0x14].map((byte) => new Uint8Array(32).fill(byte)).map((seed) => ({ seed, id: bytesToHex(ed25519PublicKey(seed)) }));
    keys.sort((a, b) => (a.id < b.id ? -1 : 1));
    const signer = p256Account(new Uint8Array(32).fill(0x31));
    for (const [schemes, want] of [[[0, 1], undefined], [[0], 'bad_tx_encoding']] as const) {
      const { bin, chainId } = withSchemes([...schemes]);
      const tx: BlockPayload['transactions'][number]['tx'] = {
        chainId,
        signer: signer.address,
        nonce: 0n,
        body: { type: 'InstantPayment', to: `00${keys[0]?.id}`, amount: 1n, reference: '00'.repeat(32) },
      };
      const signature = bytesToHex(signer.sign(domainHash('cerebral:tx:v2', encodeTransaction(tx))));
      const payload: BlockPayload = { height: 1n, parentHash: 'aa'.repeat(32), transactions: [{ tx, signature }], postRoot: 'bb'.repeat(32) };
      const block = { parent: payload.parentHash, height: 1n, proposerIndex: 0, payload: bytesToHex(encodeBlockPayload(payload)) };
      const certificate: CommitCertificate = { chainId, height: 1n, view: 0n, digest: blockHash(block), signers: [] };
      certificate.signers = keys.slice(0, 3).map(({ seed, id }, index) => ({
        index,
        signature: bytesToHex(ed25519Sign(seed, domainHash('cerebral:envelope:v2', encodeCommitEnvelope(certificate, id)))),
      }));
      const committed = encodeCommittedBlock({ block, certificate });
      expect(reason(() => decodeCommittedBlock(committed, networkFromGenesis(bin, chainId))), `[${schemes}]`).toBe(want);
    }
  });
});

describe('networkFromGenesis: input refused before it is read, and each call counted under genesis (H7, G4)', () => {
  const first = builds[0] as Record<string, string>;
  const second = builds[1] as Record<string, string>;
  const bin = hexToBytes(first['genesis_bin_hex'] as string);
  const chain = first['chain_id'] as string;
  const failure = (fn: () => unknown): CerebralError | undefined => {
    try {
      fn();
    } catch (error) {
      expect(CerebralError.is(error)).toBe(true);
      return error as CerebralError;
    }
    return undefined;
  };

  it('refuses input that is not a byte array, and a file over the frame limit before reading it', () => {
    const notBytes = failure(() => networkFromGenesis(first['genesis_bin_hex'] as unknown as Uint8Array, chain));
    expect(notBytes?.code).toBe(CerebralErrorCode.InvalidArgument);
    expect(notBytes?.message).toMatch(/Uint8Array/);
    const over = failure(() => networkFromGenesis(new Uint8Array(MAX_FRAME_BYTES + 1), chain));
    expect(over?.details?.reason).toBe('bad_genesis_encoding');
    expect(over?.message).toMatch(/over its limit/);
    // Control: a file of exactly the limit is read, and refused for what it holds, not for its size.
    const atLimit = failure(() => networkFromGenesis(new Uint8Array(MAX_FRAME_BYTES), chain));
    expect(atLimit?.details?.reason).toBe('bad_genesis_encoding');
    expect(atLimit?.message).not.toMatch(/over its limit/);
  });

  it('refuses a file handed over without its chain identifier, before reading it', () => {
    // The file as built and bytes the genesis decoder refuses: a reader that read the file first would
    // refuse the second for its encoding.
    for (const bytes of [bin, new Uint8Array([0xff])]) {
      for (const missing of [undefined, null, ''] as unknown as string[]) {
        const refused = failure(() => networkFromGenesis(bytes, missing));
        expect(refused?.code).toBe(CerebralErrorCode.InvalidArgument);
        expect(refused?.message).toMatch(/^chainId /);
      }
    }
    // Control: the same file reads under its own identifier.
    expect(networkFromGenesis(bin, chain).chainId).toBe(chain);
  });

  it('counts each call under genesis: ok, or the refusal by its reason', () => {
    resetMeasurements();
    expect(networkFromGenesis(bin, chain).chainId).toBe(chain);
    expect(failure(() => networkFromGenesis(bin, second['chain_id'] as string))?.details?.reason).toBe('wrong_chain');
    expect(failure(() => networkFromGenesis(new Uint8Array([...bin, 0]), chain))?.details?.reason).toBe('bad_genesis_encoding');
    expect(failure(() => networkFromGenesis('00' as unknown as Uint8Array, chain))?.code).toBe(CerebralErrorCode.InvalidArgument);
    expect(measurements()).toEqual({
      'genesis:bad_genesis_encoding': 1,
      'genesis:invalid_argument': 1,
      'genesis:ok': 1,
      'genesis:wrong_chain': 1,
    });
  });

  it('counts an error that is no refusal of the SDK as error, and throws it on as it was', () => {
    resetMeasurements();
    const odd = new Error('raised by the input');
    const hostile = Object.defineProperty(bin.slice(), 'length', {
      get: () => {
        throw odd;
      },
    });
    expect(() => networkFromGenesis(hostile, chain)).toThrow(odd);
    expect(measurements()).toEqual({ 'genesis:error': 1 });
  });

  it('gives the counts sorted by key, whatever came first, until they are set back', () => {
    resetMeasurements();
    failure(() => networkFromGenesis(bin, second['chain_id'] as string));
    networkFromGenesis(bin, chain);
    networkFromGenesis(bin, chain);
    expect(Object.entries(measurements())).toEqual([['genesis:ok', 2], ['genesis:wrong_chain', 1]]);
    resetMeasurements();
    expect(measurements()).toEqual({});
  });

  it('says what it refuses, with the values that tell it', () => {
    const says = (bytes: Uint8Array, chainId: string): string | undefined => failure(() => networkFromGenesis(bytes, chainId))?.message;
    expect(says(bin, second['chain_id'] as string)).toBe(
      `The genesis file is that of chain ${chain}, not of ${second['chain_id']} (wrong_chain): its validators would certify another chain's blocks. Take the file from the operator of the configured network.`,
    );
    expect(says(new Uint8Array(MAX_FRAME_BYTES + 1), chain)).toBe(
      `The node would refuse this genesis file (bad_genesis_encoding): a genesis file of ${MAX_FRAME_BYTES + 1} bytes is over its limit of ${MAX_FRAME_BYTES}.`,
    );
    expect(says(new Uint8Array([...bin, 0]), chain)).toBe('The node would refuse this genesis file (bad_genesis_encoding): trailing_bytes while reading genesis file.');
    expect(says(new Uint8Array([2, ...bin.slice(1)]), chain)).toBe('The node would refuse this genesis file (bad_genesis_encoding): genesis format version 2 is not 1.');
    expect(says(bin, '00'.repeat(32))).toMatch(/^chainId is all zero/);
    expect(failure(() => networkFromGenesis(bin.slice(0, 1), chain))?.details).toEqual({
      reason: 'bad_genesis_encoding',
      detail: 'truncated while reading genesis format version',
    });
  });
});

describe('networkFromGenesis: a name that is not text, and a list count over the node limit (H7)', () => {
  const first = builds[0] as Record<string, string>;
  const bin = hexToBytes(first['genesis_bin_hex'] as string);
  const chain = first['chain_id'] as string;
  // After the u16 format version, the network name (a u64 length, then its bytes), then four u16 versions, then the
  // enabled schemes (a u64 count, then one byte each), as the version tests above read the file.
  const nameLength = Number(new DataView(bin.buffer, bin.byteOffset + 2, 8).getBigUint64(0, true));
  const schemesCountAt = 10 + nameLength + 8;
  const withU64 = (at: number, value: bigint): Uint8Array => {
    const changed = bin.slice();
    new DataView(changed.buffer, changed.byteOffset + at, 8).setBigUint64(0, value, true);
    return changed;
  };
  const refusedWith = (bytes: Uint8Array): { reason?: string; message: string } => {
    try {
      networkFromGenesis(bytes, chain);
    } catch (error) {
      return { reason: (error as CerebralError).details?.reason, message: (error as CerebralError).message };
    }
    return { message: '' };
  };

  it('refuses a network name that is not UTF-8 text as bad_genesis_encoding, before the hash is compared', () => {
    const changed = bin.slice();
    changed[10] = 0xff;
    expect(refusedWith(changed)).toEqual({
      reason: 'bad_genesis_encoding',
      message: 'The node would refuse this genesis file (bad_genesis_encoding): the network name is not UTF-8.',
    });
    // Control: another letter in the same place is text, so the file reads and is refused only by its hash.
    const letter = bin.slice();
    letter[10] = (letter[10] as number) === 0x61 ? 0x62 : 0x61;
    expect(refusedWith(letter).reason).toBe('wrong_chain');
  });

  it.each([
    ['a letter of two bytes', [0xc3, 0xa9], true],
    ['a sign of three', [0xe2, 0x82, 0xac], true],
    ['a character of four, the last Unicode has', [0xf4, 0x8f, 0xbf, 0xbf], true],
    ['a byte that continues nothing', [0x80, 0x61], false],
    ['a letter cut short', [0xc3, 0x61], false],
    ['a zero byte written in two', [0xc0, 0x80], false],
    ['half of a surrogate pair', [0xed, 0xa0, 0x80], false],
    ['a number past the last character', [0xf4, 0x90, 0x80, 0x80], false],
  ])('takes a network name that holds %s for what it is, UTF-8 or not', (_, bytes, isText) => {
    const changed = bin.slice();
    changed.set(bytes, 10);
    // A name that is text changes the file's hash alone.
    expect(refusedWith(changed).reason).toBe(isText ? 'wrong_chain' : 'bad_genesis_encoding');
  });

  it("refuses a list count over the node's limit before reading the list: the name's length and the schemes", () => {
    expect(refusedWith(withU64(2, BigInt(MAX_NETWORK_NAME_BYTES + 1))).message).toMatch(
      new RegExp(`a count of ${MAX_NETWORK_NAME_BYTES + 1} is over the limit of ${MAX_NETWORK_NAME_BYTES}`),
    );
    expect(refusedWith(withU64(schemesCountAt, BigInt(MAX_GENESIS_SCHEMES + 1))).message).toMatch(
      new RegExp(`a count of ${MAX_GENESIS_SCHEMES + 1} is over the limit of ${MAX_GENESIS_SCHEMES}`),
    );
    // Control: the counts as built read, the file refused only by the identifier of another build.
    expect(new DataView(bin.buffer, bin.byteOffset + schemesCountAt, 8).getBigUint64(0, true)).toBeGreaterThan(0n);
    expect(refusedWith(bin).message).toBe('');
  });

  // Where each list count of the file stands, walked here by the layout's own sizes, apart from the reader.
  const u64At = (at: number): number => Number(new DataView(bin.buffer, bin.byteOffset + at, 8).getBigUint64(0, true));
  const validatorsAt = schemesCountAt + 8 + u64At(schemesCountAt);
  const accountsAt = validatorsAt + 8 + u64At(validatorsAt) * (33 + 8);
  const authoritiesAt = accountsAt + 8 + u64At(accountsAt) * (33 + 16) + 4 * 8 + 4;
  const kindsAt = authoritiesAt + 8 + u64At(authoritiesAt) * 33 + 4 + 3 * 33;
  const signaturesAt = kindsAt + 8 + u64At(kindsAt) + 80 + 32;

  it.each([
    ['network name', 2, MAX_NETWORK_NAME_BYTES, 1],
    ['schemes', schemesCountAt, MAX_GENESIS_SCHEMES, 1],
    ['validators', validatorsAt, MAX_GENESIS_VALIDATORS, 33 + 8],
    ['initial ledger', accountsAt, MAX_GENESIS_ACCOUNTS, 33 + 16],
    ['registry authorities', authoritiesAt, MAX_REGISTRY_AUTHORITIES, 33],
    ['enabled kinds', kindsAt, MAX_GENESIS_ENABLED_KINDS, 1],
    ['signatures', signaturesAt, MAX_REGISTRY_AUTHORITIES, 4 + 65],
  ])('refuses a count of the %s over its limit, and one the bytes left cannot hold', (list, at, limit, item) => {
    /** What is said of the file up to this list, then `count` and `left` zero bytes. */
    const said = (count: number, left: number): string => {
      const w = new Writer();
      w.raw(bin.slice(0, at));
      w.u64(BigInt(count));
      w.raw(new Uint8Array(left));
      return refusedWith(w.bytes()).message;
    };
    expect(said(limit + 1, 0)).toContain(`genesis ${list}: a count of ${limit + 1} is over the limit of ${limit}`);
    expect(said(limit, 0)).toContain(`genesis ${list}: a count of ${limit} is more than the remaining 0 bytes can hold`);
    expect(said(2, 2 * item - 1)).toContain(`genesis ${list}: a count of 2 is more than the remaining ${2 * item - 1} bytes can hold`);
    expect(said(2, 2 * item)).not.toContain('bytes can hold');
  });

  it('cs4_refuses a scheme byte other than 0 before every key and signature of the file', () => {
    for (const [what, at] of [
      ['validator', validatorsAt + 8],
      ['account', accountsAt + 8],
      ['registry authority', authoritiesAt + 8],
      ['fee account', kindsAt - 3 * 33],
      ['arbiter', kindsAt - 2 * 33],
      ['attestation issuer', kindsAt - 33],
      ['signature', signaturesAt + 8 + 4],
    ] as const) {
      expect(bin[at], what).toBe(0);
      for (const [scheme, failure] of [[1, 'scheme_disabled'], [7, 'scheme_unknown']] as const) {
        const changed = bin.slice();
        changed[at] = scheme;
        expect(refusedWith(changed)).toMatchObject({
          reason: 'bad_genesis_encoding',
          message: expect.stringContaining(`${failure} while reading genesis ${what}`),
        });
      }
    }
  });

  it('refuses the file cut short at every length, naming the field it ends in', () => {
    const fields: Array<[string, number]> = [
      ['format version', 2],
      ['network name', 8 + nameLength],
      ['envelope version', 2],
      ['block payload version', 2],
      ['transaction version', 2],
      ['certificate version', 2],
      ['schemes', 8 + 1],
      ['validators', accountsAt - validatorsAt],
      ['initial ledger', authoritiesAt - accountsAt - (4 * 8 + 4)],
      ['timing', 4 * 8 + 4],
      ['registry authorities', 8 + 33 * u64At(authoritiesAt)],
      ['registry threshold', 4],
      ['fee account', 33],
      ['arbiter', 33],
      ['attestation issuer', 33],
      ['enabled kinds', 8 + u64At(kindsAt)],
      ['ledger section', 80],
      ['launch nonce', 32],
      ['signatures', 8 + 4 + 65],
    ];
    let length = 0;
    for (const [field, size] of fields) {
      for (const end = length + size; length < end; length++) {
        expect(refusedWith(bin.slice(0, length)), `${length} bytes`).toMatchObject({
          reason: 'bad_genesis_encoding',
          message: expect.stringContaining(`genesis ${field}`),
        });
      }
    }
    expect(length).toBe(bin.length);
  });

  it("refuses a change to any byte the chain identifier covers, and reads the registry authorities' signatures for their form alone", () => {
    expect(signaturesAt).toBe((first['genesis_hex'] as string).length / 2);
    for (let at = 0; at < signaturesAt; at++) {
      const changed = bin.slice();
      changed[at] = (changed[at] as number) ^ 1;
      expect(refusedWith(changed).reason, `byte ${at}`).toMatch(/^(wrong_chain|bad_genesis_encoding|unsupported_network)$/);
    }
    const otherSignature = bin.slice();
    otherSignature[bin.length - 1] = (otherSignature[bin.length - 1] as number) ^ 1;
    expect(networkFromGenesis(otherSignature, chain)).toEqual(networkFromGenesis(bin, chain));
  });

  it("the codec's reader says which check a version or a count fails", () => {
    const fails = (hex: string, read: (r: Reader) => unknown): unknown[] => {
      try {
        read(new Reader(hexToBytes(hex)));
      } catch (error) {
        return error instanceof DecodeError ? [error.failure, error.what, error.message] : [error];
      }
      return [];
    };
    expect(fails('0101', (r) => r.version(2, 'x version'))).toEqual(['version', 'x version', 'x version 257 is not 2']);
    expect(fails('0300000000000000', (r) => r.lenPrefix(2, 1, 'list'))).toEqual(['count', 'list', 'list: a count of 3 is over the limit of 2']);
    expect(fails('0200000000000000ff', (r) => r.lenPrefix(2, 1, 'list'))).toEqual(['count', 'list', 'list: a count of 2 is more than the remaining 1 bytes can hold']);
  });
});
