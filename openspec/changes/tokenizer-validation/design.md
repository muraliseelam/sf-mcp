## Context

`estimateTokensFromBytes` is `ceil(bytes / BYTES_PER_TOKEN)` with `BYTES_PER_TOKEN = 3.4`.
`BudgetedWriter` converts the other way (`maxTokens * BYTES_PER_TOKEN` gives a byte cap), so
the constant is used in both directions and a change moves both. See proposal.md for why the
constant matters.

## Goals / Non-Goals

**Goals**

- Find the _minimum_ bytes-per-token ratio over realistic payloads, because that is the case
  where the estimator under-counts.
- Produce a number a reader can reproduce.

**Non-Goals**

- Matching a specific model's tokenizer exactly. Clients differ, and the point is a safe
  bound, not a precise one.
- Replacing the byte-ratio estimator with a real tokenizer at runtime. That would add a large
  dependency to the runtime tree and cost per response, for a bound the ratio already gives.

## Decisions

### 1. The direction that matters is the minimum, not the mean

`tokens ≈ bytes / K`. If a payload's true ratio is below `K`, the estimator returns fewer
tokens than the payload really costs, and the budget is breached. If it is above, the
estimator over-counts and the server truncates early — a cost, not a correctness failure.

So the measurement reports minimum, median and maximum per shape, and the headline is the
global minimum with the shape that produced it named. A mean would average a dangerous tail
away.

### 2. `tiktoken` as the tokenizer, as a devDependency

`tiktoken` ships the BPE ranks in the package, so it runs offline once installed. It is a
devDependency: nothing in `src/` imports it, so the runtime tree is unchanged.

`cl100k_base` and `o200k_base` are both measured. They are OpenAI encodings rather than
Anthropic's, which is a real limitation and is stated in the report and the README — the
claim is "measured against these encodings", not "measured against your client".

If the install fails offline, the script reports that and exits non-zero without writing a
figure, and the change ends by leaving the constant alone.

### 3. The corpus is envelopes, not raw fixtures

The estimator is applied to a serialized envelope, so that is what gets measured: fixtures
are pushed through the real tool handlers via the existing harness, and the emitted
`content[0].text` is what the tokenizer sees. Measuring a bare fixture would measure
something the server never sends.

The shapes come from tools that already exist: `soql_query` (result rows),
`describe_object` (field lists), `list_metadata` (listings), `retrieve_metadata`
(Apex source), `explain_flow` (step lists), and any tool's error path (error envelopes).

### 4. Lowering the constant is cheap; raising it is not considered

If the minimum comes in below 3.4, the constant is lowered to at or below it. Raising it,
even if every shape measured above 3.4, is out of scope: the headroom is what absorbs a
payload shape nobody thought to measure, and reclaiming it buys a few extra rows in exchange
for the guarantee.

## Risks / Trade-offs

- **OpenAI encodings are not the client's encoding** → stated in the report and the README.
  Two encodings are measured so a reader can see how much the answer moves between them.
- **Lowering the constant shrinks every page** → a smaller correct page beats a larger one
  that can overrun. If the drop is large, the README says so alongside the new number.
- **`tiktoken` is a native/wasm dependency and may not install in every environment** → it is
  a devDependency, so a consumer of the package never sees it, and the script fails loudly
  rather than silently substituting a guess.
