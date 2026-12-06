/* global process, Buffer, URL, indexedDB, localStorage, sessionStorage */
// UI gate on the deployed Vercel preview of a dev commit: real Firebase Auth,
// real login form, real Firestore reads. Bake.me has no API routes, so every
// check goes through the pages. Nothing here generates a recipe (no OpenAI
// spend) or writes data. Missing E2E_* secrets fail every test; any 5xx from
// the preview fails the test that saw it. Secrets are never logged.
//
// Test titles start with [signed-in] or [signed-out]; report.mjs counts them.
import { test, expect } from "@playwright/test";

const base = (process.env.PREVIEW_URL || "").replace(/\/$/, "");
const AUTH_COOKIE = "bakemeai_firebaseAuth";
const PROTECTED = [
  { path: "/generate", heading: "Generate Recipe" },
  { path: "/saved", heading: "Saved Recipes" },
  { path: "/profile", heading: "Cooking Preferences" },
];

test.beforeAll(() => {
  const missing = ["E2E_EMAIL", "E2E_PASSWORD"].filter((k) => !process.env[k]?.trim());
  expect(missing, "required E2E secrets are missing (set them as repo secrets)").toEqual([]);
  expect(base, "PREVIEW_URL is not set").not.toBe("");
});

// Records every 5xx the preview returns to a page in this context.
function watchServerErrors(context) {
  const errors = [];
  const origin = new URL(base).origin;
  context.on("response", (res) => {
    if (res.status() >= 500 && res.url().startsWith(origin)) errors.push(`${res.status()} ${new URL(res.url()).pathname}`);
  });
  return errors;
}

// True when the Firebase JS SDK has a persisted signed-in user.
async function firebaseUser(page) {
  return page.evaluate(() => new Promise((resolve) => {
    for (const store of [localStorage, sessionStorage])
      for (let i = 0; i < store.length; i++) if (store.key(i)?.startsWith("firebase:authUser:")) return resolve(true);
    const req = indexedDB.open("firebaseLocalStorageDb");
    req.onerror = () => resolve(false);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("firebaseLocalStorage")) return resolve(false);
      const all = db.transaction("firebaseLocalStorage", "readonly").objectStore("firebaseLocalStorage").getAll();
      all.onsuccess = () => resolve(all.result.some((x) => String(x?.fbase_key || "").startsWith("firebase:authUser:")));
      all.onerror = () => resolve(false);
    };
  })).catch(() => false); // navigation in progress: poll again
}

// Describes the session cookie without exposing its value.
async function sessionCookie(context) {
  const c = (await context.cookies(base)).find((x) => x.name === AUTH_COOKIE && x.value);
  return c ? { present: true, httpOnly: c.httpOnly } : { present: false };
}

const userMenu = (page) => page.getByRole("button", { name: "User menu" });
const errorBanner = (page) => page.locator('div[role="alert"].bg-red-50');

async function expectLoginPage(page, returnPath) {
  await expect.poll(() => {
    const u = new URL(page.url());
    return `${u.pathname}?redirect=${u.searchParams.get("redirect")}`;
  }, { timeout: 20_000 }).toBe(`/login?redirect=${returnPath}`);
  await expect(page.getByRole("heading", { name: "Sign in to Bake.me" })).toBeVisible({ timeout: 20_000 });
  await expect(userMenu(page)).toHaveCount(0);
}

test.describe("signed out", () => {
  for (const { path } of PROTECTED) {
    test(`[signed-out] ${path} redirects to /login`, async ({ browser }) => {
      const context = await browser.newContext();
      const errors = watchServerErrors(context);
      const page = await context.newPage();
      const res = await page.goto(base + path);
      expect(res?.status(), `final status for ${path}`).toBeLessThan(400);
      await expectLoginPage(page, path);
      expect(errors, "5xx responses from the preview").toEqual([]);
      await context.close();
    });
  }

  test("[signed-out] forged session cookie shows no signed-in content and is cleared", async ({ browser }) => {
    const context = await browser.newContext();
    const errors = watchServerErrors(context);
    // Unsigned but unexpired: the proxy only checks expiry, so this reaches
    // the page shell. Firebase on the client and the server must reject it.
    const now = Math.floor(Date.now() / 1000);
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const forged = `${enc({ alg: "RS256", typ: "JWT" })}.${enc({ sub: "preview-smoke-forged", user_id: "preview-smoke-forged", iat: now, exp: now + 3600 })}.forged-signature`;
    await context.addCookies([{ name: AUTH_COOKIE, value: forged, url: base, httpOnly: true, secure: true, sameSite: "Strict" }]);
    const page = await context.newPage();
    const res = await page.goto(base + "/saved");
    expect(res?.status()).toBeLessThan(400);
    await expect(page.getByText("Please sign in to view your saved recipes.")).toBeVisible({ timeout: 20_000 });
    await expect.poll(async () => (await sessionCookie(context)).present, { timeout: 30_000, message: "forged cookie cleared" }).toBe(false);
    await expect(userMenu(page)).toHaveCount(0);
    expect(await firebaseUser(page)).toBe(false);
    await page.goto(base + "/saved");
    await expectLoginPage(page, "/saved");
    expect(errors, "5xx responses from the preview").toEqual([]);
    await context.close();
  });

  test("[signed-out] login form rejects an unknown account", async ({ browser }) => {
    const context = await browser.newContext();
    const errors = watchServerErrors(context);
    const page = await context.newPage();
    await page.goto(base + "/login?redirect=/saved");
    await page.locator('form input[type="email"]').fill(`preview-smoke-${Date.now()}@example.com`);
    await page.locator('form input[type="password"]').fill(`not-a-real-password-${Date.now()}`);
    await page.locator('form button[type="submit"]').click();
    await expect(errorBanner(page)).toHaveText(/Invalid email or password\. Please try again\.|No account found with this email address\./, { timeout: 30_000 });
    expect(new URL(page.url()).pathname).toBe("/login");
    expect(await firebaseUser(page)).toBe(false);
    expect((await sessionCookie(context)).present).toBe(false);
    expect(errors, "5xx responses from the preview").toEqual([]);
    await context.close();
  });
});

test.describe("signed in", () => {
  test.describe.configure({ mode: "serial" });
  let context;
  let page;
  let errors;

  test.beforeAll(async ({ browser }) => {
    context = await browser.newContext();
    errors = watchServerErrors(context);
    page = await context.newPage();
  });
  test.afterAll(async () => { await context?.close(); });
  test.afterEach(() => {
    expect(errors.splice(0), "5xx responses from the preview").toEqual([]);
  });

  test("[signed-in] login form signs in, sets the HttpOnly session and follows ?redirect", async () => {
    await page.goto(base + "/login?redirect=/saved");
    await page.locator('form input[type="email"]').fill(process.env.E2E_EMAIL);
    await page.locator('form input[type="password"]').fill(process.env.E2E_PASSWORD);
    await page.locator('form button[type="submit"]').click();
    await expect.poll(() => firebaseUser(page), { timeout: 30_000, message: "Firebase user after sign-in" }).toBe(true);
    await expect.poll(() => new URL(page.url()).pathname, { timeout: 30_000 }).toBe("/saved");
    expect(await sessionCookie(context), "session cookie after sign-in").toEqual({ present: true, httpOnly: true });
    await expect(userMenu(page)).toBeVisible({ timeout: 20_000 });
  });

  test("[signed-in] /saved loads the user's recipe library", async () => {
    const res = await page.goto(base + "/saved");
    expect(res?.status()).toBe(200);
    expect(new URL(page.url()).pathname).toBe("/saved");
    await expect(page.getByRole("heading", { level: 1, name: "Saved Recipes" })).toBeVisible({ timeout: 20_000 });
    await expect(userMenu(page)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("No saved recipes yet.").or(page.getByText(/^\d+ recipes? saved$/))).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("Please sign in to view your saved recipes.")).toHaveCount(0);
    await expect(errorBanner(page)).toHaveCount(0);
  });

  test("[signed-in] /generate shows the recipe generator", async () => {
    const res = await page.goto(base + "/generate");
    expect(res?.status()).toBe(200);
    expect(new URL(page.url()).pathname).toBe("/generate");
    await expect(page.getByRole("heading", { level: 1, name: "Generate Recipe" })).toBeVisible({ timeout: 20_000 });
    await expect(userMenu(page)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("button", { name: "I want to make something specific" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Suggest something based on ingredients" })).toBeVisible();
    await expect(errorBanner(page)).toHaveCount(0);
  });

  test("[signed-in] /profile loads the user's preferences form", async () => {
    const res = await page.goto(base + "/profile");
    expect(res?.status()).toBe(200);
    expect(new URL(page.url()).pathname).toBe("/profile");
    await expect(page.getByRole("heading", { level: 1, name: "Cooking Preferences" })).toBeVisible({ timeout: 20_000 });
    await expect(userMenu(page)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("button", { name: "Save Preferences" })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("Dietary Preferences")).toBeVisible();
    await expect(errorBanner(page)).toHaveCount(0);
  });

  test("[signed-in] /login sends a signed-in user to /generate", async () => {
    await page.goto(base + "/login");
    await expect.poll(() => new URL(page.url()).pathname, { timeout: 20_000 }).toBe("/generate");
    await expect(page.getByRole("heading", { level: 1, name: "Generate Recipe" })).toBeVisible({ timeout: 20_000 });
  });

  test("[signed-in] sign out clears the session and re-protects pages", async () => {
    await userMenu(page).click();
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect.poll(() => new URL(page.url()).pathname, { timeout: 30_000 }).toBe("/login");
    await expect.poll(() => firebaseUser(page), { timeout: 30_000, message: "Firebase user after sign-out" }).toBe(false);
    expect((await sessionCookie(context)).present, "session cookie after sign-out").toBe(false);
    await page.goto(base + "/saved");
    await expectLoginPage(page, "/saved");
  });
});
