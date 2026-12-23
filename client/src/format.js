// Prices are stored as plain numbers (EGP). Show them with thousands separators
// so a 5000 does not read as a stock code.
export function formatPrice(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return `${value} EGP`;
  return `${amount.toLocaleString('en-US', { maximumFractionDigits: 2 })} EGP`;
}

export function initialOf(name) {
  return (name || '?').trim().charAt(0).toUpperCase() || '?';
}
