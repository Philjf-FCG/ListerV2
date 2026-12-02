// Photo upload on the Vinted form: every failure must be reported, never swallowed.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "../../extension/content_scripts/vinted.js"), "utf8");

// accepts: which route the fake Vinted page honours - "input", "drop" or "none".
function load({ accepts = "input", photoResponse = { ok: true, base64: "AAAA", mime: "image/jpeg" } } = {}) {
  let empty = true;
  const events = [];
  const input = {
    dispatchEvent: (e) => {
      if (accepts === "input" && e.type === "change") empty = false;
    },
  };
  const zone = {
    dispatchEvent: (e) => {
      events.push(e.type);
      if (accepts === "drop" && e.type === "drop") empty = false;
    },
  };
  const context = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout: (fn) => setImmediate(fn),
    atob,
    Uint8Array,
    location: { pathname: "/items/new" },
    document: {
      querySelector: (sel) => {
        if (sel.includes("empty-state")) return empty ? {} : null;
        if (sel.includes("dropzone")) return zone;
        if (sel.includes('type="file"')) return input;
        return null;
      },
    },
    Event: class { constructor(type) { this.type = type; } },
    DragEvent: class { constructor(type) { this.type = type; } },
    DataTransfer: class {
      constructor() {
        this.files = [];
        this.items = { add: (f) => this.files.push(f) };
      }
    },
    File: class { constructor(_bits, name) { this.name = name; } },
    chrome: {
      // never resolves, so the script's own start-up flow stays idle during the test
      storage: { local: { get: () => new Promise(() => {}) } },
      runtime: {
        onMessage: { addListener() {} },
        sendMessage: (_msg, reply) => reply(photoResponse),
      },
    },
  };
  vm.createContext(context);
  vm.runInContext(SOURCE, context);
  return { upload: context.uploadPhotos, events };
}

const listing = { id: 1, photo_items: [{}, {}] };

test("photos accepted through the file input", async () => {
  const { upload, events } = load();
  assert.strictEqual((await upload(listing)).ok, true);
  assert.strictEqual(events.length, 0);
});

test("falls back to drag and drop when the input is ignored", async () => {
  const { upload, events } = load({ accepts: "drop" });
  assert.strictEqual((await upload(listing)).ok, true);
  assert.ok(events.includes("drop"));
});

test("reports when Vinted accepts neither route", async () => {
  const result = await load({ accepts: "none" }).upload(listing);
  assert.strictEqual(result.ok, false);
  assert.match(result.message, /didn't accept/);
});

test("reports why photos couldn't be fetched from Lister", async () => {
  const photoResponse = { ok: false, error: "backend returned 404" };
  const result = await load({ photoResponse }).upload(listing);
  assert.strictEqual(result.ok, false);
  assert.match(result.message, /backend returned 404/);
});
