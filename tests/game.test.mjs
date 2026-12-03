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

// Click Copy in the lobby of a browser whose clipboard support is described by `navigator`.
// `copyCommandWorks` says whether that browser allows the older copy command.
async function clickCopy(navigator, copyCommandWorks) {
  const g = await game({ navigator });
  const copied = {}, copyListeners = new Set();
  let selected = null;
  Object.assign(g.document, {
    createRange: () => ({ selectNodeContents(node) { this.node = node; } }),
    getSelection: () => ({ removeAllRanges() { selected = null; }, addRange(range) { selected = range.node; } }),
    addEventListener: (type, listener) => { if (type === 'copy') copyListeners.add(listener); },
    removeEventListener: (type, listener) => { if (type === 'copy') copyListeners.delete(listener); },
    // As in a browser, the copy command fires a copy event, and a listener can supply what gets copied.
    execCommand(command) {
      if (command !== 'copy' || !copyCommandWorks) return false;
      const event = { clipboardData: { setData(type, value) { copied[type] = value; } }, preventDefault() {} };
      for (const listener of copyListeners) listener(event);
      return true;
    },
  });
  g.setRoom('ABCD');
  const me = { id: g.getId(), name: 'Ian', score: 0, online: true, guessed: false, last: 0 };
  const host = { ...me, id: 'b'.repeat(32), name: 'Host' };
  g.onState({ code: 'ABCD', host: host.id, phase: 'lobby', players: [host, me],
    round: 0, total: 8, q: null, msLeft: 0, reveal: null, v: 1 });
  const button = g.nodes.get('#copy');
  button.onclick();
  await new Promise(resolve => setImmediate(resolve));  // let the Clipboard API answer
  return { button, copied, selected, shown: g.nodes.get('#shareLink'), copyListeners };
}
const refused = { clipboard: { writeText: async () => { throw new Error('NotAllowedError'); } } };

test('the Copy button uses the Clipboard API when the browser allows it', async () => {
  const written = [];
  const { button, selected } = await clickCopy({ clipboard: { writeText: async text => { written.push(text); } } }, true);
  assert.deepEqual(written, ['http://localhost/?local#ABCD']);
  assert.equal(button.textContent, 'Copied');
  assert.equal(selected, null, 'nothing on the page is selected');
});

for (const [browser, navigator] of [['has no Clipboard API', {}], ['refuses the Clipboard API', refused]]) {
  test(`the Copy button still copies the link when the browser ${browser}`, async () => {
    const { button, copied, selected, shown, copyListeners } = await clickCopy(navigator, true);
    assert.deepEqual(copied, { 'text/plain': 'http://localhost/?local#ABCD' }, 'just the link, as plain text');
    assert.equal(selected, shown, 'the link on screen is selected');
    assert.equal(button.textContent, 'Copied');
    assert.equal(copyListeners.size, 0, 'copies the player makes later are left alone');
  });
}

test('if the browser refuses every way to copy, the link stays selected for the player to copy', async () => {
  const { button, copied, selected, shown, copyListeners } = await clickCopy(refused, false);
  assert.deepEqual(copied, {});
  assert.equal(selected, shown, 'the link on screen is selected');
  assert.equal(button.textContent, 'Copy failed');
  assert.equal(copyListeners.size, 0);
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
