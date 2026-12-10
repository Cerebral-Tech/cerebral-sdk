// A stub for A11's tests slice: the names and types this slice's tests use from measure, each function
// throwing until A11's implementation slices land (the brief's rules 6 and 7).

function notBuilt(name: string, ..._inputs: unknown[]): Error {
  return new Error(`A11: ${name} is not built yet`);
}

/** Every count since the module loaded or the last {@link resetMeasurements}, keyed `source:outcome` and sorted by key, for example `builder:ok`, `builder:zero_amount`, `certificate:no_quorum` or `node:nonce_too_low`. */
export function measurements(): Record<string, number> {
  throw notBuilt('measurements');
}

/** Set every count back to 0. */
export function resetMeasurements(): void {
  throw notBuilt('resetMeasurements');
}
