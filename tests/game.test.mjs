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
  vm.runInContext(source + '\n;globalThis.api={Host,identity,onState,finalStandings,scorecardText,joinGame,render,seal,' +
    'getId:()=>ME,getView:()=>view,getPub:()=>pub,setRoom:code=>view.joinCode=code};', context);
  await context.api.identity;
  return { ...context.api, nodes, document };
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

// A fake MQTT relay and clock, so a test can see which connections and timers
// each join attempt leaves running. The relay reports a live room for any code.
function relay({ connects = true } = {}) {
  const clients = [];
  const timers = new Map();
  const listeners = [];
  let nextTimer = 1;
  class Client {
    constructor() {
      this.handlers = {};
      this.ended = false;
      clients.push(this);
      if (connects) queueMicrotask(() => this.emit('connect'));
    }
    on(event, fn) { (this.handlers[event] ??= []).push(fn); }
    once(event, fn) { this.on(event, fn); }
    emit(event, ...args) { for (const fn of this.handlers[event] ?? []) fn(...args); }
    removeAllListeners(event) { delete this.handlers[event]; }
    subscribe(topics) {
      for (const topic of [topics].flat()) {
        if (topic.endsWith('/alive')) queueMicrotask(() => this.emit('message', topic, Buffer.from('f'.repeat(32))));
      }
    }
    unsubscribe() {}
    publish() {}
    end() { this.ended = true; }
  }
  const schedule = repeat => (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms, repeat }); return id; };
  return {
    clients, listeners,
    globals: {
      location: { hash: '', search: '', origin: 'https://example.test', pathname: '/' },
      mqtt: { connect: () => new Client() },
      setTimeout: schedule(false), setInterval: schedule(true),
      clearTimeout: id => timers.delete(id), clearInterval: id => timers.delete(id),
      addEventListener: (type, fn) => listeners.push({ type, fn }),
    },
    running: ms => [...timers.values()].filter(timer => timer.ms === ms).length,
    fire(ms) {
      for (const [id, timer] of [...timers]) {
        if (timer.ms !== ms || !timers.has(id)) continue;
        if (!timer.repeat) timers.delete(id);
        timer.fn();
      }
    },
  };
}
const send = (client, topic, body) => client.emit('message', topic, Buffer.from(JSON.stringify(body)));
async function until(check) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(check(), 'timed out waiting for the page');
}
function join(g, code) {
  g.render();  // the home screen, with its name and code inputs
  g.nodes.get('#name').value = 'Ian';
  g.nodes.get('#code').value = code;
  return g.joinGame();
}

test('giving up on a host that never answers closes the connection and stops its timers', async () => {
  const r = relay();
  const g = await game(r.globals);
  await join(g, 'ABCD');
  assert.equal(r.running(5000), 1, 'a heartbeat runs while waiting for the host');
  r.fire(15000);
  assert.equal(g.getView().screen, 'home');
  assert.match(g.getView().error, /didn't respond/);
  assert.equal(r.clients[0].ended, true, 'the relay connection is closed');
  assert.equal(r.running(3000) + r.running(5000), 0, 'no join retries or heartbeats are left running');
});

test('joining again after a full room leaves only the new attempt running', async () => {
  const r = relay();
  const g = await game(r.globals);
  await join(g, 'FULL');
  // The host lists the room without us, then says it is full. The page's own key stands in for the
  // host's: a player pins whichever key signs the room's first state.
  const host = g.getId();
  const guest = { id: 'b'.repeat(32), name: 'Guest', score: 0, online: true, guessed: false, last: 0 };
  send(r.clients[0], 'ballpark-ia/v1/FULL/state', await g.seal({
    code: 'FULL', host, phase: 'lobby', players: [guest], round: 0, total: 8, q: null, msLeft: 0, reveal: null, v: 1,
  }));
  await until(() => g.getPub()?.code === 'FULL');
  send(r.clients[0], `ballpark-ia/v1/FULL/dm/${host}`, await g.seal({ t: 'full', to: host, room: 'FULL' }));
  await until(() => g.getView().screen === 'home');
  assert.match(g.getView().error, /full/);

  await join(g, 'ABCD');
  assert.equal(r.clients.length, 2);
  assert.equal(r.clients[0].ended, true, "the full room's connection is closed");
  assert.equal(r.running(5000), 1, 'one heartbeat');
  assert.equal(r.running(3000), 1, 'one join retry loop');
  assert.equal(r.running(15000), 1, "one give-up timer, so the first attempt's can't end this one");
  assert.equal(r.listeners.filter(l => l.type === 'pagehide').length, 1, 'one pagehide handler');
});

test('a relay connection that never opens is closed when the join gives up', async () => {
  const r = relay({ connects: false });
  const g = await game(r.globals);
  const joining = join(g, 'ABCD');
  await until(() => r.running(12000) === 1);
  r.fire(12000);
  await joining;
  assert.equal(g.getView().screen, 'home');
  assert.match(g.getView().error, /Couldn't reach/);
  assert.equal(r.clients[0].ended, true, 'the client stops retrying in the background');
});
