/// <reference lib="dom" />
/**
 * The core dashboard flows in a real browser. Assertions are about what a
 * person sees and does, not about pixels, so they don't break on a font
 * update but do catch the layout bugs we fixed by eye before (a method name
 * split across lines, times without a day, a hidden notice).
 */
import { expect, signIn, test } from "./fixtures.ts";

test.describe("dashboard", () => {
  test("sign-in leads to the Monitors page with every seeded monitor", async ({ page }) => {
    await signIn(page);
    await expect(page.locator(".lane")).toHaveCount(3);
    for (const name of ["Users API", "Orders API", "Legacy profile API"]) {
      await expect(page.locator(".monitor-row", { hasText: name })).toBeVisible();
    }
    // The failing monitor's incident is the headline, and it sorts first.
    await expect(page.locator(".monitor-row").first()).toContainText("Orders API");
    // Only the deprecated monitor carries a sunset tag.
    await expect(page.locator(".monitor-row", { hasText: "Legacy profile API" }).getByText(/Sunset in \d+ days/)).toBeVisible();
    await expect(page.locator(".monitor-row", { hasText: "Users API" }).getByText(/Sunset/)).toHaveCount(0);
  });

  test("a wrong token is refused with a clear message", async ({ page }) => {
    await page.goto("/");
    await page.getByLabel(/token/i).fill("definitely-not-the-token");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.locator(".error-box")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Monitors" })).toHaveCount(0);
  });

  test("the 'while you were away' notice shows once, and stays dismissed", async ({ page }) => {
    await signIn(page, { keepNotice: true });
    const notice = page.getByRole("status").filter({ hasText: "Readback wasn't watching" });
    await expect(notice).toBeVisible();
    await expect(notice).toContainText("for 3h");
    // It must not cover the page's own buttons.
    const box = await notice.boundingBox();
    const button = await page.getByRole("link", { name: "New monitor" }).boundingBox();
    expect(box!.y).toBeGreaterThan(button!.y + button!.height);
    await notice.getByRole("button", { name: "Dismiss" }).click();
    await expect(notice).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole("heading", { name: "Monitors", level: 1 })).toBeVisible();
    await expect(page.getByText("Readback wasn't watching")).toHaveCount(0);
  });

  test("timeline tooltips name the day, and gaps are drawn", async ({ page }) => {
    await signIn(page);
    await page.getByRole("radio", { name: "24h" }).click();
    await expect(page.locator(".lane-svg rect[fill^='url']").first()).toBeVisible();
    // The row listens for the pointer (the drawn ticks don't), so move the mouse over a tick's position.
    const tick = (await page.locator(".lane-svg rect:not([fill^='url'])").last().boundingBox())!;
    await page.mouse.move(tick.x + tick.width / 2, tick.y + tick.height / 2);
    await expect(page.locator(".timeline-tip")).toContainText(/(Today|Yesterday), /);
  });

  test("a monitor page keeps the method on one line and explains a deprecation", async ({ page }) => {
    await signIn(page);
    await page.locator(".monitor-row", { hasText: "Legacy profile API" }).click();
    const method = page.locator(".endpoint .method");
    await expect(method).toHaveText("GET");
    const lineHeight = await method.evaluate((el) => parseFloat(getComputedStyle(el).lineHeight));
    expect((await method.boundingBox())!.height).toBeLessThan(lineHeight * 1.5);
    await expect(page.getByRole("note")).toContainText("Deprecated endpoint.");
    await expect(page.getByRole("note")).toContainText(/stops working on .* in \d+ days/);
    await expect(page.getByRole("link", { name: "Read the provider's notice" })).toHaveAttribute("href", /migrate-to-v2/);
  });

  test("a failing check explains itself: timing bar and likely cause", async ({ page }) => {
    await signIn(page);
    await page.locator(".monitor-row", { hasText: "Orders API" }).click();
    await page.locator("tr.clickable").first().click();
    await expect(page.getByLabel("Likely cause")).toContainText("Their side");
    await expect(page.getByLabel("Likely cause")).toContainText("HTTP 500");
    const bar = page.locator(".phase-bar");
    await expect(bar).toBeVisible();
    // Pointing at a segment highlights its row in the legend.
    await bar.locator(".seg.wait").hover();
    await expect(page.locator(".phase-legend .active")).toContainText("Their server");
  });

  test("create a monitor: test it before saving, then save", async ({ page }) => {
    await signIn(page);
    await page.getByRole("link", { name: "New monitor" }).click();
    const usersUrl = await page.evaluate(async () => {
      const r = await fetch("/api/monitors", { headers: { authorization: `Bearer ${localStorage.getItem("readback.apiToken")}` } });
      return ((await r.json()) as { monitors: { name: string; url: string }[] }).monitors.find((m) => m.name === "Users API")!.url;
    });
    await page.getByLabel("Name").fill("Users API (copy)");
    await page.getByLabel("URL", { exact: true }).fill(usersUrl);
    await page.getByRole("button", { name: "Test", exact: true }).click();
    await expect(page.getByLabel("Test result")).toContainText("Passed");
    await expect(page.getByLabel("Test result").locator(".phase-bar")).toBeVisible();
    await page.getByRole("button", { name: "Create monitor" }).click();
    await expect(page.getByRole("heading", { name: "Users API (copy)" })).toBeVisible();
  });

  test("the System page answers 'was Readback watching?'", async ({ page }) => {
    await signIn(page);
    await page.getByRole("link", { name: "System" }).click();
    const section = page.getByRole("region", { name: "Was Readback watching?" });
    await expect(section).toContainText("Running.");
    await expect(section.locator("tbody tr")).toHaveCount(1);
    await expect(section).toContainText("3h");
  });

  test("dark mode and the command palette", async ({ page }) => {
    await signIn(page, { theme: "dark" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.keyboard.press("Control+K");
    const palette = page.getByRole("dialog");
    await expect(palette).toBeVisible();
    await page.keyboard.type("Orders");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: "Orders API" })).toBeVisible();
  });
});
