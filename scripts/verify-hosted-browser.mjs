import assert from 'node:assert/strict';
import { log } from 'node:console';
import { chromium } from 'playwright-core';
import { certificatePin } from './hosted-dev-tools.mjs';

export async function verifyHostedDashboard({ origin, cert, endpoint, password, startWorker }) {
  const browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
    args: ['--ignore-certificate-errors-spki-list=' + certificatePin(cert)],
  });
  const errors = [];
  async function signIn(page, username = 'shop') {
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(origin);
    await page.getByLabel('Username').fill(username);
    await page.getByLabel('Password').fill(password);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  }
  try {
    const page = await browser.newPage({ viewport: { width: 1265, height: 600 } });
    await signIn(page);
    await page.getByRole('heading', { name: 'Designated Tally computer' }).waitFor();
    const railFits = await page
      .locator('aside.sidebar')
      .evaluate((rail) => rail.scrollWidth <= rail.clientWidth);
    assert.ok(railFits, 'The sidebar must fit its labels even when it scrolls vertically.');
    const connector = await page.locator('section.hosted-connector').boundingBox();
    const tally = await page
      .getByRole('heading', { name: 'Tally', exact: true })
      .locator('..')
      .boundingBox();
    assert.ok(tally.y > connector.y + connector.height, 'Connections cards need a visible gap.');
    await page.getByRole('button', { name: 'Quotations', exact: true }).click();
    await page.getByRole('heading', { name: 'Quotations', level: 1 }).waitFor();
    await page.getByRole('button', { name: 'View connections', exact: true }).click();
    await page.getByRole('heading', { name: 'Connections', level: 1 }).waitFor();
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByLabel('Connection address').fill(endpoint);
    const saved = page.waitForResponse(
      (res) => res.url() === origin + '/api/settings' && res.request().method() === 'POST',
    );
    await page.getByRole('button', { name: 'Save settings', exact: true }).click();
    assert.equal((await saved).status(), 200);
    await page.getByRole('button', { name: 'Connections', exact: true }).click();
    await page.getByRole('button', { name: 'Use this Tally computer' }).click();
    await page.getByText('Computer connected.', { exact: false }).waitFor();
    await page.getByText('Run Status.cmd', { exact: false }).waitFor();
    await startWorker();
    await page.getByText('Connector online', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Check & discover companies', exact: true }).click();
    await page.getByRole('button', { name: 'Check & discover companies', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Inventory', exact: true }).click();
    await page.getByRole('button', { name: 'Refresh inventory', exact: true }).click();
    await page.getByText('Test tyre', { exact: true }).first().waitFor();
    const phone = await browser.newPage({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
    });
    await signIn(phone);
    await phone.getByText('Test tyre', { exact: true }).first().waitFor();
    // Chrome on Android may request the original URL of a redirected form when switching modes.
    const devtools = await phone.context().newCDPSession(phone);
    const history = await devtools.send('Page.getNavigationHistory');
    assert.equal(history.entries[history.currentIndex].userTypedURL, phone.url());
    await devtools.detach();
    await phone.getByRole('button', { name: 'Settings', exact: true }).tap();
    await phone.setViewportSize({ width: 980, height: 844 });
    await phone.reload();
    await phone.getByRole('heading', { name: 'Settings', level: 1 }).waitFor();
    const settingsLabel = phone.locator('nav button[aria-current="page"] span');
    assert.equal(await settingsLabel.innerText(), 'Settings');
    assert.ok(await settingsLabel.isVisible());
    await phone.setViewportSize({ width: 390, height: 844 });
    await phone.reload();
    await phone.getByRole('heading', { name: 'Settings', level: 1 }).waitFor();
    assert.ok(await settingsLabel.isHidden());
    await page.getByRole('button', { name: 'Marketplaces', exact: true }).click();
    await page.getByRole('button', { name: 'Connections', exact: true }).click();
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
    const viewer = await browser.newPage();
    const rejected = [];
    viewer.on('response', (res) => {
      if (res.status() >= 400 && res.url().includes('/api/')) rejected.push(res.url());
    });
    await signIn(viewer, 'staff');
    await viewer.getByText('Viewer', { exact: true }).waitFor();
    await viewer.getByText('Test tyre', { exact: true }).first().waitFor();
    assert.ok(
      await viewer.getByRole('button', { name: 'Refresh inventory', exact: true }).isDisabled(),
    );
    for (const screen of [
      'Marketplaces',
      'Order matching',
      'Quotations',
      'Activity',
      'Settings',
      'Connections',
    ]) {
      await viewer
        .getByRole('navigation')
        .getByRole('button', { name: screen, exact: true })
        .click();
      await viewer.getByRole('heading', { level: 1, name: screen, exact: true }).waitFor();
      if (screen === 'Marketplaces')
        assert.ok(
          await viewer.getByRole('button', { name: 'Add account', exact: true }).isDisabled(),
        );
      if (screen === 'Quotations') {
        await viewer.getByText(/Ask the owner to save business details/).waitFor();
        assert.ok(await viewer.getByRole('button', { name: 'New quotation' }).isDisabled());
      }
      if (screen === 'Settings')
        assert.ok(await viewer.getByLabel('Connection address').isDisabled());
    }
    assert.ok(
      await viewer.getByRole('button', { name: 'Check & discover companies' }).isDisabled(),
    );
    await viewer.getByRole('button', { name: 'Sign out' }).click();
    await viewer.getByRole('button', { name: 'Sign in' }).waitFor();
    assert.deepEqual(rejected, []);
    assert.deepEqual(errors, []);
    log(
      'Chrome verified sign-in, settings, source approval, stock discovery, mobile and desktop-width phone reloads, marketplace navigation and sign-out.',
    );
  } finally {
    await browser.close();
  }
}
