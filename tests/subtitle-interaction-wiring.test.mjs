import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';
import { SUPPORTED_LANGUAGES } from '../content/system/config/config-schema.js';

async function loadManager() {
  const context = vm.createContext({
    console,
    Date,
    document: { getElementById: () => null },
    window: {},
    setInterval: () => 1,
    clearInterval,
    clearTimeout,
    setTimeout: () => 1
  });
  const source = await readFile(new URL('../content/ui/ui-manager-new.js', import.meta.url), 'utf8');
  const module = new vm.SourceTextModule(source, { context, identifier: 'content/ui/ui-manager-new.js' });
  const emptyClass = (name) => new vm.SourceTextModule(`export class ${name} {}`, { context });
  const dependencies = new Map([
    ['../system/config/config-schema.js', new vm.SyntheticModule(['SUPPORTED_LANGUAGES'], function () {
      this.setExport('SUPPORTED_LANGUAGES', SUPPORTED_LANGUAGES);
    }, { context })],
    ['./subtitle-display.js', emptyClass('SubtitleDisplay')],
    ['./interaction-panel.js', emptyClass('InteractionPanel')],
    ['./submission-dialog.js', emptyClass('SubmissionDialog')],
    ['./fullscreen-handler.js', emptyClass('FullscreenHandler')],
    ['./ui-avoidance-handler.js', emptyClass('UIAvoidanceHandler')],
    ['./toast-manager.js', emptyClass('ToastManager')],
    ['./netflix-player-adapter.js', new vm.SourceTextModule('export const getPlayerAdapter = () => ({});', { context })],
    ['../system/messaging.js', new vm.SourceTextModule('export const registerInternalEventHandler = () => () => {}; export const dispatchInternalEvent = () => {};', { context })],
    ['../system/capabilities/contributions.js', new vm.SourceTextModule('export const createPageContributions = () => ({});', { context })],
    ['../core/subtitle-replacer.js', emptyClass('SubtitleReplacer')]
  ]);
  await module.link((specifier) => dependencies.get(specifier));
  await module.evaluate();
  return new module.namespace.UIManager();
}

test('Given a dual flag with dual mode disabled When showSubtitle renders single Then the visible text is the anchor and the hidden primary container is not attached', async () => {
  const manager = await loadManager();
  const hiddenPrimary = { style: { display: 'none' } };
  const textElement = { id: 'subpal-subtitle-text' };
  manager.isInitialized = true;
  manager.subtitleReplacer = { isInitialized: false };
  manager.syncNativeSubtitleVisibilityForSubtitle = () => {};
  manager.updateVoteDisplay = () => {};
  manager.setupSubtitleHoverEvents = () => {};
  manager.subtitleDisplay = {
    primaryContainer: hiddenPrimary,
    show: () => true,
    getInteractionTarget: () => textElement
  };

  await manager.showSubtitle({
    text: '單語字幕',
    mode: 'dom',
    timestamp: 1,
    isDualSubtitle: true,
    dualSubtitleData: { isDualModeEnabled: false, primaryText: '單語字幕', secondaryText: '' }
  });

  assert.equal(manager.currentSubtitle.activeTextElement, textElement);
  assert.equal(Object.hasOwn(manager.currentSubtitle, 'primaryContainer'), false);
});

function makeElement({ id, display = 'block', visibility = 'visible', opacity = 1, rect, children = [], textRect = null }) {
  const element = {
    id,
    children,
    style: {},
    attributes: {},
    isConnected: true,
    _display: display,
    _visibility: visibility,
    _opacity: opacity,
    _rect: rect,
    getBoundingClientRect() {
      return element._rect;
    },
    querySelector(selector) {
      return selector === '.subpal-subtitle-text' ? element._text : null;
    },
    setAttribute(name, value) {
      element.attributes[name] = String(value);
    },
    removeAttribute(name) {
      delete element.attributes[name];
    }
  };
  if (textRect) {
    element._text = { getBoundingClientRect: () => textRect };
  }
  return element;
}

async function loadAvoidanceHandler() {
  const context = vm.createContext({ console, Date, setTimeout, clearTimeout, requestAnimationFrame: () => 1, cancelAnimationFrame: () => {} });
  context.getComputedStyle = (element) => ({
    display: element._display ?? 'block',
    visibility: element._visibility ?? 'visible',
    opacity: element._opacity ?? 1
  });
  context.document = { querySelector: () => null };
  const source = await readFile(new URL('../content/ui/ui-avoidance-handler.js', import.meta.url), 'utf8');
  const module = new vm.SourceTextModule(source, { context, identifier: 'content/ui/ui-avoidance-handler.js' });
  const dependencies = new Map([
    ['../system/messaging.js', new vm.SourceTextModule('export const registerInternalEventHandler = () => () => {};', { context })]
  ]);
  await module.link((specifier) => dependencies.get(specifier));
  await module.evaluate();
  return { handler: new module.namespace.UIAvoidanceHandler(), context };
}

test('Given the active mount switches from dual region to single text When controls stay visible Then the old mount restores and the new mount is offset by the text bounds', async () => {
  const { handler, context } = await loadAvoidanceHandler();
  const textRect = { top: 550, bottom: 596, left: 500, right: 780, width: 280, height: 46 };
  const single = makeElement({
    id: 'subpal-subtitle-container',
    display: 'flex',
    rect: { top: 100, bottom: 600, left: 100, right: 1180, width: 1080, height: 500 },
    textRect
  });
  const primary = makeElement({ id: 'subpal-primary-subtitle', rect: { top: 500, bottom: 596, left: 400, right: 880, width: 480, height: 96 } });
  const region = makeElement({
    id: 'subpal-region-container',
    display: 'flex',
    rect: { top: 100, bottom: 600, left: 100, right: 1180, width: 1080, height: 500 },
    children: [primary]
  });
  region.style.transform = 'translateY(-70px)';
  region.attributes['data-avoiding'] = 'true';

  context.document.querySelector = (selector) => {
    if (selector === '#subpal-subtitle-container') return single;
    if (selector === '#subpal-region-container') return region;
    return null;
  };
  handler.isAvoiding = true;
  handler.avoidanceTarget = region;

  handler.processStateChange({ visible: true, opacity: 1, position: { top: 560, bottom: 700 } });

  assert.equal(region.style.transform, '');
  assert.equal(region.attributes['data-avoiding'], undefined);
  assert.equal(single.style.transform, 'translateY(-66px)');
  assert.equal(single.attributes['data-avoiding'], 'true');
  assert.equal(handler.avoidanceTarget, single);
});

test('Given a top-aligned single subtitle whose region overlaps controls When only the text does not overlap Then no avoidance transform is applied', async () => {
  const { handler, context } = await loadAvoidanceHandler();
  const single = makeElement({
    id: 'subpal-subtitle-container',
    display: 'flex',
    rect: { top: 100, bottom: 600, left: 100, right: 1180, width: 1080, height: 500 },
    textRect: { top: 100, bottom: 146, left: 500, right: 780, width: 280, height: 46 }
  });
  const region = makeElement({
    id: 'subpal-region-container',
    display: 'flex',
    rect: { top: 100, bottom: 600, left: 100, right: 1180, width: 1080, height: 500 }
  });

  context.document.querySelector = (selector) => {
    if (selector === '#subpal-subtitle-container') return single;
    if (selector === '#subpal-region-container') return region;
    return null;
  };

  handler.processStateChange({ visible: true, opacity: 1, position: { top: 560, bottom: 700 } });

  assert.equal(single.style.transform, undefined);
  assert.equal(region.style.transform, undefined);
  assert.equal(handler.isAvoiding, false);
});
