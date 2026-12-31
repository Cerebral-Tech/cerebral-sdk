/** The tools of the observer. They read what it has found and change nothing. */

import { ACCOUNT_INPUT, READS, account, count, object, result, text, txId, words, type ToolDefinition } from '../definitions.js';
import { Refusal } from '../refusal.js';
import type { NumberSchema, ObjectSchema, Schema } from '../schema.js';
import { maybeKeyInProse } from '../secrets.js';
import { LABEL, askedIn, chosen, forgottenText, inOrder, noFinding, type AnswerModel, type Facts } from './answers.js';
import type { Observer, ObserverStatus } from './observer.js';
import { MOST_NAMED, PATTERNS, says, type Finding, type PatternName } from './patterns.js';

export interface ObserverSetup {
  observer: Observer;
  /** Chooses what an answer mentions, and in what order. Code does when there is none. */
  model?: AnswerModel | undefined;
  /** How long a model may take, in milliseconds. 20000 when not set. */
  modelMs?: number | undefined;
}

const MOST_LISTED = 20;
const LISTED = 5;
/** The most findings that an answer rests on. */
const MOST_ANSWERED = 10;
const MOST_QUESTION = 500;
/** How many questions may be with the model at once. One more is answered by code. */
const MOST_WITH_MODEL = 2;
/** How long the gateway may take to say how the chain stands. The findings are given without that. */
const STATUS_MS = 5_000;

const MEANING: Readonly<Record<ObserverStatus['state'], string>> = {
  live: 'It has judged the newest blocks.',
  not_begun: 'It has not begun: the first block that it is to report from, which its operator set as CEREBRAL_OBSERVER_FROM, lies beyond the end of the chain.',
  catching_up: 'It has blocks to read, so newer patterns may be missing.',
  gateway_behind: "The gateway's node is behind, or the chain stands still. Newer patterns may be missing.",
  gateway_gone: 'No answer comes from the gateway. What is given was found before, and newer patterns may be missing.',
  cannot_read: 'The gateway gives something that does not hold. The observer stays at the block before it, and newer patterns may be missing.',
};

const orNull = (schema: ReturnType<typeof text>, description: string): Schema => ({ ...schema, type: ['string', 'null'], description });
const countOrNull = (description: string): Schema => ({ ...(count(description) as NumberSchema), type: ['integer', 'null'] });
const findingId = (description: string) => text('^finding:[0-9]{1,16}-[0-9]{1,6}$', description);
const patternNames = Object.keys(PATTERNS) as PatternName[];

const STATE = {
  label: { type: 'string', enum: [LABEL], description: 'What this is, and what it is not.' } as Schema,
  state: { type: 'string', enum: Object.keys(MEANING), description: 'How far the observer is.' } as Schema,
  meaning: words('What the state means.'),
  seenTo: count('The last block that the observer has judged. 0 for none.'),
};
const FINDINGS: Schema = {
  type: 'array',
  maxItems: MOST_LISTED,
  items: object({
    id: findingId('Its block and its place there. It is the same after every restart.'),
    pattern: { type: 'string', enum: patternNames },
    says: words('What was seen.'),
    rule: words('The rule, to check by hand.'),
    looksTheSame: words('What else looks the same. Name it when you speak of the finding.'),
    role: { type: 'string', enum: ['sender', 'receiver', 'payee', 'funder', 'member'], description: 'What the account did.' },
    account: orNull(account(''), 'The account that the rule counts for, or null where all are alike.'),
    askedAccount: {
      type: ['string', 'null'], pattern: '^(counted|took_part|one_of_a_circle)$', // a list of words would have to hold null as well
      description: 'Whether the rule counts the account that was asked about, or whether it only took part and the counted one is another. Null when none was asked about.',
    },
    height: count('The block that completed it.'),
    count: count('How many of what the rule counts there were at that block. There may be more by now.'),
    transactions: { type: 'array', maxItems: MOST_NAMED, items: txId('One to look up with get_transaction.'), description: `What it rests on, the newest ${MOST_NAMED} at most.` },
    blocks: { type: 'array', maxItems: 3 * MOST_NAMED, items: count('A block of these.') },
    accounts: { type: 'array', maxItems: MOST_NAMED + 1, items: account('One that takes part.') },
  }),
};
const ANSWER: Schema = { type: 'string', maxLength: 20_000, description: 'The answer. Written by this server.' };

const resultOf = (properties: Readonly<Record<string, Schema>>): ObjectSchema => {
  const schema = result({ ...STATE, ...properties });
  // The gateway may not have named its chain yet.
  return { ...schema, properties: { ...schema.properties, chainId: orNull(text('^[0-9a-f]{64}$'), 'The chain that is observed, or null before the gateway has named it.') } };
};

const WHAT = 'It is centralised inference on a testnet, by one operator, and it may be wrong. A finding says that a pattern was seen, and never that somebody did wrong, or that somebody can be trusted: do not say either.';

export class ObserverTools {
  readonly list: readonly ToolDefinition[] = [
    {
      name: 'get_observer_status',
      title: 'Read how far the observer is',
      description: `Read which blocks the observer has judged, and how far behind the chain it is. ${WHAT}`,
      inputSchema: object({}),
      outputSchema: resultOf({
        from: countOrNull('The first block that it reports from, or null before it has begun.'),
        height: countOrNull('The last block of the chain, or null when the gateway does not say.'),
        behind: countOrNull('How many blocks it has still to read, or null when that is not known.'),
        findings: count('Findings that it keeps.'),
        forgotten: count('Older findings that made room for newer ones.'),
        unread: count('Transactions and events of a kind that it does not know.'),
      }),
      annotations: READS,
    },
    {
      name: 'list_findings',
      title: 'List the patterns that were seen',
      description: `List patterns that the observer has seen, the newest first, each with its rule, what else looks the same and the transactions that it rests on. Name what else looks the same when you speak of one. ${WHAT}`,
      inputSchema: object(
        {
          pattern: { type: 'string', enum: patternNames, description: 'Only this pattern.' },
          account: { ...ACCOUNT_INPUT, description: `Only findings in which this account takes part. ${ACCOUNT_INPUT.description}` },
          before: findingId('Only findings older than this one: the `before` of the page before.'),
          limit: { type: 'integer', minimum: 1, maximum: MOST_LISTED, description: `The most findings of the page, ${LISTED} when not given.` },
        },
        ['pattern', 'account', 'before', 'limit'],
      ),
      outputSchema: resultOf({ findings: FINDINGS, note: orNull(words(''), 'What the list does not show, such as findings that are no longer kept, or null. Written by this server.'), before: orNull(findingId(''), 'What to give as `before` for older ones, or null when there are none.') }),
      annotations: READS,
    },
    {
      name: 'ask_observer',
      title: 'Ask about the patterns that were seen',
      description: `Ask the observer about the newest findings, about one finding, or about those of one account, ${MOST_ANSWERED} at most. The answer rests on the findings beside it. Give the person both. ${WHAT}`,
      inputSchema: object(
        {
          question: { type: 'string', minLength: 1, maxLength: MOST_QUESTION, description: 'The question in plain words. Put no private key, no name of a person and nothing private into it.' },
          account: { ...ACCOUNT_INPUT, description: `The account that it is about. ${ACCOUNT_INPUT.description}` },
          finding: findingId('The finding that it is about. Give this or the account, and not both.'),
        },
        ['account', 'finding'],
      ),
      outputSchema: resultOf({
        answer: ANSWER,
        orderedBy: { type: 'string', enum: ['model', 'code'], description: 'Who chose which findings the answer mentions, and in what order. Code writes every sentence.' },
        refusedFor: orNull(text('^[a-z_]{1,40}$'), 'Why the choice of a model was not used, or null when it was or there is no model.'),
        mentions: { type: 'array', maxItems: MOST_ANSWERED, items: findingId('A finding that the answer mentions.'), description: 'In the order of the answer.' },
        findings: FINDINGS,
        older: { type: 'boolean', description: 'Whether there are older findings that fit the question and are not among these. list_findings gives them.' },
      }),
      annotations: READS,
    },
  ];

  readonly run: Readonly<Record<string, (args: any, signal: AbortSignal) => Promise<Record<string, unknown>>>> = {
    get_observer_status: (_, signal) => this.status(signal),
    list_findings: (args, signal) => this.findings(args, signal),
    ask_observer: (args, signal) => this.ask(args, signal),
  };

  /** Questions that are with the model. */
  private withModel = 0;

  /** `turn` has what asks the gateway wait for its turn. A model is asked outside of that, so that a slow one holds up no other call. */
  constructor(
    private readonly setup: ObserverSetup,
    private readonly turn: <T>(signal: AbortSignal, work: () => Promise<T>) => Promise<T>,
  ) {}

  private async now(signal: AbortSignal): Promise<{ status: ObserverStatus; head: Record<string, unknown> }> {
    const status = await this.turn(signal, () => this.setup.observer.status(AbortSignal.any([signal, AbortSignal.timeout(STATUS_MS)])));
    signal.throwIfAborted();
    const { state, chainId, seenTo } = status;
    return { status, head: { chainId, label: LABEL, state, meaning: MEANING[state], seenTo } };
  }

  private async status(signal: AbortSignal): Promise<Record<string, unknown>> {
    const { status, head } = await this.now(signal);
    const { from, height, seenTo, findings, forgotten, unread } = status;
    return { ...head, from, height, behind: height === null ? null : Math.max(0, height - seenTo), findings, forgotten, unread };
  }

  private async findings(args: { pattern?: PatternName; account?: string; before?: string; limit?: number }, signal: AbortSignal): Promise<Record<string, unknown>> {
    const { status, head } = await this.now(signal);
    const account = args.account?.toLowerCase();
    const { findings, more } = this.setup.observer.find({ pattern: args.pattern, account, before: args.before, limit: args.limit ?? LISTED });
    const note = findings.length === 0 ? noFinding(status, account) : forgottenText(status) || null;
    return { ...head, findings: findings.map((finding) => describe(finding, account)), note, before: more ? findings.at(-1)?.id ?? null : null };
  }

  private async ask(args: { question: string; account?: string; finding?: string }, signal: AbortSignal): Promise<Record<string, unknown>> {
    const { observer, model, modelMs = 20_000 } = this.setup;
    if (args.account !== undefined && args.finding !== undefined) {
      throw new Refusal('bad_input', 'The input does not hold: give an account or a finding, and not both.');
    }
    if (maybeKeyInProse(args.question)) {
      throw new Refusal(
        'maybe_private_key',
        'The question may hold a private key or a recovery phrase. It was given to no model and is not repeated here. Ask the person whether it is one. Only if they say so, tell them that this conversation now holds it and that the money should go to a new account. The id of a transaction needs tx: in front of it. Otherwise ask in other words.',
      );
    }
    const account = args.account?.toLowerCase();
    const { status, head } = await this.now(signal);
    let findings: Finding[];
    let older = false;
    if (args.finding === undefined) {
      ({ findings, more: older } = observer.find({ account, limit: MOST_ANSWERED }));
    } else {
      const one = observer.get(args.finding);
      if (!one) throw new Refusal('no_such_finding', 'The observer has no finding of that name. It keeps the newest ones. List them with list_findings.');
      findings = [one];
    }
    const facts: Facts = { question: args.question, status, findings, older, account };
    if (model && account !== undefined) {
      facts.accountState = await this.turn(signal, () => observer.account(account, AbortSignal.any([signal, AbortSignal.timeout(STATUS_MS)])));
    }
    return { ...head, ...(await this.answered(facts, model, modelMs, signal)), findings: findings.map((finding) => describe(finding, account)), older };
  }

  private async answered(facts: Facts, model: AnswerModel | undefined, ms: number, signal: AbortSignal): Promise<object> {
    if (!model || this.withModel >= MOST_WITH_MODEL) {
      return inOrder(facts, model ? 'model_busy' : null);
    }
    this.withModel += 1;
    try {
      return await chosen(facts, model, ms, signal);
    } finally {
      this.withModel -= 1;
    }
  }
}

function describe(finding: Finding, asked: string | undefined): Record<string, unknown> {
  const { transactions, ...rest } = finding;
  const text = says(finding);
  return { ...rest, askedAccount: askedIn(finding, asked), says: `${text[0]?.toUpperCase()}${text.slice(1)}`, ...PATTERNS[finding.pattern], transactions: transactions.map((id) => `tx:${id}`) };
}
