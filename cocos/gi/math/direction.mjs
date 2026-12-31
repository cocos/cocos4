export function normalized(vector) {
    const length = Math.hypot(...vector);
    if (!(length > 1e-8)) throw new RangeError('Geometry guide requires a nonzero light direction.');
    return vector.map(component => component / length);
}
