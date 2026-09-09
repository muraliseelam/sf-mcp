## 1. Configuration

- [ ] 1.1 Add `--http-auth-token` and `SF_MCP_HTTP_AUTH_TOKEN` to `parseConfig`, with a 32-character minimum; verify with unit tests for a short token, a flag token and an environment token
- [ ] 1.2 Refuse startup when `--allow-remote` is set with no token, naming both the flag and the environment variable; verify with a `test/unit/config.test.ts` case asserting the message names both
- [ ] 1.3 Refuse startup when a token is configured without `--allow-remote`, naming both fixes; verify with a unit test

## 2. Admission

- [ ] 2.1 Extend `guardRequest` to take the `Authorization` header and the configured token and to return a status alongside the verdict; verify existing loopback tests pass unchanged
- [ ] 2.2 Implement constant-time comparison over SHA-256 digests; verify with unit tests for match, mismatch, wrong scheme, missing header and a token differing only in length
- [ ] 2.3 Apply the verdict in `src/transports/http.ts`, sending 401 with a JSON-RPC body and creating no session; verify with integration tests against a real bound port for `/mcp`, `/sse` and `/messages`

## 3. Non-disclosure

- [ ] 3.1 Verify by test that no log line and no response body produced on any refusal path contains either the configured or the supplied token
- [ ] 3.2 Verify by test that the startup log in remote mode contains no token

## 4. Documentation

- [ ] 4.1 Replace the README's "HTTP mode has no authentication" limitation with what is now true and what it still does not protect against; verify the rendered section names the shared-secret, per-user and TLS limits
- [ ] 4.2 Document both configuration channels in the README and `--help`, preferring the environment variable and saying why; verify `--help` output matches
- [ ] 4.3 Run `npm run format:write` then `npm run check` and report the actual test count
