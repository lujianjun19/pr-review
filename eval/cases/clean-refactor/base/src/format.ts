export function formatPrice(cents: number, currency: string): string {
  const units = Math.floor(cents / 100);
  const rest = String(cents % 100).padStart(2, "0");
  return currency + " " + units + "." + rest;
}

export function formatRange(lowCents: number, highCents: number, currency: string): string {
  const lowUnits = Math.floor(lowCents / 100);
  const lowRest = String(lowCents % 100).padStart(2, "0");
  const highUnits = Math.floor(highCents / 100);
  const highRest = String(highCents % 100).padStart(2, "0");
  return currency + " " + lowUnits + "." + lowRest + " - " + highUnits + "." + highRest;
}
