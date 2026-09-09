# http-auth

## Why

HTTP mode has **no authentication whatsoever**. It binds loopback and checks `Origin` and
`Host`, and `--allow-remote` _removes_ those checks rather than adding anything in their
place. So the flag that exposes the server to a network is the flag that takes away its only
protection, while it is holding an authenticated Salesforce session. The README currently
admits this as a limitation; it should not have to.

## What Changes

- **A bearer token is required whenever `--allow-remote` is set.** Every request to `/mcp`,
  `/sse` and `/messages` must carry `Authorization: Bearer <token>`.
- **`--allow-remote` without a configured token refuses to start**, naming the flag or the
  environment variable that fixes it. It does not start insecurely with a warning.
- **The token is never logged**, at any verbosity, including in error paths, and comparison
  is constant-time.
- **The loopback default path is unchanged.** Without `--allow-remote`, the `Origin` and
  `Host` checks behave exactly as they do today and no token is required.
- The README's "HTTP mode has no authentication" limitation is replaced with what is now
  true, **and with what this still does not protect against**.

## Capabilities

### New Capabilities

- `http-transport-auth`: authentication and request admission for the HTTP transport.

### Modified Capabilities

None. No spec exists for the current transport behaviour; the new capability states both the
unchanged loopback rules and the added token requirement, because the guarantee is the
combination of the two.

## Impact

- `src/config.ts` — token source (flag and environment variable), and the startup refusal.
- `src/transports/httpRouting.ts` — the pure admission decision grows an auth clause.
- `src/transports/http.ts` — reads the header, applies the verdict, sends `401`.
- README — the security section and the limitations list.
