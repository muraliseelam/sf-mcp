/**
 * Which org a call targets. DESIGN.md §5, failure-table rows 1–3.
 *
 * Pure: it takes the auth store's *contents* rather than reaching for them, so
 * every branch below is a unit test with no `~/.sfdx` and no network.
 *
 * The rule that matters most:
 *
 * > We never fall back from an explicitly-passed `targetOrg` to the default org.
 *
 * A typo'd alias is an error, not a silent redirect — and the org it would
 * silently redirect to is whatever the user last set as default, which is
 * routinely production.
 */

import { SfMcpError } from '../errors.js';

export interface AuthorizedOrg {
  username: string;
  /** Aliases pointing at this username, if any. */
  aliases: readonly string[];
}

export interface ResolveOrgInput {
  /** Alias or username the caller asked for. `undefined` means "use the default". */
  requested: string | undefined;
  /** `target-org` from the CLI config chain, if set. */
  defaultTarget: string | undefined;
  /** Everything `AuthInfo.listAllAuthorizations()` returned. */
  authorizations: readonly AuthorizedOrg[];
}

export interface ResolvedOrg {
  username: string;
  /** The alias used to reach it, or the username when there is no alias. */
  alias: string;
  /**
   * True when no org was requested and no default was configured, but exactly
   * one org is authenticated so it was used. Surfaced in `meta` — the caller
   * should know an implicit choice was made, even an unambiguous one.
   */
  impliedByOnlyOrg: boolean;
}

/**
 * @throws SfMcpError `NO_ORGS_AUTHENTICATED` when the auth store is empty.
 * @throws SfMcpError `ORG_NOT_FOUND` when the requested alias is unknown, or
 *         when several orgs are authenticated and none is the default.
 */
export function resolveOrg(input: ResolveOrgInput): ResolvedOrg {
  const { requested, defaultTarget, authorizations } = input;

  if (authorizations.length === 0) {
    throw new SfMcpError(
      'NO_ORGS_AUTHENTICATED',
      'No Salesforce orgs are authenticated. This server borrows the Salesforce CLI auth store and never creates credentials of its own, so there is nothing to connect to.',
      'Run `sf org login web --alias <alias>`, then retry.',
    );
  }

  if (requested !== undefined) {
    const match = findOrg(authorizations, requested);
    if (match === undefined) {
      // Explicitly NOT falling back to the default org. See the module comment.
      throw new SfMcpError(
        'ORG_NOT_FOUND',
        `No authenticated org matches "${requested}". Known orgs: ${describeKnown(authorizations)}. This is not falling back to the default org, because a typo'd alias must not silently redirect to a different org.`,
        `Pass one of the aliases above as targetOrg, or run \`sf org login web --alias ${requested}\` to authenticate it.`,
      );
    }
    return { username: match.username, alias: aliasFor(match, requested), impliedByOnlyOrg: false };
  }

  if (defaultTarget !== undefined) {
    const match = findOrg(authorizations, defaultTarget);
    if (match === undefined) {
      throw new SfMcpError(
        'ORG_NOT_FOUND',
        `The configured default org "${defaultTarget}" is not authenticated. Known orgs: ${describeKnown(authorizations)}.`,
        `Run \`sf config set target-org <alias>\` with one of the aliases above, or \`sf org login web --alias ${defaultTarget}\`.`,
      );
    }
    return {
      username: match.username,
      alias: aliasFor(match, defaultTarget),
      impliedByOnlyOrg: false,
    };
  }

  const only = authorizations[0];
  if (authorizations.length === 1 && only !== undefined) {
    return {
      username: only.username,
      alias: only.aliases[0] ?? only.username,
      impliedByOnlyOrg: true,
    };
  }

  // Several orgs, no default. Picking one would be a coin flip against
  // somebody's production org.
  throw new SfMcpError(
    'ORG_NOT_FOUND',
    `${authorizations.length} orgs are authenticated and no default is set, so there is no unambiguous target. Known orgs: ${describeKnown(authorizations)}.`,
    'Run `sf config set target-org <alias>`, or pass targetOrg on the tool call.',
  );
}

function findOrg(
  authorizations: readonly AuthorizedOrg[],
  identifier: string,
): AuthorizedOrg | undefined {
  return authorizations.find(
    (org) => org.username === identifier || org.aliases.includes(identifier),
  );
}

function aliasFor(org: AuthorizedOrg, requested: string): string {
  return org.aliases.includes(requested) ? requested : (org.aliases[0] ?? org.username);
}

/** Aliases where present, usernames otherwise — what the user can actually type. */
function describeKnown(authorizations: readonly AuthorizedOrg[]): string {
  return authorizations
    .map((org) => org.aliases[0] ?? org.username)
    .sort((a, b) => a.localeCompare(b))
    .join(', ');
}
