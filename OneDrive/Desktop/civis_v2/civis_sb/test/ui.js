const { chromium } = require("playwright"); const assert = require("node:assert");
(async () => {
  const b = await chromium.launch(), pg = await b.newPage({ viewport: { width: 1200, height: 800 } }); const errs = []; let dialogs = 0;
  pg.on("pageerror", (e) => errs.push(e.message)); pg.on("dialog", async (d) => { if (d.type() === "alert" && !d.message().startsWith("Password changed")) dialogs++; await d.accept(d.defaultValue()); });
  await pg.goto("http://localhost:8150/");
  // first administrator
  await pg.click("text=First time"); await pg.fill("input[placeholder^='Setup secret']", "ss"); await pg.fill("input[placeholder='Administrator username']", "boss"); await pg.fill("input[placeholder^='Password']", "Strong-pass-2026"); await pg.click("button:has-text('Create')");
  await pg.waitForSelector("text=Administrator created"); await pg.waitForSelector("input[placeholder='Password']");
  await pg.fill("input[placeholder^='Username']", "boss"); await pg.fill("input[placeholder='Password']", "wrong"); await pg.click("button:has-text('Sign in')"); await pg.waitForSelector("text=Wrong username or password");
  await pg.fill("input[placeholder='Password']", "Strong-pass-2026"); await pg.click("button:has-text('Sign in')"); await pg.waitForSelector("text=Choose your own password");
  await pg.fill("input[placeholder='Current password']", "Strong-pass-2026"); await pg.fill("input[placeholder^='New password']", "Another-pass-2026"); await pg.click("button:has-text('Change')");
  await pg.waitForSelector("input[placeholder='Password']"); await pg.fill("input[placeholder^='Username']", "boss"); await pg.fill("input[placeholder='Password']", "Another-pass-2026"); await pg.click("button:has-text('Sign in')");
  await pg.waitForSelector("table tbody tr"); assert.equal(await pg.locator("table tbody tr").count(), 2);
  assert.ok((await pg.locator("tbody tr").first().innerText()).includes("Flood"));                      // most urgent first
  assert.equal(await pg.locator("img[src='x']").count(), 0);                                             // injected HTML is shown as text, never run
  // filter + open report + status
  await pg.selectOption("select >> nth=0", "LOW"); await pg.waitForFunction(() => document.querySelectorAll("tbody tr").length === 1); await pg.selectOption("select >> nth=0", "");
  await pg.waitForFunction(() => document.querySelectorAll("tbody tr").length === 2); await pg.locator("tbody tr").first().click(); await pg.waitForSelector("text=History");
  assert.ok(await pg.locator("text=+25078***001").count()); assert.equal(await pg.locator("text=+250788000001").count(), 0);
  await pg.selectOption(".modal select >> nth=0", "IN_PROGRESS"); await pg.click("button:has-text('Update status')"); await pg.waitForSelector("text=Status updated");
  await pg.waitForSelector(".modal", { state: "detached" }); assert.ok((await pg.locator("tbody tr").first().innerText()).includes("IN PROGRESS"));
  // map
  await pg.click("nav >> text=Map"); await pg.waitForSelector("svg circle"); await pg.waitForTimeout(300); assert.equal(await pg.locator("svg g").count(), 30); assert.ok((await pg.locator("svg title").first().innerHTML()).length > 5); assert.ok(await pg.locator("text=Districts needing attention").count());
  await pg.screenshot({ path: "/tmp/ui_map.png" });
  await pg.click("nav >> text=Reports");
  // statistics
  await pg.click("nav >> text=Statistics"); await pg.waitForSelector("text=Institution performance"); assert.ok(await pg.locator("text=Hot sectors").count());
  // create an institution
  await pg.click("nav >> text=Institutions"); await pg.waitForSelector("text=New institution");
  await pg.fill("input[placeholder='Institution name']", "Rubavu Hospital"); await pg.selectOption(".card select >> nth=0", "national"); await pg.fill("input[placeholder='Login username']", "rubavu.h"); await pg.fill("input[placeholder^='Temporary']", "Temp-pass-2026"); await pg.fill("input[placeholder^='Phone']", "0788111222");
  await pg.click("button:has-text('Create')"); await pg.waitForSelector(".msg"); console.log("MSG", await pg.locator(".msg").first().innerText()); await pg.waitForSelector("text=Institution created"); await pg.waitForSelector("b:has-text('Rubavu Hospital')");
  await pg.fill("input[placeholder='Institution name']", "Ba"); await pg.click("button:has-text('Create')"); await pg.waitForSelector("text=too short");
  for (const t of ["Routing", "Incident types", "SMS", "Settings", "My account"]) { await pg.click(`nav >> text=${t}`); await pg.waitForTimeout(400); }
  await pg.click("nav >> text=Settings"); await pg.fill("input[maxlength='90']", "Police 112, SAMU 912"); await pg.click("button:has-text('Save')"); await pg.waitForSelector("text=Saved.");
  // officer sees no admin tabs and only their own reports
  await pg.click("button:has-text('Sign out')"); await pg.waitForSelector("input[placeholder='Password']");
  await pg.fill("input[placeholder^='Username']", "rubavu.h"); await pg.fill("input[placeholder='Password']", "Temp-pass-2026"); await pg.click("button:has-text('Sign in')"); await pg.waitForSelector("text=Choose your own password");
  await pg.fill("input[placeholder='Current password']", "Temp-pass-2026"); await pg.fill("input[placeholder^='New password']", "Officer-pass-2026"); await pg.click("button:has-text('Change')");
  await pg.waitForSelector("input[placeholder='Password']"); await pg.fill("input[placeholder^='Username']", "rubavu.h"); await pg.fill("input[placeholder='Password']", "Officer-pass-2026"); await pg.click("button:has-text('Sign in')"); await pg.waitForTimeout(1500); await pg.screenshot({ path: "/tmp/ui_dbg.png" }); console.log("BODY", (await pg.locator("body").innerText()).slice(0, 300).replace(/\n/g, " | ")); await pg.waitForSelector("text=No reports.");
  assert.equal(await pg.locator("nav >> text=Institutions").count(), 0); assert.equal(await pg.locator("nav >> text=Settings").count(), 0);
  // phone width
  await pg.setViewportSize({ width: 375, height: 700 }); assert.ok(await pg.evaluate(() => document.documentElement.scrollWidth <= 380 || document.querySelector(".scroll")));
  // simulator
  const s = await b.newPage(); await s.goto("http://localhost:8150/sim.html"); await s.fill("#u", "http://localhost:8150/civis/ussd/uu"); await s.click("#d"); await s.waitForTimeout(800); console.log("SIM", await s.locator("#s").innerText()); await s.waitForFunction(() => document.getElementById("s").textContent.includes("English")); await s.fill("#i", "1"); await s.click("#g"); await s.waitForTimeout(500); await s.fill("#i", "1"); await s.click("#g"); await s.waitForFunction(() => document.getElementById("s").textContent.includes("What happened"));
  await pg.screenshot({ path: "/tmp/ui_officer.png" });
  assert.equal(dialogs, 0); assert.deepEqual(errs, []); console.log("UI OK"); await b.close();
})().catch((e) => { console.error("UI FAIL", e.message); process.exit(1); });
