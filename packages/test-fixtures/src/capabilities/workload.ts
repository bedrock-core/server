/** Finite, allocation-free CPU stress; each shard has an independently verifiable result. */
export function compute(iterations: number, seed: number): number {
  let value = seed | 0;

  for (let i = 0; i < iterations; i++) {
    value ^= value << 13;
    value ^= value >>> 17;
    value ^= value << 5;
    value = (value + i) | 0;
  }

  return value;
}
