/**
 * mpv JSON IPC client over Unix socket.
 * Request/response tracking, event demux, auto-reconnect, command queue.
 */
const net = require('net');
const { EventEmitter } = require('events');

const DISPLAY_MODES = {
  stretch: { keepaspect: false, panscan: 0 },
  centered: { keepaspect: true, panscan: 0 },
  fill: { keepaspect: true, panscan: 1 },
};

// Position and size of a clip, in mpv's own units: pan is a fraction of the
// scaled video's size, zoom is log2 of the scale factor (centered clips).
// align (-1..1) slides a filled clip along the side it overflows, from one
// edge to the other, so it never shows an empty edge (fill clips).
function framingProps({ offsetX = 0, offsetY = 0, scale = 1, alignX = 0, alignY = 0 } = {}) {
  return {
    'video-pan-x': String(offsetX),
    'video-pan-y': String(offsetY),
    'video-zoom': String(Math.log2(scale)),
    'video-align-x': String(alignX),
    'video-align-y': String(alignY),
  };
}

class MpvController extends EventEmitter {
  constructor(socketPath) {
    super();
    this.socketPath = socketPath;
    this.socket = null;
    this.buffer = '';
    this.requestId = 0;
    this.pending = new Map();
    this.queue = [];
    this.connected = false;
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
    this.reconnectCallback = null;
    this.connecting = null;
    this.minBackoff = 1000;
    this.maxBackoff = 10000;
    this.intentionalDisconnect = false;
    this.requestTimeoutMs = 10000;
    this.maxBufferSize = 1024 * 1024; // 1MB
  }

  _rejectPending(err) {
    for (const [, { reject }] of this.pending) {
      try { reject(err); } catch (_) {}
    }
    this.pending.clear();
  }

  connect() {
    if (this.connected) return Promise.resolve();
    if (this.connecting) return this.connecting;
    this.connecting = new Promise((resolve, reject) => {
      // Only the current socket may change state; a stale socket closing late
      // must not mark a live connection as disconnected.
      const sock = new net.Socket();
      this.socket = sock;
      sock.setEncoding('utf8');

      sock.on('data', (chunk) => {
        if (sock === this.socket) this._onData(chunk);
      });
      sock.on('close', () => {
        if (sock !== this.socket) return;
        this.connecting = null;
        this._onClose();
      });
      sock.on('error', (err) => {
        if (sock === this.socket && !this.connected) reject(err);
      });

      sock.connect({ path: this.socketPath }, () => {
        if (sock !== this.socket) return;
        this.connecting = null;
        this.connected = true;
        this.intentionalDisconnect = false;
        this.reconnectAttempts = 0;
        this._clearReconnectTimer();
        console.log('mpv connected');
        this.emit('connected');
        this._flushQueue();
        // With keep-open=yes mpv sends no end-file at EOF, so watch eof-reached
        this._command('observe_property', [1, 'eof-reached']).catch(() => {});
        // Transparent image areas show as black (LEDs off), not mpv's checkerboard
        this._command('set_property', ['background', 'color']).catch(() => {});
        this._command('set_property', ['background-color', '#000000']).catch(() => {});
        if (this.reconnectCallback) this.reconnectCallback();
        resolve();
      });
    });
    return this.connecting;
  }

  disconnect() {
    this.intentionalDisconnect = true;
    this._clearReconnectTimer();
    this.connecting = null;
    if (this.socket) {
      const sock = this.socket;
      this.socket = null;
      sock.destroy();
    }
    this.connected = false;
    this.emit('disconnected');
  }

  onReconnect(callback) {
    this.reconnectCallback = callback;
  }

  _onData(chunk) {
    this.buffer += chunk;
    if (this.buffer.length > this.maxBufferSize) {
      this.buffer = '';
      return;
    }
    let idx;
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.request_id !== undefined && msg.event === undefined) {
          const pending = this.pending.get(msg.request_id);
          if (pending) {
            this.pending.delete(msg.request_id);
            if (msg.error === 'success') {
              pending.resolve(msg.data);
            } else {
              pending.reject(new Error(msg.error || 'Unknown error'));
            }
          }
        } else if (msg.event) {
          // end-file also comes for the old file when a new one replaces it
          // (reason "stop"), which would skip the cue that's just starting
          if (msg.event === 'end-file') {
            if (msg.reason === 'eof') this.emit('file-ended', msg);
          }
          else if (msg.event === 'start-file') this.emit('file-loaded', msg);
          else if (msg.event === 'property-change' && msg.name === 'eof-reached') {
            if (msg.data === true) this.emit('file-ended', { event: 'end-file', reason: 'eof' });
          }
          else this.emit('event', msg);
        }
      } catch (_) {
        // Skip malformed lines
      }
    }
  }

  _onClose() {
    const wasConnected = this.connected;
    this.connected = false;
    this.socket = null;
    this._rejectPending(new Error('Connection closed'));
    this.buffer = '';
    if (wasConnected) console.warn('mpv disconnected, reconnecting');
    this.emit('disconnected');
    if (!this.intentionalDisconnect) this._scheduleReconnect();
  }

  _scheduleReconnect() {
    this._clearReconnectTimer();
    const delay = Math.min(
      this.minBackoff * Math.pow(2, this.reconnectAttempts),
      this.maxBackoff
    );
    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch(() => {
        // Will retry via _scheduleReconnect from _onClose
      });
    }, delay);
  }

  _clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  _send(obj) {
    const line = JSON.stringify(obj) + '\n';
    if (this.connected && this.socket && this.socket.writable) {
      this.socket.write(line);
    } else {
      this.queue.push(line);
    }
  }

  _flushQueue() {
    while (this.queue.length > 0 && this.connected && this.socket?.writable) {
      this.socket.write(this.queue.shift());
    }
  }

  _command(cmd, args = []) {
    return new Promise((resolve, reject) => {
      const id = ++this.requestId;
      const timer = setTimeout(() => {
        const p = this.pending.get(id);
        if (p) {
          this.pending.delete(id);
          p.reject(new Error('Request timeout'));
        }
      }, this.requestTimeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this._send({ command: [cmd, ...args], request_id: id });
    });
  }

  async loadFile(path, opts = {}) {
    const {
      loop = false,
      mute = false, // the cue's sound is off (see cueHasSound in server.js)
      displayMode = 'fill',
      isImage = false,
      framing,
      shader, // { path, opts }: a live visual's mpv user shader and its params
    } = opts;
    const mode = DISPLAY_MODES[displayMode] || DISPLAY_MODES.fill;

    // Options go with the loadfile command so they apply as the new file starts
    // and never reframe the old one. keep-open=yes holds the last frame on
    // screen at EOF instead of dropping to a black idle screen while the next
    // cue loads; eof-reached tells the server when to move on.
    const options = {
      'pause': 'no',
      'mute': mute ? 'yes' : 'no',
      'loop-file': loop ? 'inf' : 'no',
      'keep-open': isImage ? 'no' : 'yes',
      'keepaspect': mode.keepaspect ? 'yes' : 'no',
      'panscan': String(mode.panscan),
      ...framingProps(framing),
    };
    // Per-file, so mpv drops the shader again when the next file starts
    if (shader) {
      options['glsl-shaders'] = shader.path;
      options['glsl-shader-opts'] = Object.entries(shader.opts).map(([k, v]) => `${k}=${v}`).join(',');
    }
    if (isImage) options['image-display-duration'] = 'inf';
    // %length% quotes each value, so paths and lists may contain commas
    const optionString = Object.entries(options)
      .map(([k, v]) => `${k}=%${Buffer.byteLength(v)}%${v}`).join(',');

    try {
      // mpv 0.38+: loadfile <url> <flags> <index> <options>
      await this._command('loadfile', [path, 'replace', -1, optionString]);
    } catch (_) {
      // Older mpv has no index argument ("invalid parameter"): set the options
      // as globals instead. A file that really fails to load fails here again.
      if (!shader) await this._command('change-list', ['glsl-shaders', 'clr', '']);
      for (const [name, value] of Object.entries(options)) {
        await this.setProperty(name, value);
      }
      await this._command('loadfile', [path, 'replace']);
    }
  }

  // Play the loaded file again from the start, e.g. a one-cue playlist on loop,
  // without unloading it (which would flash black)
  async restart() {
    await this._command('seek', [0, 'absolute', 'exact']);
    await this.setProperty('pause', false);
  }

  // Move/resize the picture on screen without reloading the file
  async setFraming(framing) {
    for (const [name, value] of Object.entries(framingProps(framing))) {
      await this.setProperty(name, Number(value));
    }
  }

  // 'video' is the picture at its own size; a visual's source is 16x16, so
  // visuals use 'window' (the rendered output)
  screenshotToFile(file, mode = 'video') {
    return this._command('screenshot-to-file', [file, mode]);
  }

  // Slider values of the live visual: { name: value }, applied without a reload
  setShaderOpts(opts) {
    return this.setProperty('glsl-shader-opts', opts);
  }

  // Black over everything mpv draws (cues, visuals, grid) as an OSD layer:
  // level 0 (gone) to 1 (fully black). The rectangle is oversized so it covers
  // any panel aspect.
  setBlack(level) {
    if (level <= 0) return this._command('osd-overlay', [1, 'none', '']);
    const alpha = Math.round((1 - Math.min(level, 1)) * 255).toString(16).padStart(2, '0').toUpperCase();
    const box = `{\\an7\\pos(0,0)\\bord0\\shad0\\1c&H000000&\\1a&H${alpha}&\\p1}m -5000 -5000 l 10000 -5000 10000 10000 -5000 10000`;
    return this._command('osd-overlay', [1, 'ass-events', box, 0, 720, 0]);
  }

  // Strobe over everything mpv draws (strobe.js), its own OSD layer: level 0
  // (gone) to 1 (full), colour as RRGGBB (white flash, black stutter)
  setFlash(level, colour = 'FFFFFF') {
    if (level <= 0) return this._command('osd-overlay', [2, 'none', '']);
    const alpha = Math.round((1 - Math.min(level, 1)) * 255).toString(16).padStart(2, '0').toUpperCase();
    // Only as big as the screen (720 high, up to 4:1 wide at res_x 0): an oversized
    // shape makes libass rasterise millions of pixels per flash, which made the
    // strobe uneven
    const box = `{\\an7\\pos(0,0)\\bord0\\shad0\\blur0\\1c&H${colour}&\\1a&H${alpha}&\\p1}m 0 0 l 2880 0 2880 720 0 720`;
    return this._command('osd-overlay', [2, 'ass-events', box, 0, 720, 0]);
  }

  stop() {
    return this._command('stop');
  }

  setProperty(name, value) {
    return this._command('set_property', [name, value]);
  }

  getProperty(name) {
    return this._command('get_property', [name]);
  }
}

module.exports = { MpvController };
