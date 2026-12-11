// ---------------------------------------------------------------------------
// dmxController.js
//
// Thin wrapper around the `dmx` npm package's enttec-open-usb-dmx driver.
// Holds the desired R/G/B color of every fixture in memory and pushes the
// full frame (RGB plus the fixed dimmer/strobe/mode/speed/background
// channels from config.staticChannelValues) on every change. The driver
// itself (not this file) runs the continuous ~30fps refresh loop with DMX
// break signal that Open DMX USB hardware requires - see
// node_modules/dmx/drivers/enttec-open-usb-dmx.js.
// ---------------------------------------------------------------------------

const fs = require('fs');
const path = require('path');
const DMX = require('dmx');
const { SerialPort } = require('serialport');
const { config } = require('./settings');
const { renderers: effects } = require('./effects');

const STATE_FILE = path.join(__dirname, 'state.json');
const SAVE_DEBOUNCE_MS = 300;
const EFFECT_FRAME_MS = 50; // ~20fps animation tick - independent of the DMX wire refresh rate

function clampChannel(value) {
  const n = Number(value);
  if (Number.isNaN(n)) return 0;
  return Math.min(255, Math.max(0, Math.round(n)));
}

class DmxController {
  constructor() {
    this.dmx = new DMX();
    this.universe = config.dmx.universeName;
    this.connected = false;
    this.portPath = null;
    this.saveTimer = null;

    // Animated effect state. When set, an interval timer computes colors
    // on the fly and streams them via sendFrame() instead of the static
    // fixtureColors set by setAll/setFixture - see startEffect()/stopEffect().
    this.effectName = null;
    this.effectTimer = null;
    this.effectStartedAt = null;

    // In-memory desired color per fixture (pre-brightness-scaling), keyed by
    // fixture id 1..fixtureCount. This is what setAll/setFixture write to,
    // and what pushFrame() reads + scales by this.brightness.
    this.fixtureColors = {};
    for (let id = 1; id <= config.fixtureCount; id++) {
      this.fixtureColors[id] = { r: 0, g: 0, b: 0 };
    }

    this.brightness = 1; // 0..1 dim multiplier applied on top of fixtureColors

    // Restore whatever was live before the last restart, so a server
    // restart (crash, deploy, power blip) doesn't blackout the room until
    // someone notices and re-picks a color.
    this.loadState();
  }

  // Find the FTDI (vendor 0403) USB-DMX cable's serial port automatically,
  // unless a COM port was picked in Settings > Hardware.
  async findFtdiPort() {
    if (config.dmx.manualPort) {
      return config.dmx.manualPort;
    }

    const ports = await SerialPort.list();
    const match = ports.find(
      p => (p.vendorId || '').toLowerCase() === config.dmx.ftdiVendorId.toLowerCase()
    );

    if (!match) {
      const available = ports.map(p => `${p.path} (vendor ${p.vendorId || 'unknown'})`).join(', ') || 'none';
      throw new Error(
        `No FTDI (vendor ${config.dmx.ftdiVendorId}) USB-DMX device found. ` +
        `Ports seen: ${available}. Pick the COM port in Settings > Hardware to override.`
      );
    }

    return match.path;
  }

  async connect() {
    const portPath = await this.findFtdiPort();

    this.dmx.addUniverse(this.universe, 'enttec-open-usb-dmx', portPath, {
      dmx_speed: config.dmx.refreshRateHz,
    });

    this.portPath = portPath;
    this.connected = true;

    // Detect an unplugged cable via the underlying serial port's own
    // 'close'/'error' events, instead of polling SerialPort.list() on a
    // timer. Polling every couple of seconds shares the same libuv
    // threadpool as the driver's continuous write/drain cycle below, and
    // was intermittently starving it long enough for the bars' signal-loss
    // watchdog to trip - showing up as a periodic flicker back to the same
    // color. Listening for the actual disconnect event is both instant and
    // doesn't compete with the write loop at all.
    const driver = this.dmx.universes[this.universe];
    const dev = driver && driver.dev;
    if (dev) {
      const markDisconnected = () => {
        // Ignore late events from a driver that reconnect() already replaced.
        if (this.dmx.universes[this.universe] === driver) {
          this.connected = false;
        }
      };
      dev.once('close', markDisconnected);
      dev.on('error', err => {
        console.error('[dmx] serial port error:', err.message);
        markDisconnected();
      });
    }

    // Push whatever state we're holding (restored from disk, or all-zero on
    // a truly first run) so the driver's refresh loop has a correct frame
    // from the very first tick - unless an effect is running (e.g. this is
    // a reconnect mid-effect), in which case its own timer already owns
    // the frame and will overwrite this within one tick anyway.
    if (!this.effectName) {
      this.pushFrame();
    }

    return portPath;
  }

  // Tear down the current universe/driver (if any) and try to reconnect.
  // Used both at startup and by POST /api/reconnect, so staff can recover
  // from a bumped/replugged USB cable without needing to restart the server.
  async reconnect() {
    const existing = this.dmx.universes[this.universe];
    delete this.dmx.universes[this.universe];
    this.connected = false;
    this.portPath = null;

    if (existing && typeof existing.close === 'function') {
      // Wait for the serial port handle to finish closing before reopening
      // the same COM port (Windows holds an exclusive lock until close completes).
      await new Promise(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, 1000);
        try {
          existing.close(finish);
        } catch {
          finish();
        }
      });
    }

    return this.connect();
  }

  // Absolute DMX start channel (1-indexed) for a given fixture id.
  startAddress(fixtureId) {
    return 1 + (fixtureId - 1) * config.channelsPerFixture;
  }

  // Build and send a full frame from the given { [fixtureId]: {r,g,b} } map
  // + current brightness. Every fixture also gets its non-RGB channels
  // (dimmer/strobe/mode/speed/background) re-asserted to
  // config.staticChannelValues on every frame, so the bars stay in
  // static/manual color mode - without this they'll sit dark (dimmer
  // channel defaults to 0) or drift into a built-in auto-pattern/
  // sound-reactive mode if any stray value ever lands on the mode channel.
  //
  // Used both by pushFrame() (the static fixtureColors) and by the effect
  // timer (colors computed on the fly) - kept side-effect-free (no state
  // mutation, no disk save) so the effect loop can call it at ~20fps
  // without consequence.
  sendFrame(colorsById) {
    if (!this.connected) return;

    const roles = config.channelRoles;
    const frame = {};
    for (let id = 1; id <= config.fixtureCount; id++) {
      const start = this.startAddress(id);
      const color = colorsById[id] || { r: 0, g: 0, b: 0 };

      frame[start + roles.r] = clampChannel(color.r * this.brightness);
      frame[start + roles.g] = clampChannel(color.g * this.brightness);
      frame[start + roles.b] = clampChannel(color.b * this.brightness);

      for (const [role, value] of Object.entries(config.staticChannelValues)) {
        frame[start + roles[role]] = value;
      }
    }
    this.dmx.update(this.universe, frame);
  }

  // Send the current static fixtureColors and persist them to disk.
  pushFrame() {
    this.scheduleSave();
    this.sendFrame(this.fixtureColors);
  }

  setFixture(fixtureId, { r, g, b }) {
    this.stopEffect();
    this.fixtureColors[fixtureId] = { r: clampChannel(r), g: clampChannel(g), b: clampChannel(b) };
    this.pushFrame();
  }

  setAll({ r, g, b }) {
    this.stopEffect();
    const color = { r: clampChannel(r), g: clampChannel(g), b: clampChannel(b) };
    for (let id = 1; id <= config.fixtureCount; id++) {
      this.fixtureColors[id] = { ...color };
    }
    this.pushFrame();
  }

  setBrightness(fraction) {
    this.brightness = Math.min(1, Math.max(0, Number(fraction)));
    // Left running intentionally - brightness should dim an active effect
    // too, not cancel it. The effect's own tick will pick up the new
    // this.brightness on its next frame without flashing stale fixtureColors.
    if (this.effectName) {
      this.scheduleSave();
    } else {
      this.pushFrame();
    }
  }

  // Immediately kill all channels, bypassing whatever colors/brightness are
  // currently stored (and resetting that stored state to black too, so a
  // brightness/color change right after blackout doesn't unexpectedly bring
  // the old color back at partial strength).
  blackout() {
    this.stopEffect();
    for (let id = 1; id <= config.fixtureCount; id++) {
      this.fixtureColors[id] = { r: 0, g: 0, b: 0 };
    }
    if (this.connected) {
      this.dmx.updateAll(this.universe, 0);
    }
    this.scheduleSave();
  }

  // Called after the Settings menu changes the bar count or channel layout.
  // Grows/shrinks the stored per-bar colors to match, zeroes the whole
  // universe (so channels that no longer belong to any bar don't keep their
  // old values), then re-sends the current picture.
  applyLayoutChange() {
    for (let id = 1; id <= config.fixtureCount; id++) {
      if (!this.fixtureColors[id]) this.fixtureColors[id] = { r: 0, g: 0, b: 0 };
    }
    for (const id of Object.keys(this.fixtureColors)) {
      if (Number(id) > config.fixtureCount) delete this.fixtureColors[id];
    }
    if (this.connected) this.dmx.updateAll(this.universe, 0);
    // A running effect's own timer re-sends within one tick.
    if (!this.effectName) this.pushFrame();
    else this.scheduleSave();
  }

  // Start an animated effect by name (must match a function exported from
  // effects.js and have a matching config.effects.<name> options object).
  // Overrides whatever static color was showing until stopEffect() is
  // called (or any manual color change calls it implicitly).
  startEffect(name) {
    const fn = effects[name];
    if (!fn) {
      throw new Error(`Unknown effect "${name}". Available: ${Object.keys(effects).join(', ')}`);
    }
    if (!config.effects[name]) {
      throw new Error(`No config.effects.${name} tuning options found.`);
    }

    this.stopEffect();
    this.effectName = name;
    this.effectStartedAt = Date.now();
    this.effectTimer = setInterval(() => {
      const elapsedSeconds = (Date.now() - this.effectStartedAt) / 1000;
      // Options are re-read every tick so tuning changes saved from the
      // Settings menu apply to a running effect immediately.
      const colors = fn(elapsedSeconds, config.fixtureCount, config.effects[name]);
      this.sendFrame(colors);
    }, EFFECT_FRAME_MS);
  }

  // Stop whatever effect is running (no-op if none). Does NOT by itself
  // restore the static color frame - callers that want that should follow
  // up with pushFrame() (see POST /api/effect/stop in server.js). Manual
  // color-setting methods above call this then immediately push their own
  // new frame, so no separate restore step is needed there.
  stopEffect() {
    if (this.effectTimer) {
      clearInterval(this.effectTimer);
      this.effectTimer = null;
    }
    this.effectName = null;
    this.effectStartedAt = null;
  }

  // Debounced disk write so a dragged slider/picker (which can fire dozens
  // of updates a second) doesn't hammer disk I/O - we only need the latest
  // state to survive a restart, not every intermediate frame.
  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.persistState();
    }, SAVE_DEBOUNCE_MS);
  }

  persistState() {
    try {
      fs.writeFileSync(
        STATE_FILE,
        JSON.stringify({ fixtureColors: this.fixtureColors, brightness: this.brightness })
      );
    } catch (err) {
      console.error('[state] failed to save:', err.message);
    }
  }

  loadState() {
    try {
      if (!fs.existsSync(STATE_FILE)) return;
      const data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));

      if (data.fixtureColors) {
        for (const id of Object.keys(this.fixtureColors)) {
          const saved = data.fixtureColors[id];
          if (saved) {
            this.fixtureColors[id] = {
              r: clampChannel(saved.r),
              g: clampChannel(saved.g),
              b: clampChannel(saved.b),
            };
          }
        }
      }

      if (typeof data.brightness === 'number') {
        this.brightness = Math.min(1, Math.max(0, data.brightness));
      }
    } catch (err) {
      console.error('[state] failed to load saved state, starting from black:', err.message);
    }
  }

  getStatus() {
    return {
      connected: this.connected,
      port: this.portPath,
      brightness: this.brightness,
      fixtures: this.fixtureColors,
      effect: this.effectName,
      // Epoch ms + the tuning options, so the frontend can run the exact
      // same math client-side (see public/app.js) and render a
      // phase-matched animation on the dashboard instead of just a static
      // "effect running" indicator. Assumes server and browser clocks are
      // close enough (same LAN/machine) - fine for this app's scope.
      effectStartedAt: this.effectStartedAt,
      effects: config.effects,
    };
  }
}

module.exports = DmxController;
