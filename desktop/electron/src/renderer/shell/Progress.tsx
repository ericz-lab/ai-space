/** The bar: at a value, or going back and forth while there is none. */
export function Progress({ value }: { value?: number | undefined }) {
  return (
    <div className={`dk-progress${value === undefined ? " busy" : ""}`}>
      <i style={value === undefined ? {} : { width: `${Math.round(Math.max(0.03, Math.min(1, value)) * 100)}%` }} />
    </div>
  );
}
