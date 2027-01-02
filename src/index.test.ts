import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import * as sdk from './index.js';

// How long a busy machine may take for one test, whose work is computing alone.
vi.setConfig({ testTimeout: 60_000 });

const path = (relative: string): string => fileURLToPath(new URL(relative, import.meta.url));
const ENTRY = path('index.ts');
const README = readFileSync(path('../README.md'), 'utf8');

// The interface: a name added, removed or renamed changes these lists, and with them the version and the changelog.
const VALUES = {
  '0.1.0-pre': [
    'CerebralClient', 'CerebralError', 'CerebralErrorCode', 'DomainTag', 'MAX_TX_BYTES', 'MIN_TX_BYTES', 'SCHEME_ED25519',
    'SCHEME_P256', 'TX_VERSION', 'TxKind', 'ZERO_REFERENCE', 'bytesToHex', 'checkReceivingAddress', 'decodeSignedTx',
    'deserialiseSignedTransaction', 'encodeSignedTx', 'encodeTransaction', 'hexToBytes', 'normaliseHex', 'randomReference',
    'saltedReference', 'serialiseSignedTransaction', 'signedTxLength', 'transactionId', 'verifySignedTx',
  ],
  '0.2.0-pre': [
    'GatewayClient', 'HANDLE_RULE', 'MAX_BLOCKS_PER_RESPONSE', 'MAX_BLOCK_RESPONSE_BYTES', 'MAX_FRAME_BYTES', 'SafeSender', 'blockHash', 'buildDisputeResolve',
    'buildIdentityAttest', 'buildInstantPayment', 'buildMandateCancel', 'buildMandateCollect', 'buildMandateCreate',
    'buildNameRegister', 'buildProtectedPayment', 'buildRefund', 'buildReversalAccept', 'buildReversalRefuse',
    'buildReversalRequest', 'checkName', 'decodeBlockRequest', 'decodeBlockResponse', 'decodeCommittedBlock', 'encodeBlockRequest',
    'isKnownReason', 'measurements', 'nameFromHex', 'networkFromGenesis', 'resetMeasurements', 'verifyCommittedBlock',
  ],
};
const TYPES = {
  '0.1.0-pre': [
    'AccountView', 'Address', 'AppAttestation', 'AttestationProvider', 'Balance', 'CapabilityScope', 'CapabilityToken',
    'CerebralClientOptions', 'CerebralErrorDetails', 'CerebralErrorOptions', 'ChainEvent', 'ChainEventKind', 'ChainId',
    'ChainStatus', 'DisputeResolveBody', 'EventHandler', 'FetchLike', 'Hex', 'HttpRequestInit', 'HttpResponse',
    'IdentityAttestBody', 'InstantPaymentBody', 'MandateCancelBody', 'MandateCollectBody', 'MandateCreateBody',
    'NameRegisterBody', 'ProtectedPaymentBody', 'RefundBody', 'ReversalAcceptBody', 'ReversalRefuseBody', 'ReversalRequestBody',
    'SaltedReference', 'SignPayload', 'SignedPayload', 'SignedTransaction', 'SignedTx', 'SubscribeOptions', 'SubscriptionHandle',
    'Transaction', 'TransactionReceipt', 'TransferIntent', 'TxBody', 'TxKindName', 'TxRefusalReason', 'TxRules',
    'UnspendableAddressReason', 'WebSocketFactory', 'WebSocketLike',
  ],
  '0.2.0-pre': [
    'Block', 'BlockPayload', 'BlockRequest', 'BuilderRefusalReason', 'CallOptions', 'CertificateRefusalReason', 'CertificateSigner',
    'ChainBlock', 'CommitCertificate', 'CommittedBlock', 'CommittedPayment', 'DisputeResolveIntent', 'FollowOptions', 'Gateway',
    'GatewayClientOptions', 'GatewayFetch', 'GatewayRequest', 'GatewayResponse', 'IdentityAttestIntent', 'KnownReason',
    'KnownSubmitReason', 'MandateCancelIntent', 'MandateCollectIntent', 'MandateCreateIntent', 'MeasuredSource',
    'NameCases', 'NameCheck', 'NameLookup', 'NameRefusalReason', 'NameRegisterIntent', 'NameWarning', 'Network', 'NoReferenceIntent', 'OutcomeCases', 'PageOptions', 'ProtectedPaymentIntent', 'RecoverOptions', 'RecoveredStore', 'RefundIntent',
    'RefusedPayment', 'ReplacedPayment', 'ReversalAcceptIntent', 'ReversalRefuseIntent', 'ReversalRequestIntent', 'SafeSenderOptions', 'SendOptions',
    'SendOutcome', 'SendStore', 'SentPayment', 'SignerIntent', 'StreamOptions', 'SubmitAnswer', 'TransactionBuilder',
    'TransactionSigner', 'UnknownPayment', 'Validator', 'VerifiedBlock', 'VerifiedBlockResponse',
  ],
};
const all = (names: Record<string, string[]>): string[] => Object.values(names).flat().sort();

// What the README's examples take from the app they stand in.
const APP = `import type { AttestationProvider, CerebralClient, GatewayClient, SafeSender, SendStore } from '@cerebral/sdk';
declare global {
  const cerebral: CerebralClient;
  const attestation: AttestationProvider;
  const [chainId, configuredChainId]: string[];
  const [ownOtherAddress, myAddress, recipientAddress, from, to, payer, payee]: string[];
  const [nonce, lastHeight]: [number, number];
  const lastHash: string;
  const gateway: GatewayClient;
  const sender: SafeSender;
  const storage: SendStore;
  const leaving: AbortController;
  const handle: string;
  const personHasChecked: (name: string, account: string, warnings: object[]) => Promise<'in_person' | 'channel_known_before' | undefined>;
  const askToSpend: (payments: number) => Promise<void>;
  const lookForEveryOrder: (names: string[]) => Promise<void>;
  function show(what: string): undefined;
  function dealWith(ids: string[], height: number): Promise<void>;
  const genesisBin: Uint8Array;
  function askPeer(request: Uint8Array): Promise<Uint8Array>;
  function keep(txId: string, raw: string): Promise<void>;
  function requestPlayIntegrityToken(challenge: string): Promise<string>;
}`;

// Each example as a module of its own in the package's folder, by a name that no file there has. The one that makes an
// attestation provider is the module that the first one imports it from.
const EXAMPLES = new Map(
  [...README.matchAll(/^```typescript\n([^]*?)^```$/gm)].map(([, text = ''], i) => [
    path(text.includes('export const myPlatformAttestation') ? '../attestation.ts' : `../readme-example-${i + 1}.ts`),
    `${text}export {};\n`,
  ]),
);

/** The entry point and the README's examples, read by the TypeScript compiler as one program. */
function program(): ts.Program {
  const files = new Map([[path('../readme-app.ts'), APP], ...EXAMPLES]);
  const options: ts.CompilerOptions = {
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    paths: { '@cerebral/sdk': [ENTRY], '@cerebral/sdk/devnet': [path('devnet.ts')] },
  };
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile } = host;
  host.fileExists = (name) => files.has(name) || fileExists(name);
  host.readFile = (name) => files.get(name) ?? readFile(name);
  return ts.createProgram([ENTRY, ...files.keys()], options, host);
}

const vectors = (file: string): Array<Record<string, unknown> & { name: string }> =>
  JSON.parse(readFileSync(path(`../vectors/node/${file}`), 'utf8')).vectors;
const vector = (file: string, name: string): Record<string, unknown> => vectors(file).find((v) => v.name === name) ?? {};
const vectorBytes = (file: string, name: string): Uint8Array => sdk.hexToBytes(vector(file, name)['bytes_hex'] as string);

describe('the package entry point', () => {
  it('exports the names of its interface, values and types, and no other', () => {
    const read = program();
    const checker = read.getTypeChecker();
    const entry = checker.getSymbolAtLocation(read.getSourceFile(ENTRY) as ts.SourceFile) as ts.Symbol;
    const names = checker.getExportsOfModule(entry).map((symbol) => symbol.name);
    expect(Object.keys(sdk).sort()).toEqual(all(VALUES));
    expect(names.filter((name) => !(name in sdk)).sort()).toEqual(all(TYPES));
  });

  it('takes in no module of Node and nothing of the devnet harness', () => {
    // Every module that the entry leads to, by the paths and names that they import.
    const read = new Set<string>();
    const follow = (file: string): string[] => {
      if (read.has(file)) return [];
      read.add(file);
      const { importedFiles } = ts.preProcessFile(readFileSync(file, 'utf8'), true, true);
      return importedFiles.flatMap(({ fileName }) => (fileName.startsWith('./') ? follow(path(fileName.replace(/\.js$/, '.ts'))) : [fileName]));
    };
    expect([...new Set(follow(ENTRY))].filter((name) => !name.startsWith('@noble/'))).toEqual([]);
    expect(read.size).toBeGreaterThan(15);
    expect([...read].filter((file) => file.includes('devnet'))).toEqual([]);
  });

  it('gives each kind of import the types of its own kind', () => {
    const { exports } = JSON.parse(readFileSync(path('../package.json'), 'utf8'));
    for (const [entry, file] of [['.', 'index'], ['./devnet', 'devnet']] as const) {
      expect(exports[entry]).toEqual({
        import: { types: `./dist/${file}.d.ts`, default: `./dist/${file}.js` },
        require: { types: `./dist/${file}.d.cts`, default: `./dist/${file}.cjs` },
      });
    }
  });

  it('names in the README everything that 0.2.0-pre adds', () => {
    const added = [...VALUES['0.2.0-pre'], ...TYPES['0.2.0-pre']];
    expect(added.filter((name) => !new RegExp(`\\b${name}\\b`).test(README))).toEqual([]);
  });

  it('takes every example of the README as it is written there', () => {
    const read = program();
    const faults = [...EXAMPLES.keys()].flatMap((file) =>
      ts.getPreEmitDiagnostics(read, read.getSourceFile(file)).map((fault) => {
        const line = fault.file?.text.slice(0, fault.start).split('\n').length;
        return `${file} line ${line}: ${ts.flattenDiagnosticMessageText(fault.messageText, ' ')}`;
      }),
    );
    expect(faults).toEqual([]);
    expect(EXAMPLES.size).toBe(19);
  });

  it("i16_builds a transaction to the node's bytes by the names it exports", () => {
    const v = vector('transactions.json', 'tx_mandate_cancel');
    const { chain_id, signer, nonce, body } = v['fields'] as Record<string, string> & { body: Record<string, string> };
    const tx = sdk.buildMandateCancel(chain_id as string, { from: `00${signer}`, nonce: BigInt(nonce as string), mandateId: body['mandate_id'] as string });
    const signed = { tx, signature: v['signature_hex'] as string };
    expect(sdk.bytesToHex(sdk.encodeSignedTx(signed))).toBe(v['bytes_hex']);
    expect([sdk.transactionId(tx), sdk.verifySignedTx(signed)]).toEqual([v['tx_id'], true]);
  });

  it("c2_i16_reads a peer's blocks by the names it exports", () => {
    const builds = vector('genesis.json', 'genesis_launch_nonce')['builds'] as Array<Record<string, string>>;
    const { genesis_bin_hex, chain_id } = builds[0] as Record<string, string>;
    const network = sdk.networkFromGenesis(sdk.hexToBytes(genesis_bin_hex as string), chain_id as string);
    const request = sdk.decodeBlockRequest(vectorBytes('consensus.json', 'block_request'));
    expect(sdk.encodeBlockRequest(request)).toEqual(vectorBytes('consensus.json', 'block_request'));
    const { blocks } = sdk.decodeBlockResponse(vectorBytes('consensus.json', 'block_response'), network, request);
    expect(blocks).toEqual([sdk.decodeCommittedBlock(vectorBytes('consensus.json', 'committed_block'), network)]);
    const [first] = blocks;
    expect(sdk.blockHash((first as sdk.VerifiedBlock).block)).toBe(vector('consensus.json', 'block')['block_hash']);
    expect(() => sdk.verifyCommittedBlock(first as sdk.VerifiedBlock, network)).not.toThrow();
  });
});
