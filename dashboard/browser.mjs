import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import { dashboard } from './server.mjs';
const dir = mkdtempSync(join(tmpdir(), 'zenera-browser-'));
const shots = '.out/dashboard';
mkdirSync(shots, { recursive: true });
let server, browser, page;
const errors = [];
async function start() {
    const key = randomUUID();
    server = dashboard({ key, dir });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await page.goto('http://127.0.0.1:' + server.address().port + '/#' + key);
    await page.waitForSelector('#health:text("Live")');
}
async function shutdown() {
    if (server?.listening) {
        server.close();
        server.closeAllConnections();
        await once(server, 'close');
    }
}
const tab = (id) => page.click('[data-tab="' + id + '"]');
const fill = (id, value) => page.fill('#' + id, value);
const click = (id) => page.click('#' + id);
const waitFor = (id, text) =>
    page
        .locator('#' + id)
        .getByText(text, { exact: false })
        .first()
        .waitFor();
try {
    browser = await chromium.launch({
        channel: process.env.ZEN_BROWSER || 'chrome',
        headless: true,
        chromiumSandbox: true,
    });
    page = await browser.newPage({ colorScheme: 'light', viewport: { width: 1366, height: 768 } });
    page.setDefaultTimeout(9000);
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('dialog', (dialog) => dialog.accept());
    await start();
    await click('theme');
    assert.equal(await page.getAttribute('html', 'data-mode'), 'dark');
    await tab('agents');
    await fill('agent-name', 'reviewer');
    await fill('agent-prompt', 'Check only the supplied data.');
    await click('agent-save');
    await page.waitForFunction(() =>
        document.querySelector('#agent-choice option[value="reviewer"]'),
    );
    await tab('workflows');
    await fill('flow-name', 'review');
    await fill('flow-steps', 'reviewer | always | approve');
    await click('flow-save');
    await page.waitForFunction(() => document.querySelector('#flow-choice option[value="review"]'));
    await page.selectOption('#flow-choice', 'review');
    await fill('flow-task', 'Check supplied data');
    await click('flow-run');
    await page.waitForSelector('#managed-approve');
    await click('managed-stop');
    await page.waitForSelector('#managed-stop', { state: 'hidden' });
    console.log('Agent creation, workflow approval gate and cancellation passed');
    await tab('api');
    await fill('records', 'bad json');
    await click('first');
    await page.waitForSelector('#notice:not(:empty)');
    await fill('records', '[1,2,3]');
    await fill('size', '1');
    await fill('pages', '2');
    await click('first');
    await click('next');
    await page.waitForFunction(() =>
        document.querySelector('#output').textContent.includes('"hasMore": false'),
    );
    await fill('bench-count', '6');
    await click('bench-start');
    await page.waitForFunction(() =>
        document.querySelector('#bench-status').textContent.includes('6/6 passed'),
    );
    await tab('tests');
    await click('suite-runtime');
    await page.waitForFunction(
        () => document.querySelector('#detail').textContent.includes('passed'),
        undefined,
        { timeout: 60000 },
    );
    await shutdown();
    await start();
    assert.equal(await page.getAttribute('html', 'data-mode'), 'dark');
    await tab('logs');
    await fill('search', 'runtime');
    await page.selectOption('#filter', 'passed');
    await page.waitForFunction(
        () =>
            document.querySelectorAll('#runs button').length === 1 &&
            document.querySelector('#runs').textContent.includes('runtime'),
    );
    await tab('workflows');
    assert.equal(await page.locator('#flow-choice option[value="review"]').count(), 1);
    await tab('overview');
    await page.waitForFunction(() =>
        document.querySelector('#latest').textContent.includes('Latest'),
    );
    console.log(
        'Invalid input, pagination, concurrent simulation, tests, persisted history, search, filters and metrics passed',
    );
    for (const [width, height] of [
        [1920, 1080],
        [1366, 768],
        [768, 1024],
        [390, 844],
    ]) {
        await page.setViewportSize({ width, height });
        if (width === 768) await click('theme');
        for (const id of ['overview', 'agents', 'workflows', 'api', 'tests', 'logs', 'settings']) {
            await tab(id);
            await page.waitForSelector('#' + id);
            const overflow = await page.evaluate(
                () => document.documentElement.scrollWidth - innerWidth,
            );
            assert.ok(overflow <= 1, id + ' overflows by ' + overflow + ' at ' + width);
            if (id === 'overview') {
                await page.evaluate(() => window.scrollTo(0, 0));
                await page.screenshot({ path: shots + '/' + width + '.png', fullPage: true });
            }
        }
        console.log(width + 'x' + height + ' all seven sections passed');
    }
    await tab('workflows');
    await page.selectOption('#flow-choice', 'review');
    await click('flow-delete');
    await page.waitForFunction(
        () => !document.querySelector('#flow-choice option[value="review"]'),
    );
    await tab('agents');
    await page.selectOption('#agent-choice', 'reviewer');
    await click('agent-delete');
    await page.waitForFunction(
        () => !document.querySelector('#agent-choice option[value="reviewer"]'),
    );
    assert.deepEqual(errors, []);
    console.log('Confirmed workflow and agent deletion passed');
} catch (e) {
    if (page && !page.isClosed())
        console.error(
            'UI error',
            await page
                .locator('#notice')
                .textContent({ timeout: 1000 })
                .catch(() => ''),
            errors,
        );
    throw e;
} finally {
    await browser?.close();
    await shutdown();
    rmSync(dir, { recursive: true, force: true });
}
