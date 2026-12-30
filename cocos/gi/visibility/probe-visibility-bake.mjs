import { buildTriangleProxy } from '../geometry/triangle-proxy.mjs';

export const probeVisibilityFormat = 'cocos-neural-probe-visibility-v1';
export const probeVisibilityResolution = 32;
const pointDepthResolutions = new Set([32, 48, 64]);
const octahedralDirectionsByResolution = new Map();

function octahedralDirection(x, y) {
    const z = 1 - Math.abs(x) - Math.abs(y);
    if (z < 0) {
        const oldX = x;
        x = (1 - Math.abs(y)) * (oldX < 0 ? -1 : 1);
        y = (1 - Math.abs(oldX)) * (y < 0 ? -1 : 1);
    }
    const length = Math.hypot(x, y, z);
    return [x / length, y / length, z / length];
}

function getOctahedralDirections(resolution) {
    let directions = octahedralDirectionsByResolution.get(resolution);
    if (!directions) {
        directions = Array.from({ length: resolution * resolution }, (_, i) => octahedralDirection(
            (i % resolution + 0.5) * 2 / resolution - 1,
            (Math.floor(i / resolution) + 0.5) * 2 / resolution - 1,
        ));
        octahedralDirectionsByResolution.set(resolution, directions);
    }
    return directions;
}

function fillDepthTile(proxy, position, maxDistance, directions, depths, offset, bias, excluded, start = 0, end = directions.length) {
    for (let i = start; i < end; ++i) {
        // Occluders remain opaque from either side even when their material reflects only on the front.
        const distance = proxy.firstHitDistance(position, directions[i], maxDistance, undefined, bias, excluded);
        depths[offset + i] = distance === maxDistance ? 65535 : Math.floor(distance * 65535 / maxDistance);
    }
}

/** Recompute a single light-space depth tile without recapturing static geometry. */
export function* bakePointDepthSteps(proxy, position, range, resolution, bias, excluded) {
    if (!Array.isArray(position) || position.length !== 3 || !position.every(Number.isFinite)
        || !(Number.isFinite(range) && range > 0) || !pointDepthResolutions.has(resolution)) {
        throw new RangeError('Point depth requires a finite world position, positive range and a resolution of 32, 48 or 64.');
    }
    const directions = getOctahedralDirections(resolution);
    const depth = new Uint16Array(directions.length);
    // Every supported resolution is a multiple of eight. Bound the work
    // between deadline checks even for very deep or overlapping geometry.
    for (let i = 0; i < directions.length; i += 8) {
        fillDepthTile(proxy, position, range, directions, depth, 0, bias, excluded, i, i + 8);
        if (i + 8 < directions.length) yield;
    }
    return depth;
}

export function bakePointDepthFromProxy(...args) {
    const steps = bakePointDepthSteps(...args);
    let step;
    do { step = steps.next(); } while (!step.done);
    return step.value;
}

/** Bake the first static surface hit in each direction from each fixed probe. */
export function bakeProbeDepthVisibility(snapshot, probePositions, optionalMaxDistance) {
    return bakeProbeDepthVisibilityFromProxy(buildTriangleProxy(snapshot), probePositions, optionalMaxDistance);
}

export function bakeProbeDepthVisibilityFromProxy(proxy, probePositions, optionalMaxDistance) {
    if (!Array.isArray(probePositions) || !probePositions.length || probePositions.length > 128
        || !probePositions.every(point => Array.isArray(point) && point.length === 3 && point.every(Number.isFinite))) {
        throw new Error('Probe visibility requires 1–128 finite world positions.');
    }
    const { min, max } = proxy.lightDomain;
    const maxDistance = optionalMaxDistance ?? Math.hypot(...max.map((axis, i) => axis - min[i]));
    if (!(maxDistance > 0) || !Number.isFinite(maxDistance)) throw new Error('Invalid probe visibility distance.');
    const resolution = probeVisibilityResolution;
    const directions = getOctahedralDirections(resolution);
    const depths = new Uint16Array(directions.length * probePositions.length);
    for (const [probe, position] of probePositions.entries()) {
        fillDepthTile(proxy, position, maxDistance, directions, depths, probe * directions.length);
    }
    return { format: probeVisibilityFormat, positions: probePositions.map(point => point.slice()), resolution, maxDistance, depths };
}
