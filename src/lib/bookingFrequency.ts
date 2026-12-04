export type BookingFrequency = "onetime" | "every2weeks";

export function bookingFrequency(value: unknown): BookingFrequency | null {
  return value === "onetime" || value === "every2weeks" ? value : null;
}

export function bookingFrequencyLabel(value: unknown): string {
  return value === "onetime" ? "One-time" : value === "every2weeks" ? "Every other week" : "";
}

export function priceWithFrequency(amount: string, frequency: unknown): string {
  const label = bookingFrequencyLabel(frequency);
  return label ? `${amount} · ${label}` : amount;
}
