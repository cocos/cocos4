const maximumReceivers = 256;
const receiverBias = 0.035; // Matches the world-space surface samples used by the renderer.
const interpolationProbes = 4;

/** Use area-weighted sites on the captured triangles. Spatial and facing strata keep a large floor
 * from using every sample, and keep the two sides of an opaque wall separate. */
export function sampleProbeCorrectionReceivers(snapshot, proxy, probePositions, budget = 64) {
    if (!Number.isInteger(budget) || budget < 1 || budget > maximumReceivers || !probePositions.length) {
        throw new RangeError('Automatic probe correction requires a bounded receiver budget and a probe layout.');
    }
    const { min, max } = snapshot.lightDomain;
    const divisions = Math.max(2, Math.ceil(Math.cbrt(budget / 2)));
    const largestSide = Math.max(...max.map((axis, i) => axis - min[i]));
    const cellSize = largestSide / divisions;
    const influence = largestSide / 2;
    const strata = new Map();
    const facingKey = (normal) => normal.map((value) => Math.round(value * 4)).join(',');
    function addSite(surface, normal, area, sampled) {
        const position = surface.map((value, axis) => value + normal[axis] * receiverBias);
        const cell = position.map((value, axis) => Math.max(-1, Math.min(divisions, Math.floor((value - min[axis]) / cellSize))));
        const key = `${cell.join(',')}:${facingKey(normal)}`;
        const outsideSquared = position.reduce((distance, value, axis) => (
            distance + Math.max(0, min[axis] - value, value - max[axis]) ** 2
        ), 0);
        const areaWeight = area / (1 + outsideSquared / (influence * influence));
        const candidates = strata.get(key) ?? [];
        const candidate = { position, normal, areaWeight };
        if (sampled) candidates.push(candidate);
        else if (!candidates.length) candidates.push(candidate);
        else if (candidates.length === 1 && candidates[0].areaWeight < areaWeight) candidates[0] = candidate;
        strata.set(key, candidates);
    }

    // Cover narrow walls and receivers which the transport quadrature may skip in large scenes.
    // Retain one well-represented triangle per stratum. The regular quadrature adds spatial detail.
    const { positions, twoSided } = snapshot;
    for (let i = 0; i < positions.length; i += 9) {
        const [ax, ay, az, bx, by, bz, cx, cy, cz] = positions.subarray(i, i + 9);
        const u = [bx - ax, by - ay, bz - az];
        const v = [cx - ax, cy - ay, cz - az];
        const cross = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
        const length = Math.hypot(...cross);
        if (!(length > 1e-10)) continue;
        const normal = cross.map((value) => value / length);
        const surface = [(ax + bx + cx) / 3, (ay + by + cy) / 3, (az + bz + cz) / 3];
        // No single triangle should dominate a whole cell or bury a narrow receiver.
        const area = Math.min(length / 2, cellSize * cellSize * 0.125);
        addSite(surface, normal, area, false);
        if (twoSided?.[i / 9]) addSite(surface, normal.map((value) => -value), area, false);
    }
    const surfaceRepresentatives = Array.from(strata.values(), (candidates) => candidates[0]);
    for (const { point, normal, area } of proxy.patches) {
        const surface = point.map((value, axis) => value - normal[axis] * proxy.surfaceBias);
        addSite(surface, normal, area, true);
    }

    for (const stratum of strata.values()) stratum.sort((a, b) => b.areaWeight - a.areaWeight);
    const pending = Array.from(strata.values()).sort((a, b) => b[0].areaWeight - a[0].areaWeight);
    const receivers = [];
    const evaluated = new Map();
    const selected = new Set();
    function evaluate(candidate) {
        if (evaluated.has(candidate)) return evaluated.get(candidate);
        // Avoid pushing a receiver origin through a nearby, separate face.
        const from = candidate.position.map((value, axis) => value + candidate.normal[axis] * (proxy.surfaceBias - receiverBias));
        const donors = proxy.occluded(from, candidate.position) ? null : selectVisibleDonors(proxy, probePositions, candidate.position);
        const receiver = donors ? { ...candidate, ...donors } : null;
        evaluated.set(candidate, receiver);
        return receiver;
    }

    // Reserve a few measurements for isolated faces that depend heavily on one distant probe.
    // These have more opportunity for visible leakage than well-supported nearby faces.
    const isolated = new Map();
    const surfaceFacings = new Map();
    for (const { normal } of surfaceRepresentatives) {
        const facing = facingKey(normal);
        surfaceFacings.set(facing, (surfaceFacings.get(facing) ?? 0) + 1);
    }
    for (const candidate of surfaceRepresentatives) {
        const receiver = evaluate(candidate);
        if (!receiver || receiver.indices.length > 1) continue;
        const [index] = receiver.indices;
        const facing = facingKey(candidate.normal);
        const key = `${index}:${facing}`;
        const source = probePositions[index];
        const distance = Math.hypot(...candidate.position.map((value, axis) => value - source[axis]));
        const priority = Math.sqrt(candidate.areaWeight / surfaceFacings.get(facing)) * Math.min(distance, cellSize);
        if (priority > (isolated.get(key)?.priority ?? 0)) isolated.set(key, { candidate, priority });
    }
    const reserve = Math.floor(budget / 2);
    for (const { candidate } of Array.from(isolated.values()).sort((a, b) => b.priority - a.priority).slice(0, reserve)) {
        selected.add(candidate);
        receivers.push(evaluated.get(candidate));
    }
    // Visit one candidate per stratum before sampling a second point in any one stratum.
    for (let layer = 0; pending.length > 0 && receivers.length < budget; ++layer) {
        for (let i = 0; i < pending.length && receivers.length < budget;) {
            const candidate = pending[i][layer];
            if (!candidate) {
                pending.splice(i, 1);
                continue;
            }
            if (!selected.has(candidate)) {
                const receiver = evaluate(candidate);
                if (receiver) receivers.push(receiver);
            }
            ++i;
        }
    }
    const total = receivers.reduce((sum, receiver) => sum + receiver.areaWeight, 0);
    for (const receiver of receivers) receiver.areaWeight /= total;
    return receivers;
}

/** Approximate the renderer's four-point interpolation for ranking. Use the same hard
 * segment visibility and nearest-visible fallback when the initial set is all blocked. */
function selectVisibleDonors(proxy, positions, site) {
    const nearest = positions.map((point, index) => ({ index, distance: (
        (point[0] - site[0]) ** 2 + (point[1] - site[1]) ** 2 + (point[2] - site[2]) ** 2
    ) })).sort((a, b) => a.distance - b.distance || a.index - b.index);
    const visible = nearest.slice(0, interpolationProbes).filter(({ index }) => !proxy.occluded(site, positions[index]));
    if (!visible.length && nearest.length > interpolationProbes) {
        const fallback = nearest.slice(interpolationProbes).find(({ index }) => !proxy.occluded(site, positions[index]));
        if (fallback) visible.push(fallback);
    }
    if (!visible.length) return null;
    if (visible[0].distance < 1e-10) return { indices: [visible[0].index], weights: [1] };
    const inverseDistances = visible.map(({ distance }) => 1 / distance);
    const sum = inverseDistances.reduce((total, value) => total + value, 0);
    return { indices: visible.map(({ index }) => index), weights: inverseDistances.map((weight) => weight / sum) };
}
