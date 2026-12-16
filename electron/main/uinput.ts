import * as fs from 'fs';
import { execFileSync } from 'child_process';
// koffi's bundled type declarations are ESM-only, but the runtime CJS entry
// (index.cjs) loads fine under require(). We therefore load it via require()
// (typed as any) rather than an ESM import, which TS rejects for a CJS module.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const koffi = require('koffi');

/**
 * Phase 7: in-process /dev/uinput mouse backend.
 *
 * Replaces the ydotool client/daemon for mouse input. Instead of shelling out
 * to `ydotool`, this module writes raw `input_event` structs directly to
 * `/dev/uinput` via `fs.openSync`/`fs.writeSync`, and issues the uinput
 * ioctls (`UI_SET_EVBIT`, `UI_ABS_SETUP`, `UI_DEV_SETUP`, `UI_DEV_CREATE`, …)
 * through a tiny FFI layer (koffi) that calls libc's `ioctl(2)`.
 *
 * Why koffi: Node 20 (Electron 31) removed `process.binding('fs').ioctl`, so
 * there is no built-in way to issue an ioctl. koffi is a small, dependency-free
 * FFI that loads a prebuilt N-API binary (ABI-stable across Node/Electron), so
 * it works in the Electron main process without a native build step.
 *
 * The device is an ABSOLUTE mouse: `moveMouse(x, y)` moves the cursor to the
 * given screen pixel (matching the `DisplayBackend` contract that
 * `tools/mouse.ts` relies on). The ABS_X/ABS_Y ranges are set to the detected
 * screen resolution. Wheel scroll uses REL_WHEEL; buttons use EV_KEY.
 *
 * Struct layouts (x86-64, little-endian) — verified against the kernel headers
 * and a live round-trip on this system:
 *
 *   struct input_event  (24 bytes) — written with fs.writeSync:
 *     offset  0: tv_sec   (int64)
 *     offset  8: tv_usec  (int64)
 *     offset 16: type     (uint16)
 *     offset 18: code     (uint16)
 *     offset 20: value    (int32)
 *
 *   struct uinput_setup (92 bytes) — passed to UI_DEV_SETUP:
 *     offset  0: input_id { bustype, vendor, product, version } (4 x uint16)
 *     offset  8: name[80]
 *     offset 88: ff_effects_max (uint32)
 *
 *   struct uinput_abs_setup (28 bytes) — passed to UI_ABS_SETUP:
 *     offset  0: code     (uint16)
 *     offset  2: filler   (uint16)
 *     offset  4: input_absinfo { value, minimum, maximum, fuzz, flat,
 *                                resolution } (6 x int32)
 *
 * CRITICAL uinput gotcha (the top risk called out in the plan): the
 * `UI_SET_EVBIT` / `UI_SET_KEYBIT` / `UI_SET_RELBIT` / `UI_SET_ABSBIT` ioctls
 * take the bit VALUE directly as the `arg` parameter — NOT a pointer to it.
 * Passing `&value` (a pointer) makes the kernel read a huge number ≥ EV_CNT
 * and fail with EINVAL. We therefore pass the integer value directly.
 */

// --- ioctl request numbers (linux/uinput.h) --------------------------------
// _IOW('U', nr, int)  = (1<<30) | (4<<16) | ('U'<<8) | nr
const UI_SET_EVBIT = 0x40045564; // _IOW('U', 100, int)
const UI_SET_KEYBIT = 0x40045565; // _IOW('U', 101, int)
const UI_SET_RELBIT = 0x40045566; // _IOW('U', 102, int)
const UI_SET_ABSBIT = 0x40045567; // _IOW('U', 103, int)
// _IOW('U', 3, struct uinput_setup)
const UI_DEV_SETUP = 0x405c5503;
// _IOW('U', 4, struct uinput_abs_setup)
const UI_ABS_SETUP = 0x40185504;
// _IO('U', nr) = ('U'<<8) | nr
const UI_DEV_CREATE = 0x5501; // _IO('U', 1)
const UI_DEV_DESTROY = 0x5502; // _IO('U', 2)

// --- event type / code values (linux/input-event-codes.h) ------------------
const EV_SYN = 0x00;
const EV_KEY = 0x01;
const EV_REL = 0x02;
const EV_ABS = 0x03;
const SYN_REPORT = 0x00;
const ABS_X = 0x00;
const ABS_Y = 0x01;
const REL_WHEEL = 0x08;
const BTN_LEFT = 0x110;
const BTN_RIGHT = 0x111;

const UINPUT_PATH = '/dev/uinput';
const DEVICE_NAME = 'assistant-uinput-mouse';
/** Small pause between button press and release so compositors register a click. */
const CLICK_DELAY_MS = 20;

type IoctlFn = (fd: number, request: number, arg: number | Buffer) => number;

export interface UinputCheck {
  ok: boolean;
  detail: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class UinputMouseBackend {
  private ioctl: IoctlFn | null = null;
  private fd: number | null = null;
  private deviceCreated = false;
  private screen: { width: number; height: number } | null = null;
  private availableCache: UinputCheck | null = null;

  /**
   * Load koffi + libc and bind `ioctl(2)`. Returns null when the FFI layer is
   * unavailable (e.g. the native module is missing) so callers can fall back.
   */
  private loadIoctl(): IoctlFn | null {
    if (this.ioctl) return this.ioctl;
    try {
      const candidates: (string | null)[] = ['libc.so.6', 'libc.so', null];
      let lib: ReturnType<typeof koffi.load> | null = null;
      for (const c of candidates) {
        try {
          lib = koffi.load(c);
          break;
        } catch {
          /* try the next candidate */
        }
      }
      if (!lib) return null;
      const fn = lib.func('int ioctl(int fd, unsigned long request, void *arg)');
      this.ioctl = (fd, request, arg) => fn(fd, request, arg) as number;
      return this.ioctl;
    } catch {
      return null;
    }
  }

  /** True when the FFI layer (koffi + libc) can be loaded. */
  ffiAvailable(): boolean {
    return this.loadIoctl() !== null;
  }

  /**
   * Cheap availability check: koffi is loadable AND /dev/uinput can be opened
   * for read/write. Cached until {@link close}.
   */
  isAvailable(): UinputCheck {
    if (this.availableCache) return this.availableCache;
    if (!this.loadIoctl()) {
      this.availableCache = {
        ok: false,
        detail: 'koffi FFI unavailable (native module missing) — cannot use the in-process uinput backend.',
      };
      return this.availableCache;
    }
    try {
      const fd = fs.openSync(UINPUT_PATH, fs.constants.O_RDWR);
      fs.closeSync(fd);
      this.availableCache = { ok: true, detail: '' };
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      let detail: string;
      if (err.code === 'ENOENT') {
        detail = '/dev/uinput does not exist (kernel uinput module not loaded).';
      } else if (err.code === 'EACCES' || err.code === 'EPERM') {
        detail = `No permission to open /dev/uinput (${err.code}).`;
      } else {
        detail = `Cannot open /dev/uinput: ${err.message}`;
      }
      this.availableCache = { ok: false, detail };
    }
    return this.availableCache;
  }

  /**
   * Full round-trip self-check: open /dev/uinput, register a throwaway virtual
   * device, confirm it appears in /proc/bus/input/devices, then destroy it.
   * No input events are sent, so the cursor does not move. This is the check
   * the setup flow uses to confirm the backend actually works end-to-end.
   */
  verify(): UinputCheck {
    const avail = this.isAvailable();
    if (!avail.ok) return avail;
    const ioctl = this.loadIoctl()!;
    let fd: number | null = null;
    try {
      fd = fs.openSync(UINPUT_PATH, fs.constants.O_RDWR);
      const name = `assistant-verify-${Date.now()}`;
      // Minimal capability set: EV_SYN + EV_KEY + BTN_LEFT.
      this.setBit(ioctl, fd, UI_SET_EVBIT, EV_SYN);
      this.setBit(ioctl, fd, UI_SET_EVBIT, EV_KEY);
      this.setBit(ioctl, fd, UI_SET_KEYBIT, BTN_LEFT);
      const rs = ioctl(fd, UI_DEV_SETUP, this.buildSetup(name));
      if (rs !== 0) return { ok: false, detail: `UI_DEV_SETUP failed (errno ${koffi.errno()}).` };
      const rc = ioctl(fd, UI_DEV_CREATE, 0);
      if (rc !== 0) return { ok: false, detail: `UI_DEV_CREATE failed (errno ${koffi.errno()}).` };
      const registered = this.findDevice(name);
      ioctl(fd, UI_DEV_DESTROY, 0);
      if (!registered) {
        return { ok: false, detail: 'Device created but was not found in /proc/bus/input/devices.' };
      }
      return { ok: true, detail: `Virtual device "${name}" registered and destroyed cleanly.` };
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      return { ok: false, detail: `uinput verify failed: ${err.message}` };
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* already closed */
        }
      }
    }
  }

  // --- input operations (lazy device creation) -----------------------------

  /** Move the cursor to the absolute screen pixel (x, y). */
  async moveMouse(x: number, y: number): Promise<void> {
    const fd = this.ensureDevice();
    const { width, height } = this.screen!;
    const cx = Math.max(0, Math.min(width - 1, Math.round(x)));
    const cy = Math.max(0, Math.min(height - 1, Math.round(y)));
    this.writeEvent(fd, EV_ABS, ABS_X, cx);
    this.writeEvent(fd, EV_ABS, ABS_Y, cy);
    this.writeEvent(fd, EV_SYN, SYN_REPORT, 0);
  }

  /** Move to (x, y) then press+release the given button. */
  async click(x: number, y: number, button: 'left' | 'right' = 'left'): Promise<void> {
    await this.moveMouse(x, y);
    const fd = this.fd!;
    const code = button === 'right' ? BTN_RIGHT : BTN_LEFT;
    this.writeEvent(fd, EV_KEY, code, 1);
    this.writeEvent(fd, EV_SYN, SYN_REPORT, 0);
    await sleep(CLICK_DELAY_MS);
    this.writeEvent(fd, EV_KEY, code, 0);
    this.writeEvent(fd, EV_SYN, SYN_REPORT, 0);
  }

  /** Scroll the wheel: dy > 0 scrolls down, dy < 0 scrolls up. */
  async scroll(dy: number): Promise<void> {
    const fd = this.ensureDevice();
    // REL_WHEEL: positive = up, negative = down. dy>0 (down) -> negative.
    const wheel = -Math.round(dy);
    this.writeEvent(fd, EV_REL, REL_WHEEL, wheel);
    this.writeEvent(fd, EV_SYN, SYN_REPORT, 0);
  }

  /**
   * Update the absolute X/Y ranges from the ACTUAL capture dimensions (design
   * §9 task 10). The ABS ranges are baked into the device at creation, so a
   * size change destroys + recreates the device; an unchanged size is a no-op.
   * This removes the xrandr/1920x1080 fallback risk on pure Wayland — the
   * screen size is taken from the real capture PNG (pushed by display.ts).
   */
  setScreenSize(width: number, height: number): void {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return;
    const cur = this.screen;
    if (cur && cur.width === width && cur.height === height) return;
    this.screen = { width, height };
    // The ranges are fixed at device creation — tear the device down so the
    // next ensureDevice() rebuilds it with the new ABS ranges.
    if (this.fd !== null && this.deviceCreated) {
      try {
        this.ioctl!(this.fd, UI_DEV_DESTROY, 0);
      } catch {
        /* best effort */
      }
      try {
        fs.closeSync(this.fd);
      } catch {
        /* already closed */
      }
      this.fd = null;
      this.deviceCreated = false;
    }
  }

  /** Destroy the virtual device and close the fd. */
  close(): void {
    if (this.fd !== null) {
      if (this.deviceCreated) {
        try {
          this.ioctl!(this.fd, UI_DEV_DESTROY, 0);
        } catch {
          /* best effort */
        }
      }
      try {
        fs.closeSync(this.fd);
      } catch {
        /* already closed */
      }
    }
    this.fd = null;
    this.deviceCreated = false;
    this.availableCache = null;
  }

  // --- internals -----------------------------------------------------------

  /** Issue a UI_SET_*BIT ioctl. The bit VALUE is passed directly (not a pointer). */
  private setBit(ioctl: IoctlFn, fd: number, request: number, value: number): void {
    const r = ioctl(fd, request, value);
    if (r !== 0) {
      throw new Error(`ioctl(0x${request.toString(16)}, ${value}) failed (errno ${koffi.errno()})`);
    }
  }

  /** Build the 92-byte `struct uinput_setup`. */
  private buildSetup(name: string): Buffer {
    const buf = Buffer.alloc(92);
    buf.writeUInt16LE(0x0003, 0); // id.bustype = BUS_USB
    buf.writeUInt16LE(0x1234, 2); // id.vendor
    buf.writeUInt16LE(0x5678, 4); // id.product
    buf.writeUInt16LE(0x0100, 6); // id.version
    buf.write(name, 8, 'utf8'); // name (NUL-padded by alloc)
    buf.writeUInt32LE(0, 88); // ff_effects_max
    return buf;
  }

  /** Build the 28-byte `struct uinput_abs_setup`. */
  private buildAbsSetup(code: number, minimum: number, maximum: number): Buffer {
    const buf = Buffer.alloc(28);
    buf.writeUInt16LE(code, 0); // code
    buf.writeUInt16LE(0, 2); // filler
    buf.writeInt32LE(0, 4); // value
    buf.writeInt32LE(minimum, 8); // minimum
    buf.writeInt32LE(maximum, 12); // maximum
    buf.writeInt32LE(0, 16); // fuzz
    buf.writeInt32LE(0, 20); // flat
    buf.writeInt32LE(0, 24); // resolution
    return buf;
  }

  /** Write one 24-byte `struct input_event` to the device. */
  private writeEvent(fd: number, type: number, code: number, value: number): void {
    const buf = Buffer.alloc(24);
    const now = Date.now();
    buf.writeBigInt64LE(BigInt(Math.floor(now / 1000)), 0); // tv_sec
    buf.writeBigInt64LE(BigInt((now % 1000) * 1000), 8); // tv_usec (ms -> us)
    buf.writeUInt16LE(type & 0xffff, 16); // type
    buf.writeUInt16LE(code & 0xffff, 18); // code
    buf.writeInt32LE(value | 0, 20); // value
    const n = fs.writeSync(fd, buf, 0, 24);
    if (n !== 24) throw new Error(`uinput short write: ${n}/24 bytes`);
  }

  /** True when a device with the given name is registered. */
  private findDevice(name: string): boolean {
    try {
      return fs.readFileSync('/proc/bus/input/devices', 'utf8').includes(name);
    } catch {
      return false;
    }
  }

  /** Detect the virtual screen size (for the ABS_X/ABS_Y ranges). Cached. */
  private detectScreen(): { width: number; height: number } {
    if (this.screen) return this.screen;
    try {
      const out = execFileSync('xrandr', { timeout: 3000, encoding: 'utf8' });
      const m = out.match(/current\s+(\d+)\s*x\s*(\d+)/);
      if (m) {
        this.screen = { width: +m[1], height: +m[2] };
        return this.screen;
      }
    } catch {
      /* xrandr unavailable (e.g. no Xwayland) — use a sane default */
    }
    this.screen = { width: 1920, height: 1080 };
    return this.screen;
  }

  /**
   * Open /dev/uinput and create the absolute mouse device if not already done.
   * Returns the open fd. Throws (with a clear diagnostic) on any failure so the
   * display backend can fall back to ydotool.
   */
  private ensureDevice(): number {
    if (this.fd !== null && this.deviceCreated) return this.fd;
    const ioctl = this.loadIoctl();
    if (!ioctl) throw new Error('koffi FFI unavailable — cannot create the uinput device.');
    const fd = fs.openSync(UINPUT_PATH, fs.constants.O_RDWR);
    try {
      // EV bits: ABS (move), REL (wheel), KEY (buttons), SYN.
      this.setBit(ioctl, fd, UI_SET_EVBIT, EV_ABS);
      this.setBit(ioctl, fd, UI_SET_EVBIT, EV_REL);
      this.setBit(ioctl, fd, UI_SET_EVBIT, EV_KEY);
      this.setBit(ioctl, fd, UI_SET_EVBIT, EV_SYN);
      // ABS bits (absolute X/Y).
      this.setBit(ioctl, fd, UI_SET_ABSBIT, ABS_X);
      this.setBit(ioctl, fd, UI_SET_ABSBIT, ABS_Y);
      // REL bits (wheel).
      this.setBit(ioctl, fd, UI_SET_RELBIT, REL_WHEEL);
      // KEY bits (buttons).
      this.setBit(ioctl, fd, UI_SET_KEYBIT, BTN_LEFT);
      this.setBit(ioctl, fd, UI_SET_KEYBIT, BTN_RIGHT);
      // ABS ranges = the detected screen size.
      const { width, height } = this.detectScreen();
      const ax = ioctl(fd, UI_ABS_SETUP, this.buildAbsSetup(ABS_X, 0, width - 1));
      if (ax !== 0) throw new Error(`UI_ABS_SETUP(ABS_X) failed (errno ${koffi.errno()})`);
      const ay = ioctl(fd, UI_ABS_SETUP, this.buildAbsSetup(ABS_Y, 0, height - 1));
      if (ay !== 0) throw new Error(`UI_ABS_SETUP(ABS_Y) failed (errno ${koffi.errno()})`);
      // Device identity + create.
      const rs = ioctl(fd, UI_DEV_SETUP, this.buildSetup(DEVICE_NAME));
      if (rs !== 0) throw new Error(`UI_DEV_SETUP failed (errno ${koffi.errno()})`);
      const rc = ioctl(fd, UI_DEV_CREATE, 0);
      if (rc !== 0) throw new Error(`UI_DEV_CREATE failed (errno ${koffi.errno()})`);
      this.fd = fd;
      this.deviceCreated = true;
      return fd;
    } catch (e) {
      try {
        fs.closeSync(fd);
      } catch {
        /* already closed */
      }
      throw e;
    }
  }
}
