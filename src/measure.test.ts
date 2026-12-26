import { describe, expect, it } from 'vitest';
import * as entry from './index.js';
import { fakeFetch, httpResponse } from './test-helpers.js';

// Until the package exports them, the new names are typed by the modules that hold them.
type Modules = typeof import('./block.js') & typeof import('./build.js') & typeof import('./genesis.js') & typeof import('./measure.js');
const sdk = entry as typeof entry & Modules;

const CHAIN = 'd2'.repeat(32);

describe('the counts an app reads', () => {
  it.fails('h8_hold where a check ran and what came of it, and nothing of what it was given', async () => {
    // What a user might type, handed to every check that counts.
    const typed = 'Mrs Example, account 8001015009087';
    const bytes = new TextEncoder().encode(typed);
    const { fetch } = fakeFetch(() => httpResponse(400, { reason: typed, detail: typed }));
    const cerebral = new sdk.CerebralClient({ fetch, chainId: CHAIN });
    const network = { chainId: CHAIN, validators: ['11', '22', '33', '44'].map((x) => ({ id: x.repeat(32), trust: 1n })), enabledKinds: [1] };
    const committed = {
      block: { parent: CHAIN, height: 1n, proposerIndex: 0, payload: '' },
      certificate: { chainId: CHAIN, height: 1n, view: 0n, digest: CHAIN, signers: [] },
    };
    sdk.resetMeasurements();
    expect(sdk.measurements()).toEqual({});
    expect(() => sdk.buildInstantPayment(CHAIN, { from: typed, to: typed, amount: typed, nonce: 0 })).toThrow();
    expect(() => sdk.networkFromGenesis(bytes, CHAIN)).toThrow();
    expect(() => sdk.decodeCommittedBlock(bytes, network)).toThrow();
    expect(() => sdk.verifyCommittedBlock(committed, network)).toThrow();
    await expect(cerebral.sign({ domain: typed as entry.DomainTag, bytes: 'ab' })).rejects.toThrow();
    expect((await cerebral.submitTx({ raw: 'ab' })).reason).toBe(typed);
    expect(sdk.measurements()).toEqual({
      'block:network_not_from_genesis': 1,
      'builder:invalid_argument': 1,
      'certificate:network_not_from_genesis': 1,
      'genesis:bad_genesis_encoding': 1,
      'node:unknown_reason': 1,
      'signing:unknown_domain': 1,
    });
    sdk.resetMeasurements();
    expect(sdk.measurements()).toEqual({});
  });
});
