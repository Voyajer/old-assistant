#!/usr/bin/env python3
"""Capture a screenshot via xdg-desktop-portal (org.freedesktop.portal.Screenshot).

The installed `grim` (1.5.0) only speaks the wlroots screencopy protocol, so on
GNOME/KDE it fails with "compositor doesn't support the screen capture
protocol". This helper talks to the session-bus portal directly, which is the
supported path on GNOME/KDE.

Usage:
    portal-screenshot.py <output.png> [background|interactive]

  <output.png>        Destination file (created/overwritten by this helper).
  background          Capture without a user prompt (portal type 2). Default.
  interactive         Let the portal show its own prompt/selection (type 1).

How the PNG is located (portals differ):
  * KDE portal: ignores working_directory/destination, saves to
    ~/Pictures/Screenshot_<ts>.png and returns a `uri` in the Response results.
    We copy that file to <output.png> and delete the portal's copy.
  * GNOME (gtk) portal: honours working_directory + destination and writes the
    file there directly (no `uri` in results).

Exit codes:
  0  success (PNG written to <output.png>)
  2  bad usage
  3  python3-gi (GObject introspection) not available
  4  portal service not present on the session bus
  5  Screenshot() D-Bus call failed
  6  request was cancelled / denied by the user or portal
  7  timed out waiting for the portal request to finish
  8  portal reported success but the file is missing/empty
"""
import os
import shutil
import sys
from urllib.parse import unquote, urlparse

REQUEST_TIMEOUT_MS = 30_000

PORTAL_BUS = "org.freedesktop.portal.Desktop"
PORTAL_PATH = "/org/freedesktop/portal/desktop"
PORTAL_IFACE = "org.freedesktop.portal.Screenshot"
REQUEST_IFACE = "org.freedesktop.portal.Request"


def fail(code: int, msg: str) -> None:
    print(f"portal-screenshot: {msg}", file=sys.stderr)
    sys.exit(code)


def uri_to_path(uri: str) -> str:
    """Convert a file:// URI to a local path (best effort)."""
    p = urlparse(uri)
    if p.scheme == "file":
        return unquote(p.path)
    return uri


def main() -> None:
    if len(sys.argv) < 2:
        fail(2, "usage: portal-screenshot.py <output.png> [background|interactive]")
    out = os.path.abspath(sys.argv[1])
    mode = sys.argv[2] if len(sys.argv) > 2 else "background"
    ptype = 1 if mode == "interactive" else 2  # 0=save-to-file,1=interactive,2=background

    try:
        import gi

        gi.require_version("Gio", "2.0")
        from gi.repository import Gio, GLib
    except Exception as e:  # noqa: BLE001
        fail(3, f"python3-gi (GObject introspection) not available: {e}")

    workdir = os.path.dirname(out)
    dest = os.path.basename(out)

    cancellable = Gio.Cancellable()
    try:
        bus = Gio.bus_get_sync(Gio.BusType.SESSION, cancellable)
    except Exception as e:  # noqa: BLE001
        fail(4, f"could not connect to the session bus: {e}")

    options = {
        "type": GLib.Variant("u", ptype),
        "working_directory": GLib.Variant("s", workdir),
        "destination": GLib.Variant("s", dest),
    }
    try:
        res = bus.call_sync(
            PORTAL_BUS,
            PORTAL_PATH,
            PORTAL_IFACE,
            "Screenshot",
            GLib.Variant("(sa{sv})", ("", options)),
            None,  # expected return type: auto
            Gio.DBusCallFlags.NONE,
            -1,
            cancellable,
        )
    except Exception as e:  # noqa: BLE001
        name = getattr(e, "get_name", lambda: "")()
        if name == "org.freedesktop.DBus.Error.ServiceUnknown":
            fail(4, f"{PORTAL_BUS} is not on the session bus (is xdg-desktop-portal running?)")
        fail(5, f"Screenshot() D-Bus call failed: {e}")

    # Screenshot() returns (h) where h is the request object path (a string).
    handle = res.unpack()[0]
    if not handle:
        fail(5, "portal returned no request handle")

    # Wait for the portal's Request.Response signal (it may show a prompt for
    # interactive type). Fall back to a hard timeout so we never hang.
    state = {"done": False, "result": None, "results": None}
    loop = GLib.MainLoop()

    def on_signal(_conn, _sender, _path, _iface, signal_name, params):
        if signal_name == "Response":
            state["done"] = True
            # Response(uint32 result, a{sv} results)
            try:
                vals = params.unpack()
                state["result"] = int(vals[0])
                state["results"] = vals[1] if len(vals) > 1 else None
            except Exception:  # noqa: BLE001
                state["result"] = -1
            loop.quit()

    def on_timeout():
        if not state["done"]:
            loop.quit()
        return False

    bus.signal_subscribe(
        PORTAL_BUS,
        REQUEST_IFACE,
        "Response",
        handle,
        None,
        Gio.DBusSignalFlags.NONE,
        on_signal,
    )
    GLib.timeout_add(REQUEST_TIMEOUT_MS, on_timeout)
    loop.run()

    if not state["done"]:
        fail(7, f"timed out after {REQUEST_TIMEOUT_MS // 1000}s waiting for the portal request")
    if state["result"] != 0:
        fail(6, f"portal request finished with result={state['result']} (cancelled/denied)")

    # Locate the PNG. KDE returns a `uri`; GNOME writes to working_directory.
    src = None
    results = state["results"]
    if results:
        try:
            uri = results.get("uri")
            if uri:
                src = uri_to_path(uri)
        except Exception:  # noqa: BLE001
            src = None

    if src and os.path.abspath(src) != out:
        if not os.path.exists(src):
            fail(8, f"portal returned uri {src} but that file does not exist")
        shutil.copyfile(src, out)
        # The portal's copy is a byproduct of our call; remove it to avoid
        # cluttering ~/Pictures. (Best effort.)
        try:
            os.remove(src)
        except OSError:
            pass

    if not os.path.exists(out) or os.path.getsize(out) == 0:
        fail(8, f"portal reported success but {out} is missing or empty")


if __name__ == "__main__":
    main()
