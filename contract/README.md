# The gateway's contract

`openapi.json` is a verbatim copy of cerebral-node's `docs/openapi.json`, the OpenAPI document of the routes a Cerebral gateway serves. `SOURCE` names the commit it was taken from and `SHA256SUMS` its hash. Never edit it by hand.

`src/gateway.generated.ts` is written from it: the type of each answer, what the client checks in each, and the reasons of a refusal.

```bash
scripts/refresh-contract.sh <cerebral-node checkout> [<commit>]   # copy again and generate
scripts/refresh-contract.sh --check <cerebral-node checkout>      # compare with the commit in SOURCE
```

`npm test` needs no checkout. It holds the copy to its hash, and the generated module to what the generator writes from the copy.
