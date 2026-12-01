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
  type AttestationProvider,
  type ChainStatus,
} from '@cerebral/sdk';

// Replace this with a native module that returns a Play Integrity token
// (Android) or an App Attest assertion (iOS) bound to the enclave challenge.
const attestationProvider: AttestationProvider = {
  async getAttestation(challenge) {
    throw new Error(
      `Wire a platform attestation module here. It must return an attestation bound to challenge ${challenge}.`,
    );
  },
};

// The chain identifier of the network this app transacts on: the hash of the
// network's genesis file, published by its operator. A transaction signed for
// another network is refused with `wrong_chain`. Placeholder value.
const CHAIN_ID = '00'.repeat(32);

const cerebral = new CerebralClient({ chainId: CHAIN_ID, attestation: attestationProvider });

// These addresses come from enrollment in a real app. They are placeholders.
const MY_ADDRESS = '00'.repeat(32);
const RECIPIENT = '11'.repeat(32);

export default function App(): React.JSX.Element {
  const [status, setStatus] = useState<ChainStatus | null>(null);
  const [balance, setBalance] = useState<string>('-');
  const [message, setMessage] = useState<string>('');

  useEffect(() => {
    // Read chain state on mount. Reads do not require the signed handshake.
    void (async () => {
      try {
        setStatus(await cerebral.getChainStatus());
        const account = await cerebral.getAccount(MY_ADDRESS);
        setBalance(account.balance);
      } catch (error) {
        setMessage(describe(error));
      }
    })();

    // Subscribe to committed blocks and refresh the height as they arrive.
    let closed = false;
    const subscription = cerebral.subscribe('block.committed', (event) => {
      if (!closed) {
        setStatus((prev) => (prev ? { ...prev, height: event.height ?? prev.height } : prev));
      }
    });

    return () => {
      closed = true;
      void subscription.then((handle) => handle.close());
    };
  }, []);

  async function sendTransfer(): Promise<void> {
    try {
      const account = await cerebral.getAccount(MY_ADDRESS);
      const receipt = await cerebral.transfer({
        from: MY_ADDRESS,
        to: RECIPIENT,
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
        <Text>Chain height: {status ? status.height : 'loading...'}</Text>
        <Text>My balance: {balance}</Text>
        <Button title="Send test transfer" onPress={() => void sendTransfer()} />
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
