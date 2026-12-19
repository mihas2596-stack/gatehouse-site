// Static, permission-cleared exports only. Never query private visit reports.
export type WorkPhoto = {
  src: string;
  alt: string;
  caption: string;
  room?: string;
  wide?: boolean;
  before?: readonly { src: string; alt: string }[];
};

export const publishedPhotos: readonly WorkPhoto[] = [
  {
    room: "Bedrooms", caption: "Bedroom",
    wide: true,
    src: "/work/room-45.webp", alt: "Sunlit bedroom with a made bed, a dark rug and clear wood floors",
    before: [{ src: "/work/room-40.webp", alt: "Bedroom with rumpled bedding and belongings near the desk" }],
  },
  {
    room: "Bathroom", caption: "Bathroom",
    src: "/work/room-46.webp", alt: "Wide view of the vanity, gray tile floor and glass shower",
    before: [{ src: "/work/room-39.webp", alt: "Towels on the floor near the vanity and shower" }],
  },
  {
    room: "Closets", caption: "Walk-in closet",
    src: "/work/room-44.webp", alt: "A clear closet aisle between hanging clothes and open shelves",
    before: [{ src: "/work/room-38.webp", alt: "Bag and loose cord at the entrance to the closet" }],
  },
  {
    room: "Laundry", caption: "Laundry room",
    src: "/work/room-42.webp", alt: "Wide view of the laundry room with closed appliances and a clear countertop",
    before: [{ src: "/work/room-36.webp", alt: "Open washer and dryer doors and clothes on the side counter" }],
  },
  {
    room: "Bedrooms", caption: "Bedroom",
    src: "/work/room-08.webp", alt: "A neatly made bed with a white coverlet beside a charcoal rug",
    before: [{ src: "/work/room-14.webp", alt: "Unmade bed and items on the floor near the window" }],
  },
  {
    room: "Bedrooms", caption: "Bedroom",
    wide: true,
    src: "/work/room-43.webp", alt: "Checked coverlet, a straightened rug and shoes lined up by the wall",
    before: [{ src: "/work/room-37.webp", alt: "Unmade bed with shoes and toys scattered by the rug" }],
  },
  {
    room: "Bathroom", caption: "Bathroom",
    src: "/work/room-06.webp", alt: "Gray and white tile between the vanity and glass shower",
    before: [{ src: "/work/room-20.webp", alt: "Towels draped over the vanity and items on the tile" }],
  },
  {
    room: "Laundry", caption: "Laundry room",
    src: "/work/room-29.webp", alt: "Clear laundry room floor and washer and dryer beneath white cabinets",
    before: [{ src: "/work/room-27.webp", alt: "Open appliance doors and items on top of the washer" }],
  },
  {
    room: "Closets", caption: "Walk-in closet",
    src: "/work/room-09.webp", alt: "A clear wood walkway between fitted shelves and drawers",
    before: [
      { src: "/work/room-15.webp", alt: "Clothing on the upper shelf and bags by the closet entrance" },
      { src: "/work/room-41.webp", alt: "Closer view of the closet shelves and bags near the door" },
    ],
  },
  {
    room: "Bedrooms", caption: "Bedroom",
    src: "/work/room-32.webp", alt: "A made bed with a checked cover beside a tall window",
    before: [{ src: "/work/room-34.webp", alt: "Bedding gathered at the foot of the bed next to the window" }],
  },
  {
    room: "Bathroom", caption: "Vanity",
    src: "/work/room-03.webp", alt: "Clear vanity countertop with a built-in mirror and shelves",
    before: [{ src: "/work/room-17.webp", alt: "Toiletries on the vanity and towels on the cabinet and floor" }],
  },
  {
    room: "Bathroom", caption: "Shower",
    src: "/work/room-05.webp", alt: "Glass shower door and gray mosaic wall tiles",
    before: [{ src: "/work/room-24.webp", alt: "View of the shower enclosure and items on the floor" }],
  },
  {
    room: "Closets", caption: "Wardrobe",
    src: "/work/room-23.webp", alt: "Open walkway and folded clothes on white shelves",
    before: [{ src: "/work/room-33.webp", alt: "Loose clothes along the closet shelves and floor" }],
  },
  {
    room: "Bedrooms", caption: "Desk",
    src: "/work/room-11.webp", alt: "A wood desk and chair with a clear floor underneath",
    before: [{ src: "/work/room-16.webp", alt: "Bag on the floor beside the desk and open drawers" }],
  },
  {
    room: "Laundry", caption: "Countertop",
    src: "/work/room-28.webp", alt: "Laundry counter with folded clothes to one side",
    before: [{ src: "/work/room-30.webp", alt: "Laundry spread across the counter and cabinet" }],
  },
  {
    room: "Bedrooms", caption: "From the door",
    src: "/work/room-02.webp", alt: "Wide view of a made bed and oak floor from the doorway",
    before: [{ src: "/work/room-18.webp", alt: "Rumpled bedding and clothing on the floor seen from the doorway" }],
  },
  {
    room: "Closets", caption: "Linen closet",
    src: "/work/room-07.webp", alt: "Towels and linens gathered onto the bathroom shelves",
    before: [{ src: "/work/room-22.webp", alt: "Bathroom linens hanging over the shelves and onto the tile" }],
  },
  {
    room: "Bedrooms", caption: "Bedside rug",
    src: "/work/room-13.webp", alt: "Slippers lined up along the wall next to a dark rug",
    before: [{ src: "/work/room-35.webp", alt: "Shoes and small items scattered over the rug" }],
  },
  {
    room: "Bathroom", caption: "Tile floor",
    src: "/work/room-01.webp", alt: "Veined floor tiles leading to the shower and linen closet",
  },
  {
    room: "Bedrooms", caption: "By the window",
    src: "/work/room-21.webp", alt: "Wood flooring between the bedroom wall and the bed",
  },
  {
    room: "Laundry", caption: "Laundry floor",
    src: "/work/room-26.webp", alt: "Patterned tile in front of the washer and dryer",
  },
  {
    room: "Bedrooms", caption: "Desk area",
    src: "/work/room-10.webp", alt: "Open floor between the rug and window beside the desk",
  },
  {
    room: "Bathroom", caption: "Toilet area",
    src: "/work/room-04.webp", alt: "White toilet and tiled floor alongside the glass shower",
  },
  {
    room: "Bedrooms", caption: "Nightstand",
    src: "/work/room-12.webp", alt: "Wood bedside table with a tumbler and small items",
    before: [{ src: "/work/room-19.webp", alt: "Nightstand alongside the unmade bed" }],
  },
  {
    room: "Bedrooms", caption: "Bedside table",
    src: "/work/room-25.webp", alt: "Light wood nightstand next to the checked bedspread",
    before: [{ src: "/work/room-31.webp", alt: "Drink cups and small items on the bedside table" }],
  },
];
