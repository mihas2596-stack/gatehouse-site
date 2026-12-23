// A single preference within the existing room scope, never a paid task,
// a change to the order of work or permission to take a photo.
export const visitPriorities = ["kitchen", "bathrooms", "floors"] as const;
export type VisitPriority = typeof visitPriorities[number];
export const priorityNames: Record<VisitPriority, string> = {
  kitchen: "Kitchen", bathrooms: "Bathrooms", floors: "Floors",
};

export function readPriority(value: unknown): VisitPriority | undefined {
  return visitPriorities.find(key => key === value);
}

export function priorityRoom(priority: VisitPriority, name: string) {
  if (priority === "kitchen") return name === "Kitchen";
  if (priority === "bathrooms") return /^(?:half )?bathrooms?(?: \d+)?$/i.test(name);
  // Floor work spans rooms. Keep the usual room order.
  return false;
}

export function bookingPriority(value: unknown, rooms: { name: string }[]) {
  const key = readPriority(value);
  return key && (key === "floors" || rooms.some(room => priorityRoom(key, room.name)))
    ? { visit_priority: key } : {};
}
