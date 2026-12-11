import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { piRoot as root, piDependency } from './pi-sdk.mjs';
const { loadExtensions } = await import(pathToFileURL(join(root, 'dist/core/extensions/loader.js')));
const { CombinedAutocompleteProvider, Container, CURSOR_MARKER, TuiMainScreen, setKeybindings, visibleWidth } = await import(piDependency('@earendil-works/pi-tui', 'dist/index.js'));
const { CustomEditor } = await import(pathToFileURL(join(root, 'dist/modes/interactive/components/custom-editor.js')));
const { InteractiveMode } = await import(pathToFileURL(join(root, 'dist/modes/interactive/interactive-mode.js')));
const { KeybindingsManager } = await import(pathToFileURL(join(root, 'dist/core/keybindings.js')));
const keybindings = new KeybindingsManager();
setKeybindings(keybindings);
const { clampThinkingLevel } = await import(piDependency('@earendil-works/pi-ai', 'dist/models.js'));
const path = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const initialSettings = { defaultProvider: 'beta', defaultModel: 'c', defaultThinkingLevel: 'medium', theme: 'dark', compaction: { enabled: false } };
const mouse = (type, y) => ({ type, button: 'left', x: 8, y, screenX: 8, screenY: y, width: 100, height: 25, shift: false, alt: false, ctrl: false });
const models = ['alpha/a', 'alpha/b', 'beta/c'].map(key => { const [provider, id] = key.split('/'); return { provider, id, name: `中文 ${id}` }; });
models[0].reasoning = true;
models[0].thinkingLevelMap = { minimal: null, medium: null, xhigh: null, max: null };
const row = (component, text) => {
  const y = component.render(100).findIndex(line => line.includes(text));
  assert.ok(y >= 0, `Missing row: ${text}`);
  return y;
};
function choose(component, text) {
  const y = row(component, text);
  component.handleMouse(mouse('press', y));
  component.handleMouse(mouse('release', y));
  component.handleMouse(mouse('click', y));
  component.handleInput('\r');
}

async function withSelector(runs, enter = ({ editor, send }) => { editor.setText('/model'); send('\r'); },
  { favorites = ['alpha/a', 'beta/c'], preferencesText, modelRegistry = { getAvailable: () => models } } = {}) {
  if (!Array.isArray(runs)) runs = [runs];
  const dir = mkdtempSync(join(tmpdir(), 'pi-prime-model-selector-'));
  const original = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    writeFileSync(join(dir, 'pi-prime-models.json'), preferencesText ?? JSON.stringify({ favorites, order: [] }));
    writeFileSync(join(dir, 'settings.json'), JSON.stringify(initialSettings));
    const loaded = await loadExtensions([path], process.cwd());
    assert.deepEqual(loaded.errors, []);
    const selections = [], notices = [], noticeLevels = [], thinkingLevels = [];
    let activeModel = models[0], activeThinking = 'low';
    loaded.runtime.setModel = async model => {
      selections.push(model);
      activeModel = model;
      activeThinking = clampThinkingLevel(model, activeThinking);
      return true;
    };
    loaded.runtime.setThinkingLevel = level => { assert.ok(selections.length); thinkingLevels.push(level); activeThinking = level; };
    const tui = new TuiMainScreen({ rows: 35, columns: 100 });
    tui.requestRender = tui.requestImmediateRender = () => {}; // no terminal I/O; retain real input/focus dispatch
    const plain = text => text;
    const editor = new CustomEditor(tui, { borderColor: plain, selectList: {
      selectedPrefix: plain, selectedText: plain, description: plain, scrollInfo: plain, noMatch: plain,
    } }, keybindings);
    const autocompleteProvider = new CombinedAutocompleteProvider([{ name: 'model' }, { name: 'settings' }], dir);
    editor.setAutocompleteProvider(autocompleteProvider);
    const nativeSubmissions = [];
    const nativeSubmit = text => nativeSubmissions.push(text);
    editor.onSubmit = nativeSubmit;
    editor.onAction('app.model.select', () => nativeSubmissions.push('native model shortcut'));
    const interactive = Object.assign(Object.create(InteractiveMode.prototype), {
      ui: tui, editor, defaultEditor: editor, editorContainer: new Container(), keybindings, autocompleteProvider,
      extensionTerminalInputSubscriptions: new Set(), extensionDialogs: [], programStatus: { setBlocked() {} },
    });
    interactive.editorContainer.addChild(editor);
    tui.addChild(interactive.editorContainer);
    tui.setFocus(editor);
    const nativeUI = interactive.createExtensionUIContext();
    const send = data => tui.handleTerminalInput(data);
    let calls = 0;
    const ctx = { mode: 'tui', cwd: dir, scopedModels: [], get model() { return activeModel; }, get thinkingLevel() { return activeThinking; }, modelRegistry, ui: {
      ...nativeUI,
      notify: (message, level) => { notices.push(message); noticeLevels.push(level); },
      custom: async factory => {
        calls++;
        let component, closed = false;
        const colors = [];
        const result = nativeUI.custom((tui, _theme, kb, done) => {
          component = factory(tui, {
            fg: (color, text) => { colors.push({ color, text }); return text; },
          }, kb, value => { closed = true; done(value); });
          return component;
        });
        await Promise.resolve(); // allow the real UI to mount and focus the component
        await runs[calls - 1]({ component, dir, selections, colors, runtime: loaded.runtime });
        assert.ok(closed, 'selector must finish through done()');
        return result;
      },
    } };
    const [start] = loaded.extensions[0].handlers.get('session_start');
    const [shutdown] = loaded.extensions[0].handlers.get('session_shutdown');
    await start({}, ctx);
    for (const text of ['ordinary prompt', '/settings', '/model alpha/a']) {
      interactive.editor.setText(text); send('\r');
    }
    assert.deepEqual(nativeSubmissions, ['ordinary prompt', '/settings', '/model alpha/a']);
    nativeSubmissions.length = 0;
    for (let i = 0; i < runs.length; i++) {
      if (i > 0) { // /reload resets the editor UI before firing session_shutdown/session_start
        nativeUI.setEditorComponent(undefined);
        await shutdown({}, ctx);
        assert.equal(nativeUI.getEditorComponent(), undefined);
        await start({}, ctx);
      }
      await enter({ editor: interactive.editor, send, index: i });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(calls, i + 1, `selector did not open; native received ${JSON.stringify(nativeSubmissions)}`);
      assert.deepEqual(nativeSubmissions, []);
      assert.equal(interactive.editor.onSubmit, nativeSubmit);
    }
    await shutdown({}, ctx);
    assert.equal(nativeUI.getEditorComponent(), undefined);
    assert.equal(interactive.editor, editor);
    return { selections, notices, noticeLevels, thinkingLevels, settingsText: readFileSync(join(dir, 'settings.json'), 'utf8') };
  } finally {
    if (original === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = original;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('/model opens favorites above providers; Enter drills down, Esc returns; no extra controls', async () => {
  const result = await withSelector(({ component: c, dir, colors }) => {
    c.focused = true;
    for (const width of [1, 20, 80]) assert.ok(c.render(width).every(line => visibleWidth(line) <= width));
    assert.ok(row(c, 'a [alpha]') < row(c, 'Providers'));
    assert.ok(row(c, 'c [beta]') < row(c, 'Providers'));
    const lines = c.render(100);
    assert.equal(lines[row(c, 'a [alpha]')].indexOf('a [alpha]'), lines[row(c, '  alpha')].indexOf('alpha'));
    assert.equal(lines[row(c, 'a [alpha]')].indexOf('a [alpha]'), 2);
    assert.ok(colors.some(({ color, text }) => color === 'success' && text === '→ a [alpha]'));
    assert.ok(colors.some(({ color, text }) => color === 'success' && text === '  alpha'));
    assert.ok(!colors.some(({ color, text }) => color === 'success' && /beta/.test(text)));
    assert.doesNotMatch(c.render(100).join('\n'), /[✓★☆≡]|Alt\+|Ctrl\+P|All models/);
    choose(c, '  alpha');
    assert.match(c.render(100).join('\n'), /b \[alpha\]/);
    assert.doesNotMatch(c.render(100).join('\n'), /\[beta\]/);
    c.handleInput('\x1b');
    assert.match(c.render(100).join('\n'), /Providers/);
    choose(c, '→ alpha');
    c.handleInput('\x1b[B');
    c.handleInput('\x04'); // favorite b without any star UI
    const saved = JSON.parse(readFileSync(join(dir, 'pi-prime-models.json')));
    assert.deepEqual(saved.favorites, ['alpha/a', 'beta/c', 'alpha/b']);
    assert.equal(saved.thinking['alpha/b'], 'off');
    c.handleInput('\x1b');
    assert.ok(row(c, 'b [alpha]') < row(c, 'Providers'));
    choose(c, 'b [alpha]');
  });
  assert.equal(result.selections[0], models[1]);
  assert.deepEqual(result.notices, []);
  assert.equal(result.settingsText, JSON.stringify(initialSettings)); // Enter must not save defaults
});

test('whole-row drag reorders favorites without selecting or moving providers', async () => {
  const result = await withSelector(({ component: c, dir, selections }) => {
    const from = row(c, 'a [alpha]'), to = row(c, 'c [beta]');
    assert.equal(c.handleMouse(mouse('press', from)).capture, true);
    c.handleMouse(mouse('drag', to));
    c.handleMouse(mouse('release', to));
    c.handleMouse(mouse('click', to));
    assert.deepEqual(selections, []);
    assert.ok(row(c, 'c [beta]') < row(c, 'a [alpha]'));
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'pi-prime-models.json'))).order, ['alpha/b', 'beta/c', 'alpha/a']);
    assert.ok(row(c, 'a [alpha]') < row(c, 'Providers'));
    c.handleInput('\x1b');
    assert.ok(!readdirSync(dir).some(name => name.endsWith('.tmp')));
  });
  assert.deepEqual(result.selections, []);
  assert.deepEqual(result.notices, []);
});

test('root search finds a model by ID or display name with zero favorites', async () => {
  const target = { provider: 'beta', id: 'offline-17', name: 'Needle Model' };
  const result = await withSelector(['offline-17', 'Needle'].map(query => ({ component }) => {
    const root = component.render(100).join('\n');
    assert.match(root, /Providers/);
    assert.doesNotMatch(root, /Favorites|offline-17/);
    component.handleInput(query);
    assert.match(component.render(100)[row(component, 'offline-17 [beta]')], /^→/);
    component.handleInput('\r');
  }), undefined, { favorites: [], modelRegistry: { getAvailable: () => [...models, target] } });
  assert.deepEqual(result.selections, [target, target]);
  assert.deepEqual(result.notices, []);
});

test('background refresh re-filters the open query and preserves the selected model by key', async () => {
  const updated = { ...models[1], name: 'Refreshed B' };
  const { promise, resolve } = Promise.withResolvers();
  let catalog = models, signal;
  const modelRegistry = {
    getAvailable: () => catalog,
    refresh(options) { signal = options.signal; return promise; },
  };
  const result = await withSelector(async ({ component }) => {
    assert.equal(signal.aborted, false);
    component.handleInput('alpha');
    component.handleInput('\x1b[B');
    assert.match(component.render(100)[row(component, 'b [alpha]')], /^→/);
    catalog = [models[0], { ...models[0], id: 'aa' }, updated];
    resolve();
    await promise;
    row(component, 'aa [alpha]');
    assert.match(component.render(100)[row(component, 'b [alpha]')], /^→/);
    component.handleInput('\r');
  }, undefined, { modelRegistry });
  assert.equal(signal.aborted, true);
  assert.deepEqual(result.selections, [updated]);
  assert.deepEqual(result.notices, []);
});

test('a refresh that finishes after closing skips the disposed picker', async () => {
  const { promise, resolve } = Promise.withResolvers();
  let reads = 0;
  const modelRegistry = { getAvailable() { reads++; return models; }, refresh: () => promise };
  const result = await withSelector(({ component }) => component.handleInput('\x1b'), undefined, { modelRegistry });
  resolve();
  await promise;
  assert.equal(reads, 1);
  assert.deepEqual(result.notices, []);
});

test('Right/Left edit thinking; Tab returns to top; supported levels and model-first application are preserved', async () => {
  const result = await withSelector(({ component: c, dir, selections }) => {
    c.focused = true;
    assert.ok(c.render(100).some(line => line.includes(CURSOR_MARKER)));
    c.handleInput('\x1b[C');
    assert.ok(!c.render(100).some(line => line.includes(CURSOR_MARKER)));
    assert.match(c.render(100).join('\n'), /\[low\]/);
    c.handleInput('\x1b[A'); // skip unsupported medium, advance to high
    c.handleInput('\x1b[A'); // high is the highest supported level
    assert.match(c.render(100).join('\n'), /\[high\]/);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'pi-prime-models.json'))).thinking, { 'alpha/a': 'high' });
    assert.deepEqual(selections, []);
    c.handleInput('\x1b[D');
    assert.ok(c.render(100).some(line => line.includes(CURSOR_MARKER)));
    c.handleInput('\x1b[B');
    assert.match(c.render(100)[row(c, 'c [beta]')], /^→/);
    c.handleInput('\x1b[C');
    c.handleInput('\x1b[A'); // non-reasoning model stays off, selection stays on c
    assert.match(c.render(100)[row(c, 'c [beta]')], /^→.*\[off\]/);
    c.handleInput('\t'); // leave thinking edit and return to the first model
    assert.match(c.render(100)[row(c, 'a [alpha]')], /^→/);
    assert.doesNotMatch(c.render(100).join('\n'), /\[high\]|\[off\]/);
    c.handleInput('\r');
  });
  assert.deepEqual(result.notices, []);
  assert.equal(result.selections[0], models[0]);
  assert.deepEqual(result.thinkingLevels, ['high']);
});

test('cursor-only and unhandled keys keep the selected model or provider', async () => {
  const result = await withSelector(({ component: c }) => {
    c.handleInput('\x1b[B');
    c.handleInput('\x1b[D'); // left outside thinking must not reset the list
    assert.match(c.render(100)[row(c, 'c [beta]')], /^→/);
    c.handleInput('\x1b[B');
    c.handleInput('\x1b[C'); // providers have no thinking control
    assert.ok(c.render(100).includes('→ alpha'));
    c.handleInput('\x13'); // no default model can be saved from a provider row
    assert.ok(c.render(100).includes('→ alpha'));
    c.handleInput('\r');
    c.handleInput('alpha'); // both provider models match
    c.handleInput('\x1b[B');
    for (const key of ['\x1b[D', '\x1b[C', '\x1b[15~']) {
      c.handleInput(key); // move the search cursor / unbound F5, without changing the query
      assert.match(c.render(100)[row(c, 'b [alpha]')], /^→/);
    }
    c.handleInput('\x1b');
    c.handleInput('\x1b');
  });
  assert.deepEqual(result.notices, []);
  assert.deepEqual(result.selections, []);
});

test('confirmed favorites retain their own thinking level across switches and reopening', async () => {
  const result = await withSelector([
    ({ component: c }) => c.handleInput('\r'), // confirm a + low without editing thinking
    ({ component: c }) => {
      c.handleInput('\x1b[B');
      c.handleInput('\r'); // non-reasoning c makes the session thinking off
    },
    ({ component: c }) => {
      assert.match(c.render(100)[row(c, 'a [alpha]')], / low$/);
      c.handleInput('\r');
    },
  ]);
  assert.deepEqual(result.notices, []);
  assert.deepEqual(result.selections, [models[0], models[2], models[0]]);
  assert.deepEqual(result.thinkingLevels, ['low', 'off', 'low']);
});

test('slash autocomplete and Ctrl+L open the extension after reload; Ctrl+L preserves the draft', async () => {
  const close = ({ component: c }) => {
    assert.match(c.render(100).join('\n'), /Favorites/);
    assert.match(c.render(100).join('\n'), /Providers/);
    c.handleInput('\x1b');
  };
  const result = await withSelector([close, close], async ({ editor, send, index }) => {
    if (index === 0) {
      editor.setText(''); send('/mo');
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(editor.getText(), '/mo');
      assert.ok(editor.isShowingAutocomplete());
      send('\r');
    } else {
      editor.setText('unfinished prompt');
      send('\x0c');
      assert.equal(editor.getText(), 'unfinished prompt');
    }
  });
  assert.deepEqual(result.notices, []);
  assert.deepEqual(result.selections, []);
});

test('Ctrl+S directly from thinking edit saves the model and edited thinking defaults, preserving unrelated settings', async () => {
  const result = await withSelector(({ component: c }) => {
    assert.match(c.render(80).join('\n'), /Ctrl\+S default/);
    c.handleInput('\x1b[C');
    c.handleInput('\x1b[A');
    assert.match(c.render(80).join('\n'), /Ctrl\+S default/);
    c.handleInput('\x13');
  });
  assert.deepEqual(result.selections, [models[0]]);
  assert.deepEqual(result.thinkingLevels, ['high']);
  assert.deepEqual(JSON.parse(result.settingsText), { ...initialSettings, defaultProvider: 'alpha', defaultModel: 'a', defaultThinkingLevel: 'high' });
  assert.deepEqual(result.notices, ['Default model: alpha/a']);
});

test('Ctrl+S does not save a default when model authentication fails', async () => {
  const result = await withSelector(({ component: c, runtime }) => {
    runtime.setModel = async () => false;
    c.handleInput('\x13');
  });
  assert.equal(result.settingsText, JSON.stringify(initialSettings));
  assert.deepEqual(result.thinkingLevels, []);
  assert.deepEqual(result.notices, ['No authentication configured for alpha.']);
});

test('Ctrl+S reports settings parse errors without overwriting the file or claiming success', async () => {
  const result = await withSelector(({ component: c, dir }) => {
    writeFileSync(join(dir, 'settings.json'), '{broken');
    c.handleInput('\x13');
  });
  assert.equal(result.settingsText, '{broken');
  assert.deepEqual(result.selections, [models[0]]);
  assert.equal(result.notices.length, 1);
  assert.match(result.notices[0], /Could not save default model/);
});

test('an unknown saved thinking level leaves favorites usable and selects a supported level', async () => {
  const result = await withSelector([
    ({ component, dir }) => {
      writeFileSync(join(dir, 'pi-prime-models.json'), JSON.stringify({
        favorites: ['alpha/a', 'beta/c'], thinking: { 'alpha/a': 'future-level' },
      }));
      component.handleInput('\x1b');
    },
    ({ component }) => {
      row(component, 'c [beta]');
      choose(component, 'a [alpha]');
    },
  ]);
  assert.deepEqual(result.selections, [models[0]]);
  assert.deepEqual(result.thinkingLevels, [clampThinkingLevel(models[0], 'future-level')]);
});

test('invalid preferences are not overwritten by a favorite operation', async () => {
  const result = await withSelector(({ component: c, dir }) => {
    writeFileSync(join(dir, 'pi-prime-models.json'), '{broken');
    c.handleInput('\x04');
    c.handleInput('\r'); // confirming must not hide an unsaved favorite thinking level
    assert.match(c.render(100).join('\n'), /Could not save/);
    assert.equal(readFileSync(join(dir, 'pi-prime-models.json'), 'utf8'), '{broken');
    c.handleInput('\x1b');
  });
  assert.deepEqual(result.notices, []);
  assert.deepEqual(result.selections, []);
});

test('corrupted or non-object preferences on open warn, degrade read-only without overwriting, and still allow selecting models', async () => {
  for (const broken of ['{broken', 'null', '[]', '{"favorites": 123}']) {
    const result = await withSelector(({ component: c, dir }) => {
      const initial = c.render(100).join('\n');
      assert.match(initial, /Providers/);
      assert.match(initial, /Preferences not loaded:/);
      // Drill into alpha, attempt favorite (Ctrl+D) and reorder (Alt+Down): must fail closed and preserve file bytes.
      choose(c, '→ alpha');
      c.handleInput('\x04');
      assert.match(c.render(100).join('\n'), /Could not save:/);
      assert.equal(readFileSync(join(dir, 'pi-prime-models.json'), 'utf8'), broken);
      c.handleInput('\x1b[1;3B'); // Alt+Down
      assert.equal(readFileSync(join(dir, 'pi-prime-models.json'), 'utf8'), broken);
      // Selecting a model still works cleanly.
      choose(c, 'b [alpha]');
      assert.equal(readFileSync(join(dir, 'pi-prime-models.json'), 'utf8'), broken);
    }, undefined, { preferencesText: broken });
    assert.equal(result.notices.length, 1, JSON.stringify(result.notices));
    assert.match(result.notices[0], /Model selector: Preferences not loaded:.*pi-prime-models\.json/);
    assert.equal(result.noticeLevels[0], 'warning');
    assert.deepEqual(result.selections, [models[1]]);
  }
});

function installOnSubmitAccessor(editor, { configurable = true } = {}) {
  let innerSubmit = editor.onSubmit;
  let setterCalls = 0;
  const wrappedEvents = [];
  const queueSteerWrapped = function (text) {
    wrappedEvents.push(text);
    innerSubmit?.call(this, text);
  };
  Object.defineProperty(editor, 'onSubmit', {
    configurable,
    enumerable: true,
    get() { return queueSteerWrapped; },
    set(fn) {
      setterCalls++;
      innerSubmit = fn;
    },
  });
  return {
    queueSteerWrapped,
    wrappedEvents,
    getInner: () => innerSubmit,
    getSetterCalls: () => setterCalls,
  };
}

async function runEditorInteropTest(setup) {
  const dir = mkdtempSync(join(tmpdir(), 'pi-prime-model-selector-interop-'));
  const original = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    writeFileSync(join(dir, 'pi-prime-models.json'), JSON.stringify({ favorites: ['alpha/a'], order: [] }));
    writeFileSync(join(dir, 'settings.json'), JSON.stringify(initialSettings));
    const loaded = await loadExtensions([path], process.cwd());
    assert.deepEqual(loaded.errors, []);
    const tui = new TuiMainScreen({ rows: 35, columns: 100 });
    tui.requestRender = tui.requestImmediateRender = () => {};
    const plain = text => text;
    const editorTheme = {
      borderColor: plain,
      selectList: {
        selectedPrefix: plain, selectedText: plain, description: plain, scrollInfo: plain, noMatch: plain,
      },
    };
    const defaultEditor = new CustomEditor(tui, editorTheme, keybindings);
    const autocompleteProvider = new CombinedAutocompleteProvider([{ name: 'model' }, { name: 'settings' }], dir);
    defaultEditor.setAutocompleteProvider(autocompleteProvider);
    const nativeSubmissions = [];
    const nativeSubmit = text => nativeSubmissions.push(text);
    defaultEditor.onSubmit = nativeSubmit;
    const interactive = Object.assign(Object.create(InteractiveMode.prototype), {
      ui: tui, editor: defaultEditor, defaultEditor, editorContainer: new Container(), keybindings, autocompleteProvider,
      extensionTerminalInputSubscriptions: new Set(), extensionDialogs: [], programStatus: { setBlocked() {} },
    });
    interactive.editorContainer.addChild(defaultEditor);
    tui.addChild(interactive.editorContainer);
    tui.setFocus(defaultEditor);
    const nativeUI = interactive.createExtensionUIContext();
    const notices = [];
    let selectorOpens = 0;
    const ctx = {
      mode: 'tui',
      cwd: dir,
      scopedModels: [],
      model: models[0],
      thinkingLevel: 'low',
      modelRegistry: { getAvailable: () => models },
      ui: {
        ...nativeUI,
        notify: (message, level) => { notices.push(message); noticeLevels.push(level); },
        custom: async factory => {
          let component;
          let closed = false;
          const result = nativeUI.custom((ui, _theme, kb, done) => {
            component = factory(ui, { fg: (_color, text) => text }, kb, value => {
              closed = true;
              done(value);
            });
            return component;
          });
          await Promise.resolve();
          assert.ok(component, 'selector component must mount');
          component.handleInput('\x1b');
          const resolved = await result;
          assert.ok(closed, 'selector must close via done()');
          selectorOpens++;
          return resolved;
        },
      },
    };
    const [start] = loaded.extensions[0].handlers.get('session_start');
    const [shutdown] = loaded.extensions[0].handlers.get('session_shutdown');
    await setup({
      start: () => start({}, ctx),
      shutdown: () => shutdown({}, ctx),
      interactive,
      nativeUI,
      nativeSubmit,
      nativeSubmissions,
      send: data => tui.handleTerminalInput(data),
      getSelectorOpens: () => selectorOpens,
    });
    assert.deepEqual(notices, []);
    await shutdown({}, ctx);
  } finally {
    if (original === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = original;
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const order of ['before', 'after']) {
  test(`editor.onSubmit accessor installed ${order} pi-prime does not recurse and preserves /model interception`, async () => {
    await runEditorInteropTest(async ({ start, interactive, nativeUI, nativeSubmit, nativeSubmissions, send, getSelectorOpens }) => {
      let accessor;
      if (order === 'before') {
        nativeUI.setEditorComponent((tui, theme, kb) => {
          const editor = new CustomEditor(tui, theme, kb);
          accessor = installOnSubmitAccessor(editor);
          return editor;
        });
        await start();
      } else {
        await start();
        const primeFactory = nativeUI.getEditorComponent();
        nativeUI.setEditorComponent((tui, theme, kb) => {
          const editor = primeFactory(tui, theme, kb);
          accessor = installOnSubmitAccessor(editor);
          return editor;
        });
      }

      const initialSetterCalls = accessor.getSetterCalls();
      assert.equal(interactive.editor.onSubmit, accessor.queueSteerWrapped);
      assert.equal(accessor.getInner(), nativeSubmit);

      // Typing multiple characters and submitting normal prompts must never call the accessor setter or recurse.
      send('hello');
      send('\r');
      send('/settings');
      send('\r');
      assert.equal(accessor.getSetterCalls(), initialSetterCalls);
      assert.deepEqual(accessor.wrappedEvents, ['hello', '/settings']);
      assert.deepEqual(nativeSubmissions, ['hello', '/settings']);
      assert.equal(interactive.editor.onSubmit, accessor.queueSteerWrapped);
      assert.equal(accessor.getInner(), nativeSubmit);

      // Submitting /model directly and via autocomplete opens the selector without invoking the accessor wrapper.
      nativeSubmissions.length = 0;
      accessor.wrappedEvents.length = 0;
      interactive.editor.setText('/model');
      send('\r');
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(getSelectorOpens(), 1);
      interactive.editor.setText('');
      send('/mo');
      await new Promise(resolve => setImmediate(resolve));
      assert.ok(interactive.editor.isShowingAutocomplete());
      send('\r');
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(getSelectorOpens(), 2);
      assert.deepEqual(accessor.wrappedEvents, []);
      assert.deepEqual(nativeSubmissions, []);
      assert.equal(accessor.getSetterCalls(), initialSetterCalls);
      const desc = Object.getOwnPropertyDescriptor(interactive.editor, 'onSubmit');
      assert.equal(typeof desc?.get, 'function');
      assert.equal(typeof desc?.set, 'function');

      // Reassigning editor.onSubmit inside the submit callback must survive restore.
      const replacementSubmissions = [];
      const replacement = text => replacementSubmissions.push(text);
      interactive.editor.onSubmit = text => {
        nativeSubmissions.push(`first:${text}`);
        interactive.editor.onSubmit = replacement;
      };
      send('swap');
      send('\r');
      send('after-swap');
      send('\r');
      assert.deepEqual(nativeSubmissions, ['first:swap']);
      assert.deepEqual(replacementSubmissions, ['after-swap']);
      assert.equal(accessor.getInner(), replacement);
    });
  });
}

test('prototype onSubmit accessor is restored via delete without leaving an own shadowing property', async () => {
  await runEditorInteropTest(async ({ start, interactive, nativeUI, nativeSubmit, nativeSubmissions, send, getSelectorOpens }) => {
    let setterCalls = 0;
    const protoEvents = [];
    const reassigned = [];
    const nextSubmit = text => reassigned.push(text);
    class ProtoAccessorEditor extends CustomEditor {
      _innerSubmit;
      _wrapped;
      constructor(tui, theme, kb) {
        super(tui, theme, kb);
        delete this.onSubmit;
        this._wrapped = text => {
          protoEvents.push(text);
          this._innerSubmit?.call(this, text);
        };
      }
      get onSubmit() { return this._wrapped; }
      set onSubmit(fn) {
        setterCalls++;
        this._innerSubmit = fn;
      }
      handleInput(data) {
        if (data === '!') {
          this.onSubmit = nextSubmit;
          return;
        }
        super.handleInput(data);
      }
    }

    nativeUI.setEditorComponent((tui, theme, kb) => new ProtoAccessorEditor(tui, theme, kb));
    await start();
    const initialSetterCalls = setterCalls;
    assert.equal(Object.getOwnPropertyDescriptor(interactive.editor, 'onSubmit'), undefined);

    send('hello prototype');
    send('\r');
    assert.equal(setterCalls, initialSetterCalls);
    assert.equal(Object.getOwnPropertyDescriptor(interactive.editor, 'onSubmit'), undefined);
    assert.deepEqual(protoEvents, ['hello prototype']);
    assert.deepEqual(nativeSubmissions, ['hello prototype']);

    interactive.editor.setText('/model');
    send('\r');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(getSelectorOpens(), 1);
    assert.equal(Object.getOwnPropertyDescriptor(interactive.editor, 'onSubmit'), undefined);

    // If inner handleInput reassigns editor.onSubmit while shadowed, restore deletes the shadow and forwards to the prototype setter.
    send('!');
    assert.equal(Object.getOwnPropertyDescriptor(interactive.editor, 'onSubmit'), undefined);
    assert.equal(interactive.editor._innerSubmit, nextSubmit);
    assert.equal(setterCalls, initialSetterCalls + 1);
    send('after');
    send('\r');
    assert.deepEqual(reassigned, ['after']);
    assert.notEqual(interactive.editor._innerSubmit, nativeSubmit);
  });
});

test('non-configurable onSubmit accessors (wrapping and pass-through, including #private fields and bound handleInput) intercept /model without recursion', async () => {
  for (const kind of ['wrapping', 'passthrough']) {
    for (const bound of [false, true]) {
      await runEditorInteropTest(async ({ start, interactive, nativeUI, nativeSubmissions, send, getSelectorOpens }) => {
        class PrivateCustomEditor extends CustomEditor {
          #keystrokes = 0;
          handleInput(data) {
            this.#keystrokes++;
            super.handleInput(data);
          }
          get keystrokes() { return this.#keystrokes; }
        }
        let accessor;
        let slot;
        nativeUI.setEditorComponent((tui, theme, kb) => {
          const editor = new PrivateCustomEditor(tui, theme, kb);
          if (bound) editor.handleInput = editor.handleInput.bind(editor);
          if (kind === 'wrapping') {
            accessor = installOnSubmitAccessor(editor, { configurable: false });
          } else {
            slot = editor.onSubmit;
            Object.defineProperty(editor, 'onSubmit', {
              configurable: false,
              enumerable: true,
              get() { return slot; },
              set(fn) { slot = fn; },
            });
          }
          return editor;
        });
        await start();
        const initialSetterCalls = accessor?.getSetterCalls() ?? 0;

        send('still works');
        send('\r');
        assert.ok(interactive.editor.keystrokes >= 2);
        assert.deepEqual(nativeSubmissions, ['still works']);
        if (accessor) {
          assert.equal(accessor.getSetterCalls(), initialSetterCalls);
          assert.deepEqual(accessor.wrappedEvents, ['still works']);
        }

        // Direct /model submission must open the selector without invoking native submit.
        nativeSubmissions.length = 0;
        if (accessor) accessor.wrappedEvents.length = 0;
        interactive.editor.setText('/model');
        send('\r');
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(getSelectorOpens(), 1);
        assert.deepEqual(nativeSubmissions, []);
        if (accessor) assert.deepEqual(accessor.wrappedEvents, []);

        // Autocomplete /mo + Enter must also open the selector.
        interactive.editor.setText('');
        send('/mo');
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(interactive.editor.isShowingAutocomplete());
        send('\r');
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(getSelectorOpens(), 2);
        assert.deepEqual(nativeSubmissions, []);

        // Ctrl+L still opens the selector.
        send('\x0c');
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(getSelectorOpens(), 3);
        if (accessor) assert.equal(accessor.getSetterCalls(), initialSetterCalls);
      });
    }
  }
});

test('new onSubmit accessor or data descriptor defined during handleInput preserves exact attributes and avoids recursion', async () => {
  await runEditorInteropTest(async ({ start, interactive, nativeUI, send }) => {
    const installed = [];
    nativeUI.setEditorComponent((tui, theme, kb) => {
      const editor = new CustomEditor(tui, theme, kb);
      const baseHandleInput = editor.handleInput.bind(editor);
      editor.handleInput = data => {
        if (data === '@') {
          Object.defineProperty(editor, 'onSubmit', {
            configurable: true,
            enumerable: true,
            get() { return text => installed.push(text); },
            set() {},
          });
          return;
        }
        baseHandleInput(data);
      };
      return editor;
    });
    await start();

    send('@');
    const desc = Object.getOwnPropertyDescriptor(interactive.editor, 'onSubmit');
    assert.equal(typeof desc?.get, 'function');
    send('via-new-accessor');
    send('\r');
    assert.deepEqual(installed, ['via-new-accessor']);
  });

  // Replacing with a configurable read-only non-enumerable data descriptor wrapping previous onSubmit
  // must preserve exact descriptor flags and must not create a recursion loop across all prior descriptor kinds.
  for (const prior of ['accessor', 'data', 'getter-only']) {
    await runEditorInteropTest(async ({ start, interactive, nativeUI, nativeSubmissions, send }) => {
      let accessor;
      let entries = 0;
      const getterOnlyCalls = [];
      const replacementCalls = [];
      nativeUI.setEditorComponent((tui, theme, kb) => {
        const editor = new CustomEditor(tui, theme, kb);
        if (prior === 'accessor') {
          accessor = installOnSubmitAccessor(editor);
        }
        const baseHandleInput = editor.handleInput.bind(editor);
        editor.handleInput = data => {
          if (data === '#') {
            const previous = editor.onSubmit;
            Object.defineProperty(editor, 'onSubmit', {
              configurable: true,
              enumerable: false,
              writable: false,
              value(text) {
                if (++entries > 2) throw new Error('unexpected callback re-entry');
                replacementCalls.push(text);
                previous?.call(this, text);
              },
            });
            return;
          }
          baseHandleInput(data);
        };
        return editor;
      });
      await start();
      if (prior === 'getter-only') {
        const fixed = text => getterOnlyCalls.push(text);
        Object.defineProperty(interactive.editor, 'onSubmit', {
          configurable: true,
          enumerable: true,
          get() { return fixed; },
        });
      }
      const setterCallsBefore = accessor?.getSetterCalls() ?? 0;

      send('#');
      const desc = Object.getOwnPropertyDescriptor(interactive.editor, 'onSubmit');
      assert.equal(desc?.get, undefined);
      assert.equal(desc?.set, undefined);
      assert.equal(desc?.configurable, true);
      assert.equal(desc?.writable, false);
      assert.equal(desc?.enumerable, false);
      if (accessor) assert.equal(accessor.getSetterCalls(), setterCallsBefore);

      send('after-define');
      send('\r');
      assert.deepEqual(replacementCalls, ['after-define']);
      if (prior === 'getter-only') assert.deepEqual(getterOnlyCalls, ['after-define']);
      else assert.deepEqual(nativeSubmissions, ['after-define']);
    });
  }
});

test('re-asserting an accessor wrapper during handleInput does not self-delegate or recurse', async () => {
  await runEditorInteropTest(async ({ start, interactive, nativeUI, nativeSubmit, nativeSubmissions, send }) => {
    let accessor;
    nativeUI.setEditorComponent((tui, theme, kb) => {
      const editor = new CustomEditor(tui, theme, kb);
      accessor = installOnSubmitAccessor(editor);
      const baseHandleInput = editor.handleInput.bind(editor);
      editor.handleInput = data => {
        if (data === '~') {
          if (editor.onSubmit !== accessor.queueSteerWrapped) {
            editor.onSubmit = accessor.queueSteerWrapped;
          }
          return;
        }
        baseHandleInput(data);
      };
      return editor;
    });
    await start();
    const initialSetterCalls = accessor.getSetterCalls();

    send('~');
    assert.equal(accessor.getSetterCalls(), initialSetterCalls);
    assert.equal(accessor.getInner(), nativeSubmit);

    send('after-ensure');
    send('\r');
    assert.deepEqual(accessor.wrappedEvents, ['after-ensure']);
    assert.deepEqual(nativeSubmissions, ['after-ensure']);
  });
});

test('live setter forwarding and multiple submits within one handleInput keep queueing and /model interception', async () => {
  await runEditorInteropTest(async ({ start, interactive, nativeUI, nativeSubmissions, send, getSelectorOpens }) => {
    const queued = [];
    const direct = [];
    let busy = true;
    let delegate;
    const gate = text => (busy ? queued.push(text) : delegate?.(text));

    nativeUI.setEditorComponent((tui, theme, kb) => {
      const editor = new CustomEditor(tui, theme, kb);
      Object.defineProperty(editor, 'onSubmit', {
        configurable: true,
        enumerable: true,
        get() { return gate; },
        set(fn) { delegate = fn; },
      });
      const baseHandleInput = editor.handleInput.bind(editor);
      editor.handleInput = data => {
        if (data === '^') {
          // Update onSubmit and immediately submit inside the same handleInput: must still go through gate.
          editor.onSubmit = text => direct.push(text);
          editor.onSubmit('queued-first');
          return;
        }
        if (data === '&') {
          // Batch two submits inside a single handleInput: second /model must still be intercepted.
          editor.onSubmit('batch-normal');
          editor.onSubmit('/model');
          return;
        }
        baseHandleInput(data);
      };
      return editor;
    });
    await start();

    send('^');
    assert.deepEqual(queued, ['queued-first']);
    assert.deepEqual(direct, []);

    busy = false;
    send('&');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(direct, ['batch-normal']);
    assert.equal(getSelectorOpens(), 1);
    assert.deepEqual(nativeSubmissions, []);
  });
});

test('wrapping previous onSubmit via ordinary assignment during handleInput does not recurse across data or pass-through accessors', async () => {
  for (const kind of ['data', 'passthrough-accessor']) {
    await runEditorInteropTest(async ({ start, interactive, nativeUI, nativeSubmissions, send }) => {
      let visits = 0;
      let slot;
      nativeUI.setEditorComponent((tui, theme, kb) => {
        const editor = new CustomEditor(tui, theme, kb);
        if (kind === 'passthrough-accessor') {
          slot = editor.onSubmit;
          Object.defineProperty(editor, 'onSubmit', {
            configurable: true,
            enumerable: true,
            get() { return slot; },
            set(fn) { slot = fn; },
          });
        }
        const baseHandleInput = editor.handleInput.bind(editor);
        editor.handleInput = data => {
          if (data === '$') {
            const previous = editor.onSubmit;
            editor.onSubmit = text => {
              if (++visits > 2) throw new Error('unexpected re-entry');
              previous?.call(editor, text);
            };
            return;
          }
          baseHandleInput(data);
        };
        return editor;
      });
      await start();

      send('$');
      send('ordinary prompt');
      send('\r');
      assert.equal(visits, 1);
      assert.deepEqual(nativeSubmissions, ['ordinary prompt']);
    });
  }
});

test('value-only defineProperty on data onSubmit preserves writable:true and flag-only mutations preserve enumerable/configurable', async () => {
  // Value-only Object.defineProperty({ value }) on plain writable data property keeps writable: true.
  await runEditorInteropTest(async ({ start, interactive, nativeUI, send }) => {
    const first = [];
    const second = [];
    nativeUI.setEditorComponent((tui, theme, kb) => {
      const editor = new CustomEditor(tui, theme, kb);
      const baseHandleInput = editor.handleInput.bind(editor);
      editor.handleInput = data => {
        if (data === '%') {
          Object.defineProperty(editor, 'onSubmit', { value: text => first.push(text) });
          return;
        }
        baseHandleInput(data);
      };
      return editor;
    });
    await start();

    send('%');
    assert.equal(Object.getOwnPropertyDescriptor(interactive.editor, 'onSubmit')?.writable, true);
    send('one');
    send('\r');
    assert.deepEqual(first, ['one']);

    interactive.editor.onSubmit = text => second.push(text);
    send('two');
    send('\r');
    assert.deepEqual(second, ['two']);
  });

  // Flag-only defineProperty({ enumerable: false }) and ({ configurable: false }) preserve flags without breaking later host writes.
  for (const kind of ['data', 'passthrough-accessor']) {
    for (const flag of ['enumerable', 'configurable']) {
      await runEditorInteropTest(async ({ start, interactive, nativeUI, send }) => {
        let slot;
        const later = [];
        nativeUI.setEditorComponent((tui, theme, kb) => {
          const editor = new CustomEditor(tui, theme, kb);
          if (kind === 'passthrough-accessor') {
            slot = editor.onSubmit;
            Object.defineProperty(editor, 'onSubmit', {
              configurable: true,
              enumerable: true,
              get() { return slot; },
              set(fn) { slot = fn; },
            });
          }
          const baseHandleInput = editor.handleInput.bind(editor);
          editor.handleInput = data => {
            if (data === '*') {
              Object.defineProperty(editor, 'onSubmit', { [flag]: false });
              return;
            }
            baseHandleInput(data);
          };
          return editor;
        });
        await start();

        send('*');
        const desc = Object.getOwnPropertyDescriptor(interactive.editor, 'onSubmit');
        assert.equal(desc?.[flag], false);
        interactive.editor.onSubmit = text => later.push(text);
        send('after-flag');
        send('\r');
        assert.deepEqual(later, ['after-flag']);
      });
    }
  }
});

test('downstream submit handler synchronously expanding an alias to /model opens the selector', async () => {
  for (const kind of ['data', 'accessor']) {
    await runEditorInteropTest(async ({ start, interactive, nativeUI, nativeSubmissions, send, getSelectorOpens }) => {
      nativeUI.setEditorComponent((tui, theme, kb) => {
        const editor = new CustomEditor(tui, theme, kb);
        if (kind === 'accessor') installOnSubmitAccessor(editor);
        return editor;
      });
      await start();

      const inner = text => {
        if (text === 'alias') interactive.editor.onSubmit('/model');
        else nativeSubmissions.push(text);
      };
      interactive.editor.onSubmit = inner;

      send('alias');
      send('\r');
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(getSelectorOpens(), 1);
      assert.deepEqual(nativeSubmissions, []);
    });
  }
});

test('Pi 1.9.0 model rank and label sort provider models, display labels, preserve provider on narrow widths, and rank fuzzy search matches', async () => {
  const rankedModels = [
    { provider: 'llama', id: 'qwen3.8-draft', name: 'Qwen 3.8 Draft', label: 'draft for main', rank: 5 },
    { provider: 'llama', id: 'qwen3.8-cache', name: 'Qwen 3.8 Cache', label: 'hf cache', rank: 2 },
    { provider: 'llama', id: 'qwen3.8-preset', name: 'Qwen 3.8 Preset', label: 'preset', rank: 0 },
    { provider: 'google', id: 'gemini-4-neon', name: 'Gemini 4 Neon', label: 'Daily coding and review', rank: 0 },
    { provider: 'google-ai-ultra', id: 'gemini-4-neon', name: 'Gemini 4 Neon', label: 'Daily coding and review', rank: 0 },
  ];
  const result = await withSelector(({ component: c }) => {
    // Drill into llama provider: preset (rank 0) sorts ahead of hf cache (rank 2) and draft (rank 5).
    choose(c, '  llama');
    assert.ok(row(c, 'qwen3.8-preset [llama] · preset') < row(c, 'qwen3.8-cache [llama] · hf cache'));
    assert.ok(row(c, 'qwen3.8-cache [llama] · hf cache') < row(c, 'qwen3.8-draft [llama] · draft for main'));
    // Esc back to root and verify narrow 40-col global search keeps [google] vs [google-ai-ultra] visible before truncating long labels.
    c.handleInput('\x1b');
    c.handleInput('gemini-4-neon');
    const narrow = c.render(40).join('\n');
    assert.ok(narrow.includes('gemini-4-neon [google]'), narrow);
    assert.ok(narrow.includes('gemini-4-neon [google-ai-ultra]'), narrow);
    for (let i = 0; i < 13; i++) c.handleInput('\x7f');
    // Search by label ("hf cache").
    c.handleInput('hf cache');
    assert.match(c.render(100)[row(c, 'qwen3.8-cache [llama] · hf cache')], /^→/);
    // Clear query and search "qwen3.8": rank 0 preset beats draft/cache among similar fuzzy matches.
    for (let i = 0; i < 8; i++) c.handleInput('\x7f');
    c.handleInput('qwen3.8');
    assert.ok(row(c, 'qwen3.8-preset [llama] · preset') < row(c, 'qwen3.8-draft [llama] · draft for main'));
    c.handleInput('\r');
  }, undefined, { favorites: [], modelRegistry: { getAvailable: () => rankedModels } });
  assert.deepEqual(result.notices, []);
  assert.deepEqual(result.selections, [rankedModels[2]]);
});
