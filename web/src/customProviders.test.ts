import { applyCacheRate, defaultState, restore, serialize } from "./domain";
import test from "node:test";
import assert from "node:assert/strict";
import type { Configuration, Mapping, Point, SiteData } from "./types";
import {
  mergeCustomProviders,
  copyCustomProvider,
  estimateTokens,
  relayRate,
  parseCustomProviders,
  exportCustomProviders,
  realPriceUsd,
  type CustomProvider,
} from "./customProviders";

const conventions: SiteData["conventions"] = {
  usdPerCny: 7,
  monthWeeks: 4,
  exchangeRate: {
    date: "2026-01-01",
    source: "test",
    labelEn: "test",
    labelZh: "test",
  },
  standardTokenMix: { cache: 0.97, input: 0.025, output: 0.005 },
  lowCacheTokenMix: { cache: 0.85, input: 0.145, output: 0.005 },
  geminiTokenMix: { cache: 0.94, input: 0.055, output: 0.005 },
  anthropicTokenMix: { cache: 0.97, cacheWrite: 0.025, output: 0.005 },
};

const knownPoint: Point = {
  id: "acme_api::my-model",
  plan_id: "acme_api",
  plan: "Acme API",
  model: "my-model",
  model_display: "My Model",
  vendor: "Acme",
  channel: "Acme",
  label: "My Model Acme API",
  billing: "metered",
  confidence: "high",
  price_usd: null,
  original_price: null,
  currency: "USD",
  monthly_yi: null,
  monthly_tokens: null,
  real_usd_per_mtok: 0.5,
  list_blended_usd_per_mtok: null,
  source: "test",
  note: "",
  decision_note: "",
  evidence: [],
};

const configuration: Configuration = {
  configuration_id: "board1:cfg1",
  board: "board1",
  model: "my-model",
  variant: "My Model (max)",
  score: 50,
  agent_harness: null,
  reasoning_effort: "max",
  service_mode: null,
  score_low: null,
  score_high: null,
  source: "test",
};

const mapping: Mapping = {
  ...((({ model, ...rest }) => rest)(configuration) as Omit<
    Configuration,
    "model"
  >),
  point_id: knownPoint.id,
  mapping_kind: "model_configuration_reference",
  mapping_confidence: "medium",
  mapping_note: "Exact served-model reference; quota-measurement effort is unverified.",
  quota_effort_matched: null,
};

const site: SiteData = {
  version: 1,
  generatedAt: "2026-01-01",
  points: [knownPoint],
  configurations: [configuration],
  mappings: [mapping],
  boards: {
    board1: { name: "Board 1", metric: "Score", url: "", snapshot: "2026-01-01" },
  },
  conventions,
};

const provider: CustomProvider = {
  id: "prov1",
  name: "Relay Station",
  url: "https://relay.example.com/pricing",
  createdAt: "2026-10-04",
  models: [
    {
      model: "my-model",
      displayName: "",
      currency: "CNY",
      cached: 0.042,
      input: 2.1,
      output: 8.4,
    },
    {
      model: "mystery-model",
      displayName: "Mystery",
      currency: "USD",
      cached: null,
      input: 0.3,
      output: 1.2,
    },
  ],
};

test("merge with no providers returns the data unchanged", () => {
  assert.equal(mergeCustomProviders(site, []), site);
});

test("realPriceUsd weights the standard mix and defaults cached to input", () => {
  // 0.97×0.3 + 0.025×0.3 + 0.005×1.2
  assert.equal(
    realPriceUsd(
      { model: "m", displayName: "", currency: "USD", cached: null, input: 0.3, output: 1.2 },
      conventions,
    ),
    0.3045,
  );
});

test("realPriceUsd converts CNY at the convention rate", () => {
  // ¥0.042/¥2.1/¥8.4 ÷ 7 → $0.006/$0.3/$1.2 → 0.97×0.006 + 0.025×0.3 + 0.005×1.2
  assert.equal(
    realPriceUsd(
      { model: "m", displayName: "", currency: "CNY", cached: 0.042, input: 2.1, output: 8.4 },
      conventions,
    ),
    0.01932,
  );
});

test("custom points join as metered points with the provider as channel", () => {
  const merged = mergeCustomProviders(site, [provider]);
  assert.equal(merged.points.length, 3);
  const known = merged.points.find((p) => p.id === "custom::prov1::my-model")!;
  assert.ok(known);
  assert.equal(known.billing, "metered");
  assert.equal(known.channel, "Relay Station");
  assert.equal(known.plan, "Relay Station");
  assert.equal(known.vendor, "Acme"); // known model keeps its developer
  assert.equal(known.model_display, "My Model"); // falls back to the known name
  assert.equal(known.real_usd_per_mtok, 0.01932);
  assert.deepEqual(known.list_price, {
    cached: 0.042,
    input: 2.1,
    output: 8.4,
    currency: "CNY",
  });
  assert.deepEqual(known.evidence, [
    { label: provider.url, url: provider.url },
  ]);
  const mystery = merged.points.find(
    (p) => p.id === "custom::prov1::mystery-model",
  )!;
  assert.equal(mystery.vendor, "Relay Station"); // unknown model: provider is the vendor
  assert.equal(mystery.model_display, "Mystery");
  assert.equal(mystery.real_usd_per_mtok, 0.3045);
  assert.equal(mystery.list_price!.cached, 0.3); // cached defaults to input
});

test("known models reuse the model's benchmark mappings; unknown ones stay scoreless", () => {
  const merged = mergeCustomProviders(site, [provider]);
  assert.equal(merged.mappings.length, 2);
  const m = merged.mappings.find(
    (x) => x.point_id === "custom::prov1::my-model",
  )!;
  assert.ok(m);
  assert.equal(m.configuration_id, "board1:cfg1");
  assert.equal(m.score, 50);
  assert.equal(m.mapping_kind, "model_configuration_reference");
  assert.equal(
    merged.mappings.some((x) => x.point_id === "custom::prov1::mystery-model"),
    false,
  );
});

test("export/parse round-trips and rejects invalid input", () => {
  const parsed = parseCustomProviders(exportCustomProviders([provider]));
  assert.deepEqual(parsed, [provider]);
  assert.throws(() => parseCustomProviders("{}"));
  assert.throws(() =>
    parseCustomProviders(
      JSON.stringify({ version: 1, providers: [{ name: "" }] }),
    ),
  );
  assert.throws(() =>
    parseCustomProviders(
      JSON.stringify({
        version: 1,
        providers: [
          {
            name: "Bad",
            models: [{ model: "m", input: -1, output: 1 }],
          },
        ],
      }),
    ),
  );
});

test("unsafe provider URLs are stripped on load/import; http(s) is kept", () => {
  const pack = (url: string) =>
    JSON.stringify({
      version: 1,
      providers: [
        { id: "p", name: "N", url, models: [{ model: "m", input: 1, output: 1 }] },
      ],
    });
  assert.equal(parseCustomProviders(pack("javascript:alert(1)"))[0].url, "");
  assert.equal(parseCustomProviders(pack("data:text/html;base64,PGI+"))[0].url, "");
  assert.equal(parseCustomProviders(pack(" https://relay.example.com/p "))[0].url,
    "https://relay.example.com/p",
  );
  assert.equal(parseCustomProviders(pack("http://relay.example.com"))[0].url,
    "http://relay.example.com",
  );
});

test("one provider's models share a single plan_id while ids stay per-model", () => {
  const merged = mergeCustomProviders(site, [provider]);
  const custom = merged.points.filter((p) => p.id.startsWith("custom::"));
  assert.equal(custom.length, 2);
  assert.deepEqual(
    [...new Set(custom.map((p) => p.plan_id))],
    ["custom::prov1"],
  );
  assert.deepEqual(
    new Set(custom.map((p) => p.id)),
    new Set(["custom::prov1::my-model", "custom::prov1::mystery-model"]),
  );
});

test("duplicate model slugs within one provider are rejected", () => {
  assert.throws(
    () =>
      parseCustomProviders(
        JSON.stringify({
          version: 1,
          providers: [
            {
              name: "Dup",
              models: [
                { model: "m", input: 1, output: 1 },
                { model: "m", input: 1, output: 1 },
              ],
            },
          ],
        }),
      ),
    /Dup: duplicate model m/,
  );
});

test("copy creates an isolated unsaved provider with a new identity and date", () => {
  const before = JSON.stringify(provider);
  const copy = copyCustomProvider(provider, "（副本）");
  const second = copyCustomProvider(provider, "（副本）");
  assert.notEqual(copy.id, provider.id);
  assert.notEqual(copy.id, second.id);
  assert.equal(copy.name, `${provider.name} （副本）`);
  assert.equal(copy.createdAt, new Date().toISOString().slice(0, 10));
  assert.equal(copy.url, provider.url);
  assert.deepEqual(copy.models, provider.models);
  assert.notEqual(copy.models, provider.models);
  assert.notEqual(copy.models[0], provider.models[0]);
  copy.models[0].input = 999;
  assert.equal(JSON.stringify(provider), before);
  assert.deepEqual(parseCustomProviders(exportCustomProviders([second])), [second]);
});

test("fork overrides survive global changes and reset, while the original tracks global", () => {
  const fork = { ...copyCustomProvider(provider, "80"), cachePercent: 80, budgetUsd: 100 };
  const cold = { ...copyCustomProvider(provider, "0"), cachePercent: 0 };
  const merged = mergeCustomProviders(site, [provider, fork, cold]);
  for (const rate of [null, 0.5, 0.8735]) {
    const { points } = applyCacheRate(merged, rate).data;
    for (const p of [provider, fork, cold]) {
      const point = points.find((x) => x.id === `custom::${p.id}::my-model`)!;
      assert.equal(point.real_usd_per_mtok,
        realPriceUsd(provider.models[0], conventions, relayRate(p, 0.005) ?? rate));
      assert.equal(point.monthly_tokens, null);
      assert.equal(point.budgetUsd, p === fork ? 100 : undefined);
    }
  }
});

test("input and total shares, budget and validation survive JSON round trips", () => {
  const input = { ...provider, cacheBasis: "input" as const, cachePercent: 100, budgetUsd: 100 };
  assert.deepEqual(parseCustomProviders(exportCustomProviders([input])), [input]);
  assert.equal(relayRate(input, 0.005), 0.995);
  assert.equal(relayRate({ ...input, cachePercent: 80 }, 0.005), 0.796);
  assert.equal(relayRate({ cachePercent: 99.5 }, 0.005), 0.995);
  for (const invalid of [{ cachePercent: 100 }, { cachePercent: -1 }, { cachePercent: "80" },
    { cacheBasis: "other" }, { budgetUsd: 0 }, { budgetUsd: -1 }])
    assert.throws(() => parseCustomProviders(JSON.stringify([{ ...provider, ...invalid }])));
  const usd = { ...provider.models[1], input: 1, output: 5, cached: 0.1 };
  assert.equal(realPriceUsd(usd, conventions, 0.8), 0.3);
  assert.equal(estimateTokens(100, 0.3), 333333333);
  assert.equal(realPriceUsd(usd, conventions, 0.97), 0.147);
});

test("global cache percentages keep two decimal places across shared links", () => {
  for (const cacheRate of [0, 0.8735, 0.995])
    assert.equal(restore(serialize({ ...defaultState(), cacheRate }), site).state.cacheRate, cacheRate);
  assert.equal(restore("#cache=99.51", site).state.cacheRate, null);
});
