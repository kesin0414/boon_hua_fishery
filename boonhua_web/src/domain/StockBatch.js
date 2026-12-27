import { findInventoryMatches, landingPriceOf, stockStatusForWeight } from './InventorySpecies';
import { formatLocalDate } from '../utils/dateUtils';

/**
 * Stock batches live inside their species' inventory row as `batches`:
 *   [{ id, no, receivedDate, weightKg, landingPrice }]
 *
 * The row keeps `weight` (sum of its batches), `landingPrice` (latest batch) and
 * `price`, so the mobile Market, low-stock alerts and reports still read one row
 * per species. Used-up batches stay at 0 kg so a deleted sale can go back to them.
 */

const round1 = (value) => Number((parseFloat(value) || 0).toFixed(1));

function dateIso(value) {
  const date = value?.toDate?.() ?? (value ? new Date(value) : new Date());
  return formatLocalDate(Number.isNaN(date.getTime()) ? new Date() : date);
}

const sumKg = (batches) => round1(batches.reduce((sum, batch) => sum + batch.weightKg, 0));

const nextBatchNo = (batches) => batches.reduce((max, batch) => Math.max(max, batch.no), 0) + 1;

function makeBatch(batches, { weightKg, landingPrice, receivedDate }) {
  const no = nextBatchNo(batches);
  return { id: `b${no}`, no, receivedDate, weightKg: round1(weightKg), landingPrice: landingPrice ?? null };
}

export function sortBatchesOldestFirst(batches) {
  return [...batches].sort(
    (a, b) => String(a.receivedDate).localeCompare(String(b.receivedDate)) || a.no - b.no,
  );
}

function takeOldestFirst(batches, quantityKg) {
  let remaining = quantityKg;
  const taken = new Map();
  sortBatchesOldestFirst(batches).forEach((batch) => {
    const kg = Math.min(batch.weightKg, remaining);
    taken.set(batch.id, kg);
    remaining -= kg;
  });
  return batches.map((batch) => ({ ...batch, weightKg: round1(batch.weightKg - taken.get(batch.id)) }));
}

/**
 * All batches of an inventory row, including used-up ones.
 * Rows saved before batches existed become one batch. If something changed `weight`
 * without touching `batches` (an older copy of the portal), the row weight wins.
 */
export function batchesOf(item) {
  if (!item) return [];
  const weight = round1(item.weight);
  const batches = (Array.isArray(item.batches) ? item.batches : []).map((batch) => ({
    ...batch,
    weightKg: round1(batch.weightKg),
  }));
  const difference = round1(weight - sumKg(batches));
  if (difference < 0) return takeOldestFirst(batches, -difference);
  if (difference > 0) {
    const receivedDate = dateIso(
      batches.length > 0 ? item.updatedAt : item.createdAt || item.updatedAt,
    );
    batches.push(makeBatch(batches, {
      weightKg: difference,
      landingPrice: landingPriceOf(item),
      receivedDate,
    }));
  }
  return batches;
}

/** Batches with stock left, oldest first (sell the oldest fish first). */
export function inStockBatchesOf(item) {
  return sortBatchesOldestFirst(batchesOf(item).filter((batch) => batch.weightKg > 0));
}

/** The inventory row fields to save for a list of batches. */
export function inventoryFieldsForBatches(batches, fallbackLandingPrice = null) {
  const weight = sumKg(batches);
  const latestPriced = sortBatchesOldestFirst(batches)
    .filter((batch) => batch.landingPrice != null)
    .pop();
  return {
    batches,
    weight,
    landingPrice: latestPriced?.landingPrice ?? fallbackLandingPrice,
    status: stockStatusForWeight(weight),
  };
}

export function addBatch(batches, details) {
  return [...batches, makeBatch(batches, details)];
}

export function deductFromBatch(batches, batchId, quantityKg) {
  const batch = batches.find((row) => row.id === batchId);
  if (!batch) throw new Error('Selected stock batch was not found.');
  if (quantityKg > batch.weightKg + 0.0001) {
    throw new Error(`Cannot remove more than this batch holds (${batch.weightKg.toFixed(1)} kg).`);
  }
  return batches.map((row) => (
    row.id === batchId ? { ...row, weightKg: round1(row.weightKg - quantityKg) } : row
  ));
}

export function deductOldestFirst(batches, quantityKg) {
  const available = sumKg(batches);
  if (quantityKg > available + 0.0001) {
    throw new Error(`Not enough stock. Only ${available.toFixed(1)} kg left.`);
  }
  return takeOldestFirst(batches, quantityKg);
}

/** Put kg back into its batch, or the latest batch when the sale has none on record. */
export function returnToBatch(batches, batchId, quantityKg) {
  const target = batches.find((row) => row.id === batchId) ?? sortBatchesOldestFirst(batches).pop();
  if (!target) {
    return addBatch(batches, { weightKg: quantityKg, receivedDate: dateIso() });
  }
  return batches.map((row) => (
    row.id === target.id ? { ...row, weightKg: round1(row.weightKg + quantityKg) } : row
  ));
}

export function batchName(batch) {
  return `Batch ${batch.no}`;
}

/** In-stock batches of a species for the sale and loss pickers, oldest first. */
export function batchOptionsForSpecies(inventory, species) {
  return sortBatchesOldestFirst(
    findInventoryMatches(inventory, species).flatMap((item) => (
      inStockBatchesOf(item).map((batch) => ({
        ...batch,
        key: `${item.id}:${batch.id}`,
        inventoryId: item.id,
      }))
    )),
  );
}

/** The inventory row a saved sale came from; sales made before batches fall back to the species. */
export function findSaleRow(inventory, { species, inventoryId }) {
  return inventory.find((item) => item.id === inventoryId)
    ?? [...findInventoryMatches(inventory, species)].sort(
      (a, b) => parseFloat(b.weight || 0) - parseFloat(a.weight || 0),
    )[0];
}

/** Inventory as it would be with a saved sale's kg put back (what an edit can choose from). */
export function inventoryWithSaleReturned(inventory, sale) {
  const row = findSaleRow(inventory, sale);
  if (!row) return inventory;
  const batches = returnToBatch(
    batchesOf(row),
    row.id === sale.inventoryId ? sale.batchId : null,
    parseFloat(sale.quantityKg) || 0,
  );
  return inventory.map((item) => (
    item.id === row.id ? { ...item, ...inventoryFieldsForBatches(batches) } : item
  ));
}
