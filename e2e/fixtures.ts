import { expect, test as base, type Page } from "@playwright/test";

export const TOKEN = "e2e-test-token-0123456789abcdef";

/** Sign in through the real form, with the "while you were away" notice already seen unless asked. */
export async function signIn(page: Page, opts: { theme?: "light" | "dark"; keepNotice?: boolean } = {}) {
  await page.goto("/");
  await page.evaluate(({ theme, keepNotice }) => {
    localStorage.setItem("readback.theme", theme);
    localStorage.setItem("readback.getStartedDismissed", "1");
    if (!keepNotice) localStorage.setItem("readback.seenGapId", "999999");
  }, { theme: opts.theme ?? "light", keepNotice: opts.keepNotice ?? false });
  await page.reload();
  await page.getByLabel(/token/i).fill(TOKEN);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { name: "Monitors", level: 1 })).toBeVisible();
}

export const test = base;
export { expect };
