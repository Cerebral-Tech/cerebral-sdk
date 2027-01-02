/** What the rules look at: the blocks of the chain, with what each transaction refers to put beside it. None of it ever changes once it is in a block. */

interface Signed {
  readonly id: string;
  readonly signer: string;
  /** The signer's count of transactions before this one. An account whose count is 0 is new. */
  readonly nonce: number;
  readonly fee: bigint;
}

/** One transaction. */
export type Fact =
  | (Signed & { readonly type: 'payment'; readonly to: string; readonly amount: bigint; /** Whether it is held for a window. */ readonly held: boolean })
  | (Signed & { readonly type: 'refund'; readonly to: string; readonly amount: bigint })
  /** A held payment is asked back, or the receiver refuses to give it back. */
  | (Signed & { readonly type: 'called_back' | 'refused'; readonly paymentId: string; readonly sender: string; readonly receiver: string })
  | (Signed & {
      readonly type: 'collected';
      readonly amount: bigint;
      readonly mandate: { readonly id: string; readonly payer: string; /** The most of one period. */ readonly limit: bigint; /** The length of a period in blocks. */ readonly period: number; /** The block that made it. */ readonly height: number };
    })
  /** A kind that no rule asks for. It may still be the first of its signer. */
  | (Signed & { readonly type: 'other' })
  /** A kind that this version does not know, of which nothing is taken. */
  | { readonly type: 'unread'; readonly id: string };

/** One block. */
export interface BlockFacts {
  readonly height: number;
  /** Requests that nobody answered in time, which the network made disputes at the start of the block. */
  readonly disputes: ReadonlyArray<{ readonly paymentId: string; readonly sender: string; readonly receiver: string }>;
  readonly txs: readonly Fact[];
}
