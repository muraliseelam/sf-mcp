# tokenizer-validation

## Why

`src/context/budget.ts` estimates tokens as `ceil(utf8Bytes / 3.4)`. That constant has never
been validated against a real tokenizer. The entire promise of this project — that every
response provably fits a token budget — rests on it, and the README correctly refuses to
quote an accuracy figure because nobody has measured one.

If 3.4 is optimistic for any payload shape this server actually emits, then the server
under-counts tokens and can emit a response that overruns the caller's budget. That is the
one failure this project exists to prevent.

## What Changes

- A **committed benchmark script** under `test/bench` runs real envelope payloads from
  `test/fixtures` through an actual tokenizer and reports the measured bytes-per-token
  distribution per payload shape.
- The shapes covered are the ones that actually occur: SOQL result rows, describe field
  lists, metadata listings, Apex source, Flow step lists, and error envelopes.
- The report leads with the **worst case**, because an average that hides a bad tail is
  useless for a bound.
- If the measurement shows 3.4 to be optimistic for any realistic payload, `BYTES_PER_TOKEN`
  is changed to a provably safe value and the change is stated plainly.
- The README gains the **measured** number and only the measured number.
- If no tokenizer can be made to work offline, the constant is left alone and the README says
  the measurement was attempted and why it failed. No figure is invented.

## Capabilities

### New Capabilities

- `response-budget`: what the token budget guarantees, and the evidence required before any
  accuracy figure may be published.

### Modified Capabilities

None.

## Impact

- `test/bench/tokenizer.bench.ts` (new), plus a devDependency on a tokenizer.
- `src/context/budget.ts` — `BYTES_PER_TOKEN`, only if the measurement demands it.
- README — the accuracy figure, or an honest statement that there is not one.
