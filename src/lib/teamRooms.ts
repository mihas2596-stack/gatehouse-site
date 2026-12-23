// Preserve the stored order. A room (including its photos) has one writer.
// Split by room type with extra weight for the appliances and bathrooms.
export function partnerRoomNames(rooms: { name: string }[]): Set<string> {
  const partner = new Set<string>();
  let leadLoad = 0, partnerLoad = 0;
  for (const { name } of rooms) {
    const weight = name === "Kitchen" ? 6 : /^Bathrooms?\b/i.test(name) ? 3 : 2;
    if (leadLoad > partnerLoad) {
      partner.add(name);
      partnerLoad += weight;
    } else leadLoad += weight;
  }
  return partner;
}
