import { db } from '../firebase';
import {
  collection,
  addDoc,
  updateDoc,
  doc,
  getDocs,
  query,
  where,
  runTransaction,
  serverTimestamp,
} from 'firebase/firestore';
import { formatLocalDate } from '../utils/dateUtils';
import {
  formatSpeciesLabel,
  normalizeSpeciesName,
  findInventoryMatches,
  landingPriceOf,
} from '../domain/InventorySpecies';
import {
  addBatch,
  batchName,
  batchesOf,
  deductFromBatch,
  deductOldestFirst,
  findSaleRow,
  inventoryFieldsForBatches,
  returnToBatch,
} from '../domain/StockBatch';
import { MOVEMENT_OUT_TYPES } from '../domain/InventoryMovement';

export class InventoryService {
  /**
   * Change the batches of one or more inventory rows in one transaction, so two
   * admins saving together cannot overwrite each other's stock.
   * changes: [{ inventoryId, apply: (batches, row) => batches, fields?: extra row fields }]
   */
  async changeBatches(changes) {
    await runTransaction(db, async (transaction) => {
      const ids = [...new Set(changes.map((change) => change.inventoryId))];
      const rows = new Map();
      for (const id of ids) {
        const snap = await transaction.get(doc(db, 'inventory', id));
        if (!snap.exists()) throw new Error('Selected stock record was not found.');
        const row = { id, ...snap.data() };
        rows.set(id, { row, batches: batchesOf(row), fields: {} });
      }
      changes.forEach(({ inventoryId, apply, fields }) => {
        const entry = rows.get(inventoryId);
        entry.batches = apply(entry.batches, entry.row);
        Object.assign(entry.fields, fields);
      });
      rows.forEach(({ row, batches, fields }, id) => {
        transaction.update(doc(db, 'inventory', id), {
          ...inventoryFieldsForBatches(batches, landingPriceOf(row)),
          ...fields,
          updatedAt: serverTimestamp(),
        });
      });
    });
  }

  /** Save a new catch as its own batch. Returns { inventoryId, batch }. */
  async addCatch(inventory, { species, category, weightKg, landingPrice, price, receivedDate }) {
    const details = { weightKg, landingPrice, receivedDate };
    const existing = findInventoryMatches(inventory, species)[0];
    if (!existing) {
      const batches = addBatch([], details);
      const ref = await addDoc(collection(db, 'inventory'), {
        species,
        category,
        price,
        ...inventoryFieldsForBatches(batches),
        createdAt: serverTimestamp(),
      });
      return { inventoryId: ref.id, batch: batches[0] };
    }
    let batch;
    await this.changeBatches([{
      inventoryId: existing.id,
      fields: { species, category, price },
      apply: (batches) => {
        const next = addBatch(batches, details);
        batch = next[next.length - 1];
        return next;
      },
    }]);
    return { inventoryId: existing.id, batch };
  }

  /** Deduct kg from the batch the admin picked. */
  async deductStockFromBatch(inventoryId, batchId, quantityKg) {
    const qty = parseFloat(quantityKg) || 0;
    if (!inventoryId || !batchId || qty <= 0) {
      throw new Error('Select a stock batch and a valid weight to remove.');
    }
    await this.changeBatches([{
      inventoryId,
      apply: (batches) => deductFromBatch(batches, batchId, qty),
    }]);
  }

  /** Return a deleted sale's kg to the batch it was sold from. */
  async restoreSaleStock(inventory, { species, quantityKg, pricePerKg, inventoryId, batchId }) {
    const qty = parseFloat(quantityKg) || 0;
    if (qty <= 0) return;
    const row = findSaleRow(inventory, { species, inventoryId });
    if (!row) {
      await addDoc(collection(db, 'inventory'), {
        species: formatSpeciesLabel(species),
        price: pricePerKg ?? 0,
        ...inventoryFieldsForBatches(returnToBatch([], null, qty)),
        createdAt: serverTimestamp(),
      });
      return;
    }
    await this.changeBatches([{
      inventoryId: row.id,
      apply: (batches) => returnToBatch(batches, row.id === inventoryId ? batchId : null, qty),
    }]);
  }

  /**
   * Inline daily market price edit (inventory table, no Edit modal).
   * Writes inventory.price and a stock-ledger price_change line.
   */
  async updateItemPrice(itemId, newPrice, meta = {}) {
    const price = parseFloat(newPrice);
    if (Number.isNaN(price) || price < 0) {
      throw new Error('Invalid daily market price');
    }
    const prev = parseFloat(meta.previousPrice);
    await updateDoc(doc(db, 'inventory', itemId), {
      price,
      updatedAt: serverTimestamp(),
    });
    if (!Number.isNaN(prev) && Math.abs(prev - price) > 0.0001) {
      const species = formatSpeciesLabel(meta.species || '');
      await this.recordHistory({
        type: 'price_change',
        direction: 'in',
        species,
        quantityKg: 0,
        pricePerKg: price,
        inventoryId: itemId,
        reference: `INV-${String(itemId).slice(0, 8)}`,
        note: `Admin edit: daily market price RM ${prev.toFixed(2)}/kg → RM ${price.toFixed(2)}/kg`,
      });
    }
  }

  async recordHistory(entry) {
    const quantityKg = Math.abs(parseFloat(entry.quantityKg) || 0);
    const direction = entry.direction || (MOVEMENT_OUT_TYPES.has(entry.type) ? 'out' : 'in');
    const quantityDelta = direction === 'in' ? quantityKg : -quantityKg;
    await addDoc(collection(db, 'inventoryHistory'), {
      movementDate: entry.movementDate || formatLocalDate(new Date()),
      type: entry.type,
      direction,
      quantityDelta,
      species: formatSpeciesLabel(entry.species),
      quantityKg: Number(quantityKg.toFixed(2)),
      pricePerKg: entry.pricePerKg ?? null,
      totalAmountRm: entry.totalAmountRm ?? null,
      inputMode: entry.inputMode || 'weight',
      note: entry.note || '',
      reference: entry.reference || null,
      orderId: entry.orderId || null,
      inventoryId: entry.inventoryId || null,
      batchId: entry.batchId || null,
      batchNo: entry.batchNo ?? null,
      createdAt: serverTimestamp(),
    });
  }

  async recordEditHistory(itemId, before, after) {
    const species = formatSpeciesLabel(after.species);
    const price = parseFloat(after.price) || 0;
    const ref = `INV-${String(itemId).slice(0, 8)}`;

    if ((before.status || '') !== (after.status || '')) {
      await this.recordHistory({
        type: 'status_change',
        direction: 'in',
        species,
        quantityKg: 0,
        pricePerKg: price,
        inventoryId: itemId,
        reference: ref,
        note: `Admin edit: status “${before.status || '—'}” → “${after.status || '—'}”`,
      });
    }

    if (normalizeSpeciesName(before.species) !== normalizeSpeciesName(after.species)) {
      await this.recordHistory({
        type: 'adjustment',
        direction: 'in',
        species,
        quantityKg: 0,
        inventoryId: itemId,
        reference: ref,
        note: `Admin edit: species renamed “${before.species}” → “${after.species}”`,
      });
    }

    const prevPrice = parseFloat(before.price);
    if (!Number.isNaN(prevPrice) && prevPrice !== price) {
      await this.recordHistory({
        type: 'price_change',
        direction: 'in',
        species,
        quantityKg: 0,
        pricePerKg: price,
        inventoryId: itemId,
        reference: ref,
        note: `Admin edit: daily market price RM ${prevPrice.toFixed(2)}/kg → RM ${price.toFixed(2)}/kg`,
      });
    }
  }

  /** Ledger lines for one batch changed in the Edit form. */
  async recordBatchEditHistory(itemId, speciesName, before, after) {
    const base = {
      species: speciesName,
      inventoryId: itemId,
      batchId: after.id,
      batchNo: after.no,
      reference: `INV-${String(itemId).slice(0, 8)}`,
    };
    const name = batchName(after);
    const delta = Number((after.weightKg - before.weightKg).toFixed(2));
    if (Math.abs(delta) > 0.0001) {
      const cost = after.landingPrice ?? 0;
      await this.recordHistory({
        ...base,
        type: 'adjustment',
        direction: delta > 0 ? 'in' : 'out',
        quantityKg: Math.abs(delta),
        pricePerKg: cost,
        totalAmountRm: Number((Math.abs(delta) * cost).toFixed(2)),
        note: `Admin edit: ${name} ${delta > 0 ? 'added' : 'removed'} ${Math.abs(delta).toFixed(1)} kg (${before.weightKg.toFixed(1)} → ${after.weightKg.toFixed(1)} kg)`,
      });
    }
    if (before.landingPrice !== after.landingPrice) {
      const from = before.landingPrice != null ? `RM ${before.landingPrice.toFixed(2)}/kg` : 'not set';
      await this.recordHistory({
        ...base,
        type: 'price_change',
        direction: 'in',
        quantityKg: 0,
        pricePerKg: after.landingPrice,
        note: `Admin edit: ${name} landing/farm-gate ${from} → RM ${after.landingPrice.toFixed(2)}/kg`,
      });
    }
  }

  async patchSaleHistory(orderId, patch) {
    if (!orderId) return;
    const snap = await getDocs(
      query(collection(db, 'inventoryHistory'), where('orderId', '==', orderId)),
    );
    const updates = [];
    snap.forEach((docSnap) => {
      if (docSnap.data().type === 'sale') {
        updates.push(updateDoc(docSnap.ref, patch));
      }
    });
    await Promise.all(updates);
  }

  /**
   * Correct a saved sale: return the old kg, then take the new kg.
   * from/to: { species, quantityKg, inventoryId, batchId }. Without a batch, stock
   * goes back to the latest batch and is taken from the oldest.
   */
  async adjustStockForSaleCorrection(inventory, from, to) {
    const fromRow = findSaleRow(inventory, from);
    const toRow = findSaleRow(inventory, to);
    if (!toRow) throw new Error(`No stock record for ${to.species}.`);

    const changes = [];
    const unbatched = !from.batchId && !to.batchId && fromRow?.id === toRow.id;
    const returnKg = unbatched ? Math.max(0, from.quantityKg - to.quantityKg) : from.quantityKg;
    const takeKg = unbatched ? Math.max(0, to.quantityKg - from.quantityKg) : to.quantityKg;
    if (fromRow && returnKg > 0) {
      changes.push({
        inventoryId: fromRow.id,
        apply: (batches) => returnToBatch(
          batches,
          fromRow.id === from.inventoryId ? from.batchId : null,
          returnKg,
        ),
      });
    }
    if (takeKg > 0) {
      changes.push({
        inventoryId: toRow.id,
        apply: (batches) => (to.batchId
          ? deductFromBatch(batches, to.batchId, takeKg)
          : deductOldestFirst(batches, takeKg)),
      });
    }
    if (changes.length > 0) await this.changeBatches(changes);
  }
}

export const inventoryService = new InventoryService();

export const deductInventoryStockFromBatch = (...args) =>
  inventoryService.deductStockFromBatch(...args);
export const restoreSaleStock = (...args) => inventoryService.restoreSaleStock(...args);
export const recordInventoryHistory = (...args) => inventoryService.recordHistory(...args);
export const recordInventoryEditHistory = (...args) => inventoryService.recordEditHistory(...args);
export const recordBatchEditHistory = (...args) => inventoryService.recordBatchEditHistory(...args);
export const patchSaleInventoryHistory = (...args) => inventoryService.patchSaleHistory(...args);
export const adjustStockForSaleCorrection = (...args) =>
  inventoryService.adjustStockForSaleCorrection(...args);
