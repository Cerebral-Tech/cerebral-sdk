/**
 * GatewayClient: reads the chain through a public gateway, follows its blocks
 * and passes on transactions that were signed elsewhere.
 *
 * It holds no key and asks nothing to sign, and it sends the gateway no
 * credential. The device's enclave signs, through `CerebralClient`, and
 * `SafeSender` brings the two together for an app that pays.
 *
 * The gateway is not trusted. Its answers are held to the contract
 * (`answers.ts`) and to what was asked, and what can be checked without trust
 * is: the content of a transaction against its id, the chain, the parameters
 * against the genesis file, and that blocks follow one another. That a
 * transaction is in a block, or an account has a balance, stays its word.
 */

import { type AnswerName, badAnswer, contentId, decodeAnswer } from './answers.js';
import type { Network } from './block.js';
import { hexToBytes, normaliseHex } from './codec.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import type * as Gateway from './gateway.generated.js';
import { INTERFACE_VERSION, MAX_PAGE_ITEMS, REASONS, REQUESTS_PER_SECOND, SUBMIT_REASONS } from './gateway.generated.js';
import { checkChainId, parseAccount, parseHex32 } from './intent.js';
import { NameMemory, type NameLookup } from './lookup.js';
import { measure } from './measure.js';
import { checkName, readingOf } from './names.js';
import { Pace } from './pace.js';
import type { SendStore } from './send.js';
import { followBlocks, readEvents, type ChainBlock, type FollowOptions, type StreamOptions } from './stream.js';
import { TxKind, decodeTransaction, transactionId } from './tx.js';
import type { Address, ChainId, Hex } from './types.js';

export type { ChainBlock, FollowOptions, StreamOptions } from './stream.js';

/** A reason of the gateway that this version of the SDK knows. */
export type KnownReason = (typeof REASONS)[number];
/** A reason for which the network does not take a transaction, that this version of the SDK knows. */
export type KnownSubmitReason = (typeof SUBMIT_REASONS)[number];

/** What the client needs of an answer. The `Response` of the runtime's own `fetch` has it. */
export interface GatewayResponse {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
  /** The body as it arrives. React Native's own `fetch` has none: the event stream cannot be read then, and an answer is measured only once it is whole. */
  readonly body?: {
    getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>; cancel(): Promise<unknown> };
  } | null;
}

/** A request of the client. */
export interface GatewayRequest {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  credentials: 'omit';
  cache: 'no-store';
  redirect: 'error';
}

/** The HTTP function of a {@link GatewayClient}. The runtime's own `fetch` is one. It must not repeat a POST by itself. */
export type GatewayFetch = (url: string, init: GatewayRequest) => Promise<GatewayResponse>;

/** Options of a {@link GatewayClient}. */
export interface GatewayClientOptions {
  /** The gateway's address, `https`. Plain `http` is taken for this machine alone. */
  baseUrl: string;
  /** The network's chain identifier. With it, the client refuses a gateway of another network and checks what a transaction says against its id. */
  chainId?: ChainId;
  /** The network as `networkFromGenesis` reads it. It gives the chain identifier, and the chain's parameters are held to it as well. */
  network?: Network;
  /** The longest that one request may take, its body counted, in milliseconds. 15000 when not set, above the 12 s after which the gateway itself gives up on its node. */
  timeoutMs?: number;
  /** How often a read is tried again after a fault that may pass. 3 when not set. A submit and a faucet request are never repeated. */
  readRetries?: number;
  /** The first wait before a read is tried again, in milliseconds. 250 when not set. It doubles each time. */
  retryBaseMs?: number;
  /** How many requests a second the gateway takes from one address, 10 when not set. `followBlocks` keeps to half of it, for all the clients of this gateway in the app together. */
  requestsPerSecond?: number;
  /** Take plain `http` to another machine, such as a development host on the local network. */
  allowInsecureHttp?: boolean;
  /** The HTTP function. The runtime's own `fetch` when not set. */
  fetch?: GatewayFetch;
}

/** Options of one call. */
export interface CallOptions {
  /** Ends the call, which then fails as `aborted`. */
  signal?: AbortSignal;
}

/** Options of a call that gives one page of a list. */
export interface PageOptions extends CallOptions {
  /** The most items of the page, 1 to 200. The gateway gives 50 when not set. */
  limit?: number;
  /** The `nextCursor` of the page before. */
  cursor?: string;
}

/** Marks the reads of a follower, which wait for their turn. Internal. */
export interface InTurn extends CallOptions {
  inTurn?: true;
}

/** What the gateway said of a submitted transaction. */
export type SubmitAnswer =
  | {
      /** It waits for a block. It is not in one yet. */
      waits: true;
      txId: Hex;
      /** Whether the node held it already. */
      alreadyPending: boolean;
      mempoolSize: number;
    }
  | {
      /**
       * The node did not take this copy. An earlier copy of the same bytes may
       * still commit, and with `nonce_too_low` a block may hold one already.
       */
      waits: false;
      txId: Hex;
      reason: KnownSubmitReason | Gateway.OtherText;
      detail: string;
    };

/** The longest wait for which a read waits by itself. */
const MAX_WAIT_MS = 30_000;
/** Longer than the gateway waits for its faucet, 30 s. */
const FAUCET_TIMEOUT_MS = 35_000;
/** The longest body that is read, in bytes. The longest that the contract allows is a page of 200 items, some 100 KB. */
const MAX_ANSWER_BYTES = 4_000_000;
const RETRIED = new Set([408, 429, 502, 503, 504]);
const KNOWN_REASONS: ReadonlySet<unknown> = new Set(REASONS);

/** Whether this version of the SDK knows a reason, such as `details.reason` of an error. A newer gateway may give others. */
export function isKnownReason(reason: unknown): reason is KnownReason {
  return KNOWN_REASONS.has(reason);
}

/**
 * A client of a public Cerebral gateway. It needs no enclave.
 *
 * @example
 * ```typescript
 * const gateway = new GatewayClient({ baseUrl: 'https://gateway.example', chainId });
 * const { balance, nonce } = await gateway.getAccount(address);
 * ```
 */
export class GatewayClient {
  /** The network this client reads, when the app named one. */
  readonly chainId: ChainId | undefined;
  private readonly baseUrl: string;
  private readonly network: Network | undefined;
  private readonly fetch: GatewayFetch;
  private readonly timeoutMs: number;
  private readonly readRetries: number;
  private readonly retryBaseMs: number;
  private readonly pace: Pace;
  /** The rules of the network, once a lookup has asked for them. They never change. */
  private params: Gateway.ChainParams | undefined;

  /** @throws {CerebralError} `invalid_argument` for an address or a chain identifier that is none, or `platform_unsupported` without a `fetch`. */
  constructor(options: GatewayClientOptions) {
    this.baseUrl = checkBaseUrl(options.baseUrl, options.allowInsecureHttp === true);
    this.network = options.network;
    const chainId = options.chainId === undefined ? undefined : checkChainId(options.chainId, 'chainId');
    if (chainId !== undefined && options.network !== undefined && chainId !== options.network.chainId) {
      throw CerebralError.invalidArgument('chainId and network name two networks. Pass one of them, or the chain identifier of that genesis file.');
    }
    this.chainId = chainId ?? options.network?.chainId;
    this.fetch = options.fetch ?? runtimeFetch();
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.readRetries = options.readRetries ?? 3;
    this.retryBaseMs = options.retryBaseMs ?? 250;
    this.pace = Pace.of(this.baseUrl, options.requestsPerSecond ?? REQUESTS_PER_SECOND);
  }

  /** Where the chain stands. */
  async getChainStatus(options: CallOptions = {}): Promise<Gateway.ChainStatus> {
    return this.ofThisChain(await this.read<Gateway.ChainStatus>('ChainStatus', '/v1/chain/status', options), '/v1/chain/status');
  }

  /** The rules the network was started with, held to the genesis file when the client has it. */
  async getChainParams(options: CallOptions = {}): Promise<Gateway.ChainParams> {
    const path = '/v1/chain/params';
    const params = this.ofThisChain(await this.read<Gateway.ChainParams>('ChainParams', path, options), path);
    if (this.network && !isOf(params, this.network)) {
      throw badAnswer(path, 'its validators or its enabled kinds are not those of the genesis file', 'genesis_mismatch');
    }
    return params;
  }

  /** How the chain does, as far as the gateway's node can tell. */
  async getNetworkStatus(options: CallOptions = {}): Promise<Gateway.NetworkStatus> {
    return this.ofThisChain(await this.read<Gateway.NetworkStatus>('NetworkStatus', '/v1/network/status', options), '/v1/network/status');
  }

  /** The block at a height, its transactions by id. `block_not_found` when the chain is not there yet. */
  async getBlock(height: number, options: CallOptions = {}): Promise<Gateway.Block> {
    return this.readFor<Gateway.Block>('Block', `/v1/blocks/${checkHeight(height, 'height')}`, options, 'height', height);
  }

  /**
   * A transaction that a block holds. `tx_not_found` for any other, one that
   * waits for a block included, so that answer alone never means that a payment failed.
   */
  async getTransaction(id: Hex, options: CallOptions = {}): Promise<Gateway.Transaction> {
    const txId = parseHex32(id, 'id');
    const path = `/v1/tx/${txId}`;
    const tx = await this.read<Gateway.Transaction>('Transaction', path, options);
    const given = tx.kind === 'unknown' ? tx.sent['id'] : tx.id;
    if (given !== txId) {
      throw badAnswer(path, 'it is for another transaction', 'answer_mismatch');
    }
    if (this.chainId !== undefined) {
      checkContent(this.chainId, tx, txId, path);
    }
    return tx;
  }

  /** What an account holds. One the network does not know reads as zeros with `exists: false`. */
  async getAccount(account: Address, options: CallOptions = {}): Promise<Gateway.AccountState> {
    return this.readAccount<Gateway.AccountState>('AccountState', account, '', options);
  }

  /**
   * Look a name up, and say what a payer must know before they pay the account that has it.
   *
   * The answer has no proof. A false account at the first lookup cannot be seen, so a person checks the account with the
   * payee before `confirm` gives it. Each lookup tells the gateway who is about to pay whom.
   *
   * The client must have been given `chainId` or `network`.
   *
   * @param memory Where this device keeps which names were confirmed, and which it saw free: `localStorage`, React
   *   Native's `AsyncStorage`, or the store of a `SafeSender`. It holds which names the person looked up.
   * @throws {CerebralError} `invalid_argument` with the reason of {@link checkName} for a text that no account can take,
   *   with `names_unreadable` when the memory is damaged, or with `not_stored` when it keeps nothing; `bad_answer` for
   *   an answer that contradicts itself, with the reason `contradicts_confirmed_name` for one that a name confirmed here
   *   proves false, and with `node_behind` when the node is up to a day of blocks before the one that registered the name.
   */
  async getName(name: string, memory: SendStore, options: CallOptions = {}): Promise<NameLookup> {
    checkName(name);
    if (typeof memory?.getItem !== 'function' || typeof memory.setItem !== 'function') {
      throw CerebralError.invalidArgument('memory must have getItem and setItem, as localStorage and AsyncStorage have.');
    }
    if (this.chainId === undefined) {
      throw CerebralError.invalidArgument('getName needs a client with chainId or network: a gateway that says which chain it serves could make a payee that was confirmed look like a new one.');
    }
    const remembered = new NameMemory(memory, this.chainId);
    const { proposeIntervalMs, ledger } = (this.params ??= await this.getChainParams(options));
    if (!ledger.enabledKinds.includes(TxKind.NameRegister)) {
      return remembered.judgeNone(name);
    }
    const path = `/v1/names/${name}`;
    let answer: Gateway.NameRecord;
    try {
      answer = await this.readFor<Gateway.NameRecord>('NameRecord', path, options, 'name', name);
    } catch (error) {
      if (CerebralError.is(error) && error.details?.httpStatus === 404 && error.details.reason === 'not_found') {
        return remembered.judgeNone(name);
      }
      throw error;
    }
    checkRecord(answer, path);
    return remembered.judge(answer, proposeIntervalMs);
  }

  /** One page of what happened to an account, newest first. */
  async getAccountHistory(account: Address, options: PageOptions = {}): Promise<Gateway.History> {
    return this.readAccount<Gateway.History>('History', account, `/history${query(options)}`, options);
  }

  /** The attestation that applies to an account, or null. */
  async getAttestation(account: Address, options: CallOptions = {}): Promise<Gateway.AccountAttestation> {
    return this.readAccount<Gateway.AccountAttestation>('AccountAttestation', account, '/attestation', options);
  }

  /** A protected payment, by the id of the transaction that made it. */
  async getPayment(id: Hex, options: CallOptions = {}): Promise<Gateway.Payment> {
    const paymentId = parseHex32(id, 'id');
    return this.readFor<Gateway.Payment>('Payment', `/v1/payments/${paymentId}`, options, 'paymentId', paymentId);
  }

  /** One page of an account's protected payments that are not paid out. */
  async listHeldPayments(account: Address, options: PageOptions & { role?: 'sender' | 'receiver' } = {}): Promise<Gateway.HeldPage> {
    return this.readAccount<Gateway.HeldPage>('HeldPage', account, `/held${query(options)}`, options);
  }

  /** One page of an account's requests for money back that wait for an answer. */
  async listReversalRequests(
    account: Address,
    options: PageOptions & { role?: 'sender' | 'receiver' } = {},
  ): Promise<Gateway.ReversalRequestPage> {
    return this.readAccount<Gateway.ReversalRequestPage>('ReversalRequestPage', account, `/reversal-requests${query(options)}`, options);
  }

  /** One page of the network's disputes that wait for the arbiter. */
  async listDisputes(options: PageOptions = {}): Promise<Gateway.DisputePage> {
    return this.read<Gateway.DisputePage>('DisputePage', `/v1/disputes${query(options)}`, options);
  }

  /** A mandate, in effect or ended, with one page of its collections, newest first. */
  async getMandate(id: Hex, options: PageOptions = {}): Promise<Gateway.MandateRecord> {
    const mandateId = parseHex32(id, 'id');
    return this.readFor<Gateway.MandateRecord>('MandateRecord', `/v1/mandates/${mandateId}${query(options)}`, options, 'mandateId', mandateId);
  }

  /** One page of an account's mandates in effect. */
  async listMandates(account: Address, options: PageOptions & { role?: 'payer' | 'payee' } = {}): Promise<Gateway.MandatePage> {
    return this.readAccount<Gateway.MandatePage>('MandatePage', account, `/mandates${query(options)}`, options);
  }

  /** Whether the gateway runs. */
  async getGatewayHealth(options: CallOptions = {}): Promise<Gateway.Running> {
    return this.read<Gateway.Running>('Running', '/healthz', options);
  }

  /** Whether the node behind the gateway can do its work. It is refused as `node_not_ready` when it cannot. */
  async getGatewayReadiness(options: CallOptions = {}): Promise<Gateway.Ready> {
    return this.read<Gateway.Ready>('Ready', '/readyz', options);
  }

  /**
   * Every page of a list, one after the other.
   *
   * The list of a later page is read at a later height, so an item that ended
   * or began in between may be left out or be new. A history and a mandate's
   * collections go by position and miss nothing.
   *
   * @param read Reads one page, for example `(cursor) => gateway.listDisputes({ cursor })`.
   */
  async *pages<P extends { nextCursor: string | null }>(read: (cursor: string | undefined) => Promise<P>): AsyncGenerator<P, void, undefined> {
    for (let cursor: string | undefined; ; ) {
      const page = await read(cursor);
      yield page;
      if (page.nextCursor === null) {
        return;
      }
      if (cursor !== undefined && !advances(cursor, page.nextCursor)) {
        throw badAnswer('a list', 'its next cursor does not advance, so the list would never end', 'cursor_stands_still');
      }
      cursor = page.nextCursor;
    }
  }

  /**
   * Submit the bytes of a signed transaction, once.
   *
   * To pay, use `SafeSender`. This is for bytes that another program signed and
   * keeps: what it answers, and an error above all, says nothing of an earlier
   * copy. After an error the transaction may still commit. Look up `details.txId`,
   * send only the same bytes again, and sign nothing at a new nonce meanwhile.
   *
   * @param raw The signed transaction in hex, as `encodeSignedTx` or `SignedTransaction.raw` gives it.
   * @throws {CerebralError} `invalid_argument` before anything is sent. Any other error leaves it unknown what became of the transaction.
   */
  async submitTransaction(raw: Hex, options: CallOptions = {}): Promise<SubmitAnswer> {
    const tx = normaliseHex(raw, 'raw');
    const txId = transactionId(decodeTransaction(hexToBytes(tx).subarray(0, -SIGNATURE_BYTES)));
    const path = '/v1/submit_tx';
    try {
      const { status, text } = await this.request('POST', path, options, { tx });
      if (status === 400) {
        const { reason, detail } = refusalOf(text);
        if (reason !== undefined) {
          measure('node', isKnownReason(reason) ? reason : 'unknown_reason');
          return { waits: false, txId, reason, detail: detail ?? '' };
        }
      }
      if (status !== 200 && status !== 202) {
        throw gatewayError(path, status, text);
      }
      const { status: state, mempoolSize } = decodeAnswer<Gateway.Accepted | Gateway.AlreadyPending>('Accepted', parse(text, path), path);
      if (state !== 'accepted' && state !== 'already_pending') {
        throw badAnswer(path, "'status' is neither accepted nor already_pending");
      }
      measure('node', 'accepted');
      return { waits: true, txId, alreadyPending: state === 'already_pending', mempoolSize };
    } catch (error) {
      if (!CerebralError.is(error)) {
        throw error;
      }
      const { reason } = error.details ?? {};
      measure('node', reason === undefined ? error.code : isKnownReason(reason) ? reason : 'unknown_reason');
      throw new CerebralError(
        error.code,
        `It is not known what became of the transaction, which may still commit: look up details.txId, and send only the same bytes again. ${error.message}`,
        { cause: error, details: { ...error.details, txId } },
      );
    }
  }

  /**
   * Ask a test network's faucet to pay a new account, once. The money comes
   * with a block. After an error other than a refusal, read the account before
   * asking again.
   */
  async fundAccount(account: Address, options: CallOptions = {}): Promise<Gateway.FaucetPayment> {
    const address = parseAccount(account, 'account');
    const path = '/v1/faucet';
    const { status, text, retryAfterMs } = await this.request('POST', path, options, { account: address }, FAUCET_TIMEOUT_MS);
    if (status !== 202) {
      throw gatewayError(path, status, text, retryAfterMs);
    }
    const paid = decodeAnswer<Gateway.FaucetPayment>('FaucetPayment', parse(text, path), path);
    if (paid.account !== address) {
      throw badAnswer(path, 'it is for another account', 'answer_mismatch');
    }
    return paid;
  }

  /**
   * The events of one connection to the stream, until it ends. The gateway
   * sends nothing again, so use {@link followBlocks} to miss nothing.
   *
   * @throws {CerebralError} `platform_unsupported` where `fetch` gives no body that streams, a refusal, or `timeout` when nothing comes for `idleMs`.
   */
  streamEvents(options: StreamOptions = {}): AsyncGenerator<Gateway.StreamEvent, void, undefined> {
    return readEvents((signal) => this.open('/v1/events', signal), options);
  }

  /**
   * Every block after a height, in order, with no gap and no double: read by
   * height up to now, and then from the stream. Where no body streams it asks
   * for the height now and then.
   *
   * It costs nothing for each block where the stream names a block's parent, and
   * one read where it does not. It takes at most half of the requests that one
   * address may make, and gives way to the app's other calls.
   *
   * Store the height and the hash of each block once you have dealt with it, and
   * pass the last as `after` and `afterHash` at the next start. It goes on through faults that may
   * pass and gives each to `onTrouble`. It ends at the `signal` with no error,
   * or when the loop is left.
   *
   * @throws {CerebralError} `bad_answer` when a block does not follow the one before it (`parent_mismatch`), or the chain is another (`wrong_chain`).
   */
  followBlocks(options: FollowOptions = {}): AsyncGenerator<ChainBlock, void, undefined> {
    const { after, afterHash } = options;
    if (after !== undefined) {
      checkHeight(after, 'after');
    }
    if (afterHash === undefined) {
      return followBlocks(this, options);
    }
    if (after === undefined) {
      throw CerebralError.invalidArgument('afterHash is the hash of the block at after. Pass both.');
    }
    return followBlocks(this, { ...options, afterHash: parseHex32(afterHash, 'afterHash') });
  }

  /** Read an answer that names what it is for. */
  private async readFor<T>(name: AnswerName, path: string, options: CallOptions, field: keyof T, asked: unknown): Promise<T> {
    const answer = await this.read<T>(name, path, options);
    if (answer[field] !== asked) {
      throw badAnswer(path, `its '${String(field)}' is not what was asked for`, 'answer_mismatch');
    }
    return answer;
  }

  private async readAccount<T extends { account: Address }>(name: AnswerName, account: Address, rest: string, options: CallOptions): Promise<T> {
    const address = parseAccount(account, 'account');
    return this.readFor<T>(name, `/v1/accounts/${address}${rest}`, options, 'account', address);
  }

  private ofThisChain<T extends { chainId: ChainId }>(answer: T, path: string): T {
    if (this.chainId !== undefined && answer.chainId !== this.chainId) {
      throw badAnswer(path, 'the gateway serves another network than chainId names', 'wrong_chain');
    }
    return answer;
  }

  /** Read, and read again after a fault that may pass. */
  private async read<T>(name: AnswerName, path: string, options: CallOptions): Promise<T> {
    for (let tried = 0; ; tried += 1) {
      try {
        const { status, text, retryAfterMs } = await this.request('GET', path, options);
        if (status !== 200) {
          throw gatewayError(path, status, text, retryAfterMs);
        }
        return decodeAnswer<T>(name, parse(text, path), path);
      } catch (error) {
        const wait = tried < this.readRetries ? this.waitAfter(error, tried) : undefined;
        if (wait === undefined) {
          throw error;
        }
        await pause(wait, options.signal);
      }
    }
  }

  /** How long to wait before a read is tried again, or undefined when that is of no use. */
  private waitAfter(error: unknown, tried: number): number | undefined {
    if (!mayPass(error)) {
      return undefined;
    }
    const asked = error.details?.retryAfterMs;
    if (asked !== undefined) {
      return asked <= MAX_WAIT_MS ? asked : undefined;
    }
    // Half of the wait is random, so that the callers a fault met together do not come back together.
    return Math.min(this.retryBaseMs * 2 ** tried, MAX_WAIT_MS) * (0.5 + Math.random() / 2);
  }

  /** One request and the whole of its answer. */
  private async request(
    method: 'GET' | 'POST',
    path: string,
    { signal, inTurn }: InTurn,
    body?: object,
    timeoutMs = this.timeoutMs,
  ): Promise<{ status: number; text: string; retryAfterMs: number | undefined }> {
    await this.pace.take(inTurn === true, signal);
    return within(path, timeoutMs, signal, async (inner) => {
      const answer = await this.fetch(`${this.baseUrl}${path}`, requestOf(method, inner, body));
      return { status: answer.status, text: await textOf(answer, path), retryAfterMs: retryAfter(answer) };
    });
  }

  /** Open the stream: its answer once the head has come, whose body the caller reads and closes. */
  private async open(path: string, signal: AbortSignal): Promise<GatewayResponse> {
    await this.pace.take(false, signal);
    const answer = await within(path, this.timeoutMs, signal, () =>
      this.fetch(`${this.baseUrl}${path}`, { ...requestOf('GET', signal), headers: { accept: 'text/event-stream' } }),
    );
    if (answer.status !== 200) {
      const text = await within(path, this.timeoutMs, signal, () => textOf(answer, path));
      throw gatewayError(path, answer.status, text, retryAfter(answer));
    }
    return answer;
  }
}

/** Bytes that end a signed transaction and are no part of what its id covers: the signature's scheme and the signature. */
const SIGNATURE_BYTES = 65;

/** Refuse an answer whose content does not hash to the id it was asked for by. */
export function checkContent(chainId: ChainId, tx: Gateway.Transaction, id: Hex, where: string): void {
  let made: Hex | undefined;
  try {
    made = contentId(chainId, tx);
  } catch {
    made = ''; // a value that no transaction can hold
  }
  if (made !== undefined && made !== id) {
    throw badAnswer(where, 'what it says does not give the id of the transaction', 'id_mismatch');
  }
}

/** Refuse a record of a name that contradicts itself. */
function checkRecord({ name, height, account, txId, registeredAt, similar }: Gateway.NameRecord, path: string): void {
  const given = [account, txId, registeredAt].filter((part) => part !== null).length;
  if (given !== 0 && given !== 3) {
    throw badAnswer(path, 'it gives a part of a registration alone');
  }
  if (registeredAt !== null && (registeredAt < 1 || registeredAt > height)) {
    throw badAnswer(path, 'the name was registered at a height that the chain does not have');
  }
  if (similar !== null && (account !== null || similar === name || readingOf(similar) !== readingOf(name))) {
    throw badAnswer(path, "its 'similar' is no other name that reads the same");
  }
}

/** Refuse a gateway whose interface is of another version than the SDK speaks: its answers may mean something else. */
export function checkInterface({ protocolVersion }: Gateway.ChainStatus): void {
  if (protocolVersion !== INTERFACE_VERSION) {
    throw badAnswer(
      '/v1/chain/status',
      `its interface is of version ${protocolVersion} and this SDK speaks version ${INTERFACE_VERSION}`,
      'unknown_interface',
    );
  }
}

/** Whether a fault may be gone at the next try. Internal. */
export function mayPass(error: unknown): error is CerebralError {
  if (!CerebralError.is(error)) {
    return false;
  }
  const { code, details } = error;
  return (
    code === CerebralErrorCode.GatewayUnreachable ||
    code === CerebralErrorCode.Timeout ||
    (code === CerebralErrorCode.GatewayError && RETRIED.has(details?.httpStatus ?? 0))
  );
}

/** Wait, unless the signal ends it. Internal. */
export async function pause(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw aborted();
  }
  await new Promise<void>((done, fail) => {
    const end = (): void => {
      clearTimeout(timer);
      fail(aborted());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', end);
      done();
    }, ms);
    signal?.addEventListener('abort', end, { once: true });
  });
}

/** The error of a call that the app ended. Internal. */
export function aborted(): CerebralError {
  return new CerebralError(CerebralErrorCode.Aborted, 'The call was ended by its signal.');
}

/** Run a request for at most `ms`, and turn what stops it into the SDK's errors. It ends in time although `fetch` may ignore the signal. */
async function within<T>(path: string, ms: number, signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (signal?.aborted) {
    throw aborted();
  }
  const controller = new AbortController();
  let end: () => void = () => undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopped = new Promise<never>((_, fail) => {
    end = () => fail(aborted());
    timer = setTimeout(
      () => fail(new CerebralError(CerebralErrorCode.Timeout, `The gateway did not answer ${path} within ${ms} ms.`, { details: { detail: `timeout after ${ms}ms` } })),
      ms,
    );
  });
  signal?.addEventListener('abort', end, { once: true });
  try {
    return await Promise.race([work(controller.signal), stopped]);
  } catch (cause) {
    controller.abort();
    if (CerebralError.is(cause)) {
      throw cause;
    }
    throw new CerebralError(CerebralErrorCode.GatewayUnreachable, `No answer came from the gateway to ${path}. Check its address and the connection.`, { cause });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', end);
  }
}

/** The text of a body, up to the longest that is read. Where the body does not stream, it is measured once it is there. */
async function textOf(answer: GatewayResponse, path: string): Promise<string> {
  const tooLarge = (): CerebralError => badAnswer(path, `it is longer than ${MAX_ANSWER_BYTES} bytes`, 'answer_too_large');
  if (Number(answer.headers.get('content-length') ?? 0) > MAX_ANSWER_BYTES) {
    throw tooLarge();
  }
  if (!answer.body || typeof TextDecoder === 'undefined') {
    const text = await answer.text();
    if (text.length > MAX_ANSWER_BYTES) {
      throw tooLarge();
    }
    return text;
  }
  const reader = answer.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  for (let bytes = 0; ; ) {
    const { done, value } = await reader.read();
    if (done) {
      return text + decoder.decode();
    }
    bytes += value?.length ?? 0;
    if (bytes > MAX_ANSWER_BYTES) {
      reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    text += decoder.decode(value, { stream: true });
  }
}

function requestOf(method: 'GET' | 'POST', signal: AbortSignal, body?: object): GatewayRequest {
  return {
    method,
    headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal,
    // A cached `tx_not_found` would pass for proof that a payment failed.
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
  };
}

/** The error of an answer with another status than the one that carries what was asked for. */
function gatewayError(path: string, httpStatus: number, text: string, retryAfterMs?: number): CerebralError {
  if (httpStatus < 400) {
    return badAnswer(path, `its status is ${httpStatus}`);
  }
  const { reason, detail } = refusalOf(text);
  return new CerebralError(CerebralErrorCode.GatewayError, `The gateway refused ${path} with HTTP ${httpStatus}${reason ? ` (${reason})` : ''}.`, {
    details: { ...(reason === undefined ? {} : { reason }), ...(detail === undefined ? {} : { detail }), httpStatus, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) },
  });
}

/** The reason and the detail of a refusal, as far as it gives them. */
function refusalOf(text: string): { reason?: string; detail?: string } {
  try {
    const { reason, detail } = JSON.parse(text) as Record<string, unknown>;
    return { ...(typeof reason === 'string' ? { reason } : {}), ...(typeof detail === 'string' ? { detail: detail.slice(0, 500) } : {}) };
  } catch {
    return {};
  }
}

function parse(text: string, path: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw badAnswer(path, 'it is not JSON');
  }
}

/** The seconds of `Retry-After` in milliseconds. The gateway gives no other form of it. */
function retryAfter({ headers }: GatewayResponse): number | undefined {
  const value = headers.get('retry-after');
  return value !== null && /^[0-9]{1,9}$/.test(value) ? Number(value) * 1000 : undefined;
}

function query(options: PageOptions & { role?: string }): string {
  const { role, limit, cursor } = options;
  if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= MAX_PAGE_ITEMS)) {
    throw CerebralError.invalidArgument(`limit must be a whole number from 1 to ${MAX_PAGE_ITEMS}.`);
  }
  const parts = Object.entries({ role, limit, cursor }).flatMap(([name, value]) => (value === undefined ? [] : [`${name}=${encodeURIComponent(value)}`]));
  return parts.length === 0 ? '' : `?${parts.join('&')}`;
}

/** Whether a list goes on: its ids go up, its positions down. */
function advances(cursor: string, next: string): boolean {
  return /^[0-9]{1,20}$/.test(next) ? BigInt(next) < BigInt(/^[0-9]+$/.test(cursor) ? cursor : 0) : next > cursor;
}

/** Whether the parameters are those of the genesis file, in any order. */
function isOf(params: Gateway.ChainParams, network: Network): boolean {
  const same = (one: string[], other: string[]): boolean => one.sort().join() === other.sort().join();
  return (
    same(
      params.validators.map(({ id, trust }) => `${id}:${trust}`),
      network.validators.map(({ id, trust }) => `00${id}:${trust}`),
    ) && same(params.ledger.enabledKinds.map(String), network.enabledKinds.map(String))
  );
}

function checkHeight(height: number, label: string): number {
  if (!Number.isSafeInteger(height) || height < 0) {
    throw CerebralError.invalidArgument(`${label} must be a height, a whole number from 0.`);
  }
  return height;
}

function checkBaseUrl(baseUrl: string, insecure: boolean): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw CerebralError.invalidArgument('baseUrl must be the address of a gateway, such as https://gateway.example.');
  }
  // Read from the text as well: React Native's own URL gives no host.
  const host = /^[a-z]+:\/\/(\[[^\]/]*\]|[^/:?#]*)/i.exec(baseUrl)?.[1]?.toLowerCase() ?? '';
  const local = host === 'localhost' || host === '[::1]' || /^127\.[0-9]+\.[0-9]+\.[0-9]+$/.test(host);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (local || insecure))) {
    throw CerebralError.invalidArgument('baseUrl must be https. Plain http is taken for this machine alone, or for another with allowInsecureHttp.');
  }
  if (/^[a-z]+:\/\/[^/]*@/i.test(baseUrl) || /[?#]/.test(baseUrl)) {
    throw CerebralError.invalidArgument('baseUrl must hold no user name, no password, no query and no fragment.');
  }
  return baseUrl.replace(/\/+$/, '');
}

function runtimeFetch(): GatewayFetch {
  const { fetch } = globalThis as { fetch?: unknown };
  if (typeof fetch !== 'function') {
    throw new CerebralError(CerebralErrorCode.PlatformUnsupported, 'This runtime has no fetch. Pass one in GatewayClientOptions.');
  }
  return (url, init) => (globalThis.fetch as unknown as GatewayFetch)(url, init);
}
