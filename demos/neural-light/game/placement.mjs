export const placementVersion = 'probe-placement-irradiance-v2';

const resolution = [15, 7, 9];
const pilotCount = 12;
const fitIterations = 7;

const distanceSquared = (a, b) => a.reduce((sum, value, axis) => sum + (value - b[axis]) ** 2, 0);
const dot = (a, b) => a.reduce((sum, value, axis) => sum + value * b[axis], 0);
const unitInterval = n => Math.min(1, Math.max(0, n));

function inside(point, boxes) {
    return boxes.some(({ min, max }) => point.every((x, axis) => x >= min[axis] - 0.04 && x <= max[axis] + 0.04));
}

function surfaceDistance(point, { origin, u, v }) {
    const delta = point.map((x, axis) => x - origin[axis]);
    const su = unitInterval(dot(delta, u) / dot(u, u));
    const sv = unitInterval(dot(delta, v) / dot(v, v));
    return Math.hypot(...delta.map((x, axis) => x - su * u[axis] - sv * v[axis]));
}

function collectSites(scene, { min, max }) {
    const [nx, ny, nz] = resolution;
    const intervals = max.map((x, axis) => (x - min[axis]) / (resolution[axis] - 1));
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
                if (inside(position, scene.boxes)) continue;
                lattice[index] = sites.length;
                sites.push({ grid, index, position, anchor: onBoundary.every(Boolean) });
            }
        }
    }
    return { sites, lattice };
}

function siteWeights(scene, sites, lattice, field) {
    const stride = pilotCount * 3;
    const steps = [1, resolution[0], resolution[0] * resolution[1]];
    const gradients = sites.map((site, index) => {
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
        const distance = Math.min(...scene.surfaces.map(surface => surfaceDistance(point, surface)));
        const nearSurface = Math.exp(-distance / 0.65);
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

function fitCenters(sites, indices, anchors, weights, count) {
    let centers = seedCenters(sites, indices, anchors, weights, count);
    // Weighted Lloyd iterations learn a set of positions from the sampled light field.
    // Snap each fitted center to a site in its own cell so it stays outside obstacles.
    for (let iteration = 0; iteration < fitIterations; ++iteration) {
        const cells = centers.map(() => []);
        for (const index of indices) {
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

export function learnProbePlacement(scene, config, samplePilotField) {
    const { min, max, count } = config;
    if (min.length !== 3 || max.length !== 3 || min.some((x, axis) => !Number.isFinite(x) || !Number.isFinite(max[axis]) || x >= max[axis])
        || !Number.isInteger(count) || count < 8 || count > 128) {
        throw new Error('探针范围或数量无效。');
    }

    const { sites, lattice } = collectSites(scene, config);
    const anchors = [];
    const training = [];
    const calibration = [];
    const validation = [];
    for (const [index, site] of sites.entries()) {
        if (site.anchor) anchors.push(index);
        if (!site.anchor && index % 7 === 2) calibration.push(index);
        else if (!site.anchor && index % 7 === 3) validation.push(index);
        else training.push(index);
    }
    if (!anchors.length || training.length < count || !calibration.length || !validation.length) {
        throw new Error('探针范围内的可用空间不足。');
    }
    const field = samplePilotField(scene, sites.map(({ position }) => position), pilotCount);
    if (field.length !== sites.length * pilotCount * 3 || !field.every(Number.isFinite)) {
        throw new Error('用于布点的光场采样无效。');
    }
    const weights = siteWeights(scene, sites, lattice, field);
    const uniform = fitCenters(sites, training, anchors, weights.map(() => 1), count);
    // Learn the strength of the adaptive weights on separate calibration sites.
    // Keep uniform placement available when it represents the field better.
    let learned = uniform;
    let strength = 0;
    let bestError = validationError(sites, calibration, field, uniform);
    for (const exponent of [0.12, 0.35, 0.7, 1]) {
        const positions = fitCenters(sites, training, anchors, weights.map(weight => weight ** exponent), count);
        const error = validationError(sites, calibration, field, positions);
        if (error < bestError) {
            learned = positions;
            strength = exponent;
            bestError = error;
        }
    }

    return {
        positions: learned.map(index => sites[index].position),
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
