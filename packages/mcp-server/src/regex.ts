import vm from 'node:vm';

export class PatternTimeoutError extends Error {
  readonly code = 'PATTERN_BUDGET_EXCEEDED';
  constructor(message: string) {
    super(message);
    this.name = 'PatternTimeoutError';
  }
}

export interface RegexMatch {
  line: string | null;
  index: number;
}

const DEFAULT_BUDGET_MS = 1500;
const MAX_PATTERN_CHARS = 512;

// The user's pattern is evaluated inside a throwaway V8 context with a hard
// timeout. A pathological pattern (catastrophic backtracking) hits the timeout
// and is terminated by V8 instead of blocking the MCP server's event loop. The
// line array is shared by reference, so no copy is made.
const MATCH_SCRIPT = `(() => {
  const re = new RegExp(pattern);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (re.test(lines[i])) { resultLine = lines[i]; resultIndex = i; return; }
  }
  resultLine = null; resultIndex = -1;
})()`;

/**
 * Evaluates caller-supplied regular expressions with a per-evaluation budget.
 */
export class RegexService {
  validate(pattern: string): void {
    if (typeof pattern !== 'string' || !pattern) throw new Error('PATTERN_INVALID: pattern must be a non-empty string');
    if (pattern.length > MAX_PATTERN_CHARS) {
      throw new Error(`PATTERN_INVALID: pattern is ${pattern.length} characters; the limit is ${MAX_PATTERN_CHARS}`);
    }
    try {
      new RegExp(pattern);
    } catch (e: any) {
      throw new Error(`PATTERN_INVALID: ${e?.message || e}`);
    }
  }

  findLast(pattern: string, lines: string[], budgetMs = DEFAULT_BUDGET_MS): RegexMatch {
    this.validate(pattern);
    // Only primitive values are written back, so the result does not carry the
    // vm realm's prototypes into the server.
    const context: { pattern: string; lines: string[]; resultLine: string | null; resultIndex: number } = {
      pattern,
      lines,
      resultLine: null,
      resultIndex: -1,
    };
    try {
      vm.runInNewContext(MATCH_SCRIPT, context, { timeout: Math.max(10, budgetMs), displayErrors: false });
    } catch (e: any) {
      if (e?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
        throw new PatternTimeoutError(
          `PATTERN_BUDGET_EXCEEDED: matching did not finish within ${budgetMs}ms (possible catastrophic backtracking). Use a literal or simpler pattern.`
        );
      }
      throw new Error(`PATTERN_INVALID: ${e?.message || e}`);
    }
    return { line: context.resultLine, index: context.resultIndex };
  }

  /** Kept for symmetry with worker-based implementations; nothing to release. */
  close(): void {}
}
