function amount(cents: number): string {
  const units = Math.floor(cents / 100);
  const rest = String(cents % 100).padStart(2, "0");
  return `${units}.${rest}`;
}

export function formatPrice(cents: number, currency: string): string {
  return `${currency} ${amount(cents)}`;
}

export function formatRange(lowCents: number, highCents: number, currency: string): string {
  return `${currency} ${amount(lowCents)} - ${amount(highCents)}`;
}
