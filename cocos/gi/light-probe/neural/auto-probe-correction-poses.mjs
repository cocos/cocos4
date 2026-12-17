const bases = [2, 3, 5, 7, 11, 13, 17, 19];

function halton(index, base) {
    let fraction = 1;
    let value = 0;
    for (; index > 0; index = Math.floor(index / base)) {
        fraction /= base;
        value += index % base * fraction;
    }
    return value;
}

function unit(vector) {
    const length = Math.hypot(...vector);
    return length > 1e-8 ? vector.map(value => value / length) : null;
}

function sphere(z, azimuth) {
    const y = 2 * z - 1;
    const radial = Math.sqrt(Math.max(0, 1 - y * y));
    const angle = 2 * Math.PI * azimuth;
    return [radial * Math.cos(angle), y, radial * Math.sin(angle)];
}

export function spatialDistance(a, b) {
    return Math.hypot(a[0] - b[0], (a[1] - b[1]) * 1.6, a[2] - b[2]);
}

export function spotDistance(a, b) {
    const cosine = a[3] * b[3] + a[4] * b[4] + a[5] * b[5];
    const angle = Math.acos(Math.max(-1, Math.min(1, cosine)));
    return Math.hypot(angle, 3 * (a[6] - b[6]), 2 * (a[7] - b[7]));
}

function sampleSurfaceEmitters(snapshot, proxy, min, span, radius, allowed) {
    const height = min[1] + 0.35 * span[1];
    const standoff = Math.max(proxy.surfaceBias * 6, radius * 0.2);
    const cell = Math.max(2 * radius, Math.hypot(span[0], span[2]) / 24);
    const seeds = new Map();
    const { positions, twoSided } = snapshot;
    for (let offset = 0; offset < positions.length; offset += 9) {
        const a = positions.subarray(offset, offset + 3);
        const b = positions.subarray(offset + 3, offset + 6);
        const c = positions.subarray(offset + 6, offset + 9);
        const [ux, uy, uz] = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
        const [vx, vy, vz] = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
        const cross = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
        const area = Math.hypot(...cross);
        if (!(area > 0) || Math.abs(cross[1]) > 0.45 * area) continue;
        const edges = [[a, b], [b, c], [c, a]];
        const cut = [];
        for (const [start, end] of edges) {
            if ((start[1] < height) === (end[1] < height)) continue;
            const fraction = (height - start[1]) / (end[1] - start[1]);
            cut.push(Array.from(start, (value, axis) => value + fraction * (end[axis] - value)));
        }
        if (cut.length !== 2) continue;
        const surface = cut[0].map((value, axis) => (value + cut[1][axis]) * 0.5);
        const axis = Math.abs(cross[0]) > Math.abs(cross[2]) ? 0 : 2;
        for (const side of twoSided?.[offset / 9] ? [1, -1] : [1]) {
            const normal = cross.map(value => side * value / area);
            const position = surface.map((value, component) => value + normal[component] * standoff);
            const near = surface.map((value, component) => value + normal[component] * proxy.surfaceBias);
            if (!allowed(position) || proxy.occluded(near, position)) continue;
            const key = `${Math.floor((position[0] - min[0]) / cell)},${Math.floor((position[2] - min[2]) / cell)},${axis},${Math.sign(normal[axis])}`;
            if ((seeds.get(key)?.area ?? 0) < area) seeds.set(key, { surface, position, area });
        }
    }
    return Array.from(seeds.values()).sort((a, b) => b.area - a.area);
}

/** Freeze independent validation poses before a model or its lighting labels are read. */
export function sampleCorrectionPoses(snapshot, proxy, modelBounds, sites, light, options) {
    const min = proxy.lightDomain.min.map((value, axis) => Math.max(value, modelBounds.min[axis]));
    const max = proxy.lightDomain.max.map((value, axis) => Math.min(value, modelBounds.max[axis]));
    const span = max.map((value, axis) => value - min[axis]);
    if (span.some(value => !Number.isFinite(value) || value <= 0)) throw new RangeError('Correction light volumes do not overlap.');
    const radius = options.radius ?? Math.min(light.range * 0.1, Math.hypot(...span) / 25);
    const clearance = Math.max(proxy.surfaceBias * 3, Math.min(radius * 0.1, Math.min(...span) * 0.1));
    const discovery = [];
    const centers = [];
    const holdout = [];
    const used = new Set();
    const spot = light.kind === 'spot';
    const targetCount = options.maxPoses - options.holdoutPoses;
    const groups = Math.min(Math.floor(targetCount / 3), Math.max(1, Math.floor(0.8 * options.holdoutPoses / 2)));
    const discoveryPerGroup = Math.floor(targetCount / groups);
    const seed = options.seed;
    const allowed = point => point.every((x, axis) => x >= min[axis] && x <= max[axis]) && !proxy.nearSurface(point, clearance);
    const surfaces = sampleSurfaceEmitters(snapshot, proxy, min, span, radius, allowed);
    const withDirection = (position, direction) => spot ? [...position, ...direction, light.coneCosine, light.softness] : position;
    const identity = pose => pose.map(value => value.toPrecision(10)).join(',');
    const add = (poses, pose) => {
        if (!allowed(pose.slice(0, 3))) return false;
        const key = identity(pose);
        if (used.has(key)) return false;
        used.add(key);
        poses.push(pose);
        return true;
    };

    function broad(sample) {
        return min.map((value, axis) => value + span[axis] * sample[axis]);
    }

    function choose(sample, index, useSurfaceSeeds = false) {
        const surface = useSurfaceSeeds && index % 2 ? surfaces[Math.floor(index / 2)] : undefined;
        if (surface) {
            const aim = surface.surface.map((value, axis) => value - surface.position[axis]);
            // Cover upward and level directions near plausible torch positions without taking a gameplay pose.
            if (index % 4 === 1) aim[1] += radius * 0.25;
            return withDirection(surface.position, unit(aim));
        }
        const site = sites[Math.min(sites.length - 1, Math.floor(sample[3] * sites.length))];
        let position = broad(sample);
        if (site && index % 3 !== 0) {
            // Trace toward the usable side of the sampled feature. Reject seeds blocked by the same scene.
            const distance = Math.min(light.range * 0.3, radius * (0.25 + 2.5 * sample[4]));
            const offset = site.position.map((value, axis) => value + site.normal[axis] * distance);
            const surface = site.position.map((value, axis) => value + site.normal[axis] * proxy.surfaceBias);
            if (allowed(offset) && !proxy.occluded(surface, offset)) position = offset;
        }
        let direction = sphere(sample[5], sample[6]);
        if (spot && site && index % 3 !== 1) {
            const target = sites[Math.min(sites.length - 1, Math.floor(sample[7] * sites.length))];
            const aim = (index % 2 ? site : target).position.map((value, axis) => value - position[axis]);
            if (Math.hypot(...aim) <= light.range) direction = unit(aim) ?? direction;
        }
        return withDirection(position, direction);
    }

    function jitter(pose, index, spread) {
        const offset = sphere(halton(index, 2), halton(index, 3));
        const position = pose.slice(0, 3).map((value, axis) => value + radius * spread * (axis === 1 ? 0.4 : 1) * offset[axis]);
        const direction = spot ? unit(pose.slice(3, 6).map((value, axis) => value + offset[(axis + 1) % 3] * 0.2)) : [];
        return direction ? withDirection(position, direction) : pose;
    }

    // Sample several disjoint refinement and validation inputs around each scene-wide seed.
    // Only discovery poses with reserved validation in their neighborhood may seed a correction.
    let groupCount = 0;
    for (let i = 1; groupCount < groups && discovery.length < targetCount
        && holdout.length <= options.holdoutPoses - 2 && i <= 16 * options.maxPoses; ++i) {
        const center = choose(bases.map(base => halton(seed + 73 + i, base)), i, true);
        if (!add(discovery, center)) continue;
        const firstValidation = holdout.length;
        for (let j = 0; j < 12 && holdout.length < firstValidation + 2; ++j) {
            add(holdout, jitter(center, seed + 8191 + i * 12 + j, 0.18 + (j % 2) * 0.12));
        }
        if (holdout.length - firstValidation < 2) continue;

        ++groupCount;
        centers.push(center);
        const target = Math.min(targetCount, discovery.length + discoveryPerGroup - 1);
        for (let j = 0; j < 24 && discovery.length < target; ++j) {
            const neighbor = jitter(center, seed + 16381 + i * 24 + j, 0.14 + (j % 4) * 0.13);
            if (add(discovery, neighbor)) centers.push(neighbor);
        }
    }
    for (let i = 1; discovery.length < targetCount && i <= 16 * options.maxPoses; ++i) {
        add(discovery, choose(bases.map(base => halton(seed + 32749 + i, base)), i));
    }
    for (let i = 1; holdout.length < options.holdoutPoses && i <= 16 * options.maxPoses; ++i) {
        add(holdout, choose(bases.map(base => halton(seed + 65521 + i, base)), i));
    }
    return { discovery, holdout, centers, radius, clearance };
}
