import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

async function loadSubtitleDisplay() {
  const context = vm.createContext({ console, setTimeout, clearTimeout });
  const source = await readFile(new URL('../content/ui/subtitle-display.js', import.meta.url), 'utf8');
  const module = new vm.SourceTextModule(source, { context, identifier: 'content/ui/subtitle-display.js' });
  const dependencies = new Map([
    ['../system/messaging.js', new vm.SourceTextModule('export const dispatchInternalEvent = () => {};', { context })],
    ['./netflix-player-adapter.js', new vm.SourceTextModule('export const getPlayerAdapter = () => ({ getCurrentPlayerBounds: () => ({ width: 1920 }) });', { context })]
  ]);
  await module.link((specifier) => dependencies.get(specifier));
  await module.evaluate();
  return module.namespace.SubtitleDisplay;
}

test('Given a single subtitle style When applied Then letter spacing and incoming outline shadow reach the text element', async () => {
  const SubtitleDisplay = await loadSubtitleDisplay();
  const display = new SubtitleDisplay();
  display.element = { style: {} };
  display.setStyle({
    letterSpacing: '2.5px',
    textShadow: '0 0 2px #111, 0 0 4px #111'
  });

  display.applySubtitleStyle();

  assert.equal(display.element.style.letterSpacing, '2.5px');
  assert.equal(display.element.style.textShadow, '0 0 2px #111, 0 0 4px #111');
  assert.notEqual(display.element.style.boxShadow, '0 0 0 2px rgba(0, 0, 0, 0.75)');
});

test('Given dual subtitle styles When applied Then primary and secondary containers receive spacing and outline shadow', async () => {
  const SubtitleDisplay = await loadSubtitleDisplay();
  const display = new SubtitleDisplay();
  display.isDualMode = true;
  display.primaryContainer = { style: {} };
  display.secondaryContainer = { style: {} };

  display.setDualModeStyles({
    primary: {
      fontSize: '40px',
      fontFamily: 'Arial, sans-serif',
      color: '#ffffff',
      backgroundColor: 'transparent',
      letterSpacing: '1px',
      textShadow: '1px 0 0 #000'
    },
    secondary: {
      fontSize: '24px',
      fontFamily: 'Arial, sans-serif',
      color: '#ffff00',
      backgroundColor: 'transparent',
      letterSpacing: '3px',
      textShadow: '2px 0 0 #222'
    }
  });

  assert.equal(display.primaryContainer.style.letterSpacing, '1px');
  assert.equal(display.primaryContainer.style.textShadow, '1px 0 0 #000');
  assert.equal(display.secondaryContainer.style.letterSpacing, '3px');
  assert.equal(display.secondaryContainer.style.textShadow, '2px 0 0 #222');
});

test('Given style data without letter spacing When applied Then subtitle elements fall back to zero spacing', async () => {
  const SubtitleDisplay = await loadSubtitleDisplay();
  const display = new SubtitleDisplay();
  display.element = { style: {} };
  display.primaryContainer = { style: {} };

  display.applySubtitleStyle();
  display.applyStylesToContainer(display.primaryContainer, {
    fontSize: '32px',
    fontFamily: 'Arial, sans-serif',
    color: '#ffffff',
    backgroundColor: 'rgba(0, 0, 0, 0.75)'
  });

  assert.equal(display.element.style.letterSpacing, '0px');
  assert.equal(display.primaryContainer.style.letterSpacing, '0px');
});

test('Given intercept subtitle data with dual mode disabled When shown Then primary text uses the single subtitle style path', async () => {
  const SubtitleDisplay = await loadSubtitleDisplay();
  const display = new SubtitleDisplay();
  display.isInitialized = true;
  display.container = { style: {} };
  display.element = { style: {}, textContent: '' };
  display.setStyle({
    letterSpacing: '1.5px',
    textShadow: '-3px 0 0 #112233'
  });

  display.show({
    text: '主要字幕',
    isDualSubtitle: true,
    dualSubtitleData: {
      isDualModeEnabled: false,
      primaryText: '主要字幕',
      secondaryText: ''
    }
  });

  assert.equal(display.isDualMode, false);
  assert.equal(display.container.style.display, 'block');
  assert.equal(display.element.textContent, '主要字幕');
  assert.equal(display.element.style.letterSpacing, '1.5px');
  assert.equal(display.element.style.textShadow, '-3px 0 0 #112233');
});

test('Given an uninitialized display When shown Then it reports failure instead of a committed render', async () => {
  const SubtitleDisplay = await loadSubtitleDisplay();
  const display = new SubtitleDisplay();
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);

  let committed;
  try {
    committed = display.show({ text: '未初始化', mode: 'dom' });
  } finally {
    console.error = originalError;
  }

  assert.equal(committed, false);
  assert.equal(errors.length, 1);
  assert.equal(display.currentSubtitle, null);
});

test('Given a tall bottom-aligned region When a single subtitle is shown Then its background stays text-sized', async () => {
  const SubtitleDisplay = await loadSubtitleDisplay();
  const display = new SubtitleDisplay();
  display.isInitialized = true;
  display.container = { style: { display: 'none' } };
  display.element = { style: {}, textContent: '', offsetHeight: 0 };

  display.show({
    text: '要不要打賭是他殺了他？',
    mode: 'intercept',
    position: { left: 192, top: 95, width: 1536, height: 756, displayAlign: 'after' }
  });

  assert.equal(display.element.style.height, 'auto');
  assert.equal(display.container.style.top, '95px');
  assert.equal(display.container.style.height, '756px');
  assert.equal(display.container.style.display, 'flex');
  assert.equal(display.container.style.justifyContent, 'flex-end');
  assert.equal(display.container.style.alignItems, 'center');
});

test('Given an initialized display When a single subtitle is committed Then show reports success', async () => {
  const SubtitleDisplay = await loadSubtitleDisplay();
  const display = new SubtitleDisplay();
  display.isInitialized = true;
  display.container = { style: {} };
  display.element = { style: {}, textContent: '' };

  const committed = display.show({ text: '單語字幕', mode: 'dom' });

  assert.equal(committed, true);
  assert.equal(display.container.style.display, 'block');
  assert.equal(display.element.textContent, '單語字幕');
});

test('Given a dual subtitle When switched to single at the same region Then the single container is positioned immediately', async () => {
  const SubtitleDisplay = await loadSubtitleDisplay();
  const display = new SubtitleDisplay();
  display.isInitialized = true;
  display.container = { style: {} };
  display.element = { style: {}, textContent: '' };
  display.primaryContainer = { style: {}, textContent: '' };
  display.secondaryContainer = { style: {}, textContent: '' };
  display.regionContainer = { style: {} };
  const position = { left: 192, top: 95, width: 1536, height: 756, displayAlign: 'after' };

  display.show({
    mode: 'intercept', position, isDualSubtitle: true,
    dualSubtitleData: { isDualModeEnabled: true, primaryText: '主要字幕', secondaryText: 'Secondary' }
  });
  display.show({
    text: '主要字幕', mode: 'intercept', position, isDualSubtitle: true,
    dualSubtitleData: { isDualModeEnabled: false, primaryText: '主要字幕', secondaryText: '' }
  });

  assert.equal(display.container.style.left, '192px');
  assert.equal(display.container.style.top, '95px');
  assert.equal(display.container.style.width, '1536px');
  assert.equal(display.container.style.justifyContent, 'flex-end');
  assert.equal(display.element.style.height, 'auto');
  assert.equal(display.primaryContainer.style.display, 'none');
  assert.equal(display.secondaryContainer.style.display, 'none');
});

test('Given consecutive single cues at the same region When display alignment changes Then each cue realigns without stretching the text', async () => {
  const SubtitleDisplay = await loadSubtitleDisplay();
  const display = new SubtitleDisplay();
  display.isInitialized = true;
  display.container = { style: { display: 'none' } };
  display.element = { style: {}, textContent: '', offsetHeight: 0 };
  const region = { left: 192, top: 95, width: 1536, height: 756 };

  display.show({ text: '第一句', mode: 'intercept', position: { ...region, displayAlign: 'before' } });
  assert.equal(display.container.style.justifyContent, 'flex-start');

  display.show({ text: '第二句', mode: 'intercept', position: { ...region, displayAlign: 'center' } });
  assert.equal(display.container.style.justifyContent, 'center');

  display.show({ text: '第三句', mode: 'intercept', position: { ...region, displayAlign: 'after' } });
  assert.equal(display.container.style.justifyContent, 'flex-end');

  assert.equal(display.element.style.height, 'auto');
  assert.equal(display.container.style.height, '756px');
  assert.equal(display.container.style.alignItems, 'center');
});

test('Given a single cue at an unchanged origin When the region size changes Then the container adopts the new bounds', async () => {
  const SubtitleDisplay = await loadSubtitleDisplay();
  const display = new SubtitleDisplay();
  display.isInitialized = true;
  display.container = { style: { display: 'none' } };
  display.element = { style: {}, textContent: '', offsetHeight: 0 };

  display.show({
    text: '第一句', mode: 'intercept',
    position: { left: 192, top: 95, width: 1536, height: 756, displayAlign: 'after' }
  });
  assert.equal(display.container.style.width, '1536px');
  assert.equal(display.container.style.height, '756px');

  display.show({
    text: '第二句', mode: 'intercept',
    position: { left: 192, top: 95, width: 1200, height: 600, displayAlign: 'after' }
  });
  assert.equal(display.container.style.width, '1200px');
  assert.equal(display.container.style.height, '600px');
  assert.equal(display.container.style.justifyContent, 'flex-end');
  assert.equal(display.element.style.height, 'auto');
});

test('Given an initialized display When a dual subtitle is committed Then show reports success', async () => {
  const SubtitleDisplay = await loadSubtitleDisplay();
  const display = new SubtitleDisplay();
  display.isInitialized = true;
  display.primaryContainer = { style: {}, textContent: '' };
  display.secondaryContainer = { style: {}, textContent: '' };

  const committed = display.show({
    isDualSubtitle: true,
    dualSubtitleData: {
      isDualModeEnabled: true,
      primaryText: '主要字幕',
      secondaryText: 'Secondary line'
    }
  });

  assert.equal(committed, true);
  assert.equal(display.isDualMode, true);
  assert.equal(display.primaryContainer.textContent, '主要字幕');
  assert.equal(display.secondaryContainer.textContent, 'Secondary line');
});

test('Given a fetched replacement contains HTML When rendered Then it remains literal pre-wrapped text', async () => {
  const SubtitleDisplay = await loadSubtitleDisplay();
  const display = new SubtitleDisplay();
  let innerHtmlWrites = 0;
  display.element = {
    style: {},
    textContent: '',
    set innerHTML(_value) { innerHtmlWrites += 1; }
  };

  display.updateSubtitleContent({
    text: '<img src=x onerror=alert(1)>\nReplacement',
    htmlContent: '<b>must-not-render</b>',
    isReplaced: true
  });

  assert.equal(display.element.textContent, '<img src=x onerror=alert(1)>\nReplacement');
  assert.equal(display.element.style.whiteSpace, 'pre-wrap');
  assert.equal(innerHtmlWrites, 0);
});
