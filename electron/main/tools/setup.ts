// Phase 8: the `setup` agent tool.
//
// Lets the AI OFFER to run setup and actually run it. The tool is SELF-gated
// (like read_chat in tools/chats.ts): execute() builds a PermissionRequest of
// kind 'setup' with an informative summary/detail (so the user knows exactly
// what will be installed/run) and suspends on the PermissionGate until the
// user allows/denies. 'Always' is remembered per target+mode (persisted in
// permissions.json) and resolves with no prompt on later runs.
//
// On approval it runs the target's setup script via the setup runner
// (setup-runner.ts) and reports the structured result (status, summary,
// per-check details) back to the model.
//
// Targets:
//   - 'wayland'  — mouse/uinput backend + screenshot toolchain
//   - 'speech'   — local STT (whisper.cpp) + TTS (piper)
//   - 'verify'   — read-only readiness check of BOTH (no changes, no gate)
//
// The tool carries registry `approval: 'none'`: the agent loop's generic
// gating (kind 'tool') is bypassed so the richer 'setup' prompt is shown.

import { GateDecisionResult, PermissionRequest, Tool } from '../../shared/types';
import { runSetupScript, SetupTarget } from '../setup-runner';

export interface SetupToolDeps {
  /** The calling agent's id ('main' today). */
  agentId: string;
  /**
   * Suspend until the user decides on a setup request (wired to the
   * PermissionGate in index.ts). Returns the decision; 'always' is persisted
   * by the gate for the request's rememberKey.
   */
  requestSetup: (req: PermissionRequest) => Promise<GateDecisionResult>;
}

/** Human-readable description of what each target installs/runs. */
const TARGET_INFO: Record<SetupTarget, { label: string; detail: string }> = {
  wayland: {
    label: 'Wayland (mouse + screenshot)',
    detail:
      'Installs the Wayland toolchain (grim, ydotool, python3-gi, and ' +
      'xdg-desktop-portal on GNOME/KDE), installs a persistent udev rule for ' +
      '/dev/uinput, adds you to the "input" group, reloads udev, starts ' +
      'ydotoold, and verifies mouse control. Requires sudo (it will prompt ' +
      'for your password in the terminal).',
  },
  speech: {
    label: 'Speech (STT + TTS)',
    detail:
      'Installs local speech tooling: whisper.cpp (speech-to-text) + the ' +
      'ggml-base.en model, and piper (text-to-speech) + the en_US-lessac ' +
      'voice. Models are downloaded into the app\'s speech-models directory. ' +
      'No sudo required (user-level installs).',
  },
};

/**
 * Build the `setup` tool. `target` is 'wayland' | 'speech' | 'verify'.
 * 'verify' is read-only (no changes) and therefore ungated; the install
 * targets are gated with kind 'setup'.
 */
export function createSetupTool(deps: SetupToolDeps): Tool {
  const { agentId } = deps;

  return {
    name: 'setup',
    description:
      "Runs the assistant's setup scripts to make auxiliary features work. " +
      "Targets: 'wayland' (mouse/uinput + screenshot toolchain; needs sudo), " +
      "'speech' (local STT whisper.cpp + TTS piper; no sudo), or 'verify' " +
      "(read-only readiness check of both, makes no changes). Use this when " +
      "the user asks to set up / fix / enable mouse control, screenshots, or " +
      "speech, or when a setup check reports a missing piece. The install " +
      "targets require the user's permission (allow / deny / always).",
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          enum: ['wayland', 'speech', 'verify'],
          description:
            "'wayland' = mouse/uinput + screenshot setup; 'speech' = STT+TTS setup; 'verify' = read-only readiness check of both.",
        },
      },
      required: ['target'],
      additionalProperties: false,
    },
    // Self-gated in execute() with kind 'setup' (see file header). 'verify'
    // is read-only and skips the gate.
    approval: 'none',
    async execute(input: { target?: string }): Promise<{ content: string; isError?: boolean }> {
      const target = input?.target;
      if (target !== 'wayland' && target !== 'speech' && target !== 'verify') {
        return {
          content:
            'Missing or invalid argument: target must be one of "wayland", "speech", or "verify".',
          isError: true,
        };
      }

      // 'verify' is read-only (no changes) — no gate needed.
      if (target === 'verify') {
        const [wayland, speech] = await Promise.all([
          runSetupScript('wayland', 'verify'),
          runSetupScript('speech', 'verify'),
        ]);
        return {
          content:
            `Setup verification (read-only, no changes made):\n\n` +
            `WAYLAND (mouse + screenshot): ${wayland.status.toUpperCase()} — ${wayland.summary}\n` +
            wayland.details.map((d) => `  - ${d}`).join('\n') +
            `\n\nSPEECH (STT + TTS): ${speech.status.toUpperCase()} — ${speech.summary}\n` +
            speech.details.map((d) => `  - ${d}`).join('\n') +
            `\n\nIf anything is failing, offer to run setup('wayland') and/or setup('speech') to fix it.`,
        };
      }

      // Install targets: gate with kind 'setup' (informative summary/detail).
      const info = TARGET_INFO[target];
      const req: PermissionRequest = {
        id: `setup-${target}-${Date.now().toString(36)}`,
        kind: 'setup',
        toolName: 'setup', // Item 19: per-agent auto-approve matching
        summary: `Run ${info.label} setup`,
        detail:
          `The assistant wants to run the ${info.label} setup script.\n\n` +
          `${info.detail}\n\n` +
          'This is idempotent (safe to re-run) and only adds/installs what is missing.',
        agentId,
        rememberKey: `setup:${target}`,
      };
      const decision = await deps.requestSetup(req);
      if (decision === 'deny') {
        return {
          content:
            `The user denied running the ${info.label} setup. Do not try to run it again; ` +
            'you can still offer setup("verify") to check readiness.',
          isError: true,
        };
      }

      const result = await runSetupScript(target, 'install');
      const lines = [
        `Setup run: ${info.label} (${result.status.toUpperCase()})`,
        result.summary,
        ...result.details.map((d) => `  - ${d}`),
      ];
      if (result.timedOut) {
        lines.push('  - (the run timed out and was stopped)');
      }
      if (result.status === 'pass') {
        lines.push(
          '',
          'Setup succeeded. The feature should now work; you can confirm with setup("verify").'
        );
      } else if (result.status === 'needs-sudo') {
        lines.push(
          '',
          'Setup needs a sudo password but there was no terminal to prompt in. ' +
          'Tell the user to run the setup script from a terminal (the Setup view in the app has a "run in terminal" button).'
        );
      } else {
        lines.push(
          '',
          'Setup did not fully succeed. Summarize the failing checks for the user and suggest next steps.'
        );
      }
      return {
        content: lines.join('\n'),
        isError: result.status !== 'pass',
      };
    },
  };
}
