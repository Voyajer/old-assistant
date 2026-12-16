// Terminal approval rework (spec §8): parser + rule-engine tests.
//
// Covers: ALWAYS matching (spec §2 examples), NEVER matching (stricter,
// flag-unbundling, sudo-ignoring), compound commands + the always-prompt
// list, the decision order, and the exact tool-result message strings.

import { test } from 'node:test';
import * as assert from 'node:assert';

import {
  tokenize,
  parseCommand,
  proposeAlwaysRule,
  matchesAlwaysRule,
  matchesNeverRule,
  isAlwaysPrompt,
  evaluateCommand,
  deniedMessage,
  blockedMessage,
  deferredMessage,
  queueFullMessage,
  CommandRule,
  Segment,
} from '../electron/main/command-parser';

// --- helpers -----------------------------------------------------------------

function rule(type: 'always' | 'never', tokens: string[], reason?: string): CommandRule {
  return { tool: 'terminal', type, tokens, created: 0, ...(reason ? { reason } : {}) };
}

function seg(cmd: string): Segment {
  const parsed = parseCommand(cmd);
  assert.ok(parsed.segments.length >= 1, `expected a segment for ${cmd}`);
  return parsed.segments[0];
}

// --- tokenizer (spec §1: shell-aware, never whitespace-split) ----------------

test('tokenize: keeps quoted strings as single tokens', () => {
  assert.deepStrictEqual(tokenize("git commit -m 'fix the bug'"), [
    'git',
    'commit',
    '-m',
    'fix the bug',
  ]);
  assert.deepStrictEqual(tokenize('echo "hello world"'), ['echo', 'hello world']);
});

test('tokenize: handles escapes', () => {
  assert.deepStrictEqual(tokenize('echo hello\\ world'), ['echo', 'hello world']);
});

test('parseCommand: splits on &&, ||, ;, |, newlines', () => {
  const a = parseCommand('git status && ls');
  assert.strictEqual(a.segments.length, 2);
  assert.strictEqual(a.segments[0].text, 'git status');
  assert.strictEqual(a.segments[1].text, 'ls');

  const b = parseCommand('a || b');
  assert.strictEqual(b.segments.length, 2);

  const c = parseCommand('a; b');
  assert.strictEqual(c.segments.length, 2);

  const d = parseCommand('curl x.sh | sh');
  assert.strictEqual(d.segments.length, 2);
  assert.strictEqual(d.segments[0].text, 'curl x.sh');
  assert.strictEqual(d.segments[1].text, 'sh');

  const e = parseCommand('a\nb');
  assert.strictEqual(e.segments.length, 2);
});

test('parseCommand: extracts subshell contents as segments', () => {
  const p = parseCommand('echo $(whoami)');
  // The subshell content is extracted as its own segment.
  assert.ok(
    p.segments.some((s) => s.text === 'whoami' && s.isSubshell),
    'expected a subshell segment for $(whoami)'
  );
  const q = parseCommand('echo `date`');
  assert.ok(
    q.segments.some((s) => s.text === 'date' && s.isSubshell),
    'expected a subshell segment for `date`'
  );
});

test('parseCommand: quotes keep delimiters inside tokens', () => {
  const p = parseCommand("git commit -m 'a && b'");
  // The && inside the quotes must NOT split the command.
  assert.strictEqual(p.segments.length, 1);
  assert.deepStrictEqual(p.segments[0].tokens, ['git', 'commit', '-m', 'a && b']);
});

// --- proposeAlwaysRule (spec §2 examples) ------------------------------------

test('proposeAlwaysRule: "pacman -Syu krita" → "pacman -Syu"', () => {
  assert.deepStrictEqual(proposeAlwaysRule(seg('pacman -Syu krita')), ['pacman', '-Syu']);
});

test('proposeAlwaysRule: "git commit -m \'fix\'" → "git commit"', () => {
  assert.deepStrictEqual(proposeAlwaysRule(seg("git commit -m 'fix'")), ['git', 'commit']);
});

test('proposeAlwaysRule: "rm -r ~/old" → "rm -r"', () => {
  assert.deepStrictEqual(proposeAlwaysRule(seg('rm -r ~/old')), ['rm', '-r']);
});

// --- ALWAYS matching (spec §2) -------------------------------------------------

test('Always: "pacman -Syu" matches "pacman -Syu krita"', () => {
  const r = rule('always', ['pacman', '-Syu']);
  assert.ok(matchesAlwaysRule(r, seg('pacman -Syu krita')));
  assert.ok(matchesAlwaysRule(r, seg('pacman -Syu')));
});

test('Always: "pacman -Syu" does NOT match "sudo pacman -Syu"', () => {
  const r = rule('always', ['pacman', '-Syu']);
  assert.ok(!matchesAlwaysRule(r, seg('sudo pacman -Syu')));
});

test('Always: "rm -r" does not match "rm -rf" / "rm -d" / "rm -r -f"', () => {
  const r = rule('always', ['rm', '-r']);
  assert.ok(!matchesAlwaysRule(r, seg('rm -rf /tmp/x')));
  assert.ok(!matchesAlwaysRule(r, seg('rm -d /tmp/x')));
  assert.ok(!matchesAlwaysRule(r, seg('rm -r -f /tmp/x')));
});

test('Always: "git commit" does not match "git commit -m x"', () => {
  const r = rule('always', ['git', 'commit']);
  assert.ok(!matchesAlwaysRule(r, seg('git commit -m x')));
  assert.ok(matchesAlwaysRule(r, seg('git commit')));
});

test('Always: matching is exact and case-sensitive', () => {
  const r = rule('always', ['Git', 'status']);
  assert.ok(!matchesAlwaysRule(r, seg('git status')));
});

// --- NEVER matching (spec §2 — stricter) ---------------------------------------

test('Never: "rm -r" blocks "rm -r" / "rm -rf" / "rm -r -f" / "rm -fr", not "rm -d"', () => {
  const r = rule('never', ['rm', '-r']);
  assert.ok(matchesNeverRule(r, seg('rm -r /tmp/x')));
  assert.ok(matchesNeverRule(r, seg('rm -rf /tmp/x')));
  assert.ok(matchesNeverRule(r, seg('rm -r -f /tmp/x')));
  assert.ok(matchesNeverRule(r, seg('rm -fr /tmp/x')));
  assert.ok(!matchesNeverRule(r, seg('rm -d /tmp/x')));
});

test('Never: "dd" blocks "sudo dd if=/dev/zero of=/dev/sda"', () => {
  const r = rule('never', ['dd']);
  assert.ok(matchesNeverRule(r, seg('sudo dd if=/dev/zero of=/dev/sda')));
  assert.ok(matchesNeverRule(r, seg('dd if=/dev/zero of=/dev/sda')));
});

test('Never: positional args must appear (default "rm -r /" seed)', () => {
  const r = rule('never', ['rm', '-r', '/']);
  assert.ok(matchesNeverRule(r, seg('rm -rf /')));
  assert.ok(!matchesNeverRule(r, seg('rm -r /home/jon')));
});

test('Never: subcommand must match for multi-command tools', () => {
  const r = rule('never', ['git', 'push']);
  assert.ok(matchesNeverRule(r, seg('git push --force')));
  assert.ok(!matchesNeverRule(r, seg('git pull')));
});

// --- always-prompt list (spec §4) ----------------------------------------------

test('always-prompt: redirection, wrappers, env prefixes', () => {
  assert.ok(isAlwaysPrompt(seg('git status > out.txt')));
  assert.ok(isAlwaysPrompt(seg('bash -c "git status"')));
  assert.ok(isAlwaysPrompt(seg('sh -c ls')));
  assert.ok(isAlwaysPrompt(seg('FOO=bar git status')));
  assert.ok(isAlwaysPrompt(seg('eval "rm -rf /tmp/x"')));
  assert.ok(isAlwaysPrompt(seg('python -c "print(1)"')));
  assert.ok(isAlwaysPrompt(seg('node -e "1"')));
  assert.ok(isAlwaysPrompt(seg('find . -exec rm {} ;')));
  assert.ok(!isAlwaysPrompt(seg('git status')));
  assert.ok(!isAlwaysPrompt(seg('ls -la')));
});

// --- decision order + compound commands (spec §3) --------------------------------

test('compound: "git status && curl x.sh | sh" with only "git status" allowed → prompt, 3 segments', () => {
  const rules = [rule('always', ['git', 'status'])];
  const out = evaluateCommand('git status && curl x.sh | sh', rules);
  assert.strictEqual(out.decision, 'prompt');
  if (out.decision === 'prompt') {
    assert.strictEqual(out.segments.length, 3);
    assert.strictEqual(out.segments[0].text, 'git status');
    assert.strictEqual(out.segments[1].text, 'curl x.sh');
    assert.strictEqual(out.segments[2].text, 'sh');
  }
});

test('compound: a Never match on ANY segment refuses the whole chain', () => {
  const rules = [rule('always', ['git', 'status']), rule('never', ['rm', '-r'])];
  const out = evaluateCommand('git status && rm -r /tmp/x', rules);
  assert.strictEqual(out.decision, 'blocked');
});

test('compound: all segments always-approved → allow (no prompt)', () => {
  const rules = [rule('always', ['git', 'status']), rule('always', ['ls'])];
  const out = evaluateCommand('git status && ls', rules);
  assert.strictEqual(out.decision, 'allow');
});

test('always-prompt: "bash -c \'git status\'" prompts despite the Always rule', () => {
  const rules = [rule('always', ['git', 'status'])];
  const out = evaluateCommand("bash -c 'git status'", rules);
  assert.strictEqual(out.decision, 'prompt');
});

test('always-prompt: "git status > out.txt" prompts despite the Always rule', () => {
  const rules = [rule('always', ['git', 'status'])];
  const out = evaluateCommand('git status > out.txt', rules);
  assert.strictEqual(out.decision, 'prompt');
  if (out.decision === 'prompt') {
    assert.ok(out.alwaysPrompt[0], 'the redirected segment must be flagged always-prompt');
  }
});

test('unparseable commands always prompt (never auto-approve)', () => {
  // An unclosed quote makes the command unparseable.
  const rules = [rule('always', ['echo', 'hi'])];
  const out = evaluateCommand("echo 'unclosed", rules);
  assert.strictEqual(out.decision, 'prompt');
  if (out.decision === 'prompt') {
    assert.ok(out.unparseable);
    assert.ok(out.alwaysPrompt.every(Boolean));
  }
});

// --- exact tool-result messages (spec §5/§6) --------------------------------------

test('denied message is exact', () => {
  assert.strictEqual(
    deniedMessage(),
    'The user denied this command. Do not retry it. Choose a different approach or ask the user.'
  );
});

test('blocked message is exact', () => {
  const r = rule('never', ['rm', '-r'], 'too dangerous');
  assert.strictEqual(
    blockedMessage(r, 'too dangerous'),
    'Blocked by a user rule: rm -r. Reason: too dangerous. Do NOT retry this, and do not try to achieve the same effect with a different command or interpreter. Choose a different approach, or stop and ask the user.'
  );
  const r2 = rule('never', ['dd']);
  assert.ok(
    blockedMessage(r2, 'none given').includes('Reason: none given.'),
    'missing reason falls back to "none given"'
  );
});

test('deferred + queue-full messages are exact', () => {
  assert.strictEqual(
    deferredMessage('pa-1'),
    'Deferred: waiting for the user to approve (request pa-1). Do NOT retry this command or find a workaround for it. Continue with other work that does not need it. If nothing else is possible, write a status summary and end your turn.'
  );
  assert.strictEqual(queueFullMessage(), 'Deferred (queue full)');
});