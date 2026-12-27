import { batchName } from '../domain/StockBatch';

/** Radio list of in-stock batches (oldest first) shared by the sale and loss forms. */
export default function BatchPicker({ name, batches, value, onChange, required = true, emptyText }) {
  if (batches.length === 0) {
    return <p className="text-sm text-slate-400 border border-dashed border-slate-200 rounded-xl p-3">{emptyText}</p>;
  }
  return (
    <div className="space-y-2 max-h-56 overflow-y-auto">
      {batches.map((batch, index) => {
        const selected = batch.key === value;
        return (
          <label
            key={batch.key}
            className={`flex items-center gap-3 border rounded-xl px-3 py-2.5 cursor-pointer ${
              selected ? 'border-blue-500 bg-blue-50' : 'border-slate-200 bg-white hover:bg-slate-50'
            }`}
          >
            <input
              type="radio"
              name={name}
              required={required}
              checked={selected}
              onChange={() => onChange(batch.key)}
              className="accent-blue-600"
            />
            <span className="flex-1 min-w-0">
              <span className="block text-sm font-bold text-slate-800">
                {batchName(batch)}
                {index === 0 && batches.length > 1 && (
                  <span className="ml-2 text-[10px] uppercase font-bold bg-amber-100 text-amber-800 px-2 py-0.5 rounded-full">
                    Oldest
                  </span>
                )}
              </span>
              <span className="block text-xs text-slate-500">
                Received {batch.receivedDate} · {batch.landingPrice != null
                  ? `landing RM ${batch.landingPrice.toFixed(2)}/kg`
                  : 'landing price not set'}
              </span>
            </span>
            <span className="text-sm font-bold text-slate-700 whitespace-nowrap">
              {batch.weightKg.toFixed(1)} kg left
            </span>
          </label>
        );
      })}
    </div>
  );
}
