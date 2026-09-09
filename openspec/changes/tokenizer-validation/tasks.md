## 1. Corpus

- [ ] 1.1 Build a corpus module that emits real serialized envelopes from the existing fixtures through the tool handlers, one per payload shape; verify each entry is a non-empty string that parses as an envelope
- [ ] 1.2 Cover SOQL result rows, describe field lists, metadata listings, Apex source, Flow step lists and error envelopes; verify the corpus names all six shapes

## 2. Measurement

- [ ] 2.1 Add `tiktoken` as a pinned devDependency and confirm it loads offline; verify by running the script with the network unavailable
- [ ] 2.2 Write the committed script under `test/bench` measuring bytes per token per shape for `cl100k_base` and `o200k_base`; verify it prints minimum, median and maximum per shape
- [ ] 2.3 Report the global minimum with the shape that produced it, and state whether the configured constant is safe against it; verify the output says safe or unsafe explicitly
- [ ] 2.4 Add a test asserting the estimator's count is at or above the tokenizer's count for every corpus entry; verify it fails if the constant is raised artificially

## 3. Outcome

- [ ] 3.1 If the minimum is below 3.4, lower `BYTES_PER_TOKEN` to at or below it and state which shape forced the change; verify the full suite still passes with the new constant
- [ ] 3.2 Update the README with the measured number, the encodings it was measured against, and the fact that they are not the client's encoding; verify no unmeasured figure remains
- [ ] 3.3 If no tokenizer can be run, leave the constant alone and record in the README that the ratio is unvalidated and what would validate it; verify no figure was invented
- [ ] 3.4 Run `npm run format:write` then `npm run check` and report the actual test count
