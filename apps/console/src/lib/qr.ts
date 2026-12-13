/**
 * A QR code for a short text (ISO/IEC 18004), drawn on the server as SVG so the browser needs no
 * library (spec 21.9): byte mode, error correction level M, versions 1 to 10 (up to 213 bytes,
 * plenty for an address), and the mask with the lowest penalty. `qrModules` gives the grid of
 * dark modules; `qrSvg` a black-on-transparent SVG document with the 4-module quiet zone.
 */

/** Per version 1–10 at level M: error correction codewords per block, then the blocks' sizes. */
const BLOCKS: readonly [ecPerBlock: number, dataPerBlock: readonly number[]][] = [
  [10, [16]],
  [16, [28]],
  [26, [44]],
  [18, [32, 32]],
  [24, [43, 43]],
  [16, [27, 27, 27, 27]],
  [18, [31, 31, 31, 31]],
  [22, [38, 38, 39, 39]],
  [22, [36, 36, 36, 37, 37]],
  [26, [43, 43, 43, 43, 44]],
];

/** The centres of the alignment patterns per version (none in version 1). */
const ALIGNMENT: readonly (readonly number[])[] = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

// GF(256) with the polynomial x^8 + x^4 + x^3 + x^2 + 1.
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let value = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = value;
    LOG[value] = i;
    value <<= 1;
    if (value & 0x100) value ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255] ?? 0;
}

function multiply(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : (EXP[(LOG[a] ?? 0) + (LOG[b] ?? 0)] ?? 0);
}

/** The Reed–Solomon remainder of `data` for `degree` error correction codewords. */
function errorCorrection(data: readonly number[], degree: number): number[] {
  // The generator (x - α^0)(x - α^1)…(x - α^(degree-1)), highest power first without its 1.
  let generator = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array<number>(generator.length + 1).fill(0);
    for (let j = 0; j < generator.length; j++) {
      next[j] = (next[j] ?? 0) ^ (generator[j] ?? 0);
      next[j + 1] = (next[j + 1] ?? 0) ^ multiply(generator[j] ?? 0, EXP[i] ?? 0);
    }
    generator = next;
  }
  const remainder = new Array<number>(degree).fill(0);
  for (const byte of data) {
    const factor = byte ^ (remainder.shift() ?? 0);
    remainder.push(0);
    for (let j = 0; j < degree; j++) {
      remainder[j] = (remainder[j] ?? 0) ^ multiply(generator[j + 1] ?? 0, factor);
    }
  }
  return remainder;
}

/** The data codewords, padded, then split into blocks with their error correction, interleaved. */
function codewords(bytes: Uint8Array, version: number): number[] | null {
  const [ecPerBlock, sizes] = BLOCKS[version - 1] ?? [0, []];
  const capacity = sizes.reduce((sum, size) => sum + size, 0);
  const countBits = version < 10 ? 8 : 16;
  if (4 + countBits + bytes.length * 8 > capacity * 8) return null;
  const bits: number[] = [];
  const put = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  put(0b0100, 4);
  put(bytes.length, countBits);
  for (const byte of bytes) put(byte, 8);
  put(0, Math.min(4, capacity * 8 - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    data.push(bits.slice(i, i + 8).reduce((byte, bit) => (byte << 1) | bit, 0));
  }
  for (let pad = 0xec; data.length < capacity; pad ^= 0xec ^ 0x11) data.push(pad);

  const blocks: number[][] = [];
  const checks: number[][] = [];
  let offset = 0;
  for (const size of sizes) {
    const block = data.slice(offset, offset + size);
    offset += size;
    blocks.push(block);
    checks.push(errorCorrection(block, ecPerBlock));
  }
  const out: number[] = [];
  const longest = Math.max(...sizes);
  for (let i = 0; i < longest; i++) {
    for (const block of blocks) if (i < block.length) out.push(block[i] ?? 0);
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const check of checks) out.push(check[i] ?? 0);
  }
  return out;
}

function bchRemainder(value: number, generator: number, degree: number): number {
  let rem = value << degree;
  for (let bit = 31 - Math.clz32(rem); bit >= degree; bit--) {
    if ((rem >>> bit) & 1) rem ^= generator << (bit - degree);
  }
  return rem;
}

const MASKS: readonly ((row: number, col: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

/** The penalty of a finished grid (the four rules of ISO/IEC 18004 7.8.3). */
function penalty(grid: boolean[][]): number {
  const size = grid.length;
  let score = 0;
  const lines: boolean[][] = [];
  for (let i = 0; i < size; i++) {
    lines.push(grid[i] ?? []);
    lines.push(grid.map((row) => row[i] ?? false));
  }
  const finder = [true, false, true, true, true, false, true];
  for (const line of lines) {
    let run = 1;
    for (let i = 1; i <= size; i++) {
      if (i < size && line[i] === line[i - 1]) {
        run++;
        continue;
      }
      if (run >= 5) score += run - 2;
      run = 1;
    }
    for (let i = 0; i + 7 <= size; i++) {
      if (!finder.every((dark, k) => line[i + k] === dark)) continue;
      const lightBefore = i >= 4 && [1, 2, 3, 4].every((k) => line[i - k] === false);
      const lightAfter = i + 11 <= size && [7, 8, 9, 10].every((k) => line[i + k] === false);
      if (lightBefore || lightAfter) score += 40;
    }
  }
  let dark = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      const here = grid[r]?.[c];
      if (here) dark++;
      if (
        r + 1 < size &&
        c + 1 < size &&
        here === grid[r]?.[c + 1] &&
        here === grid[r + 1]?.[c] &&
        here === grid[r + 1]?.[c + 1]
      ) {
        score += 3;
      }
    }
  }
  score += Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5) * 10;
  return score;
}

/** The dark modules of `text`'s QR code, row by row; null when it is too long for version 10. */
export function qrModules(text: string, forceMask?: number): boolean[][] | null {
  const bytes = new TextEncoder().encode(text);
  let version = 1;
  let data = codewords(bytes, version);
  while (!data && version < BLOCKS.length) {
    version++;
    data = codewords(bytes, version);
  }
  if (!data) return null;
  const size = version * 4 + 17;
  const grid = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const fixed = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const set = (r: number, c: number, dark: boolean) => {
    const row = grid[r];
    const mark = fixed[r];
    if (!row || !mark || c < 0 || c >= size) return;
    row[c] = dark;
    mark[c] = true;
  };

  // Finder patterns with their light separators.
  for (const [top, left] of [
    [0, 0],
    [0, size - 7],
    [size - 7, 0],
  ] as const) {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        if (top + r < 0 || top + r >= size) continue;
        const ring = Math.max(Math.abs(r - 3), Math.abs(c - 3));
        set(top + r, left + c, ring !== 2 && ring !== 4);
      }
    }
  }
  // Timing patterns.
  for (let i = 8; i < size - 8; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  // Alignment patterns, except where they would cover a finder.
  const centres = ALIGNMENT[version - 1] ?? [];
  for (const r of centres) {
    for (const c of centres) {
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++)
          set(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
      }
    }
  }
  // Version information (7 and up).
  if (version >= 7) {
    const bits = (version << 12) | bchRemainder(version, 0x1f25, 12);
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(b, a, dark);
      set(a, b, dark);
    }
  }
  // Reserve the format information and the dark module before placing data.
  const drawFormat = (mask: number) => {
    // Level M is 00, so the five data bits are the mask alone.
    const bits = ((mask << 10) | bchRemainder(mask, 0x537, 10)) ^ 0x5412;
    const bit = (i: number) => ((bits >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) set(i, 8, bit(i));
    set(7, 8, bit(6));
    set(8, 8, bit(7));
    set(8, 7, bit(8));
    for (let i = 9; i < 15; i++) set(8, 14 - i, bit(i));
    for (let i = 0; i < 8; i++) set(8, size - 1 - i, bit(i));
    for (let i = 8; i < 15; i++) set(size - 15 + i, 8, bit(i));
    set(size - 8, 8, true);
  };
  drawFormat(0);

  // Data, two columns at a time from the right, up then down, skipping the vertical timing line.
  let index = 0;
  const total = data.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (const c of [right, right - 1]) {
        if (fixed[r]?.[c] || index >= total) continue;
        const row = grid[r];
        if (row) row[c] = (((data[index >>> 3] ?? 0) >>> (7 - (index & 7))) & 1) === 1;
        index++;
      }
    }
  }

  const masked = (mask: number) => {
    const out = grid.map((row) => row.slice());
    const rule = MASKS[mask] ?? MASKS[0];
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        const row = out[r];
        if (row && !fixed[r]?.[c] && rule?.(r, c)) row[c] = !row[c];
      }
    }
    return out;
  };
  const withFormat = (mask: number) => {
    drawFormat(mask);
    const out = masked(mask);
    return out;
  };
  if (forceMask !== undefined) return withFormat(forceMask);
  let best: boolean[][] | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < MASKS.length; mask++) {
    const candidate = withFormat(mask);
    const score = penalty(candidate);
    if (score < bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

/** `text`'s QR code as an SVG document: black modules, a 4-module quiet zone, no background. */
export function qrSvg(text: string): string | null {
  const grid = qrModules(text);
  if (!grid) return null;
  const quiet = 4;
  const size = grid.length + quiet * 2;
  let path = "";
  grid.forEach((row, r) => {
    row.forEach((dark, c) => {
      if (dark) path += `M${c + quiet} ${r + quiet}h1v1h-1z`;
    });
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><path fill="black" d="${path}"/></svg>`;
}
