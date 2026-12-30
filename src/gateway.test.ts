import { describe, expect, it } from 'vitest';
import { hexToBytes } from './codec.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import { GatewayClient, isKnownReason, type GatewayClientOptions, type GatewayResponse } from './gateway.js';
import { answer, gatewayFetch, readJson, refusal, type Asked } from './gateway-helpers.js';
import { networkFromGenesis } from './genesis.js';

const BASE = 'https://gateway.example';
const recording = readJson('recordings/gateway.json');
const document = readJson('contract/openapi.json');
const said = (name: string): any => JSON.parse(recording.exchanges.find((one: any) => one.name === name).text);
const { ann } = recording.accounts;
const ID = 'ab'.repeat(32);

function client(respond: (asked: Asked) => GatewayResponse | Promise<GatewayResponse>, options: Partial<GatewayClientOptions> = {}) {
  const { fetch, asked } = gatewayFetch(respond);
  return { gateway: new GatewayClient({ baseUrl: BASE, fetch, retryBaseMs: 1, ...options }), asked };
}

async function failure(work: Promise<unknown>): Promise<CerebralError> {
  const error = await work.then(
    () => 'nothing failed',
    (caught) => caught,
  );
  if (!CerebralError.is(error)) throw new Error(`no CerebralError: ${String(error)}`);
  return error;
}

const noAnswer = (): never => {
  throw new TypeError('network');
};
const never = (): Promise<never> => new Promise(() => undefined);

describe('what a gateway client asks', () => {
  it('has a method for every operation of the contract but callRpc', () => {
    const operations = Object.values<any>(document.paths).flatMap((methods) => Object.values<any>(methods).map((one) => one.operationId));
    const methods = Object.getOwnPropertyNames(GatewayClient.prototype);
    expect(operations.filter((name) => !methods.includes(name))).toEqual(['callRpc']);
  });

  it('asks each route by its path, role, limit and cursor', async () => {
    const { gateway, asked } = client(() => refusal(404, 'not_found'));
    const page = { limit: 7, cursor: 'c&d' };
    const calls: Array<[() => Promise<unknown>, string]> = [
      [() => gateway.getChainStatus(), '/v1/chain/status'],
      [() => gateway.getChainParams(), '/v1/chain/params'],
      [() => gateway.getNetworkStatus(), '/v1/network/status'],
      [() => gateway.getBlock(9), '/v1/blocks/9'],
      [() => gateway.getTransaction(ID), `/v1/tx/${ID}`],
      [() => gateway.getAccount(ann), `/v1/accounts/${ann}`],
      [() => gateway.getAccountHistory(ann, page), `/v1/accounts/${ann}/history?limit=7&cursor=c%26d`],
      [() => gateway.getAttestation(ann), `/v1/accounts/${ann}/attestation`],
      [() => gateway.getPayment(ID), `/v1/payments/${ID}`],
      [() => gateway.listHeldPayments(ann, { role: 'sender' }), `/v1/accounts/${ann}/held?role=sender`],
      [() => gateway.listReversalRequests(ann, { role: 'receiver', limit: 1 }), `/v1/accounts/${ann}/reversal-requests?role=receiver&limit=1`],
      [() => gateway.listDisputes(), '/v1/disputes'],
      [() => gateway.getMandate(ID, page), `/v1/mandates/${ID}?limit=7&cursor=c%26d`],
      [() => gateway.listMandates(ann, { role: 'payee' }), `/v1/accounts/${ann}/mandates?role=payee`],
      [() => gateway.getGatewayHealth(), '/healthz'],
      [() => gateway.getGatewayReadiness(), '/readyz'],
    ];
    for (const [call] of calls) expect((await failure(call())).details?.reason).toBe('not_found');
    expect(asked.map(({ url }) => url)).toEqual(calls.map(([, path]) => `${BASE}${path}`));
  });

  it('sends no credential, asks no cache and follows no redirect', async () => {
    const { gateway, asked } = client(() => answer(200, said('status')));
    await gateway.getChainStatus();
    expect(asked[0]?.init).toMatchObject({ method: 'GET', credentials: 'omit', cache: 'no-store', redirect: 'error' });
    expect(asked[0]?.init.headers).toEqual({ accept: 'application/json' });
  });

  it('refuses a value before it is sent', async () => {
    const { gateway, asked } = client(() => refusal(404, 'not_found'));
    for (const call of [
      gateway.getAccount('ab'), gateway.getTransaction('../accounts'), gateway.getBlock(-1), gateway.getBlock(1.5),
      gateway.listDisputes({ limit: 0 }), gateway.listDisputes({ limit: 201 }), gateway.submitTransaction('zz'),
    ]) {
      expect((await failure(call)).code).toBe(CerebralErrorCode.InvalidArgument);
    }
    expect(asked).toEqual([]);
  });

  it('takes plain http for this machine alone, unless it is told to', () => {
    const { fetch } = gatewayFetch(() => answer(200, {}));
    for (const baseUrl of ['http://127.0.0.1:18090', 'http://localhost:18090/', 'http://[::1]:18090', BASE]) {
      expect(() => new GatewayClient({ baseUrl, fetch })).not.toThrow();
    }
    const withPassword = new URL(BASE);
    withPassword.username = 'user';
    withPassword.password = 'word';
    for (const baseUrl of ['http://gateway.example', 'http://127.0.0.1.example', 'ftp://gateway.example', 'gateway.example', withPassword.href]) {
      expect(() => new GatewayClient({ baseUrl, fetch })).toThrow(CerebralError);
    }
    expect(() => new GatewayClient({ baseUrl: 'http://10.0.2.2:18090', fetch, allowInsecureHttp: true })).not.toThrow();
  });
});

describe('what it holds an answer to', () => {
  it('refuses an answer for something else than was asked', async () => {
    const other = `00${'cd'.repeat(32)}`;
    const cases: Array<[any, (gateway: GatewayClient) => Promise<unknown>]> = [
      [said('account'), (g) => g.getAccount(other)],
      [said('history_page_1'), (g) => g.getAccountHistory(other)],
      [said('held_page_1'), (g) => g.listHeldPayments(other)],
      [said('mandates'), (g) => g.listMandates(other)],
      [said('reversal_requests'), (g) => g.listReversalRequests(other)],
      [said('attestation_none'), (g) => g.getAttestation(other)],
      [said('payment_waiting'), (g) => g.getPayment(ID)],
      [said('mandate_active'), (g) => g.getMandate(ID)],
      [said('tx_refund'), (g) => g.getTransaction(ID)],
      [said('block'), (g) => g.getBlock(1)],
      [said('faucet'), (g) => g.fundAccount(other)],
    ];
    for (const [body, call] of cases) {
      const { gateway } = client(() => answer(body.status === 'accepted' ? 202 : 200, body));
      const error = await failure(call(gateway));
      expect([error.code, error.details?.reason]).toEqual([CerebralErrorCode.BadAnswer, 'answer_mismatch']);
    }
  });

  it('refuses a transaction whose content does not give its id', async () => {
    const tx = said('tx_instant_payment');
    const lie = { ...tx, fields: { ...tx.fields, amount: '1' } };
    const read = (body: object, options: Partial<GatewayClientOptions>) => client(() => answer(200, body), options).gateway.getTransaction(tx.id);
    expect((await failure(read(lie, { chainId: recording.chainId }))).details?.reason).toBe('id_mismatch');
    expect((await read(tx, { chainId: recording.chainId })).kind).toBe('instant_payment');
    expect((await read(lie, {})).kind).toBe('instant_payment'); // with no chain set there is nothing to check it by
  });

  it('refuses another chain', async () => {
    const cases: Array<[string, (gateway: GatewayClient) => Promise<unknown>]> = [
      ['status', (g) => g.getChainStatus()],
      ['network', (g) => g.getNetworkStatus()],
      ['params', (g) => g.getChainParams()],
    ];
    for (const [name, read] of cases) {
      const { gateway } = client(() => answer(200, said(name)), { chainId: ID });
      expect((await failure(read(gateway))).details?.reason).toBe('wrong_chain');
    }
  });

  it('holds the parameters to the genesis file', async () => {
    const network = networkFromGenesis(hexToBytes(recording.genesis), recording.chainId);
    const params = said('params');
    const [first, ...rest] = params.validators;
    for (const lie of [
      { ...params, validators: rest },
      { ...params, validators: [{ ...first, trust: '9' }, ...rest] },
      { ...params, validators: [{ ...first, id: `00${ID}` }, ...rest] },
      { ...params, ledger: { ...params.ledger, enabled_kinds: [1] } },
    ]) {
      const { gateway } = client(() => answer(200, lie), { network });
      expect((await failure(gateway.getChainParams())).details?.reason).toBe('genesis_mismatch');
    }
    const { gateway } = client(() => answer(200, params), { network });
    expect((await gateway.getChainParams()).validators).toHaveLength(4);
    expect(gateway.chainId).toBe(recording.chainId);
    expect(() => client(() => answer(200, {}), { network, chainId: ID })).toThrow(CerebralError);
  });

  it('refuses what is no answer of the contract', async () => {
    for (const body of ['<html>', '', '{"height":', '[]', '{}']) {
      expect((await failure(client(() => answer(200, body)).gateway.getChainStatus())).code).toBe(CerebralErrorCode.BadAnswer);
    }
    expect((await failure(client(() => answer(204, '')).gateway.getChainStatus())).code).toBe(CerebralErrorCode.BadAnswer);
  });
});

describe('the size of an answer', () => {
  const huge = 5_000_000;

  it('is bounded, by its header, as it arrives, and where the body does not stream', async () => {
    let chunks = 0;
    let cancelled = false;
    const body = {
      getReader: () => ({
        read: async () => ({ done: false, value: new Uint8Array(((chunks += 1), 100_000)) }),
        cancel: async () => void (cancelled = true),
      }),
    };
    for (const one of [
      answer(200, '{}', { 'content-length': String(huge) }),
      { ...answer(200, ''), body, text: noAnswer },
      answer(200, ' '.repeat(huge)),
    ]) {
      expect((await failure(client(() => one).gateway.getChainStatus())).details?.reason).toBe('answer_too_large');
    }
    expect([cancelled, chunks < 60]).toEqual([true, true]);
  });

  it('is read as it arrives where the body streams', async () => {
    const bytes = new TextEncoder().encode(JSON.stringify(said('status')));
    const parts = Array.from(bytes, (byte) => Uint8Array.of(byte));
    const read = async () => ({ done: parts.length === 0, value: parts.shift() });
    const { gateway } = client(() => ({ ...answer(200, ''), text: noAnswer, body: { getReader: () => ({ read, cancel: async () => undefined }) } }));
    expect((await gateway.getChainStatus()).height).toBe(said('status').height);
  });
});

describe('a refusal', () => {
  it('carries the reason, the detail and the status', async () => {
    const error = await failure(client(() => refusal(404, 'tx_not_found')).gateway.getTransaction(ID));
    expect(error.code).toBe(CerebralErrorCode.GatewayError);
    expect(error.details).toEqual({ reason: 'tx_not_found', detail: 'because tx_not_found', httpStatus: 404 });
    expect(isKnownReason(error.details?.reason)).toBe(true);
  });

  it('keeps a reason that is new, and does without one', async () => {
    const later = await failure(client(() => refusal(418, 'later_reason')).gateway.getChainStatus());
    expect([later.details?.reason, isKnownReason(later.details?.reason)]).toEqual(['later_reason', false]);
    for (const body of ['', 'no json', '{"reason":5}', 'null']) {
      const { code, details } = await failure(client(() => answer(431, body)).gateway.getChainStatus());
      expect([code, details?.httpStatus, details?.reason]).toEqual([CerebralErrorCode.GatewayError, 431, undefined]);
    }
  });
});

describe('asking again', () => {
  const status = said('status');

  it.each<[string, () => GatewayResponse]>([
    ['no answer', noAnswer],
    ['408', () => refusal(408, 'request_timeout')],
    ['429', () => refusal(429, 'rate_limited')],
    ['502', () => refusal(502, 'node_unreachable')],
    ['503', () => refusal(503, 'busy')],
    ['504', () => refusal(504, 'timeout')],
  ])('reads again after %s', async (_, fail) => {
    let left = 3;
    const { gateway, asked } = client(() => (left-- > 0 ? fail() : answer(200, status)));
    expect((await gateway.getChainStatus()).height).toBe(status.height);
    expect(asked).toHaveLength(4);
  });

  it('gives up after its retries, with the last failure', async () => {
    const { gateway, asked } = client(() => refusal(503, 'busy'), { readRetries: 2 });
    expect((await failure(gateway.getChainStatus())).details?.reason).toBe('busy');
    expect(asked).toHaveLength(3);
  });

  it('asks once for what will not change', async () => {
    for (const fail of [refusal(404, 'tx_not_found'), refusal(400, 'bad_id_hex'), refusal(500, 'store_unreadable'), answer(200, {})]) {
      const { gateway, asked } = client(() => fail);
      await failure(gateway.getTransaction(ID));
      expect(asked).toHaveLength(1);
    }
  });

  it('waits as long as Retry-After says, and leaves a long wait to the app', async () => {
    let first = true;
    const { gateway } = client(() => {
      if (!first) return answer(200, status);
      first = false;
      return refusal(429, 'rate_limited', { 'retry-after': '1' });
    });
    const from = Date.now();
    await gateway.getChainStatus();
    expect(Date.now() - from).toBeGreaterThanOrEqual(990);
    const { gateway: far, asked } = client(() => refusal(429, 'rate_limited', { 'retry-after': '3600' }));
    expect((await failure(far.getChainStatus())).details?.retryAfterMs).toBe(3_600_000);
    expect(asked).toHaveLength(1);
  });

  it('never repeats a submit or a faucet request', async () => {
    for (const fail of [() => refusal(503, 'busy'), () => refusal(429, 'faucet_window'), () => refusal(504, 'timeout'), noAnswer]) {
      const { gateway, asked } = client(fail);
      await failure(gateway.submitTransaction(recording.payment.raw));
      await failure(gateway.fundAccount(ann));
      expect(asked).toHaveLength(2);
    }
  });
});

describe('time and abort', () => {
  it('ends a request that takes too long, its body counted, though fetch ignores the signal', async () => {
    for (const respond of [never, () => ({ ...answer(200, ''), text: never })]) {
      const { gateway } = client(respond, { timeoutMs: 20, readRetries: 0 });
      expect((await failure(gateway.getChainStatus())).code).toBe(CerebralErrorCode.Timeout);
    }
  });

  it('ends at the signal, while it asks and while it waits to ask again', async () => {
    for (const respond of [never, () => refusal(503, 'busy')]) {
      const stop = new AbortController();
      const { gateway, asked } = client(respond, { retryBaseMs: 10_000 });
      setTimeout(() => stop.abort(), 20);
      expect((await failure(gateway.getChainStatus({ signal: stop.signal }))).code).toBe(CerebralErrorCode.Aborted);
      // One that has fired already asks nothing.
      expect((await failure(gateway.getChainStatus({ signal: stop.signal }))).code).toBe(CerebralErrorCode.Aborted);
      expect(asked).toHaveLength(1);
    }
  });

  it('says of a submit without an answer that it may still commit, and gives the id', async () => {
    for (const respond of [never, noAnswer, () => refusal(502, 'node_unreachable'), () => answer(202, '{}')]) {
      const error = await failure(client(respond, { timeoutMs: 10 }).gateway.submitTransaction(recording.payment.raw));
      expect(error.details?.txId).toBe(recording.payment.id);
      expect(error.message).toContain('may still commit');
    }
  });
});

describe('pages', () => {
  const [a, b] = ['aa'.repeat(32), 'bb'.repeat(32)];
  const page = (disputes: string[], next: string | null): GatewayResponse =>
    answer(200, { height: 9, disputes: disputes.map((id) => ({ ...said('disputes').disputes[0], payment_id: id })), next_cursor: next });

  it('walks every page and hands on the cursor', async () => {
    const { gateway, asked } = client(({ url }) => (url.endsWith(`cursor=${a}`) ? page([b], null) : page([a], a)));
    const ids: string[] = [];
    for await (const { disputes } of gateway.pages((cursor) => gateway.listDisputes({ limit: 1, cursor }))) {
      ids.push(...disputes.map(({ paymentId }) => paymentId));
    }
    expect(ids).toEqual([a, b]);
    expect(asked).toHaveLength(2);
  });

  it('stops at a cursor that does not advance: an id goes up, a position down', async () => {
    const history = (next: string | null): GatewayResponse => answer(200, { ...said('history_page_1'), next_cursor: next });
    for (const [cursors, respond, read] of [
      [[b, b], (next: string | null) => page([], next), 'listDisputes'],
      [[b, a], (next: string | null) => page([], next), 'listDisputes'],
      [['12', '9', '10'], history, 'history'],
    ] as const) {
      const left: string[] = [...cursors];
      const { gateway, asked } = client(() => respond(left.shift() ?? null));
      const walk = async (): Promise<void> => {
        const pages = gateway.pages<{ nextCursor: string | null }>((cursor) =>
          read === 'history' ? gateway.getAccountHistory(ann, { cursor }) : gateway.listDisputes({ cursor }),
        );
        for await (const _ of pages);
      };
      expect((await failure(walk())).details?.reason).toBe('cursor_stands_still');
      expect(asked).toHaveLength(cursors.length);
    }
  });
});
