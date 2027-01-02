import { describe, expect, it } from 'vitest';
import { readSettings } from './settings.js';

const CEREBRAL_GATEWAY_URL = 'https://gateway.example';

describe('the settings', () => {
  it('are the address, and nothing is submitted when that is not asked for', () => {
    expect(readSettings({ CEREBRAL_GATEWAY_URL })).toEqual({ gatewayUrl: CEREBRAL_GATEWAY_URL, chainId: undefined, submit: false, observe: false, observeFrom: undefined });
    expect(readSettings({ CEREBRAL_GATEWAY_URL, CEREBRAL_MCP_SUBMIT: 'off' }).submit).toBe(false);
  });

  it('take the chain and the switch', () => {
    const chainId = 'c1'.repeat(32);
    expect(readSettings({ CEREBRAL_GATEWAY_URL, CEREBRAL_CHAIN_ID: chainId, CEREBRAL_MCP_SUBMIT: 'on' })).toMatchObject({ chainId, submit: true });
    expect(readSettings({ CEREBRAL_GATEWAY_URL: 'http://127.0.0.1:18090' }).gatewayUrl).toBe('http://127.0.0.1:18090');
  });

  it('take the observer and its first block', () => {
    expect(readSettings({ CEREBRAL_GATEWAY_URL, CEREBRAL_OBSERVER: 'on', CEREBRAL_OBSERVER_FROM: '120' })).toMatchObject({ observe: true, observeFrom: 120 });
  });

  it.each([
    ['no address', {}, 'CEREBRAL_GATEWAY_URL'],
    ['an empty address', { CEREBRAL_GATEWAY_URL: '' }, 'CEREBRAL_GATEWAY_URL'],
    ['a word that is no address', { CEREBRAL_GATEWAY_URL: 'gateway' }, 'CEREBRAL_GATEWAY_URL'],
    ['plain http to another machine', { CEREBRAL_GATEWAY_URL: 'http://gateway.example' }, 'CEREBRAL_GATEWAY_URL'],
    ['an address with a token', { CEREBRAL_GATEWAY_URL: 'https://gateway.example/?token=hunter2' }, 'CEREBRAL_GATEWAY_URL'],
    ['a chain that is none', { CEREBRAL_GATEWAY_URL, CEREBRAL_CHAIN_ID: 'c0ffee' }, 'CEREBRAL_CHAIN_ID'],
    ['an empty chain', { CEREBRAL_GATEWAY_URL, CEREBRAL_CHAIN_ID: '' }, 'CEREBRAL_CHAIN_ID'],
    ['an observer that is neither', { CEREBRAL_GATEWAY_URL, CEREBRAL_OBSERVER: 'yes' }, 'CEREBRAL_OBSERVER'],
    ['a first block that is none', { CEREBRAL_GATEWAY_URL, CEREBRAL_OBSERVER_FROM: '0' }, 'CEREBRAL_OBSERVER_FROM'],
    ['a switch that is neither', { CEREBRAL_GATEWAY_URL, CEREBRAL_MCP_SUBMIT: 'true' }, 'CEREBRAL_MCP_SUBMIT'],
  ])('refuse %s, by the name of the setting and without its value', (_, env, name) => {
    let message = '';
    try {
      readSettings(env);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(name);
    expect(message).not.toMatch(/hunter2|c0ffee/);
  });
});
