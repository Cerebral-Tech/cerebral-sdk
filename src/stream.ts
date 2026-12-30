/**
 * The gateway's event stream, and the blocks of a chain followed through it.
 * Server-sent events are read over `fetch`, since React Native has no
 * `EventSource`, and one that reconnects by itself hides what it missed.
 *
 * Internal but for its types, which `gateway.ts` hands on.
 */

import { badAnswer, decodeAnswer } from './answers.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import type * as Gateway from './gateway.generated.js';
import { aborted, mayPass, pause, type GatewayClient, type GatewayResponse, type InTurn } from './gateway.js';
import type { ChainId, Hex } from './types.js';

/** Options of `GatewayClient.streamEvents`. */
export interface StreamOptions {
  /** Ends the stream, with no error. */
  signal?: AbortSignal;
  /** How long nothing at all may come before the connection counts as broken, in milliseconds. 45000 when not set: an idle gateway writes a comment every 15 s. */
  idleMs?: number;
  /** Called once the connection is open. Every block that commits from then on is in the stream. */
  onOpen?: () => void;
}

/** Options of `GatewayClient.followBlocks`. */
export interface FollowOptions extends StreamOptions {
  /** The height of the last block the app has dealt with, 0 for none. The first block given is the one after it. The chain's present height when not set. */
  after?: number;
  /** The hash of the block at `after`, as the app stored it. The first block given must then follow it, which shows a chain that was started afresh. */
  afterHash?: Hex;
  /** How often to read the height where no body streams, in milliseconds. 2000 when not set. */
  pollMs?: number;
  /** Told of each fault that the following goes on through. */
  onTrouble?: (error: CerebralError) => void;
}

/** A block as `followBlocks` gives it. */
export interface ChainBlock {
  height: number;
  hash: Hex;
  /** What the network did by itself at the start of the block, in order. */
  transitions: Gateway.Transition[];
  /** The hash of the block before it, held to the block given before this one. */
  parent: Hex;
  /** The ids of its transactions, in order. */
  txIds: Hex[];
}

const EVENTS = '/v1/events';
/** The longest event that is read, in characters. The contract's longest is under 500. */
const MAX_EVENT_CHARS = 1_000_000;
/** The most events of one block that are put together. A block with more is read by its height. */
const MAX_BLOCK_EVENTS = 10_000;
/** The first and the longest wait before following goes on after a fault. */
const FIRST_WAIT_MS = 500;
const MAX_WAIT_MS = 10_000;

/** Read the events of one connection, which `open` opens. */
export async function* readEvents(
  open: (signal: AbortSignal) => Promise<GatewayResponse>,
  { signal, idleMs = 45_000, onOpen }: StreamOptions,
): AsyncGenerator<Gateway.StreamEvent, void, undefined> {
  const connection = new AbortController();
  let close: () => void = () => undefined;
  /** End the connection at once, also while the app holds the last event. */
  const stop = (): void => {
    connection.abort();
    close();
    close = () => undefined;
  };
  if (signal?.aborted) {
    return;
  }
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const { body } = await open(connection.signal);
    if (!body || typeof TextDecoder === 'undefined') {
      throw new CerebralError(
        CerebralErrorCode.PlatformUnsupported,
        "This runtime's fetch gives no body that streams. Pass one that does in GatewayClientOptions, or use followBlocks, which then reads by height.",
      );
    }
    const reader = body.getReader();
    close = () => void reader.cancel().catch(() => undefined); // one that is broken already cannot be closed
    onOpen?.();
    const decoder = new TextDecoder();
    const lines = new Lines();
    let data: string[] = [];
    for (;;) {
      const { done, value } = await nextChunk(reader, connection.signal, idleMs);
      if (done) {
        return; // an event with no empty line after it was cut off, and is dropped
      }
      for (const line of lines.take(decoder.decode(value, { stream: true }))) {
        if (line === '') {
          if (data.length > 0) {
            yield eventOf(data.join('\n'));
          }
          data = [];
        } else if (line.startsWith('data:')) {
          // The event's name repeats the type in its data. Its other fields and comments say nothing here.
          data.push(line.slice(line[5] === ' ' ? 6 : 5));
        }
      }
      if (lines.held + data.reduce((sum, { length }) => sum + length, 0) > MAX_EVENT_CHARS) {
        throw badAnswer(EVENTS, `an event is longer than ${MAX_EVENT_CHARS} characters`, 'event_too_long');
      }
    }
  } catch (error) {
    if (!signal?.aborted) {
      throw error;
    }
  } finally {
    signal?.removeEventListener('abort', stop);
    stop();
  }
}

type Chunk = { done: boolean; value?: Uint8Array | undefined };

/** The next bytes, or an error when none come in time, the signal fires or the connection breaks. */
async function nextChunk(reader: { read(): Promise<Chunk> }, signal: AbortSignal, idleMs: number): Promise<Chunk> {
  let end: () => void = () => undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopped = new Promise<never>((_, fail) => {
    end = () => fail(aborted());
    timer = setTimeout(() => fail(new CerebralError(CerebralErrorCode.Timeout, `The event stream brought nothing for ${idleMs} ms.`)), idleMs);
  });
  signal.addEventListener('abort', end, { once: true });
  try {
    return await Promise.race([reader.read(), stopped]);
  } catch (cause) {
    throw CerebralError.is(cause) ? cause : new CerebralError(CerebralErrorCode.GatewayUnreachable, 'The event stream broke.', { cause });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', end);
  }
}

/** Cuts text into lines that end in LF, CR or CR LF, across chunks. */
class Lines {
  private rest = '';
  private afterCr = false;

  /** Characters of the line that has not ended. */
  get held(): number {
    return this.rest.length;
  }

  take(text: string): string[] {
    if (this.afterCr && text.startsWith('\n')) {
      text = text.slice(1); // the second half of a CR LF
    }
    if (text !== '') {
      this.afterCr = text.endsWith('\r');
    }
    const lines = (this.rest + text).split(/\r\n|\r|\n/);
    this.rest = lines.pop() as string;
    return lines;
  }
}

function eventOf(data: string): Gateway.StreamEvent {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    throw badAnswer(EVENTS, 'the data of an event is not JSON');
  }
  return decodeAnswer<Gateway.StreamEvent>('StreamEvent', value, EVENTS);
}

/** Follow the blocks of the chain that `gateway` serves. */
export async function* followBlocks(gateway: GatewayClient, options: FollowOptions): AsyncGenerator<ChainBlock, void, undefined> {
  const { signal, pollMs = 2_000, onTrouble } = options;
  const calls: InTurn = { signal, inTurn: true };
  let last = options.after;
  let lastHash = options.afterHash;
  let chainId: ChainId | undefined;
  let streams = true;
  let wait = FIRST_WAIT_MS;

  /** Take a block as the next one, which must follow the last. */
  const take = (block: ChainBlock): ChainBlock => {
    if (lastHash !== undefined && block.parent !== lastHash) {
      throw badAnswer(`/v1/blocks/${block.height}`, 'the block does not follow the one before it', 'parent_mismatch');
    }
    last = block.height;
    lastHash = block.hash;
    wait = FIRST_WAIT_MS;
    return block;
  };

  /** Read the blocks up to the height of the chain, or up to `to`. */
  async function* readUp(to?: number): AsyncGenerator<ChainBlock, void, undefined> {
    if (to === undefined) {
      const status = await gateway.getChainStatus(calls);
      if (chainId !== undefined && status.chainId !== chainId) {
        throw badAnswer('/v1/chain/status', 'the gateway serves another chain than before', 'wrong_chain');
      }
      chainId = status.chainId;
      last ??= status.height;
      to = status.height;
      if (to < last) {
        throw new CerebralError(CerebralErrorCode.GatewayError, `The chain is at height ${to} and the app has seen ${last}. The node is behind, or the chain was started afresh.`, {
          details: { reason: 'node_behind' },
        });
      }
    }
    while ((last as number) < to) {
      const { height, hash, parent, transitions, txIds } = await gateway.getBlock((last as number) + 1, calls);
      yield take({ height, hash, parent, transitions, txIds });
    }
  }

  /**
   * Give the blocks of one connection, and those made while it opened. A block
   * whose event names its parent is put together from its events. Any other is
   * read by its height, so that every block is held to the one before it.
   */
  async function* stream(): AsyncGenerator<ChainBlock, void, undefined> {
    const connection = new AbortController();
    const stop = (): void => connection.abort();
    signal?.addEventListener('abort', stop, { once: true });
    let opened: () => void = () => undefined;
    const open = new Promise<void>((done) => (opened = done));
    const events = gateway.streamEvents({ idleMs: options.idleMs, signal: connection.signal, onOpen: opened });
    try {
      const blocks = blocksOf(events);
      let next = blocks.next();
      next.catch(() => undefined); // it is awaited below, unless a read by height fails first
      await Promise.race([open, next]);
      yield* readUp();
      for (let one = await next; !one.done; one = await next) {
        const { height, whole } = one.value;
        if (height > (last as number)) {
          yield* readUp(whole === undefined ? height : height - 1);
          if (whole !== undefined) {
            yield take(whole);
          }
        }
        next = blocks.next();
      }
    } finally {
      signal?.removeEventListener('abort', stop);
      stop();
    }
  }

  while (!signal?.aborted) {
    let trouble: unknown;
    try {
      yield* readUp();
      if (streams) {
        yield* stream();
        trouble = new CerebralError(CerebralErrorCode.GatewayUnreachable, 'The event stream ended.');
      }
    } catch (error) {
      trouble = error;
    }
    if (signal?.aborted) {
      return;
    }
    if (CerebralError.is(trouble) && trouble.code === CerebralErrorCode.PlatformUnsupported) {
      streams = false;
    } else if (trouble !== undefined) {
      if (!goesOn(trouble)) {
        throw trouble;
      }
      onTrouble?.(trouble);
    }
    const delay = trouble === undefined || !streams ? pollMs : wait;
    if (streams) {
      wait = Math.min(wait * 2, MAX_WAIT_MS);
    }
    await pause(delay, signal).catch(() => undefined); // the loop ends at the signal
  }
}

/** Whether following goes on after a fault: one that may pass, or a block that a node behind the gateway does not hold yet. */
function goesOn(error: unknown): error is CerebralError {
  return mayPass(error) || (CerebralError.is(error) && (error.details?.reason === 'block_not_found' || error.details?.reason === 'node_behind'));
}

/** A block that the stream told of: whole when its events make it up, or its height alone. */
interface Told {
  height: number;
  whole?: ChainBlock;
}

/**
 * The blocks that a stream tells of. One with no `parent` in its event is told
 * at once, by its height. So is one whose events do not fit together: another
 * count, order or height than they should have.
 */
async function* blocksOf(events: AsyncIterable<Gateway.StreamEvent>): AsyncGenerator<Told, void, undefined> {
  let open: { block: ChainBlock; txs: number; transitions: number } | undefined;
  for await (const event of events) {
    if (event.type === 'block') {
      if (open !== undefined) {
        yield { height: open.block.height }; // the next one began before it was whole
        open = undefined;
      }
      const { height, hash, parent, txCount, transitionCount } = event;
      if (parent === undefined || txCount + transitionCount > MAX_BLOCK_EVENTS) {
        yield { height };
        continue;
      }
      open = { block: { height, hash, parent, transitions: [], txIds: [] }, txs: txCount, transitions: transitionCount };
    } else if (open === undefined) {
      continue;
    } else if (!fits(open.block, event, open.transitions)) {
      yield { height: open.block.height };
      open = undefined;
      continue;
    } else if (event.type === 'tx') {
      open.block.txIds.push(event.id);
    } else {
      open.block.transitions.push(event);
    }
    const { block, txs, transitions } = open;
    if (block.txIds.length === txs && block.transitions.length === transitions) {
      yield { height: block.height, whole: block };
      open = undefined;
    }
  }
}

/** Whether an event is the next one of a block: its transitions come first, then its transactions in order. */
function fits(block: ChainBlock, event: Exclude<Gateway.StreamEvent, Gateway.BlockEvent>, transitions: number): boolean {
  if (event.type === 'tx') {
    return event.height === block.height && event.position === block.txIds.length && block.transitions.length === transitions;
  }
  return (event.type === 'unknown' ? event.sent['height'] : event.height) === block.height && block.transitions.length < transitions;
}
