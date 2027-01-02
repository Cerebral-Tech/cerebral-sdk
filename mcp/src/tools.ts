/**
 * The tools of the server, built on the SDK's `GatewayClient`. This module
 * knows nothing of the protocol: `server.ts` brings the two together.
 *
 * What the gateway and the chain say is not trusted. A result is held to the
 * schema of its tool, which has a fixed form for every value: hashes, accounts,
 * amounts, counts, and words of a list. Text that fits none of these is given in
 * hexadecimal or left out, so that it cannot pass for an instruction.
 */

import { CerebralError, CerebralErrorCode, GatewayClient, decodeSignedTx, hexToBytes, isKnownReason, transactionId, verifySignedTx } from '@cerebral/sdk';
import type { Gateway, GatewayFetch, SignedTx } from '@cerebral/sdk';
import { DEFAULT_ITEMS, FINAL_REASONS, INTERFACE_VERSION, KINDS, MAX_STRANGE_BYTES, NOTICE, SUBMIT_TOOL, definitions, type ToolDefinition } from './definitions.js';
import { ObserverTools, type ObserverSetup } from './observer/tools.js';
import { Refusal } from './refusal.js';
import { fault } from './schema.js';
import { maybeKey } from './secrets.js';
import type { Settings } from './settings.js';
import { Turns } from './turns.js';

export { INTERFACE_VERSION, KINDS, NOTICE, type ToolDefinition } from './definitions.js';

export interface ChainToolsOptions extends Pick<Settings, 'gatewayUrl' | 'submit'> {
  chainId?: string | undefined;
  /** The longest that a call takes, in milliseconds. 45000 when not set: a client gives a call up after 60 s, and must have had its answer by then. */
  callMs?: number;
  /** How many calls go on at once, 4 when not set. */
  atOnce?: number;
  /** The least time between the start of two calls, in milliseconds. 200 when not set, so that two requests each stay within the 10 a second of a gateway. */
  spacingMs?: number;
  retryBaseMs?: number;
  fetch?: GatewayFetch;
  /** The observer, whose tools come after the others. There are none of it when not set. */
  observer?: ObserverSetup | undefined;
}

/** What a call gives. `outcome` is one word for the log and holds nothing of the call. */
export interface ToolAnswer {
  readonly outcome: string;
  readonly content: [{ type: 'text'; text: string }];
  readonly structuredContent?: Record<string, unknown>;
  readonly isError?: true;
}

type Fields = Record<string, unknown>;
interface Chain {
  client: GatewayClient;
  status: Gateway.ChainStatus;
}

/** Ends every error of the submit tool. Such an error is of this call alone, and a model that takes it for the fate of the payment has it signed again. */
const EARLIER =
  'An earlier call may have sent the payment, and it may still go through or be paid already. Look it up by its id with get_transaction, at a gateway of its chain, and have nothing new signed.';
const NOT_FAILED = 'Whether it goes through, now or later. This does not mean that it failed: a node may hold a copy of it.';
const NOTHING_ELSE = 'Never have another transaction signed in its place while this is open: both could be paid.';
const LOOK_AGAIN = `Look it up with get_transaction, or call this tool again with the same bytes. ${NOTHING_ELSE} If it stays open, tell the person, who can settle it with the wallet that signed it.`;
const NO_USE = `To send it again will not help, since the reason lies in the bytes themselves. Tell the person now, who can settle it with the wallet that signed it. ${NOTHING_ELSE}`;
const OTHER_CHAIN = `Do not send it again: the node says that it is of another chain, so this gateway can say nothing of the transaction. Tell the person now, who can look it up at a gateway of its chain. ${NOTHING_ELSE}`;

/** What to do after a refusal for this reason, by the steps of the contract. */
const nextAfter = (reason: unknown): string => (reason === 'wrong_chain' ? OTHER_CHAIN : FINAL_REASONS.includes(String(reason)) ? NO_USE : LOOK_AGAIN);

export class ChainTools {
  readonly list: readonly ToolDefinition[];
  private readonly run: Record<string, (args: any, signal: AbortSignal) => Promise<Fields>> = {
    get_chain_status: (_, signal) => this.status(signal),
    get_account: (args, signal) => this.account(args, signal),
    get_transaction: (args, signal) => this.transaction(args, signal),
    get_account_history: (args, signal) => this.history(args, signal),
    [SUBMIT_TOOL]: (args, signal) => this.submit(args, signal),
  };
  /** Tools that take their turns by themselves. */
  private readonly ownTurns: ReadonlySet<string>;
  private readonly callMs: number;
  private readonly turns: Turns;

  constructor(private readonly options: ChainToolsOptions) {
    this.turns = new Turns(options.atOnce ?? 4, options.spacingMs ?? 200);
    const observer = options.observer && new ObserverTools(options.observer, (signal, work) => this.turns.take(signal, work));
    this.ownTurns = new Set(observer?.list.map(({ name }) => name));
    this.list = [...definitions(options.submit), ...(observer?.list ?? [])];
    Object.assign(this.run, observer?.run);
    this.callMs = options.callMs ?? 45_000;
  }

  /** Call a tool. It never throws, and repeats nothing of what it was given but the public values that it holds to their form. */
  async call(name: string, args: unknown, ended?: AbortSignal): Promise<ToolAnswer> {
    const tool = this.list.find((one) => one.name === name);
    const run = this.run[tool?.name ?? ''];
    if (!tool || !run) {
      return refused(new Refusal('no_such_tool', `There is no such tool. The tools are: ${this.list.map((one) => one.name).join(', ')}.`));
    }
    const submits = name === SUBMIT_TOOL;
    // Until a submit sends it has a third of the time. The sending and the look after it have a third each.
    const late = AbortSignal.timeout(submits ? this.callMs / 3 : this.callMs);
    const signal = ended ? AbortSignal.any([ended, late]) : late;
    let answered = false;
    try {
      checkInput(tool, args);
      if (submits && !this.options.submit) {
        throw new Refusal('submit_off', 'The operator of this server has not turned submitting on. The operator can set CEREBRAL_MCP_SUBMIT=on and start the server again.');
      }
      const found: Fields = { notice: NOTICE, ...(await (this.ownTurns.has(name) ? run(args, signal) : this.turns.take(signal, () => run(args, signal)))) };
      answered = true;
      const wrong = fault(tool.outputSchema, found);
      if (wrong !== undefined && this.ownTurns.has(name)) {
        throw new Refusal('internal', 'The server met a fault of its own: its answer does not have the form that it must have.');
      }
      if (wrong !== undefined) {
        throw new Refusal('bad_answer', `The gateway's answer does not have the form that it must have: ${wrong}. Do not act on it.`);
      }
      return { outcome: typeof found['state'] === 'string' ? found['state'] : 'ok', content: [{ type: 'text', text: JSON.stringify(found) }], structuredContent: found };
    } catch (error) {
      const why = explain(error, signal);
      return refused(submits ? new Refusal(why.code, `${why.message} ${answered ? '' : 'This call sent nothing. '}${EARLIER}`, why.more) : why);
    }
  }

  private client(chainId: string | undefined): GatewayClient {
    const { gatewayUrl, fetch, retryBaseMs } = this.options;
    return new GatewayClient({
      baseUrl: gatewayUrl,
      readRetries: 2,
      timeoutMs: this.callMs / 3,
      ...(chainId === undefined ? {} : { chainId }),
      ...(fetch === undefined ? {} : { fetch }),
      ...(retryBaseMs === undefined ? {} : { retryBaseMs }),
    });
  }

  /** Which chain the gateway serves now, and a client that is held to it. It is read for each call, since a test network may be started afresh behind one address. */
  private async chain(signal: AbortSignal): Promise<Chain> {
    const status = await this.client(this.options.chainId).getChainStatus({ signal });
    if (status.protocolVersion !== INTERFACE_VERSION) {
      throw new Refusal('other_interface', `The gateway's interface is of version ${status.protocolVersion} and this server speaks version ${INTERFACE_VERSION}. The operator must update the server or name another gateway.`);
    }
    return { client: this.client(status.chainId), status };
  }

  private async status(signal: AbortSignal): Promise<Fields> {
    const { chainId, height, headHash, mempoolSize } = (await this.chain(signal)).status;
    return { chainId, height, headHash, transactionsWaiting: mempoolSize, submitting: this.options.submit };
  }

  private async account(args: { account: string }, signal: AbortSignal): Promise<Fields> {
    const { client, status } = await this.chain(signal);
    const { name, ...held } = await client.getAccount(args.account, { signal });
    return { chainId: status.chainId, ...held, ...nameOf(name) };
  }

  private async transaction(args: { id: string }, signal: AbortSignal): Promise<Fields> {
    const { client, status } = await this.chain(signal);
    const id = args.id.slice('tx:'.length).toLowerCase();
    const found = await look(client, id, signal);
    return found
      ? { chainId: status.chainId, id: `tx:${id}`, state: 'in_block', meaning: 'A block holds it, by the word of the gateway. That is final.', transaction: describe(found) }
      : {
          chainId: status.chainId, id: `tx:${id}`, state: 'not_in_a_block',
          meaning: `The gateway knows of no block of the chain ${status.chainId} that holds it, and says nothing of any other chain. This does not mean that it failed: it may wait at a node and go through later, or the id may be wrong. Have nothing signed in its place.`,
        };
  }

  private async history(args: { account: string; limit?: number; cursor?: string }, signal: AbortSignal): Promise<Fields> {
    const { client, status } = await this.chain(signal);
    const { account, limit = DEFAULT_ITEMS, cursor } = args;
    const page = await client.getAccountHistory(account, { signal, limit, ...(cursor === undefined ? {} : { cursor }) });
    if (page.items.length > limit) {
      throw new Refusal('bad_answer', 'The gateway gave more items than it was asked for. Do not act on its answer.');
    }
    return { chainId: status.chainId, account: page.account, items: page.items.map(describeItem), nextCursor: page.nextCursor };
  }

  /**
   * The steps of the contract's `x-send-safely` that a server without a key can
   * take: hold the bytes to the chain, send them once, and look when in doubt.
   * From the sending on it answers in every case, and never as an error. So an
   * error means that this call sent nothing.
   */
  private async submit(args: { signedTransaction: string }, ended: AbortSignal): Promise<Fields> {
    const { signed, id, kind } = readSigned(args.signedTransaction);
    const { chainId, signer, nonce } = signed.tx;
    const about = { chainId, id: `tx:${id}`, signer, nonce: Number(nonce), kind };
    const client = await this.clientFor(chainId, ended);

    let doubt: Fields;
    try {
      // The signal is not passed on: to end the call now would not call the bytes back.
      const answer = await client.submitTransaction(args.signedTransaction);
      if (answer.waits) {
        return {
          ...about, state: 'waits', known: answer.alreadyPending ? "The gateway's node held the same transaction already." : "The gateway's node has taken the transaction.",
          notKnown: 'Whether a block will take it. It is not paid yet.', next: LOOK_AGAIN,
        };
      }
      doubt = { ...reasonOf(answer.reason), known: "The gateway's node did not take this copy, for the reason given." };
    } catch (error) {
      const reason = CerebralError.is(error) ? error.details?.reason : undefined;
      // With `bad_answer` the reason is the SDK's own word for its check, and no stranger's.
      const own = CerebralError.is(error) && error.code === CerebralErrorCode.BadAnswer;
      doubt = { ...(reason === undefined ? {} : own ? { reason } : reasonOf(reason)), known: 'The bytes were sent, and no answer says what became of them.' };
    }
    try {
      const found = await look(client, id, AbortSignal.timeout(this.callMs / 3));
      if (found) {
        return {
          ...about, state: 'in_block', ...(found.kind === 'unknown' ? {} : { height: found.height }), known: 'A block holds this transaction, by the word of the gateway. That is final.',
          notKnown: 'Nothing that matters here.', next: 'It is done. Do not send it again, and have nothing signed in its place.',
        };
      }
      doubt['known'] += ' No block that the gateway knows of holds it.';
    } catch {
      doubt['known'] += ' It could not be looked up.';
    }
    return { ...about, state: 'unknown', ...doubt, notKnown: NOT_FAILED, next: nextAfter(doubt['reason']) };
  }

  /** A client of the chain that the bytes are for. */
  private async clientFor(chainId: string, signal: AbortSignal): Promise<GatewayClient> {
    const { client, status } = await this.chain(signal);
    if (status.chainId !== chainId) {
      throw new Refusal('wrong_chain', `The transaction is signed for the chain ${chainId}, and the gateway serves the chain ${status.chainId}.`);
    }
    return client;
  }
}

/** The transaction that a block holds, or undefined when the gateway knows of none. */
async function look(client: GatewayClient, id: string, signal: AbortSignal): Promise<Gateway.Transaction | undefined> {
  try {
    return await client.getTransaction(id, { signal });
  } catch (error) {
    if (CerebralError.is(error) && error.code === CerebralErrorCode.GatewayError && error.details?.reason === 'tx_not_found') {
      return undefined;
    }
    throw error;
  }
}

/** Read signed bytes, and check all that needs no chain. What is not a signed transaction leaves this machine in no case. */
function readSigned(raw: string): { signed: SignedTx; id: string; kind: string } {
  const bad = (why: string): Refusal => new Refusal('bad_transaction', `${why} Copy the same bytes again exactly as the wallet gave them, and call this tool with those.`);
  let signed: SignedTx;
  let holds: boolean;
  try {
    signed = decodeSignedTx(hexToBytes(raw), { enabledSchemes: [0, 1] });
    holds = verifySignedTx(signed);
  } catch {
    throw bad('These bytes are no signed transaction.');
  }
  if (!holds) {
    throw bad('The signature does not hold for these bytes.');
  }
  const kind = signed.tx.body.type.replace(/(?!^)[A-Z]/g, '_$&').toLowerCase();
  if (!KINDS.includes(kind)) {
    throw bad('No network takes a transaction of this kind.');
  }
  if (signed.tx.nonce > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw bad('Its nonce is higher than any account can have.');
  }
  return { signed, id: transactionId(signed.tx), kind };
}

/** A stranger's text in a form that reads as no text. */
const hexOf = (value: unknown): string => Buffer.from(String(value)).subarray(0, MAX_STRANGE_BYTES).toString('hex');
const kindOf = (kind: string): Fields => (KINDS.includes(kind) ? { kind } : { kind: 'unknown', kindHex: hexOf(kind) });
const reasonOf = (reason: string): Fields => (isKnownReason(reason) ? { reason } : { reason: 'unrecognised', reasonHex: hexOf(reason) });
/** The same fields, with each id of a transaction in the form that `get_transaction` takes. */
const withIds = (fields: object): Fields =>
  Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, name === 'id' || name === 'paymentId' || name === 'mandateId' ? `tx:${value}` : value]));

/** A name as `nameHex`, and nothing when an older node gives none. */
const nameOf = (name: string | null | undefined): Fields => (name === undefined ? {} : { nameHex: name === null ? null : hexOf(name) });
const fieldsOf = (tx: Exclude<Gateway.Transaction, { kind: 'unknown' }>): Fields => (tx.kind === 'name_register' ? nameOf(tx.fields.name) : withIds(tx.fields));

function describe(tx: Gateway.Transaction): Fields {
  if (tx.kind === 'unknown') {
    return kindOf(String(tx.sent['kind']));
  }
  const { kind, signer, nonce, reference, fee, height, position, linked } = tx;
  return { ...kindOf(kind), signer, nonce, fields: fieldsOf(tx), reference, fee, height, position, linked };
}

function describeItem(item: Gateway.HistoryItem): Fields {
  if (item.type === 'unknown') {
    return { type: 'unknown', typeHex: hexOf(item.sent['type']) };
  }
  return { ...withIds(item), ...(item.type === 'tx' ? kindOf(item.kind) : {}) };
}

function checkInput({ inputSchema }: ToolDefinition, args: unknown): void {
  const wrong = fault(inputSchema, args);
  if (wrong === undefined) {
    return;
  }
  if (maybeKey(args)) {
    throw new Refusal(
      'maybe_private_key',
      'A value has the form of a private key or a recovery phrase. It was not sent on and is not repeated here. Ask the person whether it is one. Only if they say so, tell them that this conversation now holds it and that the money should go to a new account. The id of a transaction, the hash of a block, a chain identifier or an address of another network looks the same. No tool here needs a key. To look up the id of a transaction that a wallet, an explorer or this server gave, call get_transaction with tx: in front of it.',
    );
  }
  throw new Refusal('bad_input', `The input does not hold: ${wrong}.`);
}

/** Any error in words of this server. Of what the gateway said, it holds a reason of the contract and nothing else. */
function explain(error: unknown, signal: AbortSignal): Refusal {
  if (error instanceof Refusal) {
    return error;
  }
  if (signal.aborted && signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError') {
    return new Refusal('timeout', 'The gateway did not answer in time.');
  }
  if (!CerebralError.is(error)) {
    return error instanceof DOMException ? new Refusal('ended', 'The call was ended.') : new Refusal('internal', 'The server met a fault of its own.');
  }
  const { reason, retryAfterMs, httpStatus } = error.details ?? {};
  switch (error.code) {
    case CerebralErrorCode.Timeout:
      return new Refusal('timeout', 'The gateway did not answer in time.');
    case CerebralErrorCode.Aborted:
      return new Refusal('ended', 'The call was ended.');
    case CerebralErrorCode.GatewayUnreachable:
      return new Refusal('gateway_unreachable', 'No answer came from the gateway. The operator should check its address and the connection.');
    case CerebralErrorCode.GatewayError:
      return new Refusal('gateway_refused', `The gateway refused the request with HTTP ${httpStatus ?? 'error'}.`, {
        ...(isKnownReason(reason) ? { reason } : {}),
        ...(retryAfterMs === undefined ? {} : { retryAfterSeconds: Math.ceil(retryAfterMs / 1000) }),
      });
    case CerebralErrorCode.BadAnswer:
      return reason === 'wrong_chain'
        ? new Refusal('wrong_chain', 'The gateway serves another chain than the one that the operator named in CEREBRAL_CHAIN_ID.')
        : new Refusal('bad_answer', "The gateway's answer does not hold. Do not act on it.");
    default:
      return new Refusal('bad_input', 'The input does not hold.');
  }
}

function refused({ code, message, more }: Refusal): ToolAnswer {
  return { outcome: code, content: [{ type: 'text', text: JSON.stringify({ error: code, ...more, message }) }], isError: true };
}
