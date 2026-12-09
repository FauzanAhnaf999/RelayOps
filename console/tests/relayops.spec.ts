import { expect, test } from "@playwright/test";

test("operator investigates, reconciles and retries with an audited approval", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Order workbench" })).toBeVisible();
  await expect(page.getByText("Connected to the local synthetic service", { exact: false })).toBeVisible();

  const orderRows = page.locator("#orderRows");
  await expect(orderRows.getByRole("button", { name: "ord_demo_0044" })).toBeVisible();
  await expect(orderRows.getByRole("button", { name: "ord_demo_0042" })).toBeVisible();
  await expect(orderRows.getByRole("button", { name: "ord_demo_0041" })).toBeVisible();

  const crossOrigin = await page.request.post("/api/incidents/inc_ord_demo_0042/reconcile", {
    headers: { origin: "https://attacker.example" },
  });
  expect(crossOrigin.status()).toBe(403);
  const malformedRetry = await page.request.post("/api/incidents/inc_ord_demo_0042/retry", {
    data: { requestId: "invalid id with spaces", reason: "Try retry", approved: true, injected: true },
  });
  expect(malformedRetry.status()).toBe(400);

  const search = page.getByPlaceholder("Search orders…");
  await search.fill("corr_demo_0044");
  await expect(orderRows.getByRole("button", { name: "ord_demo_0044" })).toBeVisible();
  await expect(orderRows.getByRole("button", { name: "ord_demo_0042" })).toHaveCount(0);
  await search.clear();

  await orderRows.getByRole("button", { name: "ord_demo_0044" }).click();
  await expect(page.getByText("ord_demo_0044 · correlation corr_demo_0044", { exact: false })).toBeVisible();
  await expect(page.locator("#timeline").getByText("INVOICED → COMPLETED", { exact: false })).toBeVisible();

  const blocked = await page.request.post("/api/incidents/inc_ord_demo_0041/retry", {
    data: { requestId: `e2e-blocked-${Date.now()}`, reason: "Check uncertain invoice outcome", approved: true },
  });
  expect(blocked.status()).toBe(409);
  expect((await blocked.json()).error).toContain("Reconcile the provider outcome");

  const ambiguousIncident = page.locator(".incident-card").filter({ hasText: "ord_demo_0041" });
  await ambiguousIncident.getByRole("button", { name: "Reconcile" }).click();
  await orderRows.getByRole("button", { name: "ord_demo_0041" }).click();
  await expect(page.locator("#timeline").getByText("incident reconciliation_confirmed", { exact: false })).toBeVisible();

  const retryIncident = page.locator(".incident-card").filter({ hasText: "ord_demo_0042" });
  await retryIncident.getByRole("button", { name: "Request retry" }).click();
  const dialog = page.getByRole("dialog", { name: "Request workflow retry" });
  await expect(dialog).toBeVisible();
  const reason = "Confirmed the accounting failure is transient and reviewed the order history.";
  await dialog.getByLabel("Reason for this action").fill(reason);
  await dialog.getByRole("checkbox", { name: /I reviewed the current incident and approve this request/ }).check();
  await dialog.getByRole("button", { name: "Submit approved retry" }).click();

  const retriedOrderRow = orderRows.getByRole("row", { name: /ord_demo_0042/ });
  await expect(retriedOrderRow.getByRole("cell", { name: "completed", exact: true })).toBeVisible();
  await orderRows.getByRole("button", { name: "ord_demo_0042" }).click();
  const timeline = page.locator("#timeline");
  await expect(timeline.getByText("retry submitted", { exact: false })).toBeVisible();
  await expect(timeline.getByText(reason, { exact: false }).first()).toBeVisible();

  await page.reload();
  await expect(page.getByText("Connected to the local synthetic service", { exact: false })).toBeVisible();
  await orderRows.getByRole("button", { name: "ord_demo_0042" }).click();
  await expect(retriedOrderRow.getByRole("cell", { name: "completed", exact: true })).toBeVisible();
  await expect(timeline.getByText("retry submitted", { exact: false })).toBeVisible();
  await expect(timeline.getByText(reason, { exact: false }).first()).toBeVisible();
});
