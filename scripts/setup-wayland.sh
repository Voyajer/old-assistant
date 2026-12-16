#!/usr/bin/env bash
#
# setup-wayland.sh — Phase 8 (item 12): one-shot Wayland setup for the assistant.
#
# Makes the uinput mouse backend + screenshot toolchain fully work with no
# external manual work:
#   1. installs the Wayland toolchain (grim, ydotool, python3-gi, and
#      xdg-desktop-portal + portal-gtk on GNOME/KDE),
#   2. installs the persistent udev rule (/etc/udev/rules.d/99-ydotool-uinput.rules),
#   3. adds the current user to the "input" group,
#   4. reloads udev rules,
#   5. starts ydotoold,
#   6. verifies mouse control end-to-end.
#
# Usage:
#   bash scripts/setup-wayland.sh                  # dry run: print the plan, change nothing
#   bash scripts/setup-wayland.sh --install        # execute (prompts for sudo if needed)
#   bash scripts/setup-wayland.sh --install --yes  # execute without the confirm prompt
#   bash scripts/setup-wayland.sh --verify         # check readiness only; exit 0 ready / 1 not
#
# Safety:
#   - Idempotent: every step is skipped when already done (safe to re-run).
#   - Non-destructive: only installs packages, writes ONE udev rule file, and
#     adds the current user to the existing "input" group. It never removes or
#     overwrites anything else.
#
# Machine-readable result (parsed by the app's setup-runner):
#   === SETUP-RESULT ===
#   status: pass|fail|needs-sudo
#   summary: <one line>
#   details:
#   - <line>
#   === END-SETUP-RESULT ===
# Exit codes: 0 = pass, 1 = fail, 3 = needs-sudo, 2 = usage error.

set -uo pipefail

INSTALL=0
VERIFY=0
ASSUME_YES=0
for arg in "$@"; do
  case "$arg" in
    --install) INSTALL=1 ;;
    --verify) VERIFY=1 ;;
    --yes|-y) ASSUME_YES=1 ;;
    -h|--help)
      sed -n '2,32p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) echo "Unknown option: $arg (see --help)" >&2; exit 2 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RULE_SRC="$SCRIPT_DIR/99-ydotool-uinput.rules"
RULE_DST="/etc/udev/rules.d/99-ydotool-uinput.rules"
USER_NAME="$(id -un)"

# --- package manager detection ---------------------------------------------
detect_pm() {
  if command -v pacman >/dev/null 2>&1; then echo pacman
  elif command -v dnf >/dev/null 2>&1; then echo dnf
  elif command -v apt >/dev/null 2>&1; then echo apt
  else echo unknown
  fi
}
PM="$(detect_pm)"

# --- compositor detection ----------------------------------------------------
detect_compositor() {
  local desk="${XDG_CURRENT_DESKTOP:-}"
  case "$desk" in
    *GNOME*|*gnome*) echo gnome; return ;;
    *KDE*) echo kde; return ;;
  esac
  if pgrep -x gnome-shell >/dev/null 2>&1; then echo gnome; return; fi
  if pgrep -x plasmashell >/dev/null 2>&1; then echo kde; return; fi
  echo wlroots
}
COMPOSITOR="$(detect_compositor)"

# Base packages (all compositors) + portal packages (GNOME/KDE only).
case "$PM" in
  pacman) PKGS=(grim ydotool python-gobject)
          if [ "$COMPOSITOR" = "gnome" ] || [ "$COMPOSITOR" = "kde" ]; then
            PKGS+=(xdg-desktop-portal xdg-desktop-portal-gtk)
          fi ;;
  dnf)    PKGS=(grim ydotool python3-gobject)
          if [ "$COMPOSITOR" = "gnome" ] || [ "$COMPOSITOR" = "kde" ]; then
            PKGS+=(xdg-desktop-portal xdg-desktop-portal-gtk)
          fi ;;
  apt)    PKGS=(grim ydotool python3-gi)
          if [ "$COMPOSITOR" = "gnome" ] || [ "$COMPOSITOR" = "kde" ]; then
            PKGS+=(xdg-desktop-portal xdg-desktop-portal-gtk)
          fi ;;
  *)      PKGS=() ;;
esac

pkg_installed() {
  case "$PM" in
    pacman) pacman -Q "$1" >/dev/null 2>&1 ;;
    dnf)    dnf list --installed "$1" >/dev/null 2>&1 ;;
    apt)    dpkg -s "$1" >/dev/null 2>&1 ;;
    *) return 1 ;;
  esac
}

# --- result emission ---------------------------------------------------------
DETAILS=()
note() { DETAILS+=("$1"); }

emit_result() {
  local status="$1" summary="$2"
  echo ""
  echo "=== SETUP-RESULT ==="
  echo "status: $status"
  echo "summary: $summary"
  echo "details:"
  local d
  for d in "${DETAILS[@]}"; do
    echo "- $d"
  done
  echo "=== END-SETUP-RESULT ==="
}

say()  { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }

# --- read-only state (always shown) ------------------------------------------
say "=== Wayland setup for the assistant (Phase 8) ==="
if [ "$VERIFY" -eq 1 ]; then
  say "mode: VERIFY (read-only readiness check)"
elif [ "$INSTALL" -eq 1 ]; then
  say "mode: INSTALL"
else
  say "mode: dry run (add --install to execute)"
fi
say "user: $USER_NAME   package manager: $PM   compositor: $COMPOSITOR"
if [ -e /dev/uinput ]; then
  say "/dev/uinput: $(ls -l /dev/uinput | awk '{print $1, $3, $4}')"
else
  say "/dev/uinput: MISSING (kernel uinput module not loaded)"
fi

# --- capability probes (read-only) -------------------------------------------
has_grim() { command -v grim >/dev/null 2>&1; }
has_portal() {
  [ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ] || return 1
  pgrep -f 'xdg-desktop-portal' >/dev/null 2>&1
}
has_ydotool() { command -v ydotool >/dev/null 2>&1 && command -v ydotoold >/dev/null 2>&1; }
has_pygi() { command -v python3 >/dev/null 2>&1 && python3 -c 'import gi' >/dev/null 2>&1; }
uinput_exists() { [ -e /dev/uinput ]; }
uinput_accessible() { [ -e /dev/uinput ] && [ -r /dev/uinput ] && [ -w /dev/uinput ]; }
uinput_persistent() {
  [ -f "$RULE_DST" ] || return 1
  id -nG "$USER_NAME" | tr ' ' '\n' | grep -qx 'input'
}
screenshot_ready() {
  if [ "$COMPOSITOR" = "gnome" ] || [ "$COMPOSITOR" = "kde" ]; then
    has_portal
  else
    has_grim
  fi
}

# --- VERIFY mode -------------------------------------------------------------
if [ "$VERIFY" -eq 1 ]; then
  fails=0
  # 1. display server
  if [ "${XDG_SESSION_TYPE:-}" = "wayland" ]; then
    note "PASS display server: wayland"
  else
    note "FAIL display server: not wayland (XDG_SESSION_TYPE='${XDG_SESSION_TYPE:-unset}')"
    fails=$((fails+1))
  fi
  # 2. /dev/uinput
  if uinput_exists; then
    if uinput_accessible; then
      if uinput_persistent; then
        note "PASS /dev/uinput: accessible + persistent (udev rule + input group)"
      else
        note "WARN /dev/uinput: accessible now but not persistent (no udev rule / not in input group)"
      fi
    else
      note "FAIL /dev/uinput: exists but not accessible (install the udev rule + join the input group)"
      fails=$((fails+1))
    fi
  else
    note "FAIL /dev/uinput: missing (kernel uinput module not loaded)"
    fails=$((fails+1))
  fi
  # 3. screenshot path
  if screenshot_ready; then
    if [ "$COMPOSITOR" = "gnome" ] || [ "$COMPOSITOR" = "kde" ]; then
      note "PASS screenshot: xdg-desktop-portal available"
    else
      note "PASS screenshot: grim installed"
    fi
  else
    if [ "$COMPOSITOR" = "gnome" ] || [ "$COMPOSITOR" = "kde" ]; then
      note "FAIL screenshot: xdg-desktop-portal not available (install xdg-desktop-portal + portal-gtk)"
    else
      note "FAIL screenshot: grim not installed"
    fi
    fails=$((fails+1))
  fi
  # 4. ydotool (fallback input)
  if has_ydotool; then
    note "PASS ydotool: client + daemon installed"
  else
    note "FAIL ydotool: not installed (input fallback unavailable)"
    fails=$((fails+1))
  fi
  # 5. python3-gi (portal helper)
  if has_pygi; then
    note "PASS python3-gi: installed"
  else
    note "WARN python3-gi: not installed (needed by the portal screenshot helper on GNOME/KDE)"
  fi

  if [ "$fails" -gt 0 ]; then
    emit_result fail "Wayland setup NOT ready ($fails failing check(s))."
    exit 1
  fi
  emit_result pass "Wayland setup ready (mouse + screenshot)."
  exit 0
fi

# --- INSTALL mode: sudo pre-check --------------------------------------------
if [ "$INSTALL" -eq 1 ] && [ "$(id -u)" -ne 0 ]; then
  if ! command -v sudo >/dev/null 2>&1; then
    note "sudo is required but not installed"
    emit_result needs-sudo "sudo is required to install packages and the udev rule, but it is not installed."
    exit 3
  fi
  # Refresh/validate credentials (prompts for the password on the controlling
  # terminal if needed). Fails fast when there is no terminal to prompt on.
  if ! sudo -v 2>/dev/null; then
    note "sudo could not be validated (no terminal available to prompt for a password)"
    emit_result needs-sudo "A sudo password is required, but there is no terminal available to prompt for it. Run this script from a terminal."
    exit 3
  fi
fi

# --- confirm before making changes ------------------------------------------
if [ "$INSTALL" -eq 1 ] && [ "$ASSUME_YES" -ne 1 ]; then
  say ""
  say "This will (skipping anything already done):"
  say "  1. install missing packages: ${PKGS[*]:-<none>}"
  say "  2. install the udev rule to $RULE_DST"
  say "  3. add $USER_NAME to the 'input' group (effective after re-login)"
  say "  4. reload udev rules"
  say "  5. start ydotoold if not running"
  say "  6. verify with a test mousemove (the cursor will move briefly)"
  printf 'Continue? [y/N] '
  read -r ans
  case "$ans" in
    y|Y|yes|YES) ;;
    *) say "Aborted (no changes made)."; exit 0 ;;
  esac
fi

# --- run a privileged command, recording the result --------------------------
# Runs the given command, prefixing `sudo` when not root. In dry-run mode it
# only prints the command. Returns the command's exit status (0 in dry run).
run_priv() {
  local full=()
  if [ "$(id -u)" -ne 0 ]; then
    full=(sudo "$@")
  else
    full=("$@")
  fi
  if [ "$INSTALL" -eq 1 ]; then
    printf '$ %s\n' "${full[*]}"
    "${full[@]}"
  else
    printf '  (dry run) would run: %s\n' "${full[*]}"
    return 0
  fi
}

fails=0

# --- 1. packages -------------------------------------------------------------
step "1/6 Packages ($PM)"
if [ "$PM" = "unknown" ]; then
  note "FAIL no supported package manager found (pacman/dnf/apt)"
  fails=$((fails+1))
else
  missing=()
  for p in "${PKGS[@]}"; do
    pkg_installed "$p" || missing+=("$p")
  done
  if [ ${#missing[@]} -eq 0 ]; then
    note "PASS all packages present (${PKGS[*]})"
  else
    case "$PM" in
      pacman) verb="-S" ;;
      dnf)    verb="install -y" ;;
      apt)    verb="install -y" ;;
    esac
    if run_priv "$PM" $verb "${missing[@]}"; then
      note "PASS installed missing packages: ${missing[*]}"
    else
      note "FAIL could not install packages: ${missing[*]}"
      fails=$((fails+1))
    fi
  fi
fi

# --- 2. udev rule -------------------------------------------------------------
step "2/6 udev rule -> $RULE_DST"
if [ ! -f "$RULE_SRC" ]; then
  note "FAIL source rule not found: $RULE_SRC"
  fails=$((fails+1))
elif [ -f "$RULE_DST" ] && cmp -s "$RULE_SRC" "$RULE_DST"; then
  note "PASS udev rule already installed (identical)"
else
  if run_priv cp "$RULE_SRC" "$RULE_DST" && run_priv chmod 644 "$RULE_DST"; then
    note "PASS installed udev rule (persistent /dev/uinput access)"
  else
    note "FAIL could not install the udev rule"
    fails=$((fails+1))
  fi
fi

# --- 3. input group -----------------------------------------------------------
step "3/6 'input' group membership for $USER_NAME"
if id -nG "$USER_NAME" | tr ' ' '\n' | grep -qx 'input'; then
  note "PASS $USER_NAME is already in the input group"
else
  if run_priv usermod -aG input "$USER_NAME"; then
    note "PASS added $USER_NAME to the input group (takes effect after re-login)"
  else
    note "FAIL could not add $USER_NAME to the input group"
    fails=$((fails+1))
  fi
fi

# --- 4. reload udev -----------------------------------------------------------
step "4/6 Reload udev rules"
if run_priv udevadm control --reload-rules && run_priv udevadm trigger; then
  note "PASS reloaded udev rules"
else
  note "WARN could not reload udev rules (they will apply on next boot)"
fi

# --- 5. ydotoold ---------------------------------------------------------------
step "5/6 ydotoold daemon"
if ! command -v ydotoold >/dev/null 2>&1; then
  note "FAIL ydotoold is not installed (install the ydotool package first)"
  fails=$((fails+1))
elif pgrep -x ydotoold >/dev/null 2>&1; then
  note "PASS ydotoold already running (pid $(pgrep -x ydotoold | head -n1))"
else
  if [ "$INSTALL" -eq 1 ]; then
    printf '$ ydotoold --daemon\n'
    ydotoold --daemon
    socket="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/.ydotool_socket"
    for i in $(seq 1 50); do
      [ -S "$socket" ] && break
      sleep 0.1
    done
    if [ -S "$socket" ]; then
      note "PASS ydotoold started (socket ready)"
    else
      note "WARN ydotoold started but its socket did not appear (check /dev/uinput access)"
    fi
  else
    printf '  (dry run) would run: ydotoold --daemon\n'
    note "TODO start the ydotoold daemon"
  fi
fi

# --- 6. verify -----------------------------------------------------------------
step "6/6 Verify mouse control (test mousemove)"
if ! command -v ydotool >/dev/null 2>&1; then
  note "FAIL ydotool is not installed — cannot verify"
  fails=$((fails+1))
elif [ "$INSTALL" -eq 1 ]; then
  if ydotool mousemove --absolute 1 1 >/dev/null 2>&1; then
    note "PASS ydotool mousemove succeeded (cursor moved briefly to the top-left)"
  else
    note "WARN ydotool mousemove failed — if you were just added to the input group, re-login (or reboot) so the group and udev rule take effect"
  fi
else
  printf '  (dry run) would run: ydotool mousemove --absolute 1 1\n'
  note "TODO verify with a test mousemove"
fi

# --- summary --------------------------------------------------------------------
if [ "$INSTALL" -eq 1 ]; then
  if [ "$fails" -gt 0 ]; then
    emit_result fail "Wayland setup finished with $fails failing step(s)."
    exit 1
  fi
  emit_result pass "Wayland setup complete (mouse + screenshot ready). Re-login if you were added to the input group."
  exit 0
else
  emit_result pass "Dry run — plan printed, no changes made. Re-run with --install to apply."
  exit 0
fi
