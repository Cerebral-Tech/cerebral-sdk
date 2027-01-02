/** What the operator sets, all of it in the environment. There is no setting for a key, since the server has no use for one. */

import { CerebralError, GatewayClient } from '@cerebral/sdk';

export interface Settings {
  /** The one address that the server asks. */
  gatewayUrl: string;
  /** The chain that the gateway must be of, or undefined to take the gateway's word. */
  chainId: string | undefined;
  /** Whether signed transactions are passed on. */
  submit: boolean;
  /** Whether the server observes the chain and lists the tools for that. */
  observe: boolean;
  /** The first block that the observer reports from, or undefined for one window before the present one. */
  observeFrom: number | undefined;
}

/** @throws {Error} that names the setting and never its value. */
export function readSettings(env: Readonly<Record<string, string | undefined>>): Settings {
  const { CEREBRAL_GATEWAY_URL: gatewayUrl, CEREBRAL_CHAIN_ID: chainId, CEREBRAL_MCP_SUBMIT: submit = 'off', CEREBRAL_OBSERVER: observe = 'off', CEREBRAL_OBSERVER_FROM: from } = env;
  if (!gatewayUrl) {
    throw new Error('CEREBRAL_GATEWAY_URL is not set. Set it to the address of a gateway, such as https://gateway.example.');
  }
  held('CEREBRAL_GATEWAY_URL', () => new GatewayClient({ baseUrl: gatewayUrl }));
  if (chainId !== undefined) {
    held('CEREBRAL_CHAIN_ID', () => new GatewayClient({ baseUrl: gatewayUrl, chainId }));
  }
  if (submit !== 'on' && submit !== 'off') {
    throw new Error('CEREBRAL_MCP_SUBMIT must be on or off. Without it nothing is submitted.');
  }
  if (observe !== 'on' && observe !== 'off') {
    throw new Error('CEREBRAL_OBSERVER must be on or off. Without it the chain is not observed.');
  }
  if (from !== undefined && !/^[1-9][0-9]{0,14}$/.test(from)) {
    throw new Error('CEREBRAL_OBSERVER_FROM must be the number of a block, a whole number from 1.');
  }
  return { gatewayUrl, chainId, submit: submit === 'on', observe: observe === 'on', observeFrom: from === undefined ? undefined : Number(from) };
}

/** Let the SDK judge a setting. Its messages name no value. */
function held(name: string, judge: () => unknown): void {
  try {
    judge();
  } catch (error) {
    throw new Error(`${name} does not hold: ${CerebralError.is(error) ? error.message : 'it cannot be read'}`);
  }
}
