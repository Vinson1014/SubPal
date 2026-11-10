import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import vm from 'node:vm';

async function createHarness() {
  function createElement() {
    return {
      style: {}, dataset: {}, children: [], parentElement: null, offsetHeight: 40,
      addEventListener() {},
      appendChild(child) {
        child.parentElement?.removeChild(child);
        this.children.push(child);
        child.parentElement = this;
      },
      removeChild(child) {
        this.children.splice(this.children.indexOf(child), 1);
        child.parentElement = null;
      }
    };
  }

  const document = new EventTarget();
  document.body = createElement();
  document.fullscreenElement = null;
  document.createElement = createElement;
  const timers = [];
  const context = vm.createContext({
    document, console,
    requestAnimationFrame: callback => callback(),
    setTimeout: (callback, delay) => { timers.push({ callback, delay }); }
  });
  const config = new vm.SyntheticModule(['configBridge'], function () {
    this.setExport('configBridge', { get: () => false, subscribe() {} });
  }, { context });
  await config.link(() => {});
  await config.evaluate();
  const source = await readFile(new URL('../content/ui/toast-manager.js', import.meta.url), 'utf8');
  const module = new vm.SourceTextModule(source, {
    context,
    importModuleDynamically: () => config
  });
  await module.link(() => {});
  await module.evaluate();
  const manager = new module.namespace.ToastManager();
  await manager.initialize();

  return {
    manager, document, createElement,
    changeFullscreen(element) {
      document.fullscreenElement = element;
      document.dispatchEvent(new Event('fullscreenchange'));
    },
    async runTimers(delay) {
      const pending = timers.filter(timer => timer.delay === delay);
      for (const timer of pending) {
        timers.splice(timers.indexOf(timer), 1);
        timer.callback();
      }
      await Promise.resolve();
    }
  };
}

test('new toasts mount inside the active fullscreen element, or body in normal mode', async () => {
  const { manager, document, changeFullscreen, createElement } = await createHarness();
  manager.show('normal', 'info', { persistent: true });
  assert.equal(document.body.children.length, 1);

  const player = createElement();
  changeFullscreen(player);
  manager.show('fullscreen', 'info', { persistent: true });
  assert.ok(player.children.some(toast => toast.children.some(child => child.textContent === 'fullscreen')));
  manager.cleanup();
});

test('existing toasts follow fullscreen entry, target changes and exit without recreation', async () => {
  const { manager, document, changeFullscreen, createElement } = await createHarness();
  const id = manager.show('existing', 'info', { persistent: true });
  const toast = document.body.children[0];
  const player = createElement();
  changeFullscreen(player);
  assert.equal(toast.parentElement, player);
  assert.equal(toast.dataset.toastId, id);

  const otherPlayer = createElement();
  changeFullscreen(otherPlayer);
  assert.equal(toast.parentElement, otherPlayer);
  assert.equal(player.children.length, 0);

  changeFullscreen(null);
  assert.equal(toast.parentElement, document.body);
  assert.equal(manager.getStatus().activeToasts, 1);
  manager.cleanup();
});

test('queued toasts use the current fullscreen target and retain automatic expiry', async () => {
  const { manager, document, changeFullscreen, createElement, runTimers } = await createHarness();
  manager.configure({ maxConcurrentToasts: 1 });
  manager.show('first', 'info', { duration: 1000 });
  const first = document.body.children[0];
  manager.show('queued', 'info', { duration: 2000 });
  assert.equal(manager.getStatus().queueLength, 1);

  const player = createElement();
  changeFullscreen(player);
  await runTimers(1000);
  await runTimers(300);
  assert.equal(first.parentElement, null);
  assert.equal(player.children.length, 1);
  assert.ok(player.children[0].children.some(child => child.textContent === 'queued'));
  assert.equal(manager.getStatus().queueLength, 0);

  changeFullscreen(null);
  await runTimers(2000);
  await runTimers(300);
  assert.equal(document.body.children.length, 0);
  assert.equal(manager.getStatus().activeToasts, 0);
  manager.cleanup();
});

test('cleanup removes the fullscreen listener and reinitialization does not accumulate listeners', async () => {
  const { manager, document, changeFullscreen, createElement, runTimers } = await createHarness();
  manager.show('cleanup', 'info', { persistent: true });
  const toast = document.body.children[0];
  assert.equal(getEventListeners(document, 'fullscreenchange').length, 1);

  manager.cleanup();
  assert.equal(getEventListeners(document, 'fullscreenchange').length, 0);
  changeFullscreen(createElement());
  assert.equal(toast.parentElement, document.body);
  await runTimers(300);
  assert.equal(toast.parentElement, null);

  await manager.initialize();
  assert.equal(getEventListeners(document, 'fullscreenchange').length, 1);
  manager.show('reinitialized', 'info', { persistent: true });
  assert.equal(document.fullscreenElement.children.length, 1);
  manager.cleanup();
  await runTimers(300);
  assert.equal(getEventListeners(document, 'fullscreenchange').length, 0);
  assert.equal(manager.getStatus().activeToasts, 0);
});
