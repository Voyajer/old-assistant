import { Tool } from '../../shared/types';
import { APPROVAL_WAIT_SECONDS_PROPERTY } from '../permissions';

/**
 * M2: terminal tool. Runs a shell command in a persistent PTY session and
 * returns the captured output. Approval-gated: the agent loop suspends and
 * asks the user (allow / deny / auto-approve) before each command runs.
 *
 * Output capture uses a unique sentinel: we write
 *   <command> ; printf '\n__TERM_DONE_<random>__\n'
 * and read the PTY stream until the sentinel appears on its own line (or a 30s
 * timeout). The shell echoes the input back, but there the sentinel is preceded
 * by a literal backslash-n, so only the real output marker (preceded by a real
 * newline) is matched. Because the session is persistent, cwd / env vars carry
 * across calls.
 */

const DEFAULT_SESSION = 'default';
const MAX_WAIT_MS = 30_000;
const MAX_LINES = 200;

/** Strip ANSI escape sequences (CSI, OSC, and stray control chars) for the LLM. */
function stripAnsi(s: string): string {
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '') // OSC … BEL/ST
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '') // CSI sequences
    .replace(/\x1b[@-Z\\-_]/g, '') // two-byte escapes
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, ''); // other control chars (keep \t \n \r)
}

function truncateToLastLines(s: string, maxLines: number): string {
  const lines = s.split('\n');
  if (lines.length <= maxLines) return s;
  return `… [truncated ${lines.length - maxLines} earlier lines]\n` + lines.slice(-maxLines).join('\n');
}

function makeMarker(): string {
  return `__TERM_DONE_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}__`;
}
/**
 * The interactive shell echoes the command line back before running it (some
 * shells do this twice: a local echo plus a bracketed-paste redisplay). Those
 * echoed lines contain the sentinel and are not useful to the LLM, so drop any
 * line that contains the marker.
 */
function stripEchoedLines(output: string, marker: string): string {
  return output
    .split('\n')
    .filter((l) => !l.includes(marker))
    .join('\n');
}

export const terminalTool: Tool = {
  name: 'terminal',
  description:
    'Run a shell command in a persistent terminal session (a real PTY running the user\'s shell). ' +
    'State persists between calls: the working directory, environment variables, and shell state carry over, ' +
    'so you can e.g. cd once and run several commands in that directory. ' +
    'Use this tool for any terminal task: running programs, git, file operations, installing packages, etc. ' +
    'Returns the command\'s output (stdout/stderr as rendered in the terminal). ' +
    'Optional "session" names a specific terminal tab; it defaults to the main session. ' +
    'Long-running commands are cut off after ~30s with the output captured so far.',
  inputSchema: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: 'The shell command to run (a single line, or multiple lines).',
      },
      session: {
        type: 'string',
        description: 'Optional PTY session id (terminal tab). Defaults to the main session.',
      },
      approval_wait_seconds: APPROVAL_WAIT_SECONDS_PROPERTY,
    },
    required: ['command'],
    additionalProperties: false,
  },
  approval: 'gated',
  async execute(input: any, ctx) {
    const pty = ctx.pty;
    if (!pty) {
      return { content: 'Terminal tool unavailable: no PTY manager in this context.', isError: true };
    }

    const command = typeof input?.command === 'string' ? input.command.trim() : '';
    if (!command) {
      return { content: 'Missing required "command" argument.', isError: true };
    }

    const session =
      typeof input?.session === 'string' && input.session.trim() ? input.session.trim() : DEFAULT_SESSION;

    // Ensure the session exists (auto-created; the renderer opens a tab for it).
    if (!pty.has(session)) {
      pty.createSession(session);
    }

    const marker = makeMarker();
    // Hide the sentinel from the terminal display: the PTY manager filters the
    // renderer stream while this marker is active (see PtyManager.setMarker).
    // The tool's own onData listener still receives the raw stream, so
    // completion detection is unaffected.
    pty.setMarker(session, marker);
    // Use printf (not echo) so a real newline is guaranteed immediately before
    // the marker. That makes the REAL output marker always line-anchored, even
    // when the command's own output has no trailing newline. The shell echoes
    // the input back (sometimes twice), but there the marker is preceded by a
    // literal backslash-n (two chars), not a real newline, so it never matches
    // the line-anchored pattern below.
    const line = `${command} ; printf '\\n${marker}\\n'\n`;
    const markerLineRe = new RegExp(`(?:^|\\n)${marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);

    const result = await new Promise<string>((resolve) => {
      let buffer = '';
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      let poll: NodeJS.Timeout | null = null;

      const finish = (value: string) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (poll) clearInterval(poll);
        unsubscribe();
        // Stop filtering the renderer stream now that the command is done.
        pty.setMarker(session, null);
        resolve(value);
      };

      const unsubscribe = pty.onData(session, (data) => {
        buffer += data;
        const m = markerLineRe.exec(buffer);
        if (m) {
          // Keep everything up to (not including) the newline before the marker.
          finish(buffer.slice(0, m.index));
        }
      });

      // If the shell itself exits (e.g. the command was `exit`), resolve early.
      poll = setInterval(() => {
        if (!pty.has(session)) {
          finish(buffer + '\n[shell session exited]');
        }
      }, 500);

      timer = setTimeout(() => {
        finish(buffer + `\n[⚠️ timed out after ${MAX_WAIT_MS / 1000}s waiting for the command to finish; output so far shown above]`);
      }, MAX_WAIT_MS);

      pty.write(session, line);
    });

    const raw = stripAnsi(result).replace(/\r\n/g, '\n');
    const withoutEcho = stripEchoedLines(raw, marker).replace(/^\r+/, '');
    const clean = truncateToLastLines(withoutEcho.trimEnd(), MAX_LINES);
    const timedOut = clean.includes('[⚠️ timed out');
    return { content: clean || '(no output)', isError: timedOut };
  },
};
