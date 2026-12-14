import { zlibSync } from "fflate";

const signature = [137, 80, 78, 71, 13, 10, 26, 10];
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) {
    value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  }
  return value;
});

/** Encode the raster without a canvas, so the same pixels work offline and in the browser. */
export function comparisonPng(pixels: Uint8Array, width: number, height: number) {
  const stride = width * 3;
  const rows = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    rows.set(pixels.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const compressed = zlibSync(rows, { level: 3 });
  const bytes = new Uint8Array(signature.length + 36 + 13 + compressed.length);
  bytes.set(signature);
  const data = new DataView(bytes.buffer);
  let offset = signature.length;
  function chunk(name: string, size: number, write?: (start: number) => void) {
    data.setUint32(offset, size);
    const first = offset + 4;
    for (let i = 0; i < name.length; i++) bytes[first + i] = name.charCodeAt(i);
    write?.(first + 4);
    const end = first + 4 + size;
    let crc = 0xffffffff;
    for (let i = first; i < end; i++) crc = crcTable[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
    data.setUint32(end, crc ^ 0xffffffff);
    offset = end + 4;
  }
  chunk("IHDR", 13, (start) => {
    data.setUint32(start, width);
    data.setUint32(start + 4, height);
    bytes[start + 8] = 8;
    bytes[start + 9] = 2;
  });
  chunk("IDAT", compressed.length, (start) => bytes.set(compressed, start));
  chunk("IEND", 0);
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += 8192) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
  }
  return `data:image/png;base64,${btoa(parts.join(""))}`;
}
