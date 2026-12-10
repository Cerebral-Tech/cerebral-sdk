import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeCommittedBlock, type Network } from './block.js';
import { hexToBytes } from './codec.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import { networkFromGenesis } from './genesis.js';
import { measurements, resetMeasurements } from './measure.js';
import { MAX_FRAME_BYTES, MAX_GENESIS_SCHEMES, MAX_NETWORK_NAME_BYTES } from './node.generated.js';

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

function reason(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return (error as { details?: { reason?: unknown } }).details?.reason;
  }
  return undefined;
}

describe('networkFromGenesis: a network read from the node genesis file whose hash is its chain identifier', () => {
  it.fails('reads both genesis.bin builds of the node under their own chain identifiers, with the validators and kinds of their source', () => {
    // The source's validators and kinds, read from its text apart from the decoder.
    const validators = [...source.matchAll(/\[\[validators\]\]\nid = "([0-9a-f]{64})"\ntrust = (\d+)\n/g)].map((m) => ({
      id: m[1] as string,
      trust: BigInt(m[2] as string),
    }));
    const kinds = (/\nenabled_kinds = \[([0-9, ]+)\]\n/.exec(source)?.[1] ?? '').split(',').map((k) => Number(k.trim()));
    expect(validators.length).toBeGreaterThan(0);
    expect(builds).toHaveLength(2);
    for (const build of builds) {
      const network = networkFromGenesis(hexToBytes(build['genesis_bin_hex'] as string), build['chain_id'] as string);
      expect(network.chainId).toBe(build['chain_id']);
      expect(network.validators).toEqual(validators);
      expect(network.enabledKinds).toEqual(kinds);
    }
  });

  it.fails("refuses a file under another chain's identifier, and a file changed by one byte, as wrong_chain", () => {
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

  it.fails('refuses bytes the node genesis decoder refuses: trailing, cut short, or the genesis without its signatures', () => {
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

  it.fails("c2_verifies the node's committed block against the network of its genesis file", () => {
    expect(consensus.chain_id).toBe(first['chain_id']);
    expect(decodeCommittedBlock(committed, network()).block.height).toBeGreaterThan(0n);
  });

  it.fails('c2_refuses the same validators and chain identifier handed over any other way', () => {
    const copied: Network = { ...network(), validators: [...network().validators] };
    expect(reason(() => decodeCommittedBlock(committed, copied))).toBe('network_not_from_genesis');
  });

  it.fails('c2_cannot be changed after networkFromGenesis returns it: no other chain or validator set enters a network the readers accept', () => {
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
    // Control: the network reads the node's committed block as before.
    expect(decodeCommittedBlock(committed, network()).block.height).toBeGreaterThan(0n);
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

  it.fails.each([
    ['envelope', 0],
    ['block payload', 2],
    ['transaction', 4],
    ['certificate', 6],
  ])('refuses a %s version other than the one it reads as unsupported_network', (_, offset) => {
    const changed = bin.slice();
    changed[versionsAt + offset] = 3;
    expect(reason(() => networkFromGenesis(changed, first['chain_id'] as string))).toBe('unsupported_network');
  });

  it.fails('refuses a key scheme other than Ed25519 (scheme 0) as unsupported_network', () => {
    expect(bin[schemesAt]).toBe(0);
    const changed = bin.slice();
    changed[schemesAt] = 1;
    expect(reason(() => networkFromGenesis(changed, first['chain_id'] as string))).toBe('unsupported_network');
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

  it.fails('refuses input that is not a byte array, and a file over the frame limit before reading it', () => {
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

  it.fails('refuses a file handed over without its chain identifier, before reading it', () => {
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

  it.fails('counts each call under genesis: ok, or the refusal by its reason', () => {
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

  it.fails('refuses a network name that is not UTF-8 text as bad_genesis_encoding, before the hash is compared', () => {
    const changed = bin.slice();
    changed[10] = 0xff;
    expect(refusedWith(changed)).toMatchObject({ reason: 'bad_genesis_encoding', message: expect.stringMatching(/not UTF-8/) });
    // Control: another letter in the same place is text, so the file reads and is refused only by its hash.
    const letter = bin.slice();
    letter[10] = (letter[10] as number) === 0x61 ? 0x62 : 0x61;
    expect(refusedWith(letter).reason).toBe('wrong_chain');
  });

  it.fails("refuses a list count over the node's limit before reading the list: the name's length and the schemes", () => {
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
});
