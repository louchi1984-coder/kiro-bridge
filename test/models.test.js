import test from 'node:test';
import assert from 'node:assert/strict';
import { modelCatalog } from '../src/kiro/models.js';

test('Desktop role IDs and existing CLI aliases select the same Kiro model', () => {
  const { data } = modelCatalog({ models: [
    { model_id: 'claude-opus-5.5', model_name: 'Opus', context_window_tokens: 1000000, rate_multiplier: 1 },
    { model_id: 'auto', model_name: 'Auto', context_window_tokens: 1000000, rate_multiplier: 1 },
  ] });
  assert.equal(data.find(m => m.id === 'claude-opus-5.5').kiroId, 'claude-opus-5.5');
  assert.equal(data.find(m => m.id === 'claude-kiro-opus-5.5').kiroId, 'claude-opus-5.5');
  assert.equal(data.filter(m => m.kiroId === 'auto').length, 1);
});


test('Desktop canonical Claude IDs expose native capabilities while preserving Kiro IDs', () => {
  const { desktopData } = modelCatalog({ models: [
    { model_id: 'claude-sonnet-5.5', model_name: 'Sonnet 5.5' },
    { model_id: 'claude-opus-4.6', model_name: 'Opus 4.6' }
  ] });
  assert.deepEqual(desktopData.map(m => m.id), ['claude-opus-4-6', 'claude-sonnet-5-5']);
  assert.equal(desktopData[1].kiroId, 'claude-sonnet-5.5');
  assert.equal(desktopData[1].inferenceModel.name, 'claude-sonnet-5-5');
});

test('mixed Desktop catalog reserves canonical Claude IDs before assigning other model routes', () => {
  const models = [
    { model_id: 'claude-haiku-4.5', model_name: 'Claude Haiku 4.5', context_window_tokens: 200000 },
    { model_id: 'auto', model_name: 'Auto', context_window_tokens: 1000000 },
    { model_id: 'deepseek-3.2', model_name: 'DeepSeek 3.2', context_window_tokens: 200000 },
    { model_id: 'minimax-m2', model_name: 'MiniMax M2', context_window_tokens: 1000000 }
  ];
  const { data, desktopData } = modelCatalog({ models });
  assert.equal(new Set(desktopData.map(m => m.id)).size, models.length);
  assert.equal(desktopData.length, models.length);
  assert.equal(desktopData.find(m => m.kiroId === 'claude-haiku-4.5').id, 'claude-haiku-4-5');
  for (const original of models) {
    const model = desktopData.find(m => m.kiroId === original.model_id);
    assert.equal(model.display_name, original.model_name);
    assert.equal(model.inferenceModel.labelOverride, original.model_name);
    assert.equal(model.inferenceModel.name, model.id);
    assert.equal(!!model.inferenceModel.supports1m, original.context_window_tokens >= 1000000);
    assert.ok(data.some(m => m.kiroId === original.model_id), 'CLI routes retain their original upstream IDs');
  }
});

test('canonical Desktop routes preserve unnamed labels, defaults and their original model input', () => {
  const raw = { default_model: 'claude-haiku-4.5', models: [
    { model_id: 'claude-haiku-4.5' },
    { model_id: 'claude-sonnet-5.5', model_name: '' }
  ] }, original = structuredClone(raw);
  const { desktopData, defaultModel } = modelCatalog(raw);
  assert.deepEqual(raw, original);
  assert.equal(defaultModel, raw.default_model);
  for (const model of raw.models) {
    const mapped = desktopData.find(m => m.kiroId === model.model_id), label = model.model_name ?? model.model_id;
    assert.equal(mapped.display_name, label);
    assert.equal(mapped.inferenceModel.labelOverride, label);
    assert.equal(mapped.inferenceModel.name, mapped.id);
  }
});
