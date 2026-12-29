// Requests only. The owner enters a separate confirmed window in Atlanta time.
export const arrivalChoices = ["morning", "midday", "evening", "flexible"] as const;
export type ArrivalChoice = typeof arrivalChoices[number];
export const arrivalLabels: Record<ArrivalChoice, string> = {
  morning: "Morning · 7 AM–11 AM",
  midday: "Midday · 11 AM–2 PM",
  evening: "Evening · 5 PM–7 PM",
  flexible: "Flexible",
};
export type ArrivalRequest = { date: string; choice: ArrivalChoice };
export function arrivalLabel(choice: ArrivalChoice) {
  return arrivalLabels[choice] + (choice === "flexible" ? "" : " ET");
}
