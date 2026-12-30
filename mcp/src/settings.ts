/** What the operator sets, all of it in the environment. There is no setting for a key, since the server has no use for one. */

import { CerebralError, GatewayClient } from '@cerebral/sdk';

export interface Settings {
  /** The one address that the server asks. */
  gatewayUrl: string;
  /** The chain that the gateway must be of, or undefined to take the gateway's word. */
  chainId: string | undefined;
  /** Whether signed transactions are passed on. */
  submit: boolean;
}

/** @throws {Error} that names the setting and never its value. */
export function readSettings(env: Readonly<Record<string, string | undefined>>): Settings {
  const { CEREBRAL_GATEWAY_URL: gatewayUrl, CEREBRAL_CHAIN_ID: chainId, CEREBRAL_MCP_SUBMIT: submit = 'off' } = env;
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
  return { gatewayUrl, chainId, submit: submit === 'on' };
}

/** Let the SDK judge a setting. Its messages name no value. */
function held(name: string, judge: () => unknown): void {
  try {
    judge();
  } catch (error) {
    throw new Error(`${name} does not hold: ${CerebralError.is(error) ? error.message : 'it cannot be read'}`);
  }
}
