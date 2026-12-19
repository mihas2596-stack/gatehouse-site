import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { publishedPhotos } from "@/config/workPhotos";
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

it("shows results first, then compares the same area and resets when moving", () => {
  render(<WorkPhotos photos={publishedPhotos} />);
  const grid = screen.getByRole("list", { name: "Cleaning photos" });
  expect(grid.querySelectorAll("img")).toHaveLength(6);
  fireEvent.click(grid.querySelector("button")!);
  const modal = screen.getByRole("dialog");
  expect(modal.querySelector("img")).toHaveAttribute("src", publishedPhotos[0].src);
  fireEvent.click(screen.getByRole("button", { name: "Before" }));
  expect(modal.querySelector("img")).toHaveAttribute("src", publishedPhotos[0].before![0].src);
  fireEvent.keyDown(modal, { key: "ArrowRight" });
  expect(modal.querySelector("img")).toHaveAttribute("src", publishedPhotos[1].src);
  fireEvent.click(screen.getByRole("button", { name: "Previous photo" }));
  expect(modal.querySelector("img")).toHaveAttribute("src", publishedPhotos[0].src);
  fireEvent.keyDown(modal, { key: "ArrowLeft" });
  expect(modal.querySelector("img")).toHaveAttribute("src", publishedPhotos[publishedPhotos.length - 1].src);
});

it("only lists the approved set of unique local images, with room filters", () => {
  const files = publishedPhotos.flatMap(p => [p.src, ...(p.before ?? []).map(b => b.src)]);
  expect(files).toHaveLength(46);
  expect(publishedPhotos).toHaveLength(25);
  expect(new Set(files).size).toEqual(files.length);
  for (const file of files) expect(file).toMatch(/^\/work\/room-\d+\.webp$/);
  render(<WorkPhotos photos={publishedPhotos} />);
  fireEvent.click(screen.getByRole("button", { name: /Show all/ }));
  expect(screen.getAllByRole("img")).toHaveLength(publishedPhotos.length);
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "Laundry" } });
  expect(screen.getAllByRole("img").map(img => img.getAttribute("src"))).toEqual(
    publishedPhotos.filter(p => p.room === "Laundry").map(p => p.src),
  );
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "" } });
  expect(screen.getAllByRole("img")).toHaveLength(6);
});

it("keeps the other images available if a file fails to load", () => {
  render(<WorkPhotos photos={publishedPhotos} />);
  fireEvent.error(screen.getAllByRole("img")[0]);
  expect(screen.getByText("Photo unavailable")).toBeVisible();
  expect(screen.getAllByRole("img")).toHaveLength(5);
});

it("allows both original angles of the closet and a return to the result", () => {
  const photo = publishedPhotos.find(p => p.before?.length === 2)!;
  render(<WorkPhotos photos={[photo]} />);
  fireEvent.click(screen.getByRole("button"));
  const modal = screen.getByRole("dialog");
  for (const n of [1, 2]) {
    fireEvent.click(screen.getByRole("button", { name: "Before " + n }));
    expect(modal.querySelector("img")).toHaveAttribute("src", photo.before![n - 1].src);
  }
  fireEvent.click(screen.getByRole("button", { name: "After" }));
  expect(modal.querySelector("img")).toHaveAttribute("src", photo.src);
});
