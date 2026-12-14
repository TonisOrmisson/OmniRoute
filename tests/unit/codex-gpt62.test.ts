import test from "node:test";
import assert from "node:assert/strict";
import semver from "semver";

import { getModelsByProviderId } from "../../open-sse/config/providerModels.ts";
import { CODEX_NATIVE_UNPREFIXED_MODELS } from "../../open-sse/services/model.ts";
import { CodexExecutor } from "../../open-sse/executors/codex.ts";
import { DEFAULT_CODEX_CLIENT_VERSION } from "../../src/shared/constants/codexClient.ts";
import { CODEX_FAST_TIER_DEFAULT_SUPPORTED_MODELS } from "../../src/lib/providers/codexFastTier.ts";
import { extendCodexGpt56EffortValues } from "../../src/shared/reasoning/effortStandardization.ts";
import * as reasoningMetadata from "../../src/lib/vscode/reasoningMetadata.ts";
import { classifyCodexDiscoveryModel } from "../../src/shared/services/codexDiscoveryPolicy.ts";

const MODELS = ["gpt-6.2-sol", "gpt-6.2-astra"] as const;
const EFFORTS = ["ultra", "max", "xhigh", "high", "medium", "low"] as const;

test.after(async () => {
  const { resetDbInstance } = await import("../../src/lib/db/core.ts");
  resetDbInstance();
});

function transform(model: string, body: Record<string, unknown> = {}) {
  return new CodexExecutor().transformRequest(model, { model, input: [], ...body }, false, {
    requestEndpointPath: "/responses",
  }) as { model?: string; reasoning?: { effort?: string } };
}

test("Codex client version meets the GPT-6.2 minimal_client_version", () => {
  assert.equal(semver.gte(DEFAULT_CODEX_CLIENT_VERSION, "0.166.0"), true);
});

test("Live catalog discovery activates GPT-6.2 at the default client version", () => {
  for (const id of MODELS) {
    const result = classifyCodexDiscoveryModel(
      { id, visibility: "list", minimalClientVersion: "0.166.0", supportedInApi: true },
      { source: "live", mode: "safe", implementedClientVersion: DEFAULT_CODEX_CLIENT_VERSION }
    );
    assert.deepEqual(result, { status: "active" }, id);
  }
});

test("Codex exposes GPT-6.2 Sol and Astra with their effort variants", () => {
  for (const provider of ["codex", "codex-app-server"]) {
    const models = getModelsByProviderId(provider);
    for (const base of MODELS) {
      const ids = [base, ...EFFORTS.map((effort) => `${base}-${effort}`)];
      assert.deepEqual(
        models.filter((entry) => entry.id.startsWith(base)).map((entry) => entry.id),
        ids,
        `${provider}/${base}`
      );
      for (const id of ids) {
        const entry = models.find((candidate) => candidate.id === id);
        assert.equal(entry?.contextLength, base === "gpt-6.2-sol" ? 500000 : 272000, id);
        assert.equal(entry?.targetFormat, "openai-responses", id);
        assert.ok(CODEX_NATIVE_UNPREFIXED_MODELS.has(id), id);
      }
    }
  }
});

test("GPT-6.2 effort aliases reach Codex as the base model", () => {
  for (const base of MODELS) {
    for (const effort of EFFORTS) {
      const result = transform(`${base}-${effort}`);
      assert.equal(result.model, base, `${base}-${effort}`);
      assert.equal(result.reasoning?.effort, effort === "ultra" ? "max" : effort);
    }
    assert.equal(transform(base, { reasoning: { effort: "max" } }).reasoning?.effort, "max");
  }
});

test("GPT-6.2 effort tiers, VS Code metadata and Fast tier follow the live catalog", () => {
  const withUltra = ["low", "medium", "high", "xhigh", "max", "ultra"];
  for (const base of MODELS) {
    assert.deepEqual(extendCodexGpt56EffortValues("codex", base, ["low"]), withUltra);
    const model = { id: `cx/${base}`, owned_by: "codex", capabilities: { reasoning: true } };
    assert.deepEqual(reasoningMetadata.getReasoningEffortValues(model), withUltra);
    assert.ok(CODEX_FAST_TIER_DEFAULT_SUPPORTED_MODELS.includes(base), base);
  }
});
