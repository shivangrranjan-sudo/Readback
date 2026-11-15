/// <reference lib="dom" />
/** Phone width: nothing scrolls sideways, and the key pages stay usable. */
import { expect, signIn, test } from "./fixtures.ts";

test("monitors and a monitor page fit a phone screen", async ({ page }) => {
  await signIn(page);
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(await overflow()).toBeLessThanOrEqual(0);
  await page.locator(".monitor-row", { hasText: "Legacy profile API" }).click();
  await expect(page.locator(".endpoint .method")).toHaveText("GET");
  expect(await overflow()).toBeLessThanOrEqual(0);
});
