import * as path from 'path';
import {
  DisplayBackend,
  DisplayProbe,
  SetupCheck,
  SetupReport,
} from '../shared/types';

/**
 * M9: Wayland setup/onboarding checker.
 *
 * `runSetupChecks(display)` asks the display backend for a raw probe of the
 * Wayland toolchain (display.probe()) and turns it into a structured report
 * the Setup view can render. The display backend owns the low-level checks
 * (PATH lookups, /dev/uinput access, ACL, udev rules); this module only
 * interprets them and produces human-readable status + fix commands.
 *
 * It is pure and side-effect free: it never installs anything, never writes
 * files, and never starts processes. Applying fixes is the user's job (via
 * the setup script or the "run in terminal" convenience).
 */

/** The udev rule file the setup script installs (persistent /dev/uinput access). */
export const UDEV_RULE_NAME = '99-ydotool-uinput.rules';
/** Where the setup script installs the udev rule. */
export const UDEV_RULE_PATH = `/etc/udev/rules.d/${UDEV_RULE_NAME}`;

/**
 * The canonical udev rule content (also in scripts/99-ydotool-uinput.rules).
 * Grants the `input` group rw access to /dev/uinput; the user must be in the
 * `input` group (the setup script adds them). This matches the rule the
 * ydotool package ships (80-uinput.rules) and the approach in ydotool's docs.
 */
export const UDEV_RULE_CONTENT = [
  '# Grant the "input" group read/write access to /dev/uinput so ydotoold',
  '# can create virtual input devices. The user must be in the "input" group',
  '# (the setup script adds them). Survives reboots (unlike a setfacl ACL).',
  'KERNEL=="uinput", GROUP="input", MODE="0660", OPTIONS+="static_node=uinput"',
  '',
].join('\n');

/**
 * Absolute path to the setup script. The compiled module lives at
 * <root>/dist/main/setup.js, so the script is at <root>/scripts/. Using an
 * absolute path makes the fix command work no matter what directory it is run
 * from (the setup terminal tab, or a copied command in any shell).
 */
function setupScriptPath(): string {
  const root = path.join(__dirname, '..', '..');
  return path.join(root, 'scripts', 'setup-wayland.sh');
}

/** The exact command to apply the persistent uinput fix (shown in the UI). */
function setupInstallCommand(): string {
  return `bash ${setupScriptPath()} --install`;
}

/**
 * Run the full Wayland setup check. Returns a structured report of each
 * requirement (display server, grim, portal, ydotool, /dev/uinput, python3-gi).
 */
export function runSetupChecks(display: DisplayBackend): SetupReport {
  const p = display.probe();
  const checks: SetupCheck[] = [
    checkDisplayServer(p),
    checkGrim(p),
    checkPortal(p),
    checkUinputBackend(p),
    checkYdotool(p),
    checkUinput(p),
    checkPythonGi(p),
  ];
  return {
    checks,
    generatedAt: Date.now(),
    allOk: checks.every((c) => c.status === 'ok'),
    anyFail: checks.some((c) => c.status === 'fail'),
  };
}

// --- individual checks -----------------------------------------------------

/** Display server: Wayland is required; X11 → warn (ydotool won't work); headless → fail. */
function checkDisplayServer(p: DisplayProbe): SetupCheck {
  const label = 'Display server';
  if (p.sessionType === 'wayland') {
    return {
      id: 'display-server',
      label,
      status: 'ok',
      detail: `Wayland session (compositor: ${p.compositor}).`,
    };
  }
  if (p.sessionType === 'x11') {
    return {
      id: 'display-server',
      label,
      status: 'warn',
      detail:
        'X11 session detected. Mouse control via ydotool requires a Wayland ' +
        'session (it injects input through /dev/uinput, which Wayland compositors ' +
        'expose). Log in to a Wayland session to use mouse control.',
    };
  }
  return {
    id: 'display-server',
    label,
    status: 'fail',
    detail:
      'No graphical session detected (XDG_SESSION_TYPE is empty). The assistant ' +
      'needs a Wayland session for screenshots and mouse control.',
  };
}

/**
 * grim: installed? version? Does it work on THIS compositor? On GNOME/KDE the
 * installed grim (wlroots-only) cannot capture, so the portal path is used —
 * that is fine and reported as such.
 */
function checkGrim(p: DisplayProbe): SetupCheck {
  const label = 'grim (screenshot)';
  if (!p.grimPath) {
    return {
      id: 'grim',
      label,
      status: 'warn',
      detail:
        'grim is not installed. On GNOME/KDE the xdg-desktop-portal path is used ' +
        'for screenshots instead, so this is only a warning there. On wlroots ' +
        '(Sway/Hyprland/labwc) grim is required.',
      fix: 'sudo pacman -S grim',
    };
  }
  const version = p.grimVersion ? ` (v${p.grimVersion})` : '';
  if (p.compositor === 'gnome' || p.compositor === 'kde') {
    return {
      id: 'grim',
      label,
      status: 'ok',
      detail:
        `grim installed${version}, but it only speaks the wlroots screencopy ` +
        `protocol and cannot capture on ${p.compositor}. The active screenshot ` +
        'path is xdg-desktop-portal (see the portal check).',
    };
  }
  return {
    id: 'grim',
    label,
    status: 'ok',
    detail: `grim installed${version}. Active screenshot path: grim (native).`,
  };
}

/**
 * xdg-desktop-portal: available? Needed for screenshots on GNOME/KDE.
 * "Available" = the session bus is present AND a portal process is running.
 */
function checkPortal(p: DisplayProbe): SetupCheck {
  const label = 'xdg-desktop-portal (screenshot)';
  if (p.compositor !== 'gnome' && p.compositor !== 'kde') {
    // Not the active path on wlroots; report availability but don't gate on it.
    const avail = p.dbusSessionBus && p.portalProcessRunning;
    return {
      id: 'portal',
      label,
      status: 'ok',
      detail: avail
        ? 'Available (not the active screenshot path on this compositor — grim is used).'
        : 'Not running (not needed on this compositor — grim is the active path).',
    };
  }
  if (!p.dbusSessionBus) {
    return {
      id: 'portal',
      label,
      status: 'fail',
      detail:
        'No DBus session bus (DBUS_SESSION_BUS_ADDRESS is unset). The portal ' +
        'screenshot path cannot work without it. This is unusual in a desktop ' +
        'session — check that the session is healthy.',
    };
  }
  if (!p.portalProcessRunning) {
    return {
      id: 'portal',
      label,
      status: 'fail',
      detail:
        'No xdg-desktop-portal process is running. It is required for ' +
        'screenshots on GNOME/KDE.',
      fix: 'sudo pacman -S xdg-desktop-portal xdg-desktop-portal-gtk',
    };
  }
  return {
    id: 'portal',
    label,
    status: 'ok',
    detail:
      'Available and running. This is the active screenshot path on ' +
      `${p.compositor} (the portal may show a permission prompt for the first capture).`,
  };
}

/**
 * Phase 7: the in-process /dev/uinput backend (preferred input path).
 * `available` = koffi FFI + /dev/uinput openable; `verified` = a full
 * register/confirm/destroy round-trip succeeded. This is the primary input
 * path; ydotool (checked below) is the documented fallback.
 */
function checkUinputBackend(p: DisplayProbe): SetupCheck {
  const label = 'uinput backend (in-process, preferred)';
  const u = p.uinputBackend;
  if (u.available && u.verified) {
    return {
      id: 'uinput-backend',
      label,
      status: 'ok',
      detail:
        'The in-process /dev/uinput backend is available and verified (a virtual ' +
        'device was registered and destroyed cleanly). Mouse/keyboard input uses ' +
        'this path directly — no ydotool daemon required.',
    };
  }
  if (u.available && !u.verified) {
    return {
      id: 'uinput-backend',
      label,
      status: 'warn',
      detail:
        `The in-process uinput backend can open /dev/uinput, but the verification ` +
        `round-trip failed: ${u.detail} The app will fall back to ydotool for input.`,
    };
  }
  return {
    id: 'uinput-backend',
    label,
    status: 'warn',
    detail:
      `The in-process uinput backend is unavailable: ${u.detail} The app will ` +
      'fall back to ydotool for mouse/keyboard input (see the ydotool check).',
  };
}

/** ydotool + ydotoold: installed? Can the daemon start? */
function checkYdotool(p: DisplayProbe): SetupCheck {
  const label = 'ydotool + ydotoold (input fallback)';
  if (!p.ydotoolPath || !p.ydotooldPath) {
    const missing = !p.ydotoolPath ? 'ydotool' : 'ydotoold';
    return {
      id: 'ydotool',
      label,
      status: 'fail',
      detail: `${missing} is not installed. Both the ydotool client and the ydotoold daemon are required for mouse/keyboard control.`,
      fix: 'sudo pacman -S ydotool',
    };
  }
  if (p.ydotooldRunning) {
    return {
      id: 'ydotool',
      label,
      status: 'ok',
      detail: 'ydotool and ydotoold installed; the ydotoold daemon is running.',
    };
  }
  return {
    id: 'ydotool',
    label,
    status: 'ok',
    detail:
      'ydotool and ydotoold installed. The ydotoold daemon is not running yet — ' +
      'it is started on demand by the display backend (it needs /dev/uinput access, ' +
      'see the /dev/uinput check).',
  };
}

/**
 * /dev/uinput: exists? accessible now? Is access PERSISTENT (a udev rule) or
 * only a temporary ACL (which won't survive a reboot)?
 */
function checkUinput(p: DisplayProbe): SetupCheck {
  const label = '/dev/uinput (persistent access)';
  const u = p.uinput;
  if (!u.exists) {
    return {
      id: 'uinput',
      label,
      status: 'fail',
      detail:
        '/dev/uinput does not exist — the kernel uinput module is not loaded. ' +
        'Mouse/keyboard control cannot work.',
      fix: 'sudo modprobe uinput',
    };
  }
  if (!u.accessible) {
    return {
      id: 'uinput',
      label,
      status: 'fail',
      detail:
        `/dev/uinput exists but is not accessible: ${u.detail} ` +
        'Install the persistent udev rule (and add yourself to the input group) ' +
        'so access survives reboots.',
      fix: setupInstallCommand(),
    };
  }

  // Accessible now. Is it persistent?
  const hasUdevRule = u.udevRules.length > 0;
  const persistent = hasUdevRule && u.userInGroup;
  if (persistent) {
    const rule = u.udevRules[0];
    return {
      id: 'uinput',
      label,
      status: 'ok',
      detail:
        `Accessible, and access is PERSISTENT: udev rule ${rule.path} grants the ` +
        `"${u.group}" group access and you are in that group. This survives reboots.`,
    };
  }

  // Accessible but not persistent.
  const reasons: string[] = [];
  if (!hasUdevRule) {
    reasons.push('no udev rule is installed');
  }
  if (!u.userInGroup) {
    reasons.push(`you are not in the "${u.group}" group`);
  }
  const aclNote = u.hasNamedUserAcl
    ? ' Access is currently via a temporary ACL (setfacl), which does NOT survive a reboot.'
    : '';
  return {
    id: 'uinput',
    label,
    status: 'warn',
    detail:
      `Accessible now, but access is NOT persistent (${reasons.join(' and ')}).` +
      `${aclNote} Install the udev rule and join the group so mouse control keeps ` +
      'working after reboots.',
    fix: setupInstallCommand(),
  };
}

/** python3-gi: installed? Needed by the portal screenshot helper on GNOME/KDE. */
function checkPythonGi(p: DisplayProbe): SetupCheck {
  const label = 'python3-gi (portal helper)';
  if (!p.python3Path) {
    return {
      id: 'python-gi',
      label,
      status: 'fail',
      detail: 'python3 is not installed. The portal screenshot helper (used on GNOME/KDE) requires it.',
      fix: 'sudo pacman -S python',
    };
  }
  if (!p.pythonGi) {
    return {
      id: 'python-gi',
      label,
      status: 'fail',
      detail:
        'python3 is installed but `import gi` fails — the GObject introspection ' +
        'bindings (python3-gi) are missing. The portal screenshot helper needs them.',
      fix: 'sudo pacman -S python-gobject',
    };
  }
  const needed = p.compositor === 'gnome' || p.compositor === 'kde';
  return {
    id: 'python-gi',
    label,
    status: 'ok',
    detail: needed
      ? 'Installed (python3 + gi). Required by the portal screenshot helper on this compositor.'
      : 'Installed (python3 + gi). Not strictly required on this compositor, but present.',
  };
}
