"use strict";

/* Browser test for optional house-specific reporter invites.
   Requires the local Aedes broker and static server used by the other e2e tests. */

const assert = require("assert");
const mqtt = require("mqtt");
const { chromium } = require("playwright");

const BASE = process.env.BASE_URL || "http://localhost:8091/";
const BROKER = process.env.BROKER_URL || "ws://localhost:8083";
const MQTT_URL = process.env.MQTT_URL || "mqtts://localhost:8883";
const INSTALLATION = "house-links";
const TOPIC = "meters/" + INSTALLATION + "/config";

function connect() {
  return new Promise((resolve, reject) => {
    const client = mqtt.connect(MQTT_URL, {
      username: "report",
      rejectUnauthorized: false,
      reconnectPeriod: 0
    });
    client.once("connect", () => resolve(client));
    client.once("error", reject);
  });
}

function publish(client, payload) {
  return new Promise((resolve, reject) => {
    client.publish(TOPIC, payload, { qos: 1, retain: true }, (err) => err ? reject(err) : resolve());
  });
}

async function main() {
  const client = await connect();
  const config = {
    v: 1,
    schema: 3,
    installation: INSTALLATION,
    updated_at: new Date().toISOString(),
    timezone: "Europe/Bucharest",
    locale: "ro",
    houses: [
      { id: "house-a", name: "House A", order: 1, visible: true },
      { id: "house-b", name: "House B", order: 2, visible: true }
    ],
    meters: ["house-a", "house-b"].map((houseId, index) => ({
      id: "electricity-" + (index === 0 ? "a" : "b"),
      name: "Electricity " + (index === 0 ? "A" : "B"),
      house_id: houseId,
      kind: "electricity",
      unit: "kWh",
      precision: 0,
      visible: true,
      reading_mode: "manual",
      baseline: null,
      typical_month: null,
      window: null,
      thresholds: { mode: "absolute", warn_margin: 50, refuse_margin: 100 },
      photo: { enabled: false }
    }))
  };
  await publish(client, JSON.stringify(config));
  await new Promise((resolve) => setTimeout(resolve, 300));

  const browser = await chromium.launch({ headless: true });
  const errors = [];
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });
    const invite = BASE + "#installation=" + encodeURIComponent(INSTALLATION) +
      "&token=report&broker=" + encodeURIComponent(BROKER);
    await page.goto(invite + "&house=house-a");
    await page.waitForSelector('[data-house-id="house-a"]', { timeout: 15000 });
    assert.strictEqual(await page.locator('[data-house-id="house-b"]').count(), 0,
      "house-specific invite shows only the requested house");
    const stripped = await page.evaluate(() => ({
      hash: location.hash,
      house: localStorage.getItem("rc.reporter.house")
    }));
    assert.strictEqual(stripped.hash, "", "invite fragment is stripped after parsing");
    assert.strictEqual(stripped.house, "house-a", "house selection is stored locally");

    await page.selectOption("#house-select", "house-b");
    await page.waitForSelector('[data-house-id="house-b"]', { timeout: 5000 });
    assert.strictEqual(await page.locator('[data-house-id="house-a"]').count(), 0,
      "dropdown switches the visible house");

    const oldContext = await browser.newContext();
    const oldPage = await oldContext.newPage();
    oldPage.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });
    await oldPage.goto(invite);
    await oldPage.waitForSelector('[data-house-id="house-a"]', { timeout: 15000 });
    await oldPage.waitForSelector('[data-house-id="house-b"]', { timeout: 5000 });
    assert(await oldPage.isVisible("#house-picker"), "old invites can still show all visible houses");
    assert.deepStrictEqual(errors, [], "browser console errors: " + errors.join("; "));
  } finally {
    await browser.close();
    await publish(client, "");
    client.end(true);
  }
  console.log("house-links e2e: passed");
}

main().catch((err) => {
  console.error("house-links e2e failed:", err && err.message);
  process.exit(1);
});
