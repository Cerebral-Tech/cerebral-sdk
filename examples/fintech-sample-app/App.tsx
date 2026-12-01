/**
 * Cerebral SDK sample app.
 *
 * Illustrative React Native usage of `@cerebral/sdk`: construct a client, read
 * chain state, sign and submit a transfer through the device-local enclave, and
 * subscribe to block events. Private keys never leave the enclave; this app only
 * requests signed operations.
 *
 * This file is example code, not a runnable build on its own. To run it against
 * a device you need a Cerebral enclave installed on that device plus a real
 * platform attestation module wired into `attestationProvider` below. The
 * attestation stub here throws on purpose so the missing piece is obvious.
 */

import React, { useEffect, useState } from 'react';
import { Button, SafeAreaView, Text, View } from 'react-native';
import {
  CerebralClient,
  CerebralError,
  checkReceivingAddress,
  type AttestationProvider,
  type ChainStatus,
} from '@cerebral/sdk';
import { CEREBRAL_CHAIN_ID, CEREBRAL_RECIPIENT_ADDRESS, CEREBRAL_SENDER_ADDRESS } from './config';

// Replace this with a native module that returns a Play Integrity token
// (Android) or an App Attest assertion (iOS) bound to the enclave challenge.
const attestationProvider: AttestationProvider = {
  async getAttestation(challenge) {
    throw new Error(
      `Wire a platform attestation module here. It must return an attestation bound to challenge ${challenge}.`,
    );
  },
};

/**
 * Build the client for the configured network, or for the chain the node
 * reports when config.ts leaves CEREBRAL_CHAIN_ID unset. Either way a missing
 * or malformed chain identifier throws, and the app shows the error instead
 * of signing for a guessed network.
 */
async function createClient(): Promise<CerebralClient> {
  if (CEREBRAL_CHAIN_ID !== undefined) {
    return new CerebralClient({ chainId: CEREBRAL_CHAIN_ID, attestation: attestationProvider });
  }
  return CerebralClient.fromNode({ attestation: attestationProvider });
}

/** The configured sender and recipient, or the reason the app cannot send. */
type Accounts = { from: string; to: string; error?: undefined } | { error: string };

/**
 * Read both addresses from config.ts and check each with the rule the node
 * applies to a key: an address no key can sign for is refused, so the app
 * never sends from or to one.
 */
function configuredAccounts(): Accounts {
  if (CEREBRAL_SENDER_ADDRESS === undefined || CEREBRAL_RECIPIENT_ADDRESS === undefined) {
    return {
      error:
        'Set CEREBRAL_SENDER_ADDRESS and CEREBRAL_RECIPIENT_ADDRESS in config.ts to enrolled account addresses before sending.',
    };
  }
  try {
    return {
      from: checkReceivingAddress(CEREBRAL_SENDER_ADDRESS, 'CEREBRAL_SENDER_ADDRESS'),
      to: checkReceivingAddress(CEREBRAL_RECIPIENT_ADDRESS, 'CEREBRAL_RECIPIENT_ADDRESS'),
    };
  } catch (error) {
    return { error: describe(error) };
  }
}

const ACCOUNTS = configuredAccounts();

export default function App(): React.JSX.Element {
  const [cerebral, setCerebral] = useState<CerebralClient | null>(null);
  const [status, setStatus] = useState<ChainStatus | null>(null);
  const [balance, setBalance] = useState<string>('-');
  const [message, setMessage] = useState<string>('');

  useEffect(() => {
    let closed = false;
    let client: CerebralClient | null = null;
    let subscription: Promise<{ close(): Promise<void> }> | null = null;

    void (async () => {
      try {
        // Fails loudly when no chain identifier is configured and the node
        // does not report one.
        client = await createClient();
        if (closed) {
          return;
        }
        setCerebral(client);
        // Read chain state. Reads do not require the signed handshake.
        setStatus(await client.getChainStatus());
        if (ACCOUNTS.error === undefined) {
          const account = await client.getAccount(ACCOUNTS.from);
          setBalance(account.balance);
        }

        // Subscribe to committed blocks and refresh the height as they arrive.
        subscription = client.subscribe('block.committed', (event) => {
          if (!closed) {
            setStatus((prev) => (prev ? { ...prev, height: event.height ?? prev.height } : prev));
          }
        });
      } catch (error) {
        setMessage(describe(error));
      }
    })();

    return () => {
      closed = true;
      void subscription?.then((handle) => handle.close());
      void client?.close();
    };
  }, []);

  async function sendTransfer(): Promise<void> {
    if (!cerebral) {
      setMessage('The client is not ready: see the error above.');
      return;
    }
    if (ACCOUNTS.error !== undefined) {
      return;
    }
    try {
      const account = await cerebral.getAccount(ACCOUNTS.from);
      const receipt = await cerebral.transfer({
        from: ACCOUNTS.from,
        to: ACCOUNTS.to,
        amount: '1000000',
        nonce: account.nonce,
      });
      setMessage(receipt.accepted ? 'Transfer accepted.' : `Rejected: ${receipt.reason ?? 'unknown'}`);
    } catch (error) {
      setMessage(describe(error));
    }
  }

  return (
    <SafeAreaView>
      <View style={{ padding: 24, gap: 12 }}>
        <Text style={{ fontSize: 20, fontWeight: '600' }}>Cerebral SDK sample</Text>
        <Text>Chain: {cerebral?.chainId ?? 'not set'}</Text>
        <Text>Chain height: {status ? status.height : 'loading...'}</Text>
        <Text>My balance: {balance}</Text>
        <Button
          title="Send test transfer"
          disabled={!cerebral || ACCOUNTS.error !== undefined}
          onPress={() => void sendTransfer()}
        />
        {ACCOUNTS.error !== undefined ? <Text>{ACCOUNTS.error}</Text> : null}
        {message ? <Text>{message}</Text> : null}
      </View>
    </SafeAreaView>
  );
}

/** Turn any thrown value into a readable line, preferring the SDK error code. */
function describe(error: unknown): string {
  if (CerebralError.is(error)) {
    return `${error.code}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}
