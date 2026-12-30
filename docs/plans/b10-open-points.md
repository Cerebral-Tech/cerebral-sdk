# Queue row B10: what remains before general use

This SDK is not ready for real money in general use. These points are open, and none of them is done.

| Point | Why it matters | What would settle it |
|---|---|---|
| The promise of one node | The proof that a payment cannot commit holds only when one node answers every read. An app cannot check that, and a second payment is what a broken promise costs | The gateway's operator gives it in writing, with the address it holds for, and says how a change of the node behind it is made |
| React Native | The sender was run in Node and in Chromium. On a phone the store is `AsyncStorage`, the app is killed at any moment, and `fetch` streams nothing | A run on a device, Android and iOS, with `AsyncStorage`, an enclave's signer, and the app killed at each write, checked against the chain |
| A long soak | The longest run against a node took a minute. Slow leaks, a node that restarts, a network that is cut for hours and a full pool have not been met | A day or more against a test network, with payments, restarts of the node and cuts, and each payment counted |
| A long random run on a schedule | CI makes 100 random runs. A rare order of events needs thousands, and 6,500 of the present form were made by hand, 2,500 of them with a store that is lost | A nightly job with `SEND_RUNS` of several thousand that reports a failing seed. It needs a change of the workflows |
| Other browsers | Locks, and the number in the database, were tested with Chromium 145 alone. Safari and Firefox reach `localStorage` between processes in their own ways | `scripts/tabs-check.ts`, or the like of it, driven in each |
| A store that was cleared together with the browser's database, and any lost store in Node and React Native | It looks like an account that has never paid, so the sender pays without a warning. The app has to know, and call `recover` first | A mark that outlives the store, such as the last nonce of an account at the app's own server, that the sender is given and checks |
| Recovery beyond what the random runs cover | They have one sender at a time in a recovery, a gateway that is not behind when the history is read, and a database that outlives the store. They test the sender with a made-up network, in Node | Two tabs that recover at once in `scripts/tabs-check.ts`, and a store cleared by a browser itself |
| Payments of an account that a second device or program makes while a store is recovered | `recover` counts what this store sent. Another holder of the key is safe from it by the nonce alone | A rule for accounts with more than one holder |
| A store that loses a write which it had confirmed, outside a browser | Put back to a recovery that the app has confirmed since, it gives the old answer again and spends nothing, although later payments may still wait. No double payment was made with it, and the way to one was only argued | A number beside the store, as the browser's database is, for Node and React Native |
| An enclave | A test key signs in every run. The enclave's protocol is provisional | The same live check with a real enclave on a device |
