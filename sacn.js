/**
 * sACN (ANSI E1.31) receiver (setup/DMX.md). Listens on UDP 5568 for E1.31 data
 * packets, unicast or multicast, and hands each DMX frame to the caller. A desk
 * usually sends multicast to 239.255.<universe high byte>.<low byte>, so the
 * receiver joins the group of the universe backdrop listens to (join).
 */
const dgram = require('dgram');

const PORT = 5568;
const ACN_ID = Buffer.from('ASC-E1.17\0\0\0', 'ascii');
const VECTOR_ROOT_DATA = 0x00000004;
const VECTOR_FRAMING_DATA = 0x00000002;
const VECTOR_DMP_SET = 0x02;
const OPT_PREVIEW = 0x80; // preview data, for visualisers only
const OPT_TERMINATED = 0x40; // the source stops sending this universe

// The multicast group of a universe (1-63999)
const groupOf = (u) => `239.255.${(u >> 8) & 0xff}.${u & 0xff}`;

// Parses an E1.31 data packet into { universe, data, priority, source, terminated },
// or null for anything else (sync and discovery packets, previews, other start codes)
function parseSacn(msg) {
  if (msg.length < 126 || !msg.subarray(4, 16).equals(ACN_ID)) return null;
  if (msg.readUInt32BE(18) !== VECTOR_ROOT_DATA) return null;
  if (msg.readUInt32BE(40) !== VECTOR_FRAMING_DATA) return null;
  if (msg[117] !== VECTOR_DMP_SET) return null;
  const options = msg[112];
  if (options & OPT_PREVIEW) return null;
  if (msg[125] !== 0) return null; // only the null start code carries levels
  const count = msg.readUInt16BE(123) - 1; // property values include the start code
  const length = Math.max(0, Math.min(count, msg.length - 126, 512));
  return {
    universe: msg.readUInt16BE(113),
    data: msg.subarray(126, 126 + length),
    priority: msg[108],
    source: msg.subarray(44, 108).toString('utf8').replace(/\0.*$/s, ''),
    terminated: !!(options & OPT_TERMINATED),
  };
}

// Calls onFrame(universe, data, from) for every sACN data packet; data[0] is
// channel 1, from is the sender's IP address. join(universe) listens to that
// universe's multicast group (and leaves the one before); unicast always arrives.
function listenSacn({ onFrame, onError }) {
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  let ready = false;
  let joined = null;
  let want = null;
  function sync() {
    if (!ready || want === joined) return;
    if (joined !== null) {
      try { sock.dropMembership(groupOf(joined)); } catch { /* already gone */ }
    }
    joined = null;
    if (want === null) return;
    try {
      sock.addMembership(groupOf(want));
      joined = want;
    } catch (err) {
      onError?.(new Error(`can't join ${groupOf(want)} (${err.message}); only unicast sACN arrives`));
    }
  }
  sock.on('message', (msg, rinfo) => {
    const pkt = parseSacn(msg);
    if (pkt && !pkt.terminated) onFrame(pkt.universe, pkt.data, rinfo.address);
  });
  sock.on('error', (err) => onError?.(err));
  sock.bind(PORT, () => { ready = true; sync(); });
  return {
    join(universe) {
      want = Number.isInteger(universe) && universe >= 1 && universe <= 63999 ? universe : null;
      sync();
    },
  };
}

module.exports = { listenSacn, parseSacn, groupOf };
