import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { WorkPhotos } from "@/pages/Gallery";

afterEach(cleanup);

it("keeps empty galleries free of photo controls", () => {
  const { container } = render(<WorkPhotos photos={[]} />);
  expect(container).toBeEmptyDOMElement();
});

it("opens only the chosen public photo and closes it with Escape", () => {
  render(<WorkPhotos photos={[
    { src: "/fixture-a.webp", alt: "Test sink", caption: "Kitchen" },
    { src: "/fixture-b.webp", alt: "Test window", caption: "Bedroom" },
  ]} />);
  fireEvent.click(screen.getByRole("button", { name: /Test window/ }));
  const dialog = screen.getByRole("dialog", { name: "Bedroom" });
  expect(dialog.querySelector("img")).toHaveAttribute("src", "/fixture-b.webp");
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
});
