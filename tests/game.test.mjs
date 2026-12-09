import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// Exercise the actual inline game without an MQTT connection or browser install.
// `globals` replaces parts of the page's environment, such as the relay or the clock.
async function game(globals = {}) {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const source = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1]
    .replace(/\nrender\(\);\s*$/, '');
  const nodes = new Map();
  const document = { activeElement: null, querySelector: selector => nodes.get(selector) ?? null };
  const node = (id, attributes = '') => ({
    id, value: '', textContent: '', disabled: false,
    dataset: { round: attributes.match(/data-round="([^"]*)"/)?.[1] },
    selectionStart: 0, selectionEnd: 0,
    classList: { toggle() {} },
    focus() { document.activeElement = this; },
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
  });
  const app = node('app');
  Object.defineProperty(app, 'innerHTML', {
    set(markup) {
      nodes.clear();
      nodes.set('#app', app);
      for (const match of markup.matchAll(/<[^>]*\bid="([^"]+)"[^>]*>/g)) {
        nodes.set('#' + match[1], node(match[1], match[0]));
      }
    },
  });
  nodes.set('#app', app);
  const storage = { getItem() { return null; }, setItem() {} };
  const context = vm.createContext({
    document, crypto: webcrypto, TextEncoder, URLSearchParams, btoa, atob,
    sessionStorage: storage, localStorage: storage,
    location: { hash: '', search: '?local', origin: 'http://localhost', pathname: '/' },
    history: { replaceState() {} }, addEventListener() {},
    setTimeout() { return 1; }, clearTimeout() {}, setInterval() { return 1; }, clearInterval() {},
    ...globals,
  });
  vm.runInContext(source + '\n;globalThis.api={Host,identity,onState,finalStandings,scorecardText,getId:()=>ME,setRoom:code=>view.joinCode=code};', context);
  await context.api.identity;
  return { ...context.api, nodes, document, page: context };  // `page` holds the script's top-level functions
}

test('another player submitting preserves an unfinished guess and its caret', async () => {
  const g = await game();
  g.setRoom('ABCD');
  const player = { id: g.getId(), name: 'Ian', score: 0, online: true, guessed: false, last: 0 };
  const other = { ...player, id: 'b'.repeat(32), name: 'Guest' };
  const state = { code: 'ABCD', host: other.id, phase: 'question', players: [player, other],
    round: 1, total: 8, q: 'How many?', msLeft: 30000, reveal: null, v: 1 };
  g.onState(state);
  const input = g.nodes.get('#guess');
  input.value = '12,345';
  input.focus();
  input.setSelectionRange(2, 4);
  g.onState({ ...state, v: 2, players: [player, { ...other, guessed: true }] });
  const replacement = g.nodes.get('#guess');
  assert.equal(replacement.value, '12,345');
  assert.equal(g.document.activeElement, replacement);
  assert.equal(replacement.selectionStart, 2);
  assert.equal(replacement.selectionEnd, 4);

  g.onState({ ...state, round: 2, v: 3 });
  assert.equal(g.nodes.get('#guess').value, '', 'a new round must start with an empty guess');
});

test('the host rejects guesses after the deadline even if its timer was delayed', async () => {
  const { Host, getId } = await game();
  Host.s = { phase: 'question', players: [{ id: getId(), guessed: false }] };
  Host.deadline = Date.now() - 1;
  Host.guesses = {};
  let revealed = false;
  Host.doReveal = () => { revealed = true; };
  Host.guess(getId(), 42);
  assert.equal(revealed, true);
  assert.equal(Object.keys(Host.guesses).length, 0);
});

// The game on two fake public relays and a fake clock. A relay in `down` never answers; `rooms` maps a relay to the
// code of the room that is open on it.
const EMQX = 'broker.emqx.io', HIVEMQ = 'broker.hivemq.com';
async function onRelays({ down = [], rooms = {} } = {}) {
  let now = 0, nextTimer = 1;
  const timers = new Map();
  const setTimeout = (fn, ms = 0) => { timers.set(nextTimer, { fn, at: now + ms }); return nextTimer++; };
  // Move the clock on, running timers as they come due and letting the page's promises settle in between.
  async function wait(ms) {
    const until = now + ms;
    for (;;) {
      await new Promise(resolve => setImmediate(resolve));
      const [id, due] = [...timers].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0] ?? [];
      if (!due) break;
      timers.delete(id);
      now = due.at;
      due.fn();
    }
    now = until;
  }
  const clients = [], misuse = [];
  const retained = new Map(Object.entries(rooms).map(([host, code]) => [`${host} ballpark-ia/v1/${code}/alive`, 'h'.repeat(32)]));
  class Client {
    constructor(url) {
      this.host = new URL(url).hostname;
      this.ended = false;
      this.listeners = [];
      this.topics = new Set();
      this.published = [];
      clients.push(this);
      if (!down.includes(this.host)) setTimeout(() => this.emit('connect'));
    }
    on(type, fn) { this.listeners.push({ type, fn }); }
    once(type, fn) { this.listeners.push({ type, fn, once: true }); }
    removeAllListeners(type) { this.listeners = this.listeners.filter(l => l.type !== type); }
    emit(type, ...args) {
      if (this.ended) return;
      for (const l of this.listeners.filter(l => l.type === type)) {
        if (l.once) this.listeners.splice(this.listeners.indexOf(l), 1);
        l.fn(...args);
      }
    }
    usable(action) {  // after end(), mqtt.js reports these as an "error" event that nothing on the page handles
      if (this.ended) misuse.push(`${action} on ${this.host} after closing it`);
      return !this.ended;
    }
    subscribe(topics) {
      if (!this.usable('subscribe')) return;
      for (const topic of [topics].flat()) {
        this.topics.add(topic);
        const payload = retained.get(`${this.host} ${topic}`);
        if (payload) setTimeout(() => this.topics.has(topic) && this.emit('message', topic, Buffer.from(payload)));
      }
    }
    unsubscribe(topic) { if (this.usable('unsubscribe')) this.topics.delete(topic); }
    publish(topic, payload, { retain } = {}) {
      if (!this.usable('publish')) return;
      this.published.push(topic);
      if (retain) payload.length ? retained.set(`${this.host} ${topic}`, payload) : retained.delete(`${this.host} ${topic}`);
    }
    end() { this.ended = true; }
  }
  const g = await game({
    location: { hash: '', search: '', origin: 'https://example.test', pathname: '/' },
    mqtt: { connect: url => new Client(url) },
    setTimeout, clearTimeout: id => timers.delete(id),
  });
  const open = () => clients.filter(c => !c.ended).map(c => c.host);
  return { ...g, clients, retained, misuse, wait, open };
}
// Watch a promise without awaiting it, so a test can check whether it has settled by a given time.
function outcome(promise) {
  const result = { settled: false };
  promise.then(value => Object.assign(result, { settled: true, value }),
    error => Object.assign(result, { settled: true, error }));
  return result;
}
const player = { state() {}, dm() {}, gone() {} };

test('a player finds the room on whichever relay the host opened it on', async () => {
  for (const [where, relays] of [
    ['the first relay', { rooms: { [EMQX]: 'ABCD' } }],
    ['the second relay', { rooms: { [HIVEMQ]: 'ABCD' } }],
    ['the second relay while the first is down', { down: [EMQX], rooms: { [HIVEMQ]: 'ABCD' } }],
  ]) {
    const g = await onRelays(relays);
    const joined = outcome(g.page.openClient('ABCD', player));
    await g.wait(1000);
    assert.equal(joined.error, undefined, where);
    assert.equal(joined.settled, true, `joined within a second on ${where}`);
    joined.value.send({ t: 'join' });
    const host = Object.keys(relays.rooms)[0];
    assert.deepEqual(g.clients.filter(c => c.published.length).map(c => c.host), [host], `talks to the host on ${where}`);
    await g.wait(12000);
    assert.deepEqual(g.open(), [host], `no other connection is left open (${where})`);
    assert.deepEqual(g.misuse, []);
  }
});

test("a player is told whether the relays don't have the room or can't be reached", async () => {
  for (const [why, relays, wait, type] of [
    ['wrong code', {}, 5000, 'not-found'],
    ['no relay answers', { down: [EMQX, HIVEMQ] }, 12000, 'timeout'],
  ]) {
    const g = await onRelays(relays);
    const joined = outcome(g.page.openClient('ABCD', player));
    await g.wait(wait);
    assert.equal(joined.error?.type, type, why);
    assert.deepEqual(g.clients.map(c => c.host), [EMQX, HIVEMQ], `both relays were tried (${why})`);
    assert.deepEqual(g.open(), [], `no connection is left open (${why})`);
    assert.deepEqual(g.misuse, []);
  }
});

test('the host opens its room on the first relay that answers', async () => {
  for (const [down, expected, within] of [[[], EMQX, 2000], [[EMQX], HIVEMQ, 5000], [[EMQX, HIVEMQ], null, 15000]]) {
    const g = await onRelays({ down });
    const opened = outcome(g.page.openHost('ABCD', () => {}));
    await g.wait(within);  // including the 1.5 s check that the code isn't taken
    assert.equal(opened.settled, true, `settled within ${within / 1000} s`);
    if (expected) {
      assert.equal(opened.error, undefined);
      assert.equal(g.retained.get(`${expected} ballpark-ia/v1/ABCD/alive`), g.getId(), `the room is on ${expected}`);
    } else {
      assert.equal(opened.error?.type, 'timeout', 'no relay answers');
    }
    assert.deepEqual(g.clients.map(c => c.host), [EMQX, HIVEMQ].slice(0, down.length + 1), 'relays are tried in order');
    await g.wait(15000);
    assert.deepEqual(g.open(), expected ? [expected] : [], 'only the room connection is left open');
    assert.deepEqual(g.misuse, []);
  }
});

test('an on-time guess is accepted once', async () => {
  const { Host, getId } = await game();
  Host.s = { phase: 'question', players: [{ id: getId(), guessed: false }] };
  Host.deadline = Date.now() + 30000;
  Host.guesses = {};
  Host.push = () => {};
  Host.maybeReveal = () => {};
  Host.guess(getId(), 42);
  Host.guess(getId(), 99);
  assert.equal(Host.guesses[getId()], 42);
  assert.equal(Host.s.players[0].guessed, true);
});

for (const total of [4, 8, 12]) {
  test(`a ${total}-round match ends on time and retains its length for a rematch`, async () => {
    const { Host } = await game();
    Host.s = { phase: 'lobby', round: 0, total: 8, players: [{ online: true }, { online: true }] };
    const broadcasts = [];
    Host.push = () => broadcasts.push(Host.s.total);
    Host.setRounds(99);
    assert.deepEqual(broadcasts, []);
    Host.setRounds(total);
    assert.deepEqual(broadcasts, total === 8 ? [] : [total]);
    Host.begin();
    assert.equal(Host.deck.length, total);
    assert.equal(new Set(Host.deck.map(item => item.q)).size, total);
    Host.setRounds(total === 4 ? 8 : 4);
    for (let round = 1; round <= total; round++) {
      assert.equal(Host.s.phase, 'question');
      assert.equal(Host.s.round, round);
      Host.doReveal();
      Host.next();
    }
    assert.equal(Host.s.phase, 'final');
    Host.begin();
    assert.equal(Host.s.round, 1);
    assert.equal(Host.deck.length, total);
  });
}

test('final scorecards preserve ties, skip tied places, and keep each player on one line', async () => {
  const { finalStandings, scorecardText } = await game();
  const players = [
    { name: 'Kai', score: 2 }, { name: 'Zoë', score: 7 },
    { name: 'Guest\nTwo', score: 7 }, { name: 'Lee', score: 0 },
  ];
  const ranked = finalStandings(players);
  assert.equal(scorecardText(ranked, 4),
    'Ballpark final standings\n4 rounds\n\n1. Zoë — 7 pts\n1. Guest Two — 7 pts\n3. Kai — 2 pts\n4. Lee — 0 pts\n');
  assert.equal(players[0].name, 'Kai', 'rendering the standings leaves the game roster in join order');
});
