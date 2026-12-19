
'use strict';
// JASMN Phase 3A-2 + Phase 4 (face tracking) simulated tests. Usage: node JASMN_Phase4_fixed6_tests.js [controller.html] [phone.html]
// Runs the real inline scripts from both pages against fake MQTT, WebRTC, camera, DOM and clock.
const fs = require('fs'), vm = require('vm'), assert = require('assert');
function pick(file) {
  const all = [...fs.readFileSync(file, 'utf8').matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  const hit = all.filter(s => s.includes('jasmn/cam/'));
  assert.strictEqual(hit.length, 1, 'expected exactly one camera script in ' + file);
  return hit[0];
}
const CTL = pick(process.argv[2] || 'controller_phase4_fixed6.html');
const PHN = pick(process.argv[3] || 'phone_phase4_fixed6.html');
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r)); };
let unhandled = [];
process.on('unhandledRejection', e => unhandled.push(String(e.message || e)));

function world(opts = {}) {
  let now = 1e6, seq = 0; const timers = new Map(), clients = [], retained = {}, wire = [], pcs = [], tracks = [];
  const add = (fn, ms, every) => { timers.set(++seq, { fn, at: now + ms, every }); return seq; };
  async function tick(ms) {
    const end = now + ms; await flush();
    for (;;) {
      let id, t; for (const [i, x] of timers) if (x.at <= end && (!t || x.at < t.at)) { id = i; t = x; }
      if (!t) break;
      now = t.at; if (t.every) t.at += t.every; else timers.delete(id);
      t.fn(); await flush();
    }
    now = end; await flush();
  }
  function deliver(topic, payload, retain, from) {
    if (retain) retained[topic] = payload;
    wire.push({ at: now, topic, payload, from });
    for (const c of clients) if (c.connected && c.subs.has(topic)) queueMicrotask(() => c.emit('message', topic, Buffer.from(payload)));
  }
  const mqttFor = role => ({ connect(url, o) {
    const h = {}, c = { role, opts: o, connected: false, subs: new Set(),
      on(e, f) { h[e] = f; }, emit(e, ...a) { h[e] && h[e](...a); },
      subscribe(t) { c.subs.add(t); if (t in retained) queueMicrotask(() => c.emit('message', t, Buffer.from(retained[t]))); },
      publish(t, p, po) { deliver(t, p, po && po.retain, role); },
      up() { c.connected = true; c.subs.clear(); c.emit('connect'); },
      die() { c.connected = false; c.emit('close'); const w = o.will; if (w) deliver(w.topic, w.payload, w.retain, role + ':will'); } };
    clients.push(c); return c;
  } });
  const boom = step => { throw new Error('simulated ' + step + ' failure'); };
  class PC {
    constructor() { this.connectionState = 'new'; this.remoteDescription = null; this.localDescription = null; this.ice = []; this.closed = false; if (opts.fail === 'constructor' && pcs.length) boom('constructor'); pcs.push(this); }
    addTransceiver() {} addTrack() { if (opts.fail === 'addTrack') boom('addTrack'); }
    async createOffer() { if (opts.fail === 'createOffer') boom('createOffer'); return { type: 'offer', sdp: 'o' }; }
    async createAnswer() { return { type: 'answer', sdp: 'a' }; }
    async setLocalDescription(d) { if (opts.fail === 'setLocalDescription' && d.type === 'offer') boom('setLocalDescription'); this.localDescription = d; }
    async setRemoteDescription(d) { this.remoteDescription = d; }
    async addIceCandidate(c) { if (!this.remoteDescription) throw new Error('ICE before remote description'); this.ice.push(c.n); }
    close() { this.closed = true; this.connectionState = 'closed'; }
    state(s) { this.connectionState = s; this.onconnectionstatechange && this.onconnectionstatechange(); }
    async getStats() { return new Map(); }
  }
  const media = { calls: 0, hold: false, release: null }, track = []; let trackEnds = 0;
  function getUserMedia() {
    media.calls++;
    const make = () => { const t = { live: true, stop() { this.live = false; } }; tracks.push(t); return { getTracks: () => [t] }; };
    return media.hold ? new Promise(r => { media.release = () => r(make()); }) : Promise.resolve(make());
  }
  function page(role, code) {
    const els = {}, docH = {}, winH = {};
    const strokes = [], el = id => els[id] || (els[id] = { id, style: {}, textContent: '', className: '', disabled: false, srcObject: null, width: 0, height: 0,
      get videoWidth() { return id === 'v' && opts.faces ? (opts.dims ? opts.dims(now)[0] : 1280) : 0; }, get videoHeight() { return id === 'v' && opts.faces ? (opts.dims ? opts.dims(now)[1] : 720) : 0; },
      getContext: () => ({ clearRect() { strokes.length = 0; }, strokeRect(...a) { strokes.push({ a, color: this.strokeStyle, lw: this.lineWidth }); }, fillText() {} }) });
    const document = { hidden: false, getElementById: el, addEventListener(e, f) { docH[e] = f; } };
    class FakeDate extends Date { static now() { return now; } }
    const win = { addEventListener(e, f) { winH[e] = f; }, prompt: () => 'x' };
    if (role === 'phone') { win.__jTrack = (x, y) => track.push([x, y]); win.__jTrackEnd = () => { trackEnds++; }; }
    const ctx = { document, window: win, prompt: () => 'x', FaceDetector: opts.faces ? class { async detect() { return opts.faces(now).map(([x, y, w, h, junk]) => ({ boundingBox: { x, y, width: w, height: h }, landmarks: junk ? [] : [{ type: 'eye', locations: [{ x: x + .3 * w, y: y + .38 * h }] }, { type: 'eye', locations: [{ x: x + .7 * w, y: y + .38 * h }] }, { type: 'nose', locations: [{ x: x + .5 * w, y: y + .58 * h }] }, { type: 'mouth', locations: [{ x: x + .5 * w, y: y + .78 * h }] }] })); } } : undefined,
      performance: { now: () => now - 1e6 },
      localStorage: { getItem: () => 'test-pass', setItem() {}, removeItem() {} }, navigator: { mediaDevices: { getUserMedia } },
      mqtt: mqttFor(role), RTCPeerConnection: PC, console: { log() {} }, Date: FakeDate,
      setTimeout: (f, ms) => add(f, ms), setInterval: (f, ms) => add(f, ms, ms),
      clearTimeout: i => timers.delete(i), clearInterval: i => timers.delete(i) };
    vm.runInNewContext(code, ctx, { filename: role });
    const cl = clients[clients.length - 1];
    return { el, strokes, win, cl, hide(v) { document.hidden = v; docH.visibilitychange(); }, pagehide() { winH.pagehide(); } };
  }
  const d = page('desk', CTL), p = page('phone', PHN);
  const w = { track, trackEnds: () => trackEnds, tick, timers, d, p, pcs, tracks, media, wire, retained,
    msgs: (from, type) => wire.filter(m => m.from.startsWith(from) && m.payload.startsWith('{')).map(m => JSON.parse(m.payload)).filter(m => m.t === type),
    live: () => tracks.filter(t => t.live).length, open: () => pcs.filter(x => !x.closed).length,
    cam: () => d.el('cam').textContent, ask: () => p.el('jcamAsk').style.display === 'flex', bar: () => p.el('jcamBar').style.display === 'flex',
    async ready() { p.cl.up(); d.cl.up(); await tick(5100); },
    async request() { d.el('req').onclick(); await tick(0); },
    async allow() { p.el('jcamAllow').onclick(); await tick(0); },
    async liveSession() { await w.ready(); await w.request(); await w.allow(); const [dp, pp] = w.pcs; dp.state('connected'); pp.state('connected'); await tick(0); return { dp, pp }; },
    async inject(from, topic, obj) { deliver(topic, JSON.stringify(obj), false, from); await tick(0); },
    phoneClean() { assert.strictEqual(w.live(), 0, 'camera track still live'); assert(pcs.filter((x, i) => i % 2 === 1).every(x => x.closed), 'phone peer still open'); assert(!w.bar(), 'sharing bar still shown'); assert(!w.ask(), 'Allow dialog still shown'); },
    clean() { assert.strictEqual(w.live(), 0, 'camera track still live'); assert.strictEqual(w.open(), 0, 'peer connection still open'); assert(!w.bar(), 'sharing bar still shown'); assert(!w.ask(), 'Allow dialog still shown'); } };
  return w;
}
const ROOM = /ROOM='([^']+)'/.exec(CTL)[1];
const tests = []; const test = (group, name, fn, opts) => tests.push({ group, name, fn, opts });

test('config', 'both pages use the same camera room', async () => assert.strictEqual(/ROOM='([^']+)'/.exec(PHN)[1], ROOM));

test('presence', 'heartbeat marks phone online and enables Request', async w => {
  w.d.cl.up(); await w.tick(2000); assert(w.d.el('req').disabled);
  w.p.cl.up(); await w.tick(2000); assert.strictEqual(w.d.el('phone').textContent, 'Phone: online'); assert(!w.d.el('req').disabled);
});
test('presence', 'stale retained "online" without heartbeats is not trusted', async w => {
  w.retained[ROOM + '/presence'] = 'online'; w.d.cl.up(); await w.tick(15000);
  assert(w.d.el('req').disabled); assert.notStrictEqual(w.d.el('phone').textContent, 'Phone: online');
});
test('presence', 'phone MQTT will publishes retained "offline"; desktop disables Request', async w => {
  await w.ready(); w.p.cl.die(); await w.tick(0);
  assert.strictEqual(w.retained[ROOM + '/presence'], 'offline'); assert.strictEqual(w.d.el('phone').textContent, 'Phone: offline'); assert(w.d.el('req').disabled);
});
test('presence', 'phone silent mid-session: desktop resets after stale limit (<=14s)', async w => {
  const { dp } = await w.liveSession(); w.p.cl.connected = false; await w.tick(14100);
  assert(dp.closed); assert.strictEqual(w.cam(), 'Camera: phone stopped answering');
});
test('presence', 'controller heartbeats keep a live session running for 60s', async w => {
  await w.liveSession(); await w.tick(60000); assert.strictEqual(w.live(), 1); assert.strictEqual(w.cam(), 'Camera: LIVE');
});
test('presence', 'controller heartbeat stops: phone releases camera (<=12.1s)', async w => {
  const { pp } = await w.liveSession(); w.d.cl.connected = false; await w.tick(12100); assert(pp.closed); w.phoneClean();
});
test('presence', 'phone signaling lost mid-session: camera released (<=12.1s), desktop resets (<=14.1s)', async w => {
  const { dp, pp } = await w.liveSession(); w.p.cl.connected = false; await w.tick(12100); assert(pp.closed); w.phoneClean();
  await w.tick(2000); assert(dp.closed, 'desktop peer still open'); w.clean();
});

test('timeouts', 'unanswered Allow dialog expires at 20s with deny', async w => {
  await w.ready(); await w.request(); await w.tick(19900); assert(w.ask()); await w.tick(200);
  assert(!w.ask()); assert.strictEqual(w.msgs('phone', 'deny').pop().why, 'request expired'); assert.strictEqual(w.cam(), 'Camera: denied (request expired)'); w.clean();
});
test('timeouts', 'desktop 40s timeout sends cancel when phone never answers', async w => {
  await w.ready(); w.p.cl.subs.delete(ROOM + '/c2p'); await w.request(); await w.tick(40100);
  assert.strictEqual(w.msgs('desk', 'cancel').length, 1); assert.strictEqual(w.cam(), 'Camera: no answer (timeout)'); assert.strictEqual(w.open(), 0);
});
test('timeouts', 'no answer to offer: phone releases camera after 15s', async w => {
  await w.ready(); await w.request(); w.d.cl.subs.delete(ROOM + '/p2c'); await w.allow(); assert.strictEqual(w.live(), 1);
  w.d.cl.subs.add(ROOM + '/p2c'); w.p.cl.subs.delete(ROOM + '/c2p');
  for (let i = 0; i < 6; i++) { w.p.cl.subs.add(ROOM + '/c2p'); await w.inject('desk', ROOM + '/c2p', { t: 'hb', sid: w.msgs('desk', 'request')[0].sid }); w.p.cl.subs.delete(ROOM + '/c2p'); await w.tick(2600); }
  assert.strictEqual(w.live(), 0); assert(w.pcs[1].closed);
});

test('shutdown', 'desktop Stop releases camera and closes both peers', async w => { await w.liveSession(); w.d.el('stop').onclick(); await w.tick(0); w.clean(); });
test('shutdown', 'phone "Stop sharing" releases camera; desktop shows stopped', async w => {
  await w.liveSession(); w.p.el('jcamStop').onclick(); await w.tick(0); w.clean(); assert.strictEqual(w.cam(), 'Camera: stopped on phone');
});
test('shutdown', 'Deny never opens the camera', async w => {
  await w.ready(); await w.request(); w.p.el('jcamDeny').onclick(); await w.tick(0);
  assert.strictEqual(w.media.calls, 0); w.clean(); assert.strictEqual(w.cam(), 'Camera: denied (denied on phone)');
});
test('shutdown', 'phone peer "failed" releases camera and notifies desktop', async w => {
  const { pp } = await w.liveSession(); pp.state('failed'); await w.tick(0); w.clean(); assert.strictEqual(w.cam(), 'Camera: stopped on phone');
});
test('shutdown', 'desktop pagehide releases phone camera', async w => { await w.liveSession(); w.d.pagehide(); await w.tick(0); assert.strictEqual(w.live(), 0); });
test('shutdown', 'desktop MQTT will ("gone") releases phone camera at once', async w => { await w.liveSession(); w.d.cl.die(); await w.tick(0); w.clean(); });
test('shutdown', 'will from an older controller page is ignored', async w => {
  await w.liveSession(); await w.inject('desk', ROOM + '/c2p', { t: 'gone', cid: 'oldpage' }); assert.strictEqual(w.live(), 1);
});
test('shutdown', 'stop/cancel with a stale sid is ignored', async w => {
  await w.liveSession();
  for (const t of ['stop', 'cancel']) await w.inject('desk', ROOM + '/c2p', { t, sid: 'stale' });
  assert.strictEqual(w.live(), 1);
});

test('background', 'backgrounding live phone releases camera and announces offline', async w => {
  await w.liveSession(); w.p.hide(true); await w.tick(0); w.clean();
  assert.strictEqual(w.retained[ROOM + '/presence'], 'offline'); assert(w.d.el('req').disabled);
});
test('background', 'backgrounding with pending request denies it', async w => {
  await w.ready(); await w.request(); w.p.hide(true); await w.tick(0); w.clean();
  assert.strictEqual(w.msgs('phone', 'deny')[0].why, 'phone in background');
});
test('background', 'hidden phone sends no heartbeats; return restores online without camera', async w => {
  await w.ready(); w.p.hide(true); await w.tick(0); const n = w.msgs('phone', 'hb').length; await w.tick(20000);
  assert.strictEqual(w.msgs('phone', 'hb').length, n);
  w.p.hide(false); await w.tick(2100); assert(!w.d.el('req').disabled); assert.strictEqual(w.media.calls, 0); w.clean();
});
test('background', 'phone pagehide releases camera and announces offline', async w => {
  await w.liveSession(); w.p.pagehide(); await w.tick(0); w.clean(); assert.strictEqual(w.retained[ROOM + '/presence'], 'offline');
});
test('background', 'background while camera permission is pending: late stream is stopped', async w => {
  await w.ready(); await w.request(); w.media.hold = true; await w.allow(); w.p.hide(true); await w.tick(0);
  w.media.release(); await w.tick(0); assert.strictEqual(w.tracks.length, 1); w.clean(); assert.strictEqual(w.msgs('phone', 'offer').length, 0);
});

test('late Allow', 'Allow after dialog expiry does nothing', async w => {
  await w.ready(); await w.request(); await w.tick(21000); await w.allow(); assert.strictEqual(w.media.calls, 0); w.clean();
});
test('late Allow', 'Allow after desktop cancelled does nothing', async w => {
  await w.ready(); await w.request(); w.d.el('stop').onclick(); await w.tick(0); await w.allow(); assert.strictEqual(w.media.calls, 0); w.clean();
});
test('late Allow', 'Allow with stale controller heartbeat (before watchdog fires) is denied', async w => {
  await w.ready(); await w.request(); w.d.cl.connected = false;
  for (const [i, t] of w.timers) if (t.every === 2000) w.timers.delete(i);
  await w.tick(10500); assert(w.ask()); await w.allow();
  assert.strictEqual(w.media.calls, 0); assert.strictEqual(w.msgs('phone', 'deny').pop().why, 'controller lost');
  assert.strictEqual(w.tracks.length, 0); assert.strictEqual(w.pcs.length, 1, 'phone created a peer'); w.phoneClean();
});
test('late Allow', 'desktop Stop while camera permission is pending: late stream is stopped', async w => {
  await w.ready(); await w.request(); w.media.hold = true; await w.allow(); w.d.el('stop').onclick(); await w.tick(0);
  w.media.release(); await w.tick(0); w.clean(); assert.strictEqual(w.msgs('phone', 'offer').length, 0);
});

test('ICE queue', 'desktop queues ICE before offer, then applies in order', async w => {
  await w.ready(); await w.request(); const sid = w.msgs('desk', 'request')[0].sid;
  for (const n of [1, 2]) await w.inject('phone', ROOM + '/p2c', { t: 'ice', sid, c: { n } });
  assert.deepStrictEqual(w.pcs[0].ice, []); await w.allow(); assert.deepStrictEqual(w.pcs[0].ice, [1, 2]);
});
test('ICE queue', 'phone queues ICE before answer, then applies in order', async w => {
  await w.ready(); await w.request(); const sid = w.msgs('desk', 'request')[0].sid;
  w.d.cl.subs.delete(ROOM + '/p2c'); await w.allow();
  for (const n of [1, 2]) await w.inject('desk', ROOM + '/c2p', { t: 'ice', sid, c: { n } });
  assert.deepStrictEqual(w.pcs[1].ice, []);
  await w.inject('desk', ROOM + '/c2p', { t: 'answer', sid, sdp: { type: 'answer' } }); assert.deepStrictEqual(w.pcs[1].ice, [1, 2]);
});
test('ICE queue', 'queued ICE from an ended session does not reach the next one', async w => {
  await w.ready(); await w.request(); const old = w.msgs('desk', 'request')[0].sid;
  await w.inject('phone', ROOM + '/p2c', { t: 'ice', sid: old, c: { n: 99 } });
  w.d.el('stop').onclick(); await w.tick(0); await w.request(); await w.allow();
  await w.inject('phone', ROOM + '/p2c', { t: 'ice', sid: old, c: { n: 98 } });
  assert.deepStrictEqual(w.pcs[1].ice, []);
});

test('cleanup', 'five start/stop cycles leak no tracks, peers or timers', async w => {
  await w.ready(); const base = w.timers.size;
  for (let i = 0; i < 5; i++) { await w.request(); await w.allow(); w.pcs.slice(-2).forEach(x => x.state('connected')); await w.tick(3000); w.d.el('stop').onclick(); await w.tick(2000); w.clean(); }
  assert.strictEqual(w.tracks.length, 5); assert.strictEqual(w.timers.size, base, 'timer count changed');
});
test('cleanup', 'new request replaces a live session on the phone', async w => {
  await w.liveSession(); await w.inject('desk', ROOM + '/c2p', { t: 'request', sid: 'second', cid: 'other' });
  assert.strictEqual(w.live(), 0); assert(w.ask()); assert(w.pcs[1].closed); assert.strictEqual(w.cam(), 'Camera: stopped on phone');
});
test('cleanup', 'desktop signaling loss resets controller state', async w => {
  const { dp } = await w.liveSession(); w.d.cl.die(); await w.tick(0);
  assert(dp.closed); assert.strictEqual(w.d.el('v').srcObject, null); assert(w.d.el('stop').disabled); assert(w.d.el('req').disabled);
});
for (const step of ['createOffer', 'setLocalDescription', 'constructor', 'addTrack'])
  test('cleanup', step + ' failure after Allow releases camera at once and notifies desktop', async w => {
    await w.ready(); const base = w.timers.size; await w.request(); await w.allow();
    assert.strictEqual(w.tracks.length, 1, 'camera was never opened'); w.clean();
    assert.strictEqual(w.msgs('phone', 'stopped').length, 1); assert.strictEqual(w.cam(), 'Camera: stopped on phone');
    assert.strictEqual(w.timers.size, base, 'timers not cleared'); assert.deepStrictEqual(unhandled, []);
  }, { fail: step });


// ================= Phase 4: face tracking =================
const T = { at: 0 };
const faceMsgs = w => w.msgs('desk', 'face');
const liveFaces = async w => { const r = await w.liveSession(); await w.tick(300); return r; };
const F = (x, y, s) => [x, y, s, s];   // square face box in 1280x720 video pixels

test('face', 'tracking starts by itself once the camera is live (not before Allow)', async w => {
  await w.ready(); await w.request(); await w.tick(1000); assert.strictEqual(w.d.el('face').textContent, 'Faces: off'); assert.strictEqual(faceMsgs(w).length, 0);
  await w.allow(); const [dp, pp] = w.pcs; dp.state('connected'); pp.state('connected'); await w.tick(500);
  assert(/tracking/.test(w.d.el('face').textContent), w.d.el('face').textContent); assert(faceMsgs(w).length > 0);
}, { faces: () => [F(600, 300, 100)] });
test('face', 'draws a differently coloured rectangle for every face on the desktop canvas', async w => {
  await liveFaces(w); const st = w.d.strokes; assert.strictEqual(st.length, 3);
  assert.strictEqual(new Set(st.map(x => x.color)).size, 3, 'colours must differ');
  assert.strictEqual(w.d.el('face').textContent, 'Faces: 3 · tracking');
}, { faces: () => [F(100, 100, 80), F(500, 200, 150), F(900, 300, 60)] });
test('face', 'rectangles are placed correctly in the letterboxed video area', async w => {
  w.d.el('wrap').clientWidth = 640; w.d.el('wrap').clientHeight = 640;   // 16:9 video in a square box: scale .5, 140px bars top/bottom
  await liveFaces(w); const a = w.d.strokes[0].a; assert.deepStrictEqual(a.map(Math.round), [300, 140 + 150, 100, 100]);
}, { faces: () => [F(600, 300, 200)] });
test('face', 'the largest rectangle is the target (thicker box) and its position is sent', async w => {
  await liveFaces(w); const m = faceMsgs(w).pop();
  assert.strictEqual(m.sid, w.msgs('desk', 'request')[0].sid); assert.strictEqual(m.n, 2);
  assert(Math.abs(m.x - (500 + 75) / 1280) < .002 && Math.abs(m.y - (200 + 75) / 720) < .002, JSON.stringify(m));
  const lw = w.d.strokes.map(x => x.lw).sort(); assert.deepStrictEqual(lw, [2, 5]);
}, { faces: () => [F(100, 100, 80), F(500, 200, 150)] });
test('face', 'switches to another face once it is clearly closer (after a short hold)', async w => {
  T.at = 1e12; await liveFaces(w); const early = faceMsgs(w).pop(); assert(early.x < .2, 'first target is the left face');
  T.at = 0; await w.tick(1500); const late = faceMsgs(w).pop(); assert(late.x > .6, 'now follows the right face: ' + late.x);
}, { faces: t => t < T.at ? [F(100, 100, 100), F(900, 100, 80)] : [F(100, 100, 100), F(900, 100, 140)] });
test('face', 'no flicker: a face only slightly larger does not steal the target', async w => {
  await liveFaces(w); await w.tick(3000); assert(faceMsgs(w).every(m => m.x > .6), 'stayed on the first (larger) face');
}, { faces: () => [F(100, 100, 100), F(900, 100, 105)] });
test('face', 'when the target leaves, the next largest face is followed', async w => {
  T.at = 1e12; await liveFaces(w); assert(faceMsgs(w).pop().x < .2); T.at = 0; await w.tick(2000); assert(faceMsgs(w).pop().x > .6);
}, { faces: t => t < T.at ? [F(100, 100, 150), F(900, 100, 80)] : [F(900, 100, 80)] });
test('face', 'send rate is limited (<= ~8 msg/s) and idle faces still refresh', async w => {
  await liveFaces(w); const n0 = faceMsgs(w).length; await w.tick(10000); const n = faceMsgs(w).length - n0;
  assert(n <= 20 && n >= 10, 'messages in 10s: ' + n);
}, { faces: () => [F(600, 300, 100)] });
test('face', 'ending the camera stops detection, clears boxes and stops sending (desktop Stop)', async w => {
  await liveFaces(w); w.d.el('stop').onclick(); await w.tick(0); const n = faceMsgs(w).length;
  await w.tick(3000); assert.strictEqual(faceMsgs(w).length, n); assert.strictEqual(w.d.strokes.length, 0); assert.strictEqual(w.d.el('face').textContent, 'Faces: off'); w.clean();
}, { faces: () => [F(600, 300, 100)] });
test('face', 'phone Stop sharing also ends tracking on both sides', async w => {
  await liveFaces(w); w.p.el('jcamStop').onclick(); await w.tick(0); const n = faceMsgs(w).length;
  await w.tick(2000); assert.strictEqual(faceMsgs(w).length, n); assert.strictEqual(w.d.el('face').textContent, 'Faces: off'); assert(w.trackEnds() >= 1); w.clean();
}, { faces: () => [F(600, 300, 100)] });
test('face', 'no timers or peers leak after 3 tracked sessions', async w => {
  await w.ready(); const base = w.timers.size;
  for (let i = 0; i < 3; i++) { await w.request(); await w.allow(); w.pcs.slice(-2).forEach(x => x.state('connected')); await w.tick(1000); w.d.el('stop').onclick(); await w.tick(1000); w.clean(); }
  assert.strictEqual(w.timers.size, base);
}, { faces: () => [F(600, 300, 100)] });
test('face', 'detector unavailable: camera keeps working, status says so', async w => {
  await w.liveSession(); await w.tick(500); assert.strictEqual(w.d.el('face').textContent, 'Faces: unavailable'); assert.strictEqual(w.cam(), 'Camera: LIVE'); assert.strictEqual(w.live(), 1);
});
test('face', 'phone forwards face messages only for the live session', async w => {
  await liveFaces(w); const sid = w.msgs('desk', 'request')[0].sid; w.track.length = 0;
  await w.inject('desk', ROOM + '/c2p', { t: 'face', sid: 'stale', x: .5, y: .5 }); assert.strictEqual(w.track.length, 0);
  await w.inject('desk', ROOM + '/c2p', { t: 'face', sid, x: .25, y: .75 }); assert.deepStrictEqual(w.track.pop(), [.25, .75]);
}, { faces: () => [] });
test('face', 'phone ignores face messages before the camera is connected', async w => {
  await w.ready(); await w.request(); await w.allow(); const sid = w.msgs('desk', 'request')[0].sid;
  await w.inject('desk', ROOM + '/c2p', { t: 'face', sid, x: .3, y: .3 }); assert.strictEqual(w.track.length, 0);
});
test('face', 'phone never gets a camera preview element from tracking (face messages carry numbers only)', async w => {
  await liveFaces(w); for (const m of faceMsgs(w)) assert.deepStrictEqual(Object.keys(m).sort(), ['n', 'sid', 't', 'x', 'y']);
}, { faces: () => [F(600, 300, 100)] });

// the real eye hook from the phone page, run with stubbed face state
function hookWorld(extra = {}) {
  const src = /\/\*JTRACK-BEGIN[\s\S]*?\/\*JTRACK-END\*\//.exec(fs.readFileSync(process.argv[3] || 'phone_phase4_fixed6.html', 'utf8'))[0];
  const c = { window: { ...extra }, current: 'neutral', ptrX: 0, ptrY: 0, ptrUntil: 0, performance: { now: () => 5000 }, clamp: (v, a, b) => Math.max(a, Math.min(b, v)), isFinite, Math };
  vm.runInNewContext('var current="neutral",ptrX=0,ptrY=0,ptrUntil=0;' + src + ';this.get=()=>({ptrX,ptrY,ptrUntil});this.setCur=v=>{current=v};', Object.assign(c, { get: null }));
  return c;
}
test('eyes', 'FIXED direction: upright picture: face on image left -> eyes screen right (+X); face high -> eyes up (-Y); centre = straight; clamped', async () => {
  const c = hookWorld(); c.window.__jTrack(.5, .5); assert.deepStrictEqual([c.get().ptrX, c.get().ptrY], [0, 0]);
  c.window.__jTrack(.9, .5); assert(c.get().ptrX < -.8, 'image right -> eyes left'); c.window.__jTrack(.1, .5); assert(c.get().ptrX > .8, 'image left -> eyes right');
  c.window.__jTrack(.5, .1); assert(c.get().ptrY < -.8, 'face high -> eyes up'); c.window.__jTrack(.5, .9); assert(c.get().ptrY > .8, 'face low -> eyes down');
  c.window.__jTrack(1, 0); assert.deepStrictEqual([c.get().ptrX, c.get().ptrY], [-1, -1]);
  assert.strictEqual(c.get().ptrUntil, 5800);
});
test('eyes', 'renderer convention check: +lookX draws right, +lookY draws down (phone source)', async () => {
  const s = fs.readFileSync(process.argv[3] || 'phone_phase4_fixed6.html', 'utf8');
  assert(/W \/ 2 \+ side \* \(w0 \/ 2 \+ gap \/ 2\) \+ lookX \* u/.test(s) && /H \/ 2 \+ u \* \.08 \+ lookY \* u/.test(s));
});
test('eyes', 'sleeping (Phase 3B STOP) and manual page ignore tracking', async () => {
  const c = hookWorld(); c.setCur('sleeping'); c.window.__jTrack(.9, .1); assert.strictEqual(c.get().ptrUntil, 0);
  const m = hookWorld({ __jmanual: true }); m.window.__jTrack(.9, .1); assert.strictEqual(m.get().ptrUntil, 0);
});
test('eyes', 'junk values ignored; end releases only when tracking was active', async () => {
  const c = hookWorld(); c.window.__jTrack(NaN, .5); assert.strictEqual(c.get().ptrUntil, 0);
  c.window.__jTrackEnd(); assert.strictEqual(c.get().ptrUntil, 0); c.window.__jTrack(.2, .2); c.window.__jTrackEnd(); assert.strictEqual(c.get().ptrUntil, 0);
});

// ---- fixed-version tests: end-to-end direction, orientation, far faces ----
test('face', 'END-TO-END direction: controller coords -> real phone hook (right/left/up/down)', async w => {
  await liveFaces(w); const m = faceMsgs(w).pop();                     // face at x=900,y=100 (size 100) in 1280x720: right and up in the image
  const c = hookWorld(); c.window.__jTrack(m.x, m.y);
  assert(m.x > .7 && m.y < .25, JSON.stringify(m)); assert(c.get().ptrX < 0, 'image right -> eyes left'); assert(c.get().ptrY < 0, 'face high -> eyes up');
}, { faces: () => [F(900, 100, 100)] });
test('face', 'portrait (720x1280) frame: coordinates normalised by the real video size, boxes letterboxed', async w => {
  await liveFaces(w); const m = faceMsgs(w).pop();
  assert(Math.abs(m.x - (100 + 50) / 720) < .01 && Math.abs(m.y - (1000 + 50) / 1280) < .01, JSON.stringify(m)); assert(m.y > .75);
}, { faces: () => [[100, 1000, 100, 100]], dims: () => [720, 1280] });
test('face', 'landscape (1280x720) frame: same face maps to the right normalised value', async w => {
  await liveFaces(w); const m = faceMsgs(w).pop(); assert(Math.abs(m.x - (1000 + 50) / 1280) < .01 && Math.abs(m.y - (100 + 50) / 720) < .01, JSON.stringify(m));
}, { faces: () => [[1000, 100, 100, 100]], dims: () => [1280, 720] });
const R = { at: 1e12 };
test('face', 'orientation change mid-session: tracks reset, no stale target, tracking resumes with new dimensions', async w => {
  R.at = 1e12; await liveFaces(w); assert(Math.abs(faceMsgs(w).pop().x - 650 / 1280) < .01);
  R.at = 0; await w.tick(800); const m = faceMsgs(w).pop(); assert(Math.abs(m.x - 150 / 720) < .01 && Math.abs(m.y - 250 / 1280) < .01, JSON.stringify(m));
  assert.strictEqual(w.d.el('face').textContent, 'Faces: 1 · tracking');
}, { faces: t => t < R.at ? [[600, 300, 100, 100]] : [[100, 200, 100, 100]], dims: t => t < R.at ? [1280, 720] : [720, 1280] });
test('face', 'brief detection dropouts (<=6 frames) keep the target and do not flicker or switch', async w => {
  await liveFaces(w); const before = faceMsgs(w).length; await w.tick(3000);
  assert(faceMsgs(w).length > before); assert(faceMsgs(w).every(m => m.x < .2), 'always the same (left, larger) face');
}, { faces: t => { const k = Math.floor(t / 100) % 5; return k === 0 ? [F(900, 100, 90)] : [F(100, 100, 120), F(900, 100, 90)]; } });
test('face', 'small far face is still tracked alongside a large close one; largest stays CLOSEST', async w => {
  await liveFaces(w); assert.strictEqual(w.d.el('face').textContent, 'Faces: 2 · tracking'); const m = faceMsgs(w).pop(); assert(m.x < .2 && m.n === 2);
}, { faces: () => [F(100, 100, 160), F(1100, 300, 24)] });
// ---- fixed2: validation, false positives, cost ----
const pure = () => { const src = fs.readFileSync(process.argv[2] || 'controller_phase4_fixed6.html', 'utf8');
  const code = /function fromMP[\s\S]*?\nfunction validated/.exec(src)[0].replace(/\nfunction validated$/, '');
  const c = { MIN_SCORE: 0.6, MIN_FACE_PX: 20, Math, isFinite }; vm.runInNewContext(code + ';this.fromMP=fromMP;this.fromNative=fromNative;this.validFace=validFace', c); return c; };
// MediaPipe-style normalised detection of a face box at (x,y,s) px in a WxH frame; rot180 simulates an upside-down stream
const mpDet = (x, y, s, W = 1280, H = 720, score = .9, rot = false) => { let kp = [[.3, .38], [.7, .38], [.5, .58], [.5, .78], [.05, .5], [.95, .5]].map(([a, b]) => ({ x: (x + a * s) / W, y: (y + b * s) / H }));
  if (rot) kp = kp.map(k => ({ x: (2 * (x + s / 2) / W) - k.x, y: (2 * (y + s / 2) / H) - k.y }));
  return { boundingBox: { originX: x, originY: y, width: s, height: s }, categories: [{ score }], keypoints: kp }; };
const cands = (P, dets, W = 1280, H = 720) => P.fromMP({ detections: dets }, W, H);
test('valid', 'a real-looking face (score + eyes/nose/mouth geometry) is accepted', async () => { const P = pure(); assert(P.validFace(cands(P, [mpDet(500, 200, 160)])[0], 1280, 720)); });
test('valid', 'upside-down and sideways-rotated faces are accepted (rotation-invariant geometry)', async () => {
  const P = pure(); assert(P.validFace(cands(P, [mpDet(500, 200, 160, 1280, 720, .9, true)])[0], 1280, 720));
  const c = cands(P, [mpDet(500, 200, 160)])[0]; c.kp = c.kp.map(k => ({ x: 580 + (k.y - 280), y: 280 - (k.x - 580) })); assert(P.validFace(c, 1280, 720)); });
test('valid', 'confidence score is preserved and checked (low score rejected even with perfect geometry)', async () => {
  const P = pure(), c = cands(P, [mpDet(500, 200, 160, 1280, 720, .45)])[0]; assert.strictEqual(c.score, .45); assert(!P.validFace(c, 1280, 720)); });
test('valid', 'chest/clothing/window style detections are rejected: no landmarks, scattered landmarks, flat geometry, wrong aspect, tiny', async () => {
  const P = pure(), ok = () => cands(P, [mpDet(500, 200, 160)])[0], bad = [];
  let c = ok(); c.kp = []; bad.push(c);                                                      // box with no landmarks
  c = ok(); c.kp = [{ x: 510, y: 210 }, { x: 640, y: 215 }, { x: 520, y: 340 }, { x: 650, y: 330 }, { x: 0, y: 0 }, { x: 1, y: 1 }]; bad.push(c);   // scattered
  c = ok(); c.kp = c.kp.map((k, i) => i < 4 ? { x: k.x, y: 280 } : k); bad.push(c);          // all on one line
  c = ok(); c.kp[2] = { x: 500 + 160 * .9, y: 200 + 160 * .6 }; bad.push(c);                 // nose far off the centre line
  c = ok(); c.kp[2] = { x: 580, y: 200 + 160 * .95 }; bad.push(c);                           // nose below the mouth
  c = ok(); c.kp = c.kp.map(k => ({ x: k.x + 400, y: k.y })); bad.push(c);                   // landmarks outside the box
  c = ok(); c.w = 400; bad.push(c);                                                          // wide torso-like box
  c = cands(P, [mpDet(500, 200, 8)])[0]; bad.push(c);                                        // noise-sized
  bad.forEach((b, i) => assert(!P.validFace(b, 1280, 720), 'should reject #' + i)); });
test('valid', 'native fallback detector: boxes without eye/nose/mouth landmarks are rejected', async () => {
  const P = pure(); assert(!P.validFace(P.fromNative([{ boundingBox: { x: 500, y: 200, width: 160, height: 160 } }])[0], 1280, 720)); });
test('face', 'false detections (no landmarks) never get a rectangle, never count, never become CLOSEST', async w => {
  await liveFaces(w); await w.tick(1000); assert.strictEqual(w.d.el('face').textContent, 'Faces: 1 · tracking'); assert(faceMsgs(w).every(m => m.x < .2 && m.n === 1), 'only the real small face is followed');
  assert.strictEqual(w.d.strokes.length, 1); }, { faces: () => [[100, 100, 90, 90], [500, 150, 400, 400, true], [900, 300, 120, 120, true]] });
test('face', 'a one-frame false detection is never shown or sent (needs 2 consecutive confirmations)', async w => {
  await liveFaces(w); assert(faceMsgs(w).every(m => m.x < .3), 'the 1-frame ghost on the right is never followed'); },
  { faces: t => { const k = Math.floor(t / 100); return k === 3 ? [F(100, 100, 100), F(1000, 300, 200)] : [F(100, 100, 100)]; } });
test('face', 'two real faces + one false box: both real faces tracked, larger real face is CLOSEST, false big box ignored', async w => {
  await liveFaces(w); assert.strictEqual(w.d.el('face').textContent, 'Faces: 2 · tracking'); const m = faceMsgs(w).pop(); assert(m.x > .6, 'larger real face on the right'); },
  { faces: () => [F(100, 100, 80), F(900, 100, 140), [400, 100, 450, 450, true]] });
test('face', 'switching still works with validated faces only', async w => {
  T.at = 1e12; await liveFaces(w); assert(faceMsgs(w).pop().x < .2); T.at = 0; await w.tick(1500); assert(faceMsgs(w).pop().x > .6); },
  { faces: t => t < T.at ? [F(100, 100, 100), F(900, 100, 80), [300, 100, 500, 500, true]] : [F(100, 100, 100), F(900, 100, 150), [300, 100, 500, 500, true]] });
test('cost', 'per-step JS cost (validation + tracking + drawing, simulated; NOT model inference) stays tiny', async () => {
  const P = pure(), ds = [0, 1, 2, 3, 4, 5, 6, 7].map(i => mpDet(50 + i * 140, 100, 100 + i * 5)); const t0 = process.hrtime.bigint();
  for (let i = 0; i < 2000; i++) cands(P, ds).forEach(c => P.validFace(c, 1280, 720)); const ms = Number(process.hrtime.bigint() - t0) / 1e6 / 2000;
  console.log('     (8 faces validate: ' + ms.toFixed(4) + ' ms/step in Node)'); assert(ms < 1, ms + ' ms'); });
test('cost', 'detector wrapper does exactly one inference per step; tile/canvas pass and IoU merge are gone', async () => {
  const s = fs.readFileSync(process.argv[2] || 'controller_phase4_fixed6.html', 'utf8'); assert(!/createElement\('canvas'\)/.test(s) && !/mergeBoxes/.test(s));
  assert((s.match(/detectForVideo\(/g) || []).length === 1 && /MIN_SCORE=0\.6/.test(s) && /CONFIRM=2/.test(s)); });

// ---- fixed6: long-distance detection (SIMULATED model; real-iPhone range is NOT measured here) ----
const msPure = () => { const src = fs.readFileSync(process.argv[2] || 'controller_phase4_fixed6.html', 'utf8');
  const code = /\/\*MS-BEGIN[\s\S]*?\/\*MS-END\*\//.exec(src)[0] + '\n' + /function fromMP[\s\S]*?\nfunction validated/.exec(src)[0].replace(/\nfunction validated$/, '');
  const c = { MIN_SCORE: 0.6, MIN_FACE_PX: 20, Math, isFinite }; vm.runInNewContext(code + ';this.tileRects=tileRects;this.roiRect=roiRect;this.msStep=msStep;this.cropToFull=cropToFull;this.fromMP=fromMP;this.validFace=validFace', c); return c; };
// stand-in for BlazeFace: sees a face only if it spans >= 10 px of the 128px model input (longest source side is scaled to 128)
const simDetect = (face, W, H, rect) => { const r = rect || { x: 0, y: 0, w: W, h: H }, k = 128 / Math.max(r.w, r.h);
  if (face.s * k < 10 || face.x < r.x || face.y < r.y || face.x + face.s > r.x + r.w || face.y + face.s > r.y + r.h) return [];
  return [mpDet(face.x - r.x, face.y - r.y, face.s, r.w, r.h)]; };
const simRun = (P, face, W, H) => rect => P.fromMP({ detections: simDetect(face, W, H, rect) }, rect.w, rect.h).map(c => P.cropToFull(c, rect)).filter(c => P.validFace(c, W, H)).map(c => ({ x: c.x, y: c.y, w: c.w, h: c.h }));
test('range', 'tiles cover the whole frame (landscape + portrait), stay in bounds, 6 tiles max', async () => { const P = msPure();
  for (const [W, H] of [[1280, 720], [720, 1280], [1920, 1080], [640, 480]]) { const T = P.tileRects(W, H); assert(T.length <= 6, W + 'x' + H + ' ' + T.length);
    T.forEach(r => assert(r.x >= 0 && r.y >= 0 && r.x + r.w <= W && r.y + r.h <= H));
    for (let x = 0; x < W; x += 7) for (let y = 0; y < H; y += 7) assert(T.some(r => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h), 'gap at ' + x + ',' + y); } });
test('range', 'ROI crop stays inside the frame and follows the hint', async () => { const P = msPure(), r = P.roiRect({ cx: 5, cy: 715, w: 30, h: 30 }, 1280, 720);
  assert(r.x === 0 && r.y + r.h === 720 && r.w === 240); });
test('range', 'SIM: 40px face at 1280x720 is missed by the full frame but found by scan tiles, then locked by ROI every step', async () => { const P = msPure(), face = { x: 700, y: 300, s: 40 };
  assert.strictEqual(simDetect(face, 1280, 720, null).length, 0, 'full frame alone cannot see it'); const ms = { i: 0, h: 0, hints: [] }, run = simRun(P, face, 1280, 720);
  let first = -1; for (let i = 0; i < 6 && first < 0; i++) if (P.msStep(ms, 1280, 720, [], run).length) first = i;
  assert(first >= 0, 'found within one scan cycle (<= 6 steps)');
  for (let i = 0; i < 30; i++) { const f = P.msStep(ms, 1280, 720, [], run); assert.strictEqual(f.length, 1, 'ROI lock step ' + i); assert(Math.abs(f[0].x - 700) < 1.5 && Math.abs(f[0].y - 300) < 1.5 && Math.abs(f[0].w - 40) < 1.5); } });
test('range', 'SIM: smallest face found, full frame vs scan+ROI (documented simulated gain)', async () => { const P = msPure(); let minFull = 0, minMs = 0;
  for (let s = 100; s >= 10; s--) { const face = { x: 500, y: 250, s }; if (simDetect(face, 1280, 720, null).length) minFull = s;
    const ms = { i: 0, h: 0, hints: [] }, run = simRun(P, face, 1280, 720); let hit = 0; for (let i = 0; i < 12; i++) hit += P.msStep(ms, 1280, 720, [], run).length; if (hit >= 6) minMs = s; }
  console.log('     (simulated model: smallest face full-frame=' + minFull + 'px, with scan/ROI=' + minMs + 'px)'); assert(minMs < minFull * .6); });
test('range', 'no extra pass while the full frame already sees a face (cost stays 1 inference)', async () => { const P = msPure(); let calls = 0;
  P.msStep({ i: 0, h: 0, hints: [] }, 1280, 720, [{ x: 1, y: 1, w: 100, h: 100 }], () => { calls++; return []; }); assert.strictEqual(calls, 0); });
test('range', 'lost distant face: hint expires after 8 misses and scanning resumes', async () => { const P = msPure(), ms = { i: 0, h: 0, hints: [{ cx: 500, cy: 300, w: 40, h: 40, ttl: 8 }] }, rects = [];
  for (let i = 0; i < 12; i++) P.msStep(ms, 1280, 720, [], r => { rects.push(r); return []; });
  assert(rects.slice(0, 8).every(r => r.w === 240) && rects[8].w === 446 && ms.hints.length === 0, JSON.stringify(rects.map(r => r.w))); });
test('range', 'false-positive guard still applies to crops: hoodie/wall/no-landmark crop detections are rejected', async () => { const P = msPure(), rect = { x: 400, y: 200, w: 446, h: 446 };
  const mk = f => P.cropToFull(P.fromMP({ detections: [f] }, rect.w, rect.h)[0], rect);
  const good = mk(mpDet(100, 100, 60, rect.w, rect.h)); assert(P.validFace(good, 1280, 720));
  const noKp = mk(mpDet(100, 100, 60, rect.w, rect.h)); noKp.kp = []; assert(!P.validFace(noKp, 1280, 720));
  const lowS = mk(mpDet(100, 100, 60, rect.w, rect.h, .5)); assert(!P.validFace(lowS, 1280, 720));
  const flat = mk(mpDet(100, 100, 60, rect.w, rect.h)); flat.kp = flat.kp.map((k, i) => i < 4 ? { x: k.x, y: flat.y + 30 } : k); assert(!P.validFace(flat, 1280, 720));
  const wide = mk(mpDet(100, 100, 60, rect.w, rect.h)); wide.w = 160; assert(!P.validFace(wide, 1280, 720)); });
test('range', 'model, library and wasm unchanged and consistent; single model call site; scoring thresholds untouched', async () => { const s = fs.readFileSync(process.argv[2] || 'controller_phase4_fixed6.html', 'utf8');
  assert(/tasks-vision@0\.10\.21'/.test(s) && /blaze_face_short_range\.tflite/.test(s) && /MIN_SCORE=0\.6/.test(s) && /CONFIRM=2/.test(s) && /MIN_FACE_PX=20/.test(s) && (s.match(/detectForVideo\(/g) || []).length === 1); });
test('range', 'JS cost of scan/ROI bookkeeping + validation per step (simulated; NOT model inference)', async () => { const P = msPure(), face = { x: 700, y: 300, s: 40 }, run = simRun(P, face, 1280, 720), ms = { i: 0, h: 0, hints: [] };
  const t0 = process.hrtime.bigint(); for (let i = 0; i < 5000; i++) P.msStep(ms, 1280, 720, [], run); const m = Number(process.hrtime.bigint() - t0) / 1e6 / 5000;
  console.log('     (msStep+validate: ' + m.toFixed(4) + ' ms/step in Node; real cost = one extra 128px BlazeFace inference only when no face is visible)'); assert(m < 1); });

// ---- fixed6b: a detected face counts as an interaction (keeps her awake) ----
test('awake', 'every face update restarts the idle timer (noteFace); none when sleeping/manual/junk', async () => { let n = 0;
    const mk = (cur, extra) => { let k = 0; const w = { window: { ...extra }, noteFace: () => { k++; }, performance: { now: () => 5000 }, clamp: (v, a, b) => Math.max(a, Math.min(b, v)), isFinite, Math };
    const src = /\/\*JTRACK-BEGIN[\s\S]*?\/\*JTRACK-END\*\//.exec(fs.readFileSync(process.argv[3] || 'phone_phase4_fixed6.html', 'utf8'))[0];
    vm.runInNewContext('var current="' + cur + '",ptrX=0,ptrY=0,ptrUntil=0;' + src, w); return { w, k: () => k }; };
  const a = mk('neutral', {}); a.w.window.__jTrack(.3, .4); a.w.window.__jTrack(.6, .5); assert.strictEqual(a.k(), 2);
  const b = mk('sleeping', {}); b.w.window.__jTrack(.3, .4); assert.strictEqual(b.k(), 0, 'sleeping (STOP) is not woken by tracking');
  const m = mk('neutral', { __jmanual: true }); m.w.window.__jTrack(.3, .4); assert.strictEqual(m.k(), 0);
  const j = mk('neutral', {}); j.w.window.__jTrack(NaN, .4); assert.strictEqual(j.k(), 0, 'junk is not an interaction'); });
test('awake', 'idle timers unchanged (40s sleepy / 70s sleeping) and noteActive is what resets them', async () => { const s = fs.readFileSync(process.argv[3] || 'phone_phase4_fixed6.html', 'utf8');
  assert(/IDLE_SLEEPY = 40000, IDLE_SLEEP = 70000/.test(s) && /function noteActive\(\) \{[\s\S]*?lastActive = Date\.now\(\)/.test(s)); });

// ---- fixed6: face = interaction for the sleepy/sleeping timers (SIMULATED page state; not tested on a real iPhone) ----
function faceWorld(st) { const src = /\/\*NOTEFACE-BEGIN\*\/[\s\S]*?\/\*NOTEFACE-END\*\//.exec(fs.readFileSync(process.argv[3] || 'phone_phase4_fixed6.html', 'utf8'))[0];
  const c = { Date, clearTimeout, setMood: m => { c.current = m; c.moods.push(m); }, restMood: () => 'neutral', restNeutral: false, demo: false, moods: [], sleepGuard: 0, autoStage: 0, current: 'neutral', wakeT: 0, talking: false, busy: false, lastActive: 0 }; Object.assign(c, st);
  vm.runInNewContext(src + ';this.f=noteFace', c); return c; }
test('sleep', 'awake: a visible face restarts the idle timers (lastActive refreshed)', async () => { const c = faceWorld({}); c.f(); assert(Date.now() - c.lastActive < 50 && c.autoStage === 0); });
test('sleep', 'sleepy: a face ends sleepy quietly (back to rest mood, no startle) and restarts timers', async () => { const c = faceWorld({ autoStage: 1, current: 'sleepy' }); c.f();
  assert.strictEqual(c.autoStage, 0); assert.deepStrictEqual(c.moods, ['neutral']); assert(Date.now() - c.lastActive < 50); });
test('sleep', 'asleep: a face does NOT wake her and does not refresh the timers', async () => { const c = faceWorld({ autoStage: 2, current: 'sleeping' }); c.f();
  assert.strictEqual(c.autoStage, 2); assert.strictEqual(c.current, 'sleeping'); assert.strictEqual(c.lastActive, 0); assert.deepStrictEqual(c.moods, []); });
test('sleep', 'STOP/sleeping mood without auto stage also ignores faces; STOP guard window ignores faces', async () => { let c = faceWorld({ current: 'sleeping' }); c.f(); assert.strictEqual(c.lastActive, 0);
  c = faceWorld({ sleepGuard: Date.now() + 1000 }); c.f(); assert.strictEqual(c.lastActive, 0); });
test('sleep', 'face tracking hook calls noteFace (not noteActive) and sleeping hook still ignores eyes', async () => { let n = 0; const c = hookWorld(); c.noteFace = () => n++; c.window.__jTrack(.5, .5); assert.strictEqual(n, 1);
  const s = fs.readFileSync(process.argv[3] || 'phone_phase4_fixed6.html', 'utf8'); assert(!/noteActive\(\);\s*\/\/ a visible face/.test(s));
  // touch / key still wake via noteActive; the sleepy timer still runs when no face is seen
  assert(/addEventListener\(ev, noteActive, true\)/.test(s) && /IDLE_SLEEPY = 40000, IDLE_SLEEP = 70000/.test(s)); });

// ---- fixed6: resting face = smile, neutral only after 30s idle, mic no longer forces curious (SIMULATED page logic) ----
const phoneSrc = () => fs.readFileSync(process.argv[3] || 'phone_phase4_fixed6.html', 'utf8');
test('rest', 'opening the mic no longer sets curious; rest mood is smile when recently active, neutral after 30s', async () => { const s = phoneSrc();
  assert(/function listenCue\(\) \{ \/\*/.test(s) && !/setMood\('curious'\); listenCued = true/.test(s));
  const code = /function restMood\(\)[^\n]*/.exec(s)[0], c = { Date, REST_NEUTRAL_MS: 30000, lastActive: Date.now() }; vm.runInNewContext(code + '\n;this.r=restMood', c);
  assert.strictEqual(c.r(), 'smile'); c.lastActive = Date.now() - 31000; assert.strictEqual(c.r(), 'neutral'); });
test('rest', 'startup mood is smile; 30s idle timer goes smile->neutral (before the 40s sleepy rule); interaction/face restore smile', async () => { const s = phoneSrc();
  assert(/resize\(\);\s*setMood\('smile'\);/.test(s) && /idle > REST_NEUTRAL_MS && autoStage === 0 && current === 'smile'/.test(s));
  assert(/IDLE_SLEEPY = 40000, IDLE_SLEEP = 70000/.test(s) && /REST_NEUTRAL_MS = 30000/.test(s));
  const c = faceWorld({ restNeutral: true, current: 'neutral' }); c.f(); assert.strictEqual(c.current, 'smile'); assert.strictEqual(c.restNeutral, false);
  const d = faceWorld({ restNeutral: false, current: 'neutral' }); d.f(); assert.deepStrictEqual(d.moods, [], 'a deliberate neutral is not overwritten');
  const e = faceWorld({ restNeutral: true, current: 'neutral', autoStage: 2 }); e.f(); assert.deepStrictEqual(e.moods, [], 'asleep: still no wake'); });


// ---- fixed6: camera bar folds into a small corner circle after 3 s; tapping the circle stops sharing ----
const barCls = w => w.p.el('jcamBar').className;
test('mini', 'bar is full size at first, becomes the small circle after 3 s (not earlier)', async w => {
  await w.liveSession(); assert.strictEqual(barCls(w), ''); await w.tick(2800); assert.strictEqual(barCls(w), ''); await w.tick(300); assert.strictEqual(barCls(w), 'mini'); assert(w.bar(), 'still shown'); assert.strictEqual(w.live(), 1, 'camera still running');
});
test('mini', 'tapping the small circle stops sharing, releases camera, notifies desktop', async w => {
  await w.liveSession(); await w.tick(3200); w.p.el('jcamBar').onclick(); await w.tick(0); w.clean(); assert.strictEqual(w.cam(), 'Camera: stopped on phone'); assert.strictEqual(barCls(w), '');
});
test('mini', 'tapping the bar before it has shrunk does nothing (only the Stop sharing button works)', async w => {
  await w.liveSession(); await w.tick(1000); w.p.el('jcamBar').onclick(); await w.tick(0); assert.strictEqual(w.live(), 1); assert(w.bar());
});
test('mini', 'new session starts full size again; stopping before 3 s leaves no timer behind', async w => {
  await w.ready(); const base = w.timers.size;
  await w.request(); await w.allow(); w.pcs.slice(-2).forEach(x => x.state('connected')); await w.tick(1000); w.d.el('stop').onclick(); await w.tick(0); w.clean(); assert.strictEqual(barCls(w), '');
  assert.strictEqual(w.timers.size, base, 'timers leaked');
  await w.request(); await w.allow(); await w.tick(3200); assert.strictEqual(barCls(w), 'mini'); w.d.el('stop').onclick(); await w.tick(0); assert.strictEqual(barCls(w), '');
  await w.request(); await w.allow(); assert.strictEqual(barCls(w), '', 'fresh session is full size');
});

(async () => {
  console.log('JASMN Phase 3A-2 + Phase 4 simulated tests (Node ' + process.version + ')');
  let fail = 0;
  for (const [i, t] of tests.entries()) {
    unhandled = []; let err = null;
    try { await t.fn(world(t.opts)); await flush(); } catch (e) { err = e; }
    if (err) fail++;
    console.log(`${err ? 'FAIL' : 'PASS'} ${String(i + 1).padStart(2, '0')} [${t.group}] ${t.name}`);
    if (err) console.log('     -> ' + err.message.split('\n')[0]);
    for (const u of unhandled) console.log('     note: unhandled promise rejection: ' + u);
  }
  console.log(`\nTOTAL ${tests.length}  PASS ${tests.length - fail}  FAIL ${fail}`);
  process.exitCode = fail ? 1 : 0;
})();
