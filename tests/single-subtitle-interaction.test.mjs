import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { resolve, sep } from 'node:path';

import { chromium } from 'playwright';
import { resolveChromiumExecutable } from './chromium-executable.mjs';

const projectRoot = resolve(import.meta.dirname, '..');
const chromiumPath = resolveChromiumExecutable({ projectExecutablePath: () => chromium.executablePath() });
const fixturePath = '/tests/fixtures/single-subtitle-interaction.html';

async function startStaticServer() {
  const server = createServer(async (request, response) => {
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    const filePath = resolve(projectRoot, `.${pathname}`);
    if (!filePath.startsWith(`${projectRoot}${sep}`)) {
      response.writeHead(403).end();
      return;
    }
    try {
      const body = await readFile(filePath);
      response.writeHead(200, { 'content-type': filePath.endsWith('.js') ? 'text/javascript' : 'text/html' }).end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  return { server, url: `http://127.0.0.1:${address.port}` };
}

async function withPage(run) {
  const { server, url } = await startStaticServer();
  const browser = await chromium.launch({ executablePath: chromiumPath, headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await page.goto(`${url}${fixturePath}`);
    await page.waitForFunction(() => window.__ready === true);
    await run(page);
    await context.close();
  } finally {
    await browser.close();
    await new Promise((resolveClose) => server.close(resolveClose));
  }
}

test('Given a single subtitle text When the interaction panel is shown Then it anchors to the text top-right edge', async () => {
  await withPage(async (page) => {
    await page.evaluate(() => window.__subpalFixture.showSingle());
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#subpal-subtitle-container')).display !== 'none');

    const textPoint = await page.evaluate(() => {
      const rect = document.querySelector('.subpal-subtitle-text').getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    await page.mouse.move(textPoint.x, textPoint.y);
    await page.waitForFunction(() => window.__subpalFixture.panel.isVisible === true);
    await page.waitForTimeout(350);

    const geometry = await page.evaluate(() => {
      const text = document.querySelector('.subpal-subtitle-text').getBoundingClientRect();
      const panel = document.querySelector('#subpal-interaction-panel').getBoundingClientRect();
      return {
        text: { top: text.top, right: text.right, left: text.left },
        panel: { top: panel.top, right: panel.right, bottom: panel.bottom, left: panel.left }
      };
    });

    assert.ok(Math.abs(geometry.panel.bottom - (geometry.text.top - 8)) <= 2, JSON.stringify(geometry));
    assert.ok(geometry.panel.left < geometry.text.right && geometry.panel.right > geometry.text.right, JSON.stringify(geometry));
  });
});

test('Given a single subtitle text When the pointer moves over the text Then the interaction panel is shown', async () => {
  await withPage(async (page) => {
    await page.evaluate(() => window.__subpalFixture.showSingle());
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#subpal-subtitle-container')).display !== 'none');

    const textPoint = await page.evaluate(() => {
      const rect = document.querySelector('.subpal-subtitle-text').getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    await page.mouse.move(textPoint.x, textPoint.y);
    await page.waitForFunction(() => window.__subpalFixture.panel.isVisible === true);

    const state = await page.evaluate(() => ({
      visible: window.__subpalFixture.panel.isVisible,
      display: getComputedStyle(document.querySelector('#subpal-interaction-panel')).display
    }));
    assert.deepEqual(state, { visible: true, display: 'block' });
  });
});

test('Given a single subtitle region When the pointer moves over blank region space Then the interaction panel stays hidden', async () => {
  await withPage(async (page) => {
    await page.evaluate(() => window.__subpalFixture.showSingle());
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#subpal-subtitle-container')).display !== 'none');

    await page.mouse.move(120, 300);
    await page.waitForTimeout(150);

    const state = await page.evaluate(() => ({
      visible: window.__subpalFixture.panel.isVisible,
      display: getComputedStyle(document.querySelector('#subpal-interaction-panel')).display
    }));
    assert.deepEqual(state, { visible: false, display: 'none' });
  });
});

test('Given a single subtitle region When the blank area is hit Then it does not capture the pointer and the native scrubber still receives clicks', async () => {
  await withPage(async (page) => {
    await page.evaluate(() => window.__subpalFixture.showSingle());
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#subpal-subtitle-container')).display !== 'none');

    const hit = await page.evaluate(() => {
      const blankPoint = { x: 120, y: 300 };
      const element = document.elementFromPoint(blankPoint.x, blankPoint.y);
      const mount = document.querySelector('#subpal-subtitle-container');
      const text = document.querySelector('.subpal-subtitle-text');
      return {
        blankInsideMount: mount.contains(element),
        blankIsText: text.contains(element),
        blankTag: element?.id || element?.tagName || null
      };
    });
    assert.equal(hit.blankInsideMount, false, JSON.stringify(hit));
    assert.equal(hit.blankIsText, false, JSON.stringify(hit));

    await page.mouse.click(120, 575);
    const clicks = await page.evaluate(() => window.__progressClicks);
    assert.equal(clicks, 1);
  });
});

test('Given a bottom-aligned single subtitle When native controls appear Then the subtitle avoids them and restores when they hide', async () => {
  await withPage(async (page) => {
    await page.evaluate(() => window.__subpalFixture.showSingle());
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#subpal-subtitle-container')).display !== 'none');

    await page.evaluate(() => window.__subpalFixture.showControlBar());
    await page.waitForFunction(() => {
      const text = document.querySelector('.subpal-subtitle-text').getBoundingClientRect();
      const bar = document.querySelector('#fake-control-bar').getBoundingClientRect();
      return text.bottom <= bar.top;
    });

    const avoiding = await page.evaluate(() => {
      const container = document.querySelector('#subpal-subtitle-container');
      const text = document.querySelector('.subpal-subtitle-text').getBoundingClientRect();
      const bar = document.querySelector('#fake-control-bar').getBoundingClientRect();
      return {
        transform: container.style.transform,
        dataAvoiding: container.getAttribute('data-avoiding'),
        textBottom: text.bottom,
        barTop: bar.top
      };
    });
    assert.equal(avoiding.dataAvoiding, 'true', JSON.stringify(avoiding));
    assert.ok(avoiding.textBottom <= avoiding.barTop, JSON.stringify(avoiding));

    await page.evaluate(() => window.__subpalFixture.hideControlBar());
    await page.waitForFunction(() => document.querySelector('#subpal-subtitle-container').style.transform === '');
    const restored = await page.evaluate(() => ({
      transform: document.querySelector('#subpal-subtitle-container').style.transform,
      dataAvoiding: document.querySelector('#subpal-subtitle-container').getAttribute('data-avoiding')
    }));
    assert.deepEqual(restored, { transform: '', dataAvoiding: null });
  });
});

test('Given a top-aligned single subtitle When native controls appear Then only the visible text bounds decide whether it moves', async () => {
  await withPage(async (page) => {
    await page.evaluate(() => window.__subpalFixture.showSingle({
      position: { left: 100, top: 100, width: 1080, height: 500, displayAlign: 'before' }
    }));
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#subpal-subtitle-container')).display !== 'none');

    await page.evaluate(() => window.__subpalFixture.showControlBar());
    await page.waitForTimeout(150);

    const state = await page.evaluate(() => {
      const container = document.querySelector('#subpal-subtitle-container');
      const text = document.querySelector('.subpal-subtitle-text').getBoundingClientRect();
      const bar = document.querySelector('#fake-control-bar').getBoundingClientRect();
      return {
        transform: container.style.transform,
        dataAvoiding: container.getAttribute('data-avoiding'),
        textBottom: text.bottom,
        barTop: bar.top
      };
    });
    assert.equal(state.transform, '', JSON.stringify(state));
    assert.equal(state.dataAvoiding, null, JSON.stringify(state));
    assert.ok(state.textBottom < state.barTop, JSON.stringify(state));
  });
});

test('Given a dual subtitle When native controls appear Then the dual mount avoids using the visible text bounds and restores', async () => {
  await withPage(async (page) => {
    await page.evaluate(() => window.__subpalFixture.showDual());
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#subpal-region-container')).display !== 'none');

    await page.evaluate(() => window.__subpalFixture.showControlBar());
    await page.waitForFunction(() => {
      const region = document.querySelector('#subpal-region-container');
      const secondary = document.querySelector('#subpal-secondary-subtitle').getBoundingClientRect();
      const bar = document.querySelector('#fake-control-bar').getBoundingClientRect();
      return region.style.transform.includes('translateY') && secondary.bottom <= bar.top;
    });

    const avoiding = await page.evaluate(() => ({
      regionTransform: document.querySelector('#subpal-region-container').style.transform,
      regionAvoiding: document.querySelector('#subpal-region-container').getAttribute('data-avoiding'),
      singleTransform: document.querySelector('#subpal-subtitle-container').style.transform
    }));
    assert.equal(avoiding.regionAvoiding, 'true', JSON.stringify(avoiding));
    assert.equal(avoiding.singleTransform, '', JSON.stringify(avoiding));

    await page.evaluate(() => window.__subpalFixture.hideControlBar());
    await page.waitForFunction(() => document.querySelector('#subpal-region-container').style.transform === '');
  });
});

test('Given a dual subtitle is avoiding controls When it switches to single Then the old mount restores and the new mount re-applies avoidance', async () => {
  await withPage(async (page) => {
    await page.evaluate(() => window.__subpalFixture.showDual());
    await page.evaluate(() => window.__subpalFixture.showControlBar());
    await page.waitForFunction(() => document.querySelector('#subpal-region-container').style.transform.includes('translateY'));

    await page.evaluate(() => window.__subpalFixture.showSingle({ isDualSubtitle: true, dualEnabled: false }));
    await page.waitForFunction(() => {
      const single = document.querySelector('#subpal-subtitle-container');
      const text = document.querySelector('.subpal-subtitle-text').getBoundingClientRect();
      const bar = document.querySelector('#fake-control-bar').getBoundingClientRect();
      return single.style.transform.includes('translateY') && text.bottom <= bar.top;
    });

    const state = await page.evaluate(() => ({
      regionTransform: document.querySelector('#subpal-region-container').style.transform,
      regionAvoiding: document.querySelector('#subpal-region-container').getAttribute('data-avoiding'),
      singleTransform: document.querySelector('#subpal-subtitle-container').style.transform,
      singleAvoiding: document.querySelector('#subpal-subtitle-container').getAttribute('data-avoiding'),
      currentAnchorIsText: window.__subpalFixture.manager.currentSubtitle.activeTextElement === document.querySelector('.subpal-subtitle-text'),
      hasHiddenPrimaryAnchor: Object.hasOwn(window.__subpalFixture.manager.currentSubtitle, 'primaryContainer')
    }));
    assert.equal(state.regionTransform, '', JSON.stringify(state));
    assert.equal(state.regionAvoiding, null, JSON.stringify(state));
    assert.equal(state.singleAvoiding, 'true', JSON.stringify(state));
    assert.equal(state.currentAnchorIsText, true, JSON.stringify(state));
    assert.equal(state.hasHiddenPrimaryAnchor, false, JSON.stringify(state));
  });
});

test('Given a single subtitle is avoiding native controls When the panel is open Then it follows the text and stays anchored', async () => {
  await withPage(async (page) => {
    await page.evaluate(() => window.__subpalFixture.showSingle());
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#subpal-subtitle-container')).display !== 'none');

    const textPoint = await page.evaluate(() => {
      const rect = document.querySelector('.subpal-subtitle-text').getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    await page.mouse.move(textPoint.x, textPoint.y);
    await page.waitForFunction(() => window.__subpalFixture.panel.isVisible === true);
    await page.waitForTimeout(350);

    const before = await page.evaluate(() => {
      const text = document.querySelector('.subpal-subtitle-text').getBoundingClientRect();
      const panel = document.querySelector('#subpal-interaction-panel').getBoundingClientRect();
      return { textTop: text.top, panelTop: panel.top, panelBottom: panel.bottom };
    });

    await page.evaluate(() => window.__subpalFixture.showControlBar());
    await page.waitForFunction((beforeTop) => {
      const text = document.querySelector('.subpal-subtitle-text').getBoundingClientRect();
      const panel = document.querySelector('#subpal-interaction-panel').getBoundingClientRect();
      return text.top < beforeTop && Math.abs(panel.bottom - (text.top - 8)) <= 2;
    }, before.textTop);

    const after = await page.evaluate(() => {
      const text = document.querySelector('.subpal-subtitle-text').getBoundingClientRect();
      const panel = document.querySelector('#subpal-interaction-panel').getBoundingClientRect();
      return { textTop: text.top, panelTop: panel.top, panelBottom: panel.bottom };
    });
    assert.ok(after.textTop < before.textTop, JSON.stringify({ before, after }));
    assert.ok(after.panelTop < before.panelTop, JSON.stringify({ before, after }));
    assert.ok(Math.abs(after.panelBottom - (after.textTop - 8)) <= 2, JSON.stringify({ before, after }));
  });
});

test('Given the subtitle has avoided native controls When the timeline is clicked under the text Then the click reaches the scrubber', async () => {
  await withPage(async (page) => {
    await page.evaluate(() => window.__subpalFixture.showSingle());
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#subpal-subtitle-container')).display !== 'none');
    await page.evaluate(() => window.__subpalFixture.showControlBar());
    await page.waitForFunction(() => {
      const text = document.querySelector('.subpal-subtitle-text').getBoundingClientRect();
      const bar = document.querySelector('#fake-control-bar').getBoundingClientRect();
      return text.bottom <= bar.top;
    });

    const hit = await page.evaluate(() => {
      const scrubber = document.querySelector('#fake-scrubber').getBoundingClientRect();
      const point = { x: 640, y: scrubber.top + scrubber.height / 2 };
      const element = document.elementFromPoint(point.x, point.y);
      return {
        point,
        isScrubber: element === document.querySelector('#fake-scrubber'),
        isText: document.querySelector('.subpal-subtitle-text').contains(element)
      };
    });
    assert.equal(hit.isScrubber, true, JSON.stringify(hit));
    assert.equal(hit.isText, false, JSON.stringify(hit));

    await page.mouse.click(hit.point.x, hit.point.y);
    assert.equal(await page.evaluate(() => window.__progressClicks), 1);
  });
});

test('Given controls stay visible When a new cue moves the same single mount lower Then avoidance is recomputed with the 30px buffer', async () => {
  await withPage(async (page) => {
    await page.evaluate(() => window.__subpalFixture.showSingle());
    await page.evaluate(() => window.__subpalFixture.showControlBar());
    await page.waitForFunction(() => {
      const text = document.querySelector('.subpal-subtitle-text').getBoundingClientRect();
      const bar = document.querySelector('#fake-control-bar').getBoundingClientRect();
      return text.bottom <= bar.top;
    });

    await page.evaluate(() => window.__subpalFixture.showSingle({
      position: { left: 100, top: 220, width: 1080, height: 500, displayAlign: 'after' }
    }));
    await page.waitForFunction(() => {
      const text = document.querySelector('.subpal-subtitle-text').getBoundingClientRect();
      const bar = document.querySelector('#fake-control-bar').getBoundingClientRect();
      return text.bottom <= bar.top && bar.top - text.bottom >= 28;
    });

    const state = await page.evaluate(() => {
      const container = document.querySelector('#subpal-subtitle-container');
      const text = document.querySelector('.subpal-subtitle-text').getBoundingClientRect();
      const bar = document.querySelector('#fake-control-bar').getBoundingClientRect();
      const scrubber = document.querySelector('#fake-scrubber').getBoundingClientRect();
      return {
        transform: container.style.transform,
        dataAvoiding: container.getAttribute('data-avoiding'),
        gap: bar.top - text.bottom,
        textBottom: text.bottom,
        barTop: bar.top,
        timelineIntersects: text.bottom > scrubber.top && text.top < scrubber.bottom
      };
    });
    assert.equal(state.transform, 'translateY(-190px)', JSON.stringify(state));
    assert.equal(state.dataAvoiding, 'true', JSON.stringify(state));
    assert.ok(state.gap >= 28, JSON.stringify(state));
    assert.equal(state.timelineIntersects, false, JSON.stringify(state));
  });
});

test('Given the panel is open and the pointer has not left When a longer cue renders Then the panel re-anchors to the new text right-top', async () => {
  await withPage(async (page) => {
    await page.evaluate(() => window.__subpalFixture.showSingle({ text: '短句' }));
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#subpal-subtitle-container')).display !== 'none');

    const textPoint = await page.evaluate(() => {
      const rect = document.querySelector('.subpal-subtitle-text').getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    await page.mouse.move(textPoint.x, textPoint.y);
    await page.waitForFunction(() => window.__subpalFixture.panel.isVisible === true);
    await page.waitForTimeout(350);

    const shortGeometry = await page.evaluate(() => {
      const text = document.querySelector('.subpal-subtitle-text').getBoundingClientRect();
      const panel = document.querySelector('#subpal-interaction-panel').getBoundingClientRect();
      return { textRight: text.right, panelCenter: panel.left + panel.width / 2, panelRight: panel.right };
    });

    await page.evaluate(() => window.__subpalFixture.showSingle({ text: '這是一句比較長的測試字幕內容，用來改變文字寬度' }));
    await page.waitForFunction(() => {
      const text = document.querySelector('.subpal-subtitle-text').getBoundingClientRect();
      const panel = document.querySelector('#subpal-interaction-panel').getBoundingClientRect();
      return Math.abs((panel.left + panel.width / 2) - text.right) <= 2 &&
        Math.abs(panel.bottom - (text.top - 8)) <= 2;
    });

    const longGeometry = await page.evaluate(() => {
      const text = document.querySelector('.subpal-subtitle-text').getBoundingClientRect();
      const panel = document.querySelector('#subpal-interaction-panel').getBoundingClientRect();
      return {
        textRight: text.right,
        panelCenter: panel.left + panel.width / 2,
        panelRight: panel.right,
        panelBottom: panel.bottom,
        textTop: text.top
      };
    });
    assert.ok(longGeometry.textRight > shortGeometry.textRight, JSON.stringify({ shortGeometry, longGeometry }));
    assert.ok(Math.abs(longGeometry.panelCenter - longGeometry.textRight) <= 2, JSON.stringify(longGeometry));
    assert.ok(Math.abs(longGeometry.panelBottom - (longGeometry.textTop - 8)) <= 2, JSON.stringify(longGeometry));
  });
});

test('Given the subtitle is already avoiding When controls are re-polled Then the transform stays stable without restarting the animation', async () => {
  await withPage(async (page) => {
    await page.evaluate(() => window.__subpalFixture.showSingle());
    await page.evaluate(() => window.__subpalFixture.showControlBar());
    await page.evaluate(() => window.__subpalFixture.showControlBar());
    await page.evaluate(() => window.__subpalFixture.showControlBar());
    await page.waitForFunction(() => {
      const text = document.querySelector('.subpal-subtitle-text').getBoundingClientRect();
      const bar = document.querySelector('#fake-control-bar').getBoundingClientRect();
      return text.bottom <= bar.top;
    });
    await page.waitForTimeout(300);

    const before = await page.evaluate(() => {
      const container = document.querySelector('#subpal-subtitle-container');
      const text = document.querySelector('.subpal-subtitle-text').getBoundingClientRect();
      return { transform: container.style.transform, textBottom: text.bottom };
    });

    for (let index = 0; index < 3; index += 1) {
      await page.evaluate(() => window.__subpalFixture.showControlBar());
      await page.waitForTimeout(60);
    }

    const after = await page.evaluate(() => {
      const container = document.querySelector('#subpal-subtitle-container');
      const text = document.querySelector('.subpal-subtitle-text').getBoundingClientRect();
      return { transform: container.style.transform, textBottom: text.bottom };
    });
    assert.deepEqual(after, before);
  });
});

test('Given controls stay visible When cues alternate between before and after alignment Then avoidance applies and restores on the same mount', async () => {
  await withPage(async (page) => {
    const region = { left: 100, top: 100, width: 1080, height: 500 };
    await page.evaluate((base) => window.__subpalFixture.showSingle({
      position: { ...base, displayAlign: 'before' }
    }), region);
    await page.evaluate(() => window.__subpalFixture.showControlBar());
    await page.waitForTimeout(150);

    const beforeCue = await page.evaluate(() => ({
      transform: document.querySelector('#subpal-subtitle-container').style.transform,
      dataAvoiding: document.querySelector('#subpal-subtitle-container').getAttribute('data-avoiding')
    }));
    assert.deepEqual(beforeCue, { transform: '', dataAvoiding: null });

    await page.evaluate((base) => window.__subpalFixture.showSingle({
      position: { ...base, displayAlign: 'after' }
    }), region);
    await page.waitForFunction(() => {
      const text = document.querySelector('.subpal-subtitle-text').getBoundingClientRect();
      const bar = document.querySelector('#fake-control-bar').getBoundingClientRect();
      return text.bottom <= bar.top;
    });

    await page.evaluate((base) => window.__subpalFixture.showSingle({
      position: { ...base, displayAlign: 'before' }
    }), region);
    await page.waitForFunction(() => document.querySelector('#subpal-subtitle-container').style.transform === '');

    const restored = await page.evaluate(() => ({
      transform: document.querySelector('#subpal-subtitle-container').style.transform,
      dataAvoiding: document.querySelector('#subpal-subtitle-container').getAttribute('data-avoiding')
    }));
    assert.deepEqual(restored, { transform: '', dataAvoiding: null });
  });
});

for (const intervalMs of [16, 30]) {
  test(`Given controls stay visible When polled every ${intervalMs}ms throughout the avoidance animation Then the offset stays fixed and the text finishes moving during polling`, async () => {
    await withPage(async (page) => {
      await page.evaluate(() => window.__subpalFixture.showSingle());

      const samples = await page.evaluate(async (interval) => {
        const fixture = window.__subpalFixture;
        const container = document.querySelector('#subpal-subtitle-container');
        const text = document.querySelector('.subpal-subtitle-text');
        const bar = document.querySelector('#fake-control-bar');
        text.getBoundingClientRect();
        const started = performance.now();
        const observations = [];
        do {
          fixture.showControlBar();
          observations.push({
            elapsed: performance.now() - started,
            targetY: new DOMMatrixReadOnly(container.style.transform).m42,
            actualY: new DOMMatrixReadOnly(getComputedStyle(container).transform).m42,
            textBottom: text.getBoundingClientRect().bottom,
            barTop: bar.getBoundingClientRect().top
          });
          if (observations.at(-1).elapsed >= 700) break;
          await new Promise((done) => setTimeout(done, interval));
        } while (true);
        return observations;
      }, intervalMs);

      assert.ok(samples.length >= 20, JSON.stringify(samples));
      assert.equal(samples.find((sample) => sample.targetY !== -70), undefined, JSON.stringify(samples));
      const settledSamples = samples.filter((sample) => sample.elapsed >= 260);
      assert.ok(settledSamples.length > 0);
      for (const sample of settledSamples) {
        assert.ok(Math.abs(sample.actualY + 70) <= 1, JSON.stringify(sample));
        assert.ok(Math.abs(sample.textBottom - 530) <= 1, JSON.stringify(sample));
        assert.ok(Math.abs(sample.barTop - sample.textBottom - 30) <= 1, JSON.stringify(sample));
      }
    });
  });
}

test('Given the single subtitle is partway through restoring When controls reappear and keep polling Then it returns to the full avoidance offset', async () => {
  await withPage(async (page) => {
    await page.evaluate(() => window.__subpalFixture.showSingle());
    await page.evaluate(() => window.__subpalFixture.showControlBar());
    await page.waitForFunction(() => Math.abs(new DOMMatrixReadOnly(
      getComputedStyle(document.querySelector('#subpal-subtitle-container')).transform
    ).m42 + 70) <= 0.01);

    const result = await page.evaluate(async () => {
      const fixture = window.__subpalFixture;
      const container = document.querySelector('#subpal-subtitle-container');
      const text = document.querySelector('.subpal-subtitle-text');
      const bar = document.querySelector('#fake-control-bar');
      const actualY = () => new DOMMatrixReadOnly(getComputedStyle(container).transform).m42;
      fixture.hideControlBar();
      const restoreStarted = performance.now();
      do {
        await new Promise(requestAnimationFrame);
      } while ((container.style.transform !== '' || actualY() <= -69 || actualY() >= -1) &&
        performance.now() - restoreStarted < 1000);
      const restoring = { inline: container.style.transform, actualY: actualY() };

      const samples = [];
      const started = performance.now();
      do {
        fixture.showControlBar();
        samples.push({
          elapsed: performance.now() - started,
          targetY: new DOMMatrixReadOnly(container.style.transform).m42,
          actualY: actualY(),
          gap: bar.getBoundingClientRect().top - text.getBoundingClientRect().bottom
        });
        if (samples.at(-1).elapsed >= 350) break;
        await new Promise((done) => setTimeout(done, 16));
      } while (true);
      return { restoring, samples };
    });

    assert.equal(result.restoring.inline, '', JSON.stringify(result));
    assert.ok(result.restoring.actualY > -69 && result.restoring.actualY < -1, JSON.stringify(result));
    assert.equal(result.samples.find((sample) => sample.targetY !== -70), undefined, JSON.stringify(result));
    const settledSamples = result.samples.filter((sample) => sample.elapsed >= 260);
    assert.ok(settledSamples.length > 0);
    for (const sample of settledSamples) {
      assert.ok(Math.abs(sample.actualY + 70) <= 1, JSON.stringify(sample));
      assert.ok(Math.abs(sample.gap - 30) <= 1, JSON.stringify(sample));
    }
  });
});

test('Given a fractional subtitle region When controls keep polling during avoidance Then serialization noise does not retarget the animation', async () => {
  await withPage(async (page) => {
    await page.evaluate(() => window.__subpalFixture.showSingle({
      position: { left: 100, top: 100.0625, width: 1080, height: 500, displayAlign: 'after' }
    }));

    const samples = await page.evaluate(async () => {
      const fixture = window.__subpalFixture;
      const container = document.querySelector('#subpal-subtitle-container');
      const text = document.querySelector('.subpal-subtitle-text');
      text.getBoundingClientRect();
      const started = performance.now();
      const observations = [];
      do {
        fixture.showControlBar();
        observations.push({
          elapsed: performance.now() - started,
          targetY: new DOMMatrixReadOnly(container.style.transform).m42,
          actualY: new DOMMatrixReadOnly(getComputedStyle(container).transform).m42,
          textBottom: text.getBoundingClientRect().bottom
        });
        if (observations.at(-1).elapsed >= 700) break;
        await new Promise((done) => setTimeout(done, 16));
      } while (true);
      return observations;
    });

    assert.ok(samples.length >= 20, JSON.stringify(samples));
    assert.equal(new Set(samples.map((sample) => sample.targetY)).size, 1, JSON.stringify(samples));
    assert.ok(Math.abs(samples[0].targetY + 70.0625) <= 0.001, JSON.stringify(samples[0]));
    const settledSamples = samples.filter((sample) => sample.elapsed >= 260);
    assert.ok(settledSamples.length > 0);
    for (const sample of settledSamples) {
      assert.ok(Math.abs(sample.actualY + 70.0625) <= 0.05, JSON.stringify(sample));
      assert.ok(Math.abs(sample.textBottom - 530) <= 0.05, JSON.stringify(sample));
    }
  });
});
