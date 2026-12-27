import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addBatch,
  batchesOf,
  batchOptionsForSpecies,
  deductFromBatch,
  deductOldestFirst,
  inStockBatchesOf,
  inventoryFieldsForBatches,
  inventoryWithSaleReturned,
  returnToBatch,
} from './domain/StockBatch.js';

const oldCatch = { weightKg: 81.5, landingPrice: 30, receivedDate: '2026-10-25' };
const newCatch = { weightKg: 20, landingPrice: 35, receivedDate: '2026-12-27' };
const twoBatches = () => addBatch(addBatch([], oldCatch), newCatch);
const kg = (batches) => batches.map((batch) => batch.weightKg);

test('a new catch stays separate from stock that was saved before batches existed', () => {
  const legacy = { id: 'squid', species: 'Squid', weight: 81.5, landingPrice: 30, createdAt: '2026-10-25T04:00:00' };
  const batches = addBatch(batchesOf(legacy), newCatch);

  assert.deepEqual(batches, twoBatches());
  const fields = inventoryFieldsForBatches(batches);
  assert.equal(fields.weight, 101.5);
  assert.equal(fields.landingPrice, 35);
  assert.equal(fields.status, 'In Stock');
});

test('two catches on the same day at the same price are still two batches', () => {
  const batches = addBatch(addBatch([], newCatch), newCatch);
  assert.deepEqual(batches.map((batch) => batch.id), ['b1', 'b2']);
});

test('only the chosen batch is deducted, and it cannot go below zero', () => {
  assert.deepEqual(kg(deductFromBatch(twoBatches(), 'b2', 5)), [81.5, 15]);
  assert.throws(() => deductFromBatch(twoBatches(), 'b2', 20.1), /only|more than this batch/i);
  assert.throws(() => deductFromBatch(twoBatches(), 'b9', 1), /not found/);
});

test('a deleted sale goes back to its own batch, even when that batch was used up', () => {
  const soldOut = deductFromBatch(twoBatches(), 'b1', 81.5);
  assert.deepEqual(inStockBatchesOf({ weight: 20, batches: soldOut }).map((b) => b.id), ['b2']);
  assert.deepEqual(kg(returnToBatch(soldOut, 'b1', 81.5)), [81.5, 20]);
  assert.deepEqual(kg(returnToBatch(twoBatches(), null, 3)), [81.5, 23]);
});

test('older sales without a batch take the oldest stock first', () => {
  assert.deepEqual(kg(deductOldestFirst(twoBatches(), 90)), [0, 11.5]);
  assert.throws(() => deductOldestFirst(twoBatches(), 200), /Not enough stock/);
});

test('batches follow the row weight when an older portal changed it', () => {
  const row = (weight) => ({ weight, landingPrice: 40, updatedAt: '2026-12-28T04:00:00', batches: twoBatches() });
  assert.deepEqual(kg(batchesOf(row(91.5))), [71.5, 20]);
  const restocked = batchesOf(row(111.5));
  assert.deepEqual(kg(restocked), [81.5, 20, 10]);
  assert.equal(restocked[2].landingPrice, 40);
});

test('editing a sale counts the kg it would give back', () => {
  const inventory = [{ id: 'squid', species: 'Squid', weight: 15, batches: addBatch(addBatch([], { ...oldCatch, weightKg: 0 }), { ...newCatch, weightKg: 15 }) }];
  const sale = { species: 'Squid', quantityKg: 5, inventoryId: 'squid', batchId: 'b1' };
  const options = batchOptionsForSpecies(inventoryWithSaleReturned(inventory, sale), 'squid');
  assert.deepEqual(options.map((o) => [o.key, o.weightKg]), [['squid:b1', 5], ['squid:b2', 15]]);
});
