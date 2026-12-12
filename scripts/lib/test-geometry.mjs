/** An axis-aligned GeoJSON Polygon from two opposite corners, for test fixtures. */
export const rectangle = (x1, y1, x2, y2) => ({
  type: "Polygon",
  coordinates: [
    [
      [x1, y1],
      [x2, y1],
      [x2, y2],
      [x1, y2],
      [x1, y1],
    ],
  ],
});
