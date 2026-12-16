// Shell-aware command parser and rule engine for the terminal approval system.
//
// Parses commands into segments (on &&, ||, ;, |, newlines), extracts subshells
// ($( ... ) and backticks), and applies ALWAYS/NEVER rules with strict matching.
//
// Rule structure:
//  - ALWAYS: leading tokens (command + flags + subcommand for multi-command tools)
//  - NEVER: command + subcommand tokens, with short-flag unbundle on both sides
//
// Decision order (per segment):
//  a. NEVER rules → refuse whole command immediately
//  b. Always-prompt list (redirection, env vars, wrappers) → prompt
//  c. ALWAYS rules → allow
//  d. Otherwise → prompt

import { ToolCall } from '../shared/types';

/** A parsed segment: the tokens and any flags. */
export interface Segment {
  /** The full command string for this segment. */
  text: string;
  /** The parsed tokens (command + args). */
  tokens: string[];
  /** Whether this segment is a subshell ($( ... ) or ` ... `). */
  isSubshell: boolean;
}

/** A parsed command: segments + metadata. */
export interface ParsedCommand {
  /** The segments (split on &&, ||, ;, |, newlines). */
  segments: Segment[];
  /** Whether parsing failed (unparseable → always prompt). */
  unparseable: boolean;
}

/** A permission rule (ALWAYS or NEVER). */
export interface CommandRule {
  /** 'always' = allow without prompting; 'never' = refuse without prompting. */
  type: 'always' | 'never';
  /** The tool name (e.g. 'terminal'). */
  tool: string;
  /** The rule tokens (command + leading flags + optional subcommand). */
  tokens: string[];
  /** Optional reason (for 'never' rules). */
  reason?: string;
  /** Epoch ms when the rule was created. */
  created: number;
  /** Whether this is a default rule (seeded on first run). */
  isDefault?: boolean;
}

/** Multi-command tools that have a subcommand (spec §2: git, systemctl, docker,
 * npm, cargo, etc.). Note: pacman is deliberately NOT in this set — the spec's
 * example "pacman -Syu krita" must propose "pacman -Syu" (flags only, no
 * subcommand), so 'krita' is a positional argument, not a subcommand. */
const MULTI_COMMAND_TOOLS = new Set([
  'git', 'systemctl', 'docker', 'docker-compose', 'npm', 'yarn', 'pnpm', 'cargo',
  'pip', 'pip3', 'kubectl',
]);

/**
 * Parse a shell command into segments (split on &&, ||, ;, |, newlines) and
 * extract subshells ($( ... ) and backticks). Returns an unparseable flag when
 * the command cannot be parsed cleanly.
 */
export function parseCommand(command: string): ParsedCommand {
  const segments: Segment[] = [];
  let current = '';
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let escaped = false;
  let inSubshell = 0;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];

    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }

    if (ch === '\\' && !inSingleQuote) {
      escaped = true;
      current += ch;
      continue;
    }

    if (ch === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      current += ch;
      continue;
    }

    if (ch === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      current += ch;
      continue;
    }

    if (inSingleQuote || inDoubleQuote) {
      current += ch;
      continue;
    }

    // Subshell detection: $( ... ) or ` ... `
    if (ch === '$' && command[i + 1] === '(') {
      inSubshell++;
      current += '$(';
      i++;
      continue;
    }

    if (ch === ')' && inSubshell > 0) {
      inSubshell--;
      current += ')';
      continue;
    }

    if (ch === '`') {
      inSubshell = inSubshell === 0 ? 1 : 0;
      current += '`';
      continue;
    }

    // Segment delimiters (only at top level, not inside quotes or subshells)
    if (inSubshell === 0) {
      if (ch === ';' || ch === '\n') {
        if (current.trim()) {
          segments.push({
            text: current.trim(),
            tokens: tokenize(current.trim()),
            isSubshell: false,
          });
        }
        current = '';
        continue;
      }

      if (ch === '&') {
        // && or just &
        if (command[i + 1] === '&') {
          if (current.trim()) {
            segments.push({
              text: current.trim(),
              tokens: tokenize(current.trim()),
              isSubshell: false,
            });
          }
          current = '';
          i++;
          continue;
        }
      }

      if (ch === '|') {
        // || or just |
        if (command[i + 1] === '|') {
          if (current.trim()) {
            segments.push({
              text: current.trim(),
              tokens: tokenize(current.trim()),
              isSubshell: false,
            });
          }
          current = '';
          i++;
          continue;
        } else {
          // Single pipe
          if (current.trim()) {
            segments.push({
              text: current.trim(),
              tokens: tokenize(current.trim()),
              isSubshell: false,
            });
          }
          current = '';
          continue;
        }
      }
    }

    current += ch;
  }

  // Final segment
  if (current.trim()) {
    segments.push({
      text: current.trim(),
      tokens: tokenize(current.trim()),
      isSubshell: inSubshell > 0,
    });
  }

  // Extract subshell contents as separate segments
  for (const seg of segments) {
    const subshells = extractSubshells(seg.text);
    for (const sub of subshells) {
      segments.push({
        text: sub,
        tokens: tokenize(sub),
        isSubshell: true,
      });
    }
  }

  return {
    segments,
    unparseable: inSubshell > 0 || escaped || inSingleQuote || inDoubleQuote,
  };
}

/**
 * Tokenize a command string (respecting quotes and escapes).
 * Exported so the rule store can migrate legacy exact-string entries into
 * whole-token rules without re-implementing the tokenizer.
 */
export function tokenize(cmd: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let escaped = false;

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];

    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }

    if (ch === '\\' && !inSingleQuote) {
      escaped = true;
      continue;
    }

    if (ch === "'" && !inDoubleQuote) {
      inSingleQuote = !inSingleQuote;
      continue;
    }

    if (ch === '"' && !inSingleQuote) {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }

    if (inSingleQuote || inDoubleQuote) {
      current += ch;
      continue;
    }

    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }

    current += ch;
  }

  if (current) {
    tokens.push(current);
  }

  return tokens;
}

/**
 * Extract subshell contents from a command string.
 */
function extractSubshells(cmd: string): string[] {
  const results: string[] = [];
  let i = 0;

  while (i < cmd.length) {
    if (cmd[i] === '$' && cmd[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      let content = '';

      while (j < cmd.length && depth > 0) {
        if (cmd[j] === '(') depth++;
        if (cmd[j] === ')') depth--;
        if (depth > 0) content += cmd[j];
        j++;
      }

      if (content.trim()) {
        results.push(content.trim());
      }

      i = j;
    } else if (cmd[i] === '`') {
      let j = i + 1;
      let content = '';

      while (j < cmd.length && cmd[j] !== '`') {
        content += cmd[j];
        j++;
      }

      if (content.trim()) {
        results.push(content.trim());
      }

      i = j + 1;
    } else {
      i++;
    }
  }

  return results;
}

/**
 * Propose an ALWAYS rule for a segment (spec §2): take the LEADING TOKENS —
 * command name, any leading flag tokens, and for multi-command tools
 * (git, systemctl, docker, npm, cargo, …) the subcommand. STOP at the first
 * positional argument. Examples: "pacman -Syu krita" → "pacman -Syu";
 * "git commit -m 'fix'" → "git commit"; "rm -r ~/old" → "rm -r".
 */
export function proposeAlwaysRule(segment: Segment): string[] {
  if (segment.tokens.length === 0) return [];

  const cmd = segment.tokens[0];
  const rule: string[] = [cmd];

  // Leading flags (before any positional / subcommand).
  let i = 1;
  while (i < segment.tokens.length && segment.tokens[i].startsWith('-')) {
    rule.push(segment.tokens[i]);
    i++;
  }

  // For multi-command tools, the first non-flag token is the subcommand —
  // include it and STOP. Flags after the subcommand are NOT taken: a flag with
  // a value (git commit -m 'fix') would leak its flag into the rule (the value
  // is a positional, so the rule would over-match), and a valueless flag would
  // change the subcommand's behavior. Spec §2: "git commit -m 'fix'" → "git commit".
  if (MULTI_COMMAND_TOOLS.has(cmd) && i < segment.tokens.length) {
    const sub = segment.tokens[i];
    if (!sub.startsWith('-')) {
      rule.push(sub);
    }
  }

  return rule;
}

/**
 * Check if an ALWAYS rule matches a segment.
 * Rule tokens must equal the segment's leading tokens (exact, case-sensitive).
 * If any extra token AFTER the matched prefix starts with '-', it's NOT a match.
 */
export function matchesAlwaysRule(rule: CommandRule, segment: Segment): boolean {
  if (rule.tokens.length === 0) return false;
  if (segment.tokens.length < rule.tokens.length) return false;

  // Check that the rule tokens match the segment's leading tokens exactly
  for (let i = 0; i < rule.tokens.length; i++) {
    if (rule.tokens[i] !== segment.tokens[i]) {
      return false;
    }
  }

  // Check that no extra token after the matched prefix starts with '-'
  for (let i = rule.tokens.length; i < segment.tokens.length; i++) {
    if (segment.tokens[i].startsWith('-')) {
      return false;
    }
  }

  return true;
}

/**
 * Unbundle short flags: "-rf" → ["-r", "-f"].
 */
function unbundleFlags(flags: string[]): string[] {
  const result: string[] = [];
  for (const flag of flags) {
    if (flag.startsWith('-') && !flag.startsWith('--')) {
      // Short flags: unbundle
      for (let i = 1; i < flag.length; i++) {
        result.push(`-${flag[i]}`);
      }
    } else {
      result.push(flag);
    }
  }
  return result;
}

/**
 * Check if a NEVER rule matches a segment (spec §2 — deliberately stricter
 * than Always matching):
 *  - command name and subcommand tokens must match (exact, case-sensitive);
 *  - short flags are UNBUNDLED on BOTH sides ("-rf" → -r, -f) and compared as
 *    sets: the segment matches if it contains every flag in the rule in any
 *    order plus any extra flags (so Never "rm -r" blocks "rm -rf", "rm -r -f",
 *    "rm -fr" but NOT "rm -d");
 *  - positional arguments (after the flags) must also be present in the
 *    segment, in order (so the default rule "rm -r /" blocks "rm -rf /" but
 *    not "rm -r /home");
 *  - "sudo" is IGNORED on both sides (Never "dd" also blocks "sudo dd …").
 */
export function matchesNeverRule(rule: CommandRule, segment: Segment): boolean {
  if (rule.tokens.length === 0) return false;

  // "sudo" is ignored for Never matching — on both the rule and the segment.
  const ruleTokens = rule.tokens.filter((t) => t !== 'sudo');
  const segTokens = segment.tokens.filter((t) => t !== 'sudo');
  if (ruleTokens.length === 0 || segTokens.length === 0) return false;

  // The command name must match (exact, case-sensitive).
  if (segTokens[0] !== ruleTokens[0]) return false;

  // For multi-command tools (git, systemctl, docker, …) the subcommand must
  // match when the rule carries one.
  const cmd = ruleTokens[0];
  let ruleIdx = 1;
  let segIdx = 1;
  if (
    MULTI_COMMAND_TOOLS.has(cmd) &&
    ruleTokens.length > 1 &&
    !ruleTokens[1].startsWith('-')
  ) {
    if (segTokens.length <= 1 || segTokens[1] !== ruleTokens[1]) return false;
    ruleIdx = 2;
    segIdx = 2;
  }

  // Split the rule into flags and positional args (after the subcommand).
  const ruleFlags: string[] = [];
  const rulePos: string[] = [];
  for (let i = ruleIdx; i < ruleTokens.length; i++) {
    if (ruleTokens[i].startsWith('-')) ruleFlags.push(ruleTokens[i]);
    else rulePos.push(ruleTokens[i]);
  }

  // Split the segment the same way (positional args stop flag collection).
  const segFlags: string[] = [];
  const segPos: string[] = [];
  let seenPositional = false;
  for (let i = segIdx; i < segTokens.length; i++) {
    if (!seenPositional && segTokens[i].startsWith('-')) {
      segFlags.push(segTokens[i]);
    } else {
      seenPositional = true;
      segPos.push(segTokens[i]);
    }
  }

  // Unbundle short flags on both sides and compare as sets: the segment must
  // contain every flag in the rule (any order), extras allowed.
  const unbundledRuleFlags = unbundleFlags(ruleFlags);
  const unbundledSegFlags = unbundleFlags(segFlags);
  for (const ruleFlag of unbundledRuleFlags) {
    if (!unbundledSegFlags.includes(ruleFlag)) return false;
  }

  // Every positional arg in the rule must appear in the segment (in order).
  let posIdx = 0;
  for (const pos of rulePos) {
    let found = false;
    while (posIdx < segPos.length) {
      if (segPos[posIdx] === pos) {
        found = true;
        posIdx++;
        break;
      }
      posIdx++;
    }
    if (!found) return false;
  }

  return true;
}

/**
 * Check if a segment is in the always-prompt list (redirection, env vars,
 * wrappers/interpreters). These can still be refused by a NEVER rule, but
 * cannot be saved as an ALWAYS rule.
 */
export function isAlwaysPrompt(segment: Segment): boolean {
  if (segment.tokens.length === 0) return false;

  const cmd = segment.tokens[0];

  // Output redirection
  if (segment.text.includes('>') || segment.text.includes('>>')) {
    return true;
  }

  // Process substitution
  if (segment.text.includes('<(')) {
    return true;
  }

  // Environment variable prefixes (FOO=bar cmd)
  if (/^[A-Z_][A-Z0-9_]*=/.test(cmd)) {
    return true;
  }

  // Wrapper/interpreter commands
  const wrappers = new Set([
    'bash', 'sh', 'eval', 'env', 'xargs', 'find', 'watch', 'timeout', 'nohup',
    'python', 'python3', 'node', 'perl',
  ]);

  if (wrappers.has(cmd)) {
    // Check if it's running another command (e.g. bash -c, python -c, node -e)
    if (segment.tokens.length > 1) {
      const flag = segment.tokens[1];
      if (
        flag === '-c' ||
        flag === '-e' ||
        flag === '--command' ||
        cmd === 'eval' ||
        cmd === 'env' ||
        cmd === 'xargs' ||
        cmd === 'watch' ||
        cmd === 'timeout' ||
        cmd === 'nohup'
      ) {
        return true;
      }
      // find -exec
      if (cmd === 'find' && segment.tokens.some((t) => t === '-exec')) {
        return true;
      }
    }
  }

  return false;
}

/**
 * The decision outcome for a command (pure evaluation — no prompting, no
 * persistence). The TerminalApprovalService turns this into the real flow.
 *  - 'allow':   every segment matched an ALWAYS rule and none hit the
 *               always-prompt list → run with NO prompt (spec §3).
 *  - 'blocked': a NEVER rule matched some segment → refuse the WHOLE command
 *               immediately (no prompt, no queue, even when away — spec §3a).
 *  - 'prompt':  the user must answer. Carries EVERY segment (shown in the
 *               prompt), one proposed rule per segment, and a per-segment
 *               alwaysPrompt flag (segments in the always-prompt list — spec
 *               §4 — can be refused by a Never rule but never get an Always
 *               rule). Unparseable commands always land here (spec §1).
 */
export type DecisionOutcome =
  | { decision: 'allow'; reason: string }
  | { decision: 'blocked'; rule: CommandRule; reason: string; segment: Segment }
  | {
      decision: 'prompt';
      segments: Segment[];
      proposedRules: string[][];
      /** Per-segment: true when the segment is in the always-prompt list (spec §4). */
      alwaysPrompt: boolean[];
      /** True when the command could not be parsed cleanly (spec §1). */
      unparseable: boolean;
    };

/**
 * Evaluate a command against the rule set and return the decision outcome.
 * Decision order (spec §3):
 *  a. NEVER rules — any match on any segment refuses the WHOLE command.
 *  b. The always-prompt list (spec §4) — any match means prompt.
 *  c. ALWAYS rules.
 *  d. Otherwise prompt.
 */
export function evaluateCommand(command: string, rules: CommandRule[]): DecisionOutcome {
  const parsed = parseCommand(command);
  const terminalRules = rules.filter((r) => r.tool === 'terminal');

  // (a) NEVER rules first — a match on ANY segment refuses the whole command.
  for (const segment of parsed.segments) {
    for (const rule of terminalRules) {
      if (rule.type === 'never' && matchesNeverRule(rule, segment)) {
        return {
          decision: 'blocked',
          rule,
          reason: rule.reason || 'none given',
          segment,
        };
      }
    }
  }

  // Unparseable commands ALWAYS prompt (never auto-approve, spec §1).
  if (parsed.unparseable) {
    return {
      decision: 'prompt',
      segments: parsed.segments,
      proposedRules: parsed.segments.map(() => []),
      alwaysPrompt: parsed.segments.map(() => true),
      unparseable: true,
    };
  }

  const alwaysPrompt = parsed.segments.map((seg) => isAlwaysPrompt(seg));

  // (b) Any segment in the always-prompt list → prompt (even if an Always rule
  // would otherwise match).
  if (alwaysPrompt.some(Boolean)) {
    return {
      decision: 'prompt',
      segments: parsed.segments,
      proposedRules: parsed.segments.map((seg) => proposeAlwaysRule(seg)),
      alwaysPrompt,
      unparseable: false,
    };
  }

  // (c)+(d) The whole command runs with no prompt ONLY if EVERY segment is
  // approved by an ALWAYS rule; otherwise prompt.
  const allApproved =
    parsed.segments.length > 0 &&
    parsed.segments.every((segment) =>
      terminalRules.some((rule) => rule.type === 'always' && matchesAlwaysRule(rule, segment))
    );

  if (allApproved) {
    return { decision: 'allow', reason: 'Every segment matched an ALWAYS rule' };
  }

  return {
    decision: 'prompt',
    segments: parsed.segments,
    proposedRules: parsed.segments.map((seg) => proposeAlwaysRule(seg)),
    alwaysPrompt,
    unparseable: false,
  };
}

/**
 * Build a tool result message for a denied command.
 */
export function deniedMessage(): string {
  return 'The user denied this command. Do not retry it. Choose a different approach or ask the user.';
}

/**
 * Build a tool result message for a blocked command (NEVER rule matched).
 */
export function blockedMessage(rule: CommandRule, reason: string): string {
  return `Blocked by a user rule: ${rule.tokens.join(' ')}. Reason: ${reason}. Do NOT retry this, and do not try to achieve the same effect with a different command or interpreter. Choose a different approach, or stop and ask the user.`;
}

/**
 * Build a tool result message for a deferred command (countdown expired).
 */
export function deferredMessage(requestId: string): string {
  return `Deferred: waiting for the user to approve (request ${requestId}). Do NOT retry this command or find a workaround for it. Continue with other work that does not need it. If nothing else is possible, write a status summary and end your turn.`;
}

/**
 * Build a tool result message for a queue-full situation.
 */
export function queueFullMessage(): string {
  return 'Deferred (queue full)';
}