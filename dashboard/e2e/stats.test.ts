/** Browser tests for the statistics page. */

import { afterAll, afterEach, beforeEach, expect, test } from 'vitest';
import { closeBrowser, openPage, shoot } from './browser.ts';
import { DEFAULT_BOX, startOrchestrator, type TestOrchestrator } from './orchestrator.ts';

/** The orchestrator of the running test. */
let stub: TestOrchestrator;

beforeEach(async () => {
  stub = await startOrchestrator();
});

afterEach(async () => {
  await stub?.close();
});

afterAll(async () => {
  await closeBrowser();
});

test('the page has no sessions before any work', async () => {
  const { page, errors, close } = await openPage(stub.url, '/stats');
  try {
    await expect
      .poll(() => page.getByText('No work sessions in this period.').isVisible())
      .toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await close();
  }
});

for (const scheme of ['light', 'dark'] as const) {
  test(`work in the review shows as a session of the box and of its thread in ${scheme}`, async () => {
    stub.resetBoxes();
    stub.createBox({ threads: [{ id: DEFAULT_BOX.threadId, title: 'Rework the login' }] });
    const res = await fetch(`${stub.url}/api/boxes/${DEFAULT_BOX.id}/review/dir?path=`);
    expect(res.ok).toBe(true);

    const { page, errors, close } = await openPage(stub.url, '/stats', scheme);
    try {
      const box = page.getByRole('button', { name: new RegExp(DEFAULT_BOX.name) });
      await expect.poll(() => box.isVisible()).toBe(true);
      await expect.poll(() => box.textContent()).toContain('5 min');
      await box.click();
      await expect
        .poll(() => page.getByText(/Rework the login · Claude Code/).isVisible())
        .toBe(true);
      await shoot(page, `stats-${scheme}`);

      await page.getByRole('button', { name: 'By thread' }).click();
      const thread = page.getByRole('button', { name: /Rework the login/ });
      await expect.poll(() => thread.textContent()).toContain(DEFAULT_BOX.name);

      // The work is in the current day, and the day before has none.
      await page.getByRole('button', { name: 'Day' }).click();
      await expect.poll(() => thread.isVisible()).toBe(true);
      await page.getByRole('button', { name: 'Previous period' }).click();
      await expect
        .poll(() => page.getByText('No work sessions in this period.').isVisible())
        .toBe(true);
      expect(errors).toEqual([]);
    } finally {
      await close();
    }
  });
}

test('the box list links to the statistics', async () => {
  const { page, errors, close } = await openPage(stub.url, '/');
  try {
    await page.getByRole('link', { name: 'Statistics' }).click();
    await expect
      .poll(() => page.getByRole('heading', { name: 'Statistics' }).isVisible())
      .toBe(true);
    expect(errors).toEqual([]);
  } finally {
    await close();
  }
});
