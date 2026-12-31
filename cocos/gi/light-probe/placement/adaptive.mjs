import { finishGeometryWork } from '../../transport/geometry-guide.mjs';

const resolution = [15, 7, 9];
const pilotCount = 12;
const fitIterations = 7;

const distanceSquared = (a, b) => a.reduce((sum, value, axis) => sum + (value - b[axis]) ** 2, 0);
function collectSites(proxy, { min, max }) {
    const [nx, ny, nz] = resolution;
    const intervals = max.map((x, axis) => (x - min[axis]) / (resolution[axis] - 1));
    const clearance = Math.max(proxy.surfaceBias * 16, Math.min(...intervals) * 0.12);
    const lattice = new Int32Array(nx * ny * nz).fill(-1);
    const sites = [];
    for (let z = 0; z < nz; ++z) {
        for (let y = 0; y < ny; ++y) {
            for (let x = 0; x < nx; ++x) {
                const grid = [x, y, z];
                const index = x + nx * (y + ny * z);
                const onBoundary = grid.map((value, axis) => value === 0 || value === resolution[axis] - 1);
                const position = grid.map((value, axis) => {
                    // Perturb interior sites so regular lattice planes do not dominate tetrahedralization.
                    if (onBoundary[axis]) return value === 0 ? min[axis] : max[axis];
                    const jitter = 0.042 * Math.sin((index + 7) * (axis * 11.41 + 3.73));
                    return min[axis] + intervals[axis] * (value + jitter);
                });
                if (proxy.nearSurface(position, clearance)) continue;
                lattice[index] = sites.length;
                sites.push({ grid, index, position });
            }
        }
    }
    return { sites, lattice };
}

function cornerAnchors(sites) {
    const corners = new Set();
    for (const x of [0, resolution[0] - 1]) {
        for (const y of [0, resolution[1] - 1]) {
            for (const z of [0, resolution[2] - 1]) {
                const corner = [x, y, z];
                let nearest = -1;
                let closest = Infinity;
                for (const [index, site] of sites.entries()) {
                    // When a corner intersects a wall, keep the closest valid
                    // site instead. Grid distance uses a normalized volume.
                    const distance = site.grid.reduce((sum, value, axis) => (
                        sum + ((value - corner[axis]) / (resolution[axis] - 1)) ** 2
                    ), 0);
                    if (distance < closest) {
                        nearest = index;
                        closest = distance;
                    }
                }
                if (nearest >= 0) corners.add(nearest);
            }
        }
    }
    return [...corners];
}

function addFloorAnchors(proxy, { min, max, count }, sites, anchors) {
    const budget = Math.floor((count - anchors.length) / 2);
    if (!budget) return;

    const spans = max.map((value, axis) => value - min[axis]);
    const spacing = Math.sqrt(spans[0] * spans[2] / budget);
    // Keep probes close enough to represent the lower receiving layer while still
    // leaving a small gap for visibility rays to start outside the surface.
    const offset = Math.max(proxy.surfaceBias * 8, Math.min(spans[1] * 0.006, spacing * 0.02));
    const reachBelow = Math.min(spans[1] * 0.15, spacing * 0.2);
    const headroom = Math.max(offset * 2, Math.min(spans[1] * 0.04, spacing * 0.15));
    const minimumSeparation = Math.max(offset, Math.min(spans[0], spans[2]) / Math.sqrt(budget) * 0.12);
    const candidates = [];
    for (const { point, normal } of proxy.patches) {
        if (normal[1] < 0.7 || point[1] < min[1] - reachBelow) continue;
        const position = point.map((value, axis) => value + normal[axis] * offset);
        position[1] = Math.max(position[1], min[1]);
        if (position.some((value, axis) => value < min[axis] || value > max[axis])) continue;
        if (proxy.nearSurface(position, offset * 0.75) || proxy.occluded(point, position)) continue;
        // Avoid foundations or undersides in the narrow gap below an actual floor.
        if (proxy.occluded(position, [position[0], position[1] + headroom, position[2]])) continue;
        candidates.push({ position, normal });
    }

    // Reserve most floor anchors for the lowest locally exposed layer. A
    // separate upper layer can cover mezzanines without spending most probes
    // on nearby prop tops. Compare heights against the local tangent plane so
    // a sloping floor counts as one layer.
    const levelTolerance = Math.max(offset * 4, spans[1] * 0.04);
    const neighborhoodSquared = (spacing * 0.65) ** 2;
    const lowerLayer = candidates.filter(({ position, normal }) => !candidates.some(({ position: neighbor }) => {
        const dx = neighbor[0] - position[0];
        const dz = neighbor[2] - position[2];
        if (dx * dx + dz * dz > neighborhoodSquared) return false;
        const heightAtNeighbor = position[1] - (normal[0] * dx + normal[2] * dz) / normal[1];
        return neighbor[1] < heightAtNeighbor - levelTolerance;
    }));
    const normalizedDistance = (a, b) => a.reduce((sum, value, axis) => sum + ((value - b[axis]) / spans[axis]) ** 2, 0);
    const selected = anchors.map(index => sites[index].position);
    const separationSquared = minimumSeparation * minimumSeparation;
    const targetCount = anchors.length + budget;
    const lowerLayerCount = anchors.length + Math.ceil(budget * 0.8);
    for (const [layer, limit] of [[lowerLayer, lowerLayerCount], [candidates, targetCount]]) {
        while (anchors.length < limit) {
            let next = null;
            let largestGap = -Infinity;
            for (const { position: candidate } of layer) {
                if (selected.some(position => distanceSquared(candidate, position) < separationSquared)) continue;
                const gap = Math.min(...selected.map(position => normalizedDistance(position, candidate)));
                if (gap > largestGap) {
                    largestGap = gap;
                    next = candidate;
                }
            }
            if (!next) break;
            selected.push(next);
            anchors.push(sites.length);
            sites.push({ position: next });
        }
    }
}

function siteWeights(proxy, sites, lattice, field, nearDistance) {
    const stride = pilotCount * 3;
    const steps = [1, resolution[0], resolution[0] * resolution[1]];
    const gradients = sites.map((site, index) => {
        if (!site.grid) return 0;
        let changes = 0;
        let edgeCount = 0;
        for (const [axis, step] of steps.entries()) {
            for (const sign of [-1, 1]) {
                const offset = site.grid[axis] + sign;
                if (offset < 0 || offset >= resolution[axis]) continue;
                const neighbor = lattice[site.index + sign * step];
                if (neighbor < 0) continue;
                let delta = 0;
                for (let channel = 0; channel < stride; ++channel) {
                    delta += (field[index * stride + channel] - field[neighbor * stride + channel]) ** 2;
                }
                changes += Math.sqrt(delta / (stride * distanceSquared(site.position, sites[neighbor].position)));
                ++edgeCount;
            }
        }
        return edgeCount ? changes / edgeCount : 0;
    });
    const mean = gradients.reduce((sum, n) => sum + n, 0) / sites.length;
    return gradients.map((gradient, index) => {
        const point = sites[index].position;
        const distance = proxy.surfaceDistance(point, nearDistance * 4);
        const nearSurface = Math.exp(-distance / nearDistance);
        return 1 + 1.5 * nearSurface + Math.min(8, 2.5 * gradient / Math.max(mean, 1e-8));
    });
}

function seedCenters(sites, indices, anchors, weights, count) {
    const selected = [...anchors];
    const residual = indices.map(index => Math.min(...anchors.map(anchor => distanceSquared(sites[index].position, sites[anchor].position))));
    while (selected.length < count) {
        let best = -1;
        let score = -1;
        for (let i = 0; i < indices.length; ++i) {
            const nextScore = residual[i] * weights[indices[i]];
            if (nextScore > score) {
                score = nextScore;
                best = indices[i];
            }
        }
        selected.push(best);
        for (let i = 0; i < indices.length; ++i) {
            residual[i] = Math.min(residual[i], distanceSquared(sites[indices[i]].position, sites[best].position));
        }
    }
    return selected;
}

function* fitCenters(sites, indices, anchors, weights, count) {
    let centers = seedCenters(sites, indices, anchors, weights, count);
    // Weighted Lloyd iterations learn a set of positions from the sampled light field.
    // Snap each fitted center to a site in its own cell so it stays outside obstacles.
    for (let iteration = 0; iteration < fitIterations; ++iteration) {
        const cells = centers.map(() => []);
        for (let i = 0; i < indices.length; ++i) {
            if (i % 128 === 0) yield;
            const index = indices[i];
            const point = sites[index].position;
            let nearest = 0;
            let bestDistance = Infinity;
            for (const [slot, center] of centers.entries()) {
                const distance = distanceSquared(point, sites[center].position);
                if (distance < bestDistance) {
                    bestDistance = distance;
                    nearest = slot;
                }
            }
            cells[nearest].push(index);
        }
        centers = cells.map((cell, slot) => {
            if (slot < anchors.length || cell.length === 0) return centers[slot];
            const centroid = [0, 0, 0];
            let total = 0;
            for (const index of cell) {
                const weight = weights[index];
                for (let axis = 0; axis < 3; ++axis) centroid[axis] += sites[index].position[axis] * weight;
                total += weight;
            }
            for (let axis = 0; axis < 3; ++axis) centroid[axis] /= total;
            return cell.reduce((nearest, index) => (
                distanceSquared(sites[index].position, centroid) < distanceSquared(sites[nearest].position, centroid) ? index : nearest
            ));
        });
    }
    return centers;
}

function findSurfaceAnchor(proxy, origin, axis, side, min, max, clearance, reach) {
    const point = origin.slice();
    let near = origin[axis];
    let far = (side < 0 ? min[axis] : max[axis]) + side * reach;
    point[axis] = far;
    if (!proxy.occluded(origin, point)) return null;

    // Locate the first surface from the center of the clear cross-section.
    for (let iteration = 0; iteration < 16; ++iteration) {
        point[axis] = (near + far) * 0.5;
        if (proxy.occluded(origin, point)) far = point[axis];
        else near = point[axis];
    }
    point[axis] = Math.max(min[axis], Math.min(max[axis], near - side * clearance));
    for (let attempt = 0; attempt < 6; ++attempt) {
        if ((point[axis] - origin[axis]) * side < clearance) return null;
        if (!proxy.nearSurface(point, clearance * 0.8)) return point;
        point[axis] -= side * clearance * 0.5;
    }
    return null;
}

function coverElongatedSurfaces(proxy, config, positions, cornerCount) {
    const { min, max, count } = config;
    if (count < 24) return positions;
    const spans = max.map((value, axis) => value - min[axis]);
    const [longAxis, middleAxis, shortAxis] = [0, 1, 2].sort((a, b) => spans[b] - spans[a]);
    if (spans[longAxis] < 3 * spans[middleAxis]) return positions;

    const clearance = Math.max(proxy.surfaceBias * 16, spans[shortAxis] * 0.0145);
    const reach = spans[shortAxis] * 0.1;
    const shell = [];
    for (const fraction of [0.2, 0.5, 0.8]) {
        const origin = max.map((value, axis) => (value + min[axis]) * 0.5);
        origin[longAxis] = min[longAxis] + spans[longAxis] * fraction;
        if (proxy.nearSurface(origin, clearance)) continue;
        const low = findSurfaceAnchor(proxy, origin, shortAxis, -1, min, max, clearance, reach);
        const high = findSurfaceAnchor(proxy, origin, shortAxis, 1, min, max, clearance, reach);
        if (low && high) shell.push(low, high);
    }
    if (shell.length < 4) return positions;

    // Preserve corner anchors and the probe budget. Nearby existing probes are
    // relocated toward the walls so a long hull edge does not span local receivers.
    const adjusted = positions.slice();
    const available = new Set(positions.map((_, index) => index).slice(cornerCount));
    for (const point of shell) {
        if (adjusted.some(position => distanceSquared(position, point) < clearance ** 2)) continue;
        let nearest = -1;
        let distance = Infinity;
        for (const index of available) {
            const candidateDistance = distanceSquared(positions[index], point);
            if (candidateDistance < distance) {
                nearest = index;
                distance = candidateDistance;
            }
        }
        if (nearest < 0) break;
        adjusted[nearest] = point;
        available.delete(nearest);
    }
    return adjusted;
}

function validationError(sites, validation, field, centers) {
    const stride = pilotCount * 3;
    let residual = 0;
    let magnitude = 0;
    for (const index of validation) {
        const neighbors = centers.map(center => ({
            center,
            distance: distanceSquared(sites[center].position, sites[index].position),
        })).sort((a, b) => a.distance - b.distance).slice(0, 4);
        const weights = neighbors.map(({ distance }) => 1 / (distance + 0.04));
        const total = weights.reduce((sum, weight) => sum + weight, 0);
        for (let channel = 0; channel < stride; ++channel) {
            let prediction = 0;
            for (const [j, { center }] of neighbors.entries()) {
                prediction += field[center * stride + channel] * weights[j] / total;
            }
            const value = field[index * stride + channel];
            residual += (value - prediction) ** 2;
            magnitude += value ** 2;
        }
    }
    return Math.sqrt(residual / Math.max(magnitude, 1e-18));
}

export function learnProbePlacement(proxy, config, samplePilotField, progress) {
    return finishGeometryWork(learnProbePlacementSteps(proxy, config, function* (...args) {
        return samplePilotField(...args);
    }, progress));
}

export function* learnProbePlacementSteps(proxy, config, samplePilotField, progress = () => {}) {
    const { min, max, count } = config;
    if (min?.length !== 3 || max?.length !== 3 || min.some((x, axis) => !Number.isFinite(x) || !Number.isFinite(max[axis]) || x >= max[axis])
        || !Number.isInteger(count) || count < 8 || count > 128) {
        throw new Error('探针范围或数量无效。');
    }

    const { sites, lattice } = collectSites(proxy, config);
    const anchors = cornerAnchors(sites);
    if (anchors.length) addFloorAnchors(proxy, config, sites, anchors);
    const anchored = new Set(anchors);
    const training = [];
    const calibration = [];
    const validation = [];
    for (const [index] of sites.entries()) {
        if (!anchored.has(index) && index % 7 === 2) calibration.push(index);
        else if (!anchored.has(index) && index % 7 === 3) validation.push(index);
        else training.push(index);
    }
    if (!anchors.length || training.length < count || !calibration.length || !validation.length) {
        throw new Error('探针范围内的可用空间不足。');
    }
    progress('placement', 0.15);
    const field = yield* samplePilotField(proxy, sites.map(({ position }) => position), pilotCount);
    progress('placement', 0.7);
    if (field.length !== sites.length * pilotCount * 3 || !field.every(Number.isFinite)) {
        throw new Error('用于布点的光场采样无效。');
    }
    const size = Math.hypot(...min.map((value, axis) => max[axis] - value));
    const weights = siteWeights(proxy, sites, lattice, field, size * 0.05);
    const uniform = yield* fitCenters(sites, training, anchors, weights.map(() => 1), count);
    // Learn the strength of the adaptive weights on separate calibration sites.
    // Keep uniform placement available when it represents the field better.
    let learned = uniform;
    let strength = 0;
    let bestError = validationError(sites, calibration, field, uniform);
    for (const exponent of [0.12, 0.35, 0.7, 1]) {
        const positions = yield* fitCenters(sites, training, anchors, weights.map(weight => weight ** exponent), count);
        const error = validationError(sites, calibration, field, positions);
        if (error < bestError) {
            learned = positions;
            strength = exponent;
            bestError = error;
        }
    }

    const positions = coverElongatedSurfaces(proxy, config, learned.map(index => sites[index].position), anchors.length);
    progress('placement', 1);
    return {
        positions,
        stats: {
            candidates: sites.length,
            pilotCount,
            validation: validation.length,
            strength,
            learnedError: validationError(sites, validation, field, learned),
            baselineError: validationError(sites, validation, field, uniform),
        },
    };
}
