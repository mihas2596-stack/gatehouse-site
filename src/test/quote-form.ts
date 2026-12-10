import { fireEvent, screen } from "@testing-library/react";

export function fillVisitDetails({ includePhone = true } = {}) {
  const fields = {
    "Your name *": "Test Person",
    "Email *": "test@example.com",
    ...(includePhone ? { "Phone *": "7705550100" } : {}),
    "Street address *": "123 Test Street",
    "City *": "Sugar Hill",
    "State *": "GA",
    "Preferred date *": "2099-12-01",
  };
  for (const [label, value] of Object.entries(fields)) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  }
}

export function showExtras() {
  fireEvent.click(screen.getByRole("button", { name: /Add extras \(optional\)/i }));
}

export function showServiceChoices() {
  fireEvent.click(screen.getByText(/Change cleaning type/i));
}
