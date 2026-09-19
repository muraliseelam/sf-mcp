/** Types for `pack-check.mjs`, which is plain JavaScript so `npm run check` can run it directly. */

export interface DenyRule {
  name: string;
  pattern: RegExp;
}

export interface PackReport {
  /** Paths that are not in `files` and are not one of npm's always-included files. */
  notAllowed: string[];
  /** Paths that must never ship, with the rule that caught each one. */
  denied: { path: string; reason: string }[];
  /** Files the artifact must contain and does not. */
  missing: string[];
}

export declare const ALLOWED_PREFIXES: readonly string[];
export declare const ALLOWED_FILES: readonly string[];
export declare const REQUIRED_FILES: readonly string[];
export declare const DENY_PATTERNS: readonly DenyRule[];

export declare function inspectPackedFiles(paths: string[]): PackReport;
export declare function parsePackJson(stdout: string): string[];
export declare function formatReport(report: PackReport): string;
