import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "omniroute-context-reconcile-runtime-")
);
process.env.DATA_DIR = TEST_DATA_DIR;

const core = await import("../../src/lib/db/core.ts");
const models = await import("../../src/lib/db/models.ts");
const overrides = await import("../../src/lib/db/modelContextOverrides.ts");
const readCache = await import("../../src/lib/db/readCache.ts");
const { runContextWindowReconcile } = await import("../../src/lib/contextWindowResolver.ts");

const caps = await import("../../src/lib/modelCapabilities.ts");
const sync = await import("../../src/lib/db/models/syncedAvailableModelPersistence.ts");

test.afterEach(() => sync.cancelPendingPostSyncReconcile());

test.beforeEach(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
});

test.after(() => {
  core.resetDbInstance();
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("runContextWindowReconcile retains an auto override across repeated synced discovery", async () => {
  // gpt-4o's static catalog window is 128K; discovery reports a real 372K.
  // This uses the live DB discovery and resolver seams, not injected pure deps.
  await models.replaceSyncedAvailableModelsForConnection("openai", "reconcile-test", [
    { id: "gpt-4o", inputTokenLimit: 372000 },
  ]);

  const first = await runContextWindowReconcile();
  assert.deepEqual(first, { scanned: 1, written: 1, removed: 0, skippedManual: 0 });
  assert.deepEqual(
    (() => {
      const record = overrides.getModelContextOverrideRecord("openai", "gpt-4o");
      return record && { realContext: record.realContext, source: record.source };
    })(),
    { realContext: 372000, source: "auto:discovery" }
  );

  const second = await runContextWindowReconcile();
  assert.deepEqual(second, { scanned: 1, written: 0, removed: 0, skippedManual: 0 });
  assert.deepEqual(
    (() => {
      const record = overrides.getModelContextOverrideRecord("openai", "gpt-4o");
      return record && { realContext: record.realContext, source: record.source };
    })(),
    { realContext: 372000, source: "auto:discovery" },
    "the persisted auto override remains rather than being removed after its first write"
  );
});

test("runContextWindowReconcile bumps the model catalog cache once per pass, not per override", async () => {
  // Every bump invalidates catalog-version memos (e.g. the synced vision verdict
  // map), so a per-override bump rebuilt them once per written model: with
  // thousands of synced models that blocked the event loop for 10-20 s per pass.
  await models.replaceSyncedAvailableModelsForConnection("openai", "reconcile-test", [
    { id: "gpt-4o", inputTokenLimit: 371001 },
    { id: "gpt-4o-mini", inputTokenLimit: 371002 },
    { id: "o3", inputTokenLimit: 371003 },
  ]);

  const before = readCache.getModelCatalogCacheVersion();
  const first = await runContextWindowReconcile();
  assert.equal(first.written, 3);
  assert.equal(readCache.getModelCatalogCacheVersion() - before, 1);

  const unchanged = readCache.getModelCatalogCacheVersion();
  const second = await runContextWindowReconcile();
  assert.equal(second.written, 0);
  assert.equal(
    readCache.getModelCatalogCacheVersion(),
    unchanged,
    "a pass that changes nothing leaves the catalog cache alone"
  );
});

test("Codex keeps the discovered maximum across startup and subsequent account syncs", async () => {
  const model = "gpt-6.3-astra";
  const input = { provider: "codex", model };
  const row = {
    id: model,
    name: "Astra",
    contextWindow: 272_000,
    maxContextWindow: 872_000,
    inputTokenLimit: 872_000,
  };
  async function syncAccounts(maxContextWindow: number) {
    for (let i = 0; i < 4; i++) {
      await models.replaceSyncedAvailableModelsForConnection("codex", `account-${i}`, [
        { ...row, maxContextWindow },
      ]);
    }
  }
  await syncAccounts(872_000);
  await runContextWindowReconcile();
  assert.equal(caps.getModelContextLimit(input), 872_000);
  assert.equal(caps.resolveInputTokenCapForGate(input), 872_000);
  assert.equal(overrides.getModelContextOverrideRecord("codex", model)?.source, "auto:discovery");

  sync.cancelPendingPostSyncReconcile();
  await models.replaceSyncedAvailableModelsForConnection("codex", "account-0", [row]);
  assert.deepEqual(sync.getPendingPostSyncReconcileProviders(), []);
  await runContextWindowReconcile({ providers: ["codex"] });
  assert.equal(caps.getModelContextLimit(input), 872_000);

  await syncAccounts(640_000);
  assert.deepEqual(sync.getPendingPostSyncReconcileProviders(), ["codex"]);
  await runContextWindowReconcile({ providers: ["codex"] });
  assert.equal(caps.resolveInputTokenCapForGate(input), 640_000);
  sync.cancelPendingPostSyncReconcile();
  await syncAccounts(872_000);
  assert.deepEqual(sync.getPendingPostSyncReconcileProviders(), ["codex"]);
  await runContextWindowReconcile();
  assert.equal(caps.getModelContextLimit(input), 872_000);
});

test("discovery preserves a larger total window and handles a larger input budget without max metadata", async () => {
  await models.replaceSyncedAvailableModelsForConnection("vertex", "vertex-test", [
    { id: "vertex-model", name: "Vertex", contextWindow: 1_048_576, inputTokenLimit: 900_000 },
  ]);
  await models.replaceSyncedAvailableModelsForConnection("codex", "other", [
    { id: "gpt-5.6-luna", name: "Luna", contextWindow: 272_000, inputTokenLimit: 872_000 },
  ]);
  await runContextWindowReconcile();
  assert.equal(caps.getModelContextLimit("vertex", "vertex-model"), 1_048_576);
  assert.equal(caps.getModelContextLimit("codex", "gpt-5.6-luna"), 872_000);
});
