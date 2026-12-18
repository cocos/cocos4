/** One coordinate of a Halton sequence. The caller supplies a nonnegative index and a base >= 2. */
export function radicalInverse(index, base) {
    let fraction = 1;
    let value = 0;
    while (index > 0) {
        fraction /= base;
        value += (index % base) * fraction;
        index = Math.floor(index / base);
    }
    return value;
}
