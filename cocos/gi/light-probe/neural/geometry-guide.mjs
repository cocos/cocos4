import { buildTriangleProxy } from './geometry.mjs';
import {
    boxReceiverRayCount, checkedProbeBounceCount, coarsePlanarRayCount, defaultProbeBounceCount, defaultProbeRayCount, planarBounceCount,
} from './geometry-surface-cache.mjs';
import { cosineBandGain, evaluateSHBasis, probeStride, shBasisCount } from './model-format.mjs';
import { bakePointDepthFromProxy, bakeProbeDepthVisibilityFromProxy } from './probe-visibility-bake.mjs';

const reciprocalPi = 1 / Math.PI;
const fourPi = 4 * Math.PI;
const twoPi = 2 * Math.PI;
const lightSofteningSquared = 0.18 ** 2;
const vertexStride = 11;
const maxRayCount = 512;
const maxProbeCount = 128;
const maxLocalReceiverCount = 120;
const defaultPlanarRayCount = 64;
const supportedPlanarRayCounts = new Set([coarsePlanarRayCount, defaultPlanarRayCount, 96]);
const planarVertexStride = 10;
const maxPlanarSiteCount = 768;
const maxCachedPlanarSites = 2 * maxPlanarSiteCount;
const maxCachedPlanarPathBytes = 16 * 1024 * 1024;
const refinedPlanarRayCount = 512;
const maxAdditionalPlanarRays = 8 * 1024;
const planarPathDominance = 0.30;
const fullPlanarPathDominance = 0.55;
const goldenRotation = 0.6180339887498949;

// Drain the same work on dedicated Workers and in tools that need a synchronous result.
export function finishGeometryWork(steps) {
    for (let step = steps.next(); ; step = steps.next()) {
        if (step.done) return step.value;
    }
}

function normalized(vector) {
    const length = Math.hypot(...vector);
    if (!(length > 1e-8)) throw new RangeError('Geometry guide requires a nonzero light direction.');
    return vector.map(component => component / length);
}

function radicalInverse(index, base) {
    let result = 0;
    for (let factor = 1 / base; index > 0; factor /= base) {
        result += index % base * factor;
        index = Math.floor(index / base);
    }
    return result;
}

// Rotate the downward-facing cone onto the beam without switching reference axes
// mid-turn. Use the horizontal projection for numerical stability near straight up.
function spotTangent([x, y, z]) {
    const horizontal = x * x + z * z;
    const scale = y <= 0 ? 1 / (1 - y) : (1 + y) / (horizontal || 1);
    return [scale * x * x - 1, -x, scale * x * z];
}

function fromAxis(axis, axial, radial, rotation, tangent) {
    const [nx, ny, nz] = axis;
    const [tx, ty, tz] = tangent;
    const bitangent = [ny * tz - nz * ty, nz * tx - nx * tz, nx * ty - ny * tx];
    const x = radial * Math.cos(rotation * twoPi);
    const y = radial * Math.sin(rotation * twoPi);
    return axis.map((component, i) => component * axial + tangent[i] * x + bitangent[i] * y);
}

function cosineHemisphere(normal, radiusSquared, rotation) {
    const [nx, ny, nz] = normal;
    const tangent = Math.abs(nz) < 0.9 ? normalized([ny, -nx, 0]) : normalized([-nz, 0, nx]);
    return fromAxis(normal, Math.sqrt(1 - radiusSquared), Math.sqrt(radiusSquared), rotation, tangent);
}

function spotConeWeight(cosine, outer, softness) {
    if (cosine <= outer) return 0;
    const inner = (1 - softness) * Math.max(cosine, 0.01) + softness;
    return Math.min(1, (cosine - outer) / Math.max(0.001, inner - outer)) ** 2;
}

// Convert solid-angle sample densities at both endpoints into area densities for the same patch.
function spotFirstBounceWeights(patch, nx, ny, nz, probe, probeDensity, lightDensity, lightFacing, lightDistanceSquared, result) {
    const dx = patch[0] - probe[0];
    const dy = patch[1] - probe[1];
    const dz = patch[2] - probe[2];
    const distanceSquared = dx * dx + dy * dy + dz * dz;
    result.probeWeight = 1;
    result.contribution = 0;
    if (distanceSquared <= 1e-8) return;
    const distance = Math.sqrt(distanceSquared);
    const facing = -(dx * nx + dy * ny + dz * nz) / distance;
    if (facing <= 0) return;
    const projectedArea = facing / distanceSquared;
    const fromProbe = probeDensity * projectedArea;
    const fromLight = lightDensity * lightFacing / lightDistanceSquared;
    const total = fromProbe + fromLight;
    result.probeWeight = fromProbe / total;
    result.contribution = projectedArea * fromLight / total;
    if (result.direction) {
        result.direction[0] = dx / distance;
        result.direction[1] = dy / distance;
        result.direction[2] = dz / distance;
    }
}

/** Prepare sampled probe-to-surface paths through the unchanged, opaque static geometry.
 * Each light evaluation tests the remaining surface-to-light segment against
 * the full triangle BVH. It returns untinted radiance SH, before the cosine
 * convolution in the controller. Finite paths approximate diffuse transport.
 */
export function createProbeGeometryGuide(snapshot, positions, options = {}) {
    return createProbeGeometryGuideFromProxy(buildTriangleProxy(snapshot, { surfaceCache: options.surfaceCache }), positions, options);
}

export function createProbeGeometryGuideFromProxy(proxy, positions, options = {}) {
    return finishGeometryWork(createProbeGeometryGuideSteps(proxy, positions, options));
}

export function* createProbeGeometryGuideSteps(proxy, positions, options = {}) {
    const field = yield* createGeometryGuideSteps(proxy, positions, options);
    return {
        ...field,
        ...createReceiverGeometryFromProxy(proxy, options.maximumBounces),
        receiverOccluders: proxy.packReceiverOccluders,
        receiverVisibility: maxDistance => bakeProbeDepthVisibilityFromProxy(proxy, positions, maxDistance),
    };
}

/** Prepare only the static geometry for a dedicated local receiver Worker. */
export function createReceiverGeometryScene(snapshot) {
    return createReceiverGeometryFromProxy(buildTriangleProxy(snapshot));
}

export function createReceiverGeometryFromProxy(proxy, maximumBounces = defaultProbeBounceCount) {
    checkedProbeBounceCount(maximumBounces);
    return {
        createReceiverGuideSteps: makeReceiverGuideFactory(proxy, maximumBounces),
        planarGuide: createPlanarGeometryGuide(proxy, planarBounceCount(maximumBounces)),
        pointDepth: (position, range, resolution) => bakePointDepthFromProxy(proxy, position, range, resolution),
    };
}

function makeReceiverGuideFactory(proxy, maximumBounces) {
    return receiverPositions => {
        if (!Array.isArray(receiverPositions) || receiverPositions.length > maxLocalReceiverCount) {
            throw new RangeError('Geometry guide local receiver layout exceeds its path budget.');
        }
        return createGeometryGuideSteps(proxy, receiverPositions, { raysPerProbe: boxReceiverRayCount, maximumBounces });
    };
}

function preparePlanarPaths(proxy, origin, normal, raysPerSite, planarBounces, firstRay, endRay, offsets, pathOffset = 0, trace) {
    const paths = [];
    for (let ray = firstRay; ray < endRay; ++ray) {
        // Keep the original samples and fill their radial strata with independently rotated passes.
        const pass = Math.floor(ray / raysPerSite);
        // Interleave strata in a partial pass so it still covers near and grazing directions.
        const stratum = pass === 0 ? ray : ((ray % raysPerSite) * 17) % raysPerSite;
        const sequenceIndex = pass * raysPerSite + stratum;
        const radial = (stratum + radicalInverse(pass + 1, 2)) / raysPerSite;
        const receiverCosine = Math.sqrt(1 - radial);
        const rotation = (radicalInverse(stratum + 1, 2) + pass * goldenRotation) % 1;
        let direction = cosineHemisphere(normal, radial, rotation);
        let point = origin;
        let r = 1;
        let g = 1;
        let b = 1;
        for (let bounce = 0; bounce < planarBounces; ++bounce) {
            const hit = trace ? trace.cast(point, direction, ray) : proxy.firstSurfaceHit(point, direction);
            if (!hit?.albedo) break;
            const { distance, normal: surfaceNormal, albedo } = hit;
            point = point.map((value, axis) => value + direction[axis] * distance + surfaceNormal[axis] * proxy.surfaceBias);
            r *= albedo[0];
            g *= albedo[1];
            b *= albedo[2];
            if (Math.max(r, g, b) < 1e-5) break;
            trace?.record(ray, hit);
            paths.push(...point, ...surfaceNormal, r, g, b, bounce === 0 ? receiverCosine : 0);
            direction = cosineHemisphere(surfaceNormal, radicalInverse(sequenceIndex + 1, 3), radicalInverse(sequenceIndex + 1, 5));
        }
        if (offsets) offsets[ray - raysPerSite + 1] = pathOffset + paths.length;
    }
    return Float64Array.from(paths);
}

function createPlanarGeometryGuide(proxy, planarBounces) {
    const cache = new Map();
    const { surfaceCache } = proxy;
    let active = [];
    let raysPerSite = defaultPlanarRayCount;
    let cachedPathBytes = 0;
    let statistics = { refinedSites: 0, additionalRays: 0 };

    function trimCache() {
        while (cache.size > maxCachedPlanarSites || cachedPathBytes > maxCachedPlanarPathBytes) {
            const key = cache.keys().next().value;
            const entry = cache.get(key);
            cachedPathBytes -= entry.paths.byteLength;
            if (entry.refinement) {
                cachedPathBytes -= entry.refinement.paths.byteLength + entry.refinement.offsets.byteLength;
                entry.refinement = undefined;
            }
            cache.delete(key);
        }
    }

    function* ensureRefinement(receiver, count) {
        let pathsAdded = 0;
        let refinement = receiver.refinement;
        if (!refinement) {
            refinement = { paths: new Float64Array(), offsets: new Uint16Array(refinedPlanarRayCount - raysPerSite + 1), count: 0 };
            receiver.refinement = refinement;
            pathsAdded = refinement.offsets.byteLength;
        }
        if (refinement.count < count) {
            const start = refinement.offsets[refinement.count];
            const end = refinement.offsets.length - 1;
            const pathChunks = [];
            let used = start;
            for (let ray = refinement.count; ray < count; ray += 64) {
                yield;
                const endRay = Math.min(ray + 64, count);
                const next = preparePlanarPaths(proxy, receiver.origin, receiver.normal, raysPerSite, planarBounces,
                    raysPerSite + ray, raysPerSite + endRay, refinement.offsets, used);
                pathChunks.push(next);
                used += next.length;
            }
            if (used > refinement.paths.length) {
                const capacity = Math.min(end * planarBounces * planarVertexStride, Math.max(used, refinement.paths.length * 2));
                const storage = new Float64Array(capacity);
                storage.set(refinement.paths.subarray(0, start));
                pathsAdded += storage.byteLength - refinement.paths.byteLength;
                refinement.paths = storage;
            }
            let offset = start;
            for (const chunk of pathChunks) {
                refinement.paths.set(chunk, offset);
                offset += chunk.length;
            }
            refinement.count = count;
        }
        if (!cache.delete(receiver.key)) pathsAdded += receiver.paths.byteLength;
        cache.set(receiver.key, receiver);
        cachedPathBytes += pathsAdded;
        return refinement;
    }

    function* prepareSteps(sites, requestedRayCount = defaultPlanarRayCount) {
        if (!supportedPlanarRayCounts.has(requestedRayCount)) {
            throw new RangeError('Geometry guide planar quality must use 32, 64 or 96 rays per site.');
        }
        if (!Array.isArray(sites) || sites.length > maxPlanarSiteCount || sites.some(site => {
            if (!Array.isArray(site) || site.length !== 6 || !site.every(Number.isFinite)) return true;
            const length = Math.hypot(...site.slice(3));
            return !(length > 1e-8 && Number.isFinite(length));
        })) throw new RangeError('Geometry guide planar sites require finite positions, nonzero normals and a bounded batch.');

        if (requestedRayCount !== raysPerSite) {
            cache.clear();
            cachedPathBytes = 0;
            raysPerSite = requestedRayCount;
        }
        let cachedSites = 0;
        const prepared = [];
        for (const site of sites) {
            yield;
            const key = site.join(',');
            const found = cache.get(key);
            if (found) {
                ++cachedSites;
                cache.delete(key);
            }
            let entry = found;
            if (!entry) {
                const normal = normalized(site.slice(3));
                const origin = site.slice(0, 3).map((value, axis) => value + normal[axis] * proxy.surfaceBias);
                const cached = surfaceCache?.findPlanar(site, raysPerSite, planarBounces);
                const trace = surfaceCache?.trace(proxy, cached);
                const paths = preparePlanarPaths(proxy, origin, normal, raysPerSite, planarBounces, 0, raysPerSite, undefined, 0, trace);
                if (cached) ++cachedSites;
                else if (trace) surfaceCache.rememberPlanar(site, raysPerSite, trace.finish(), planarBounces);
                entry = { key, origin, normal, paths };
            }
            if (!found) cachedPathBytes += entry.paths.byteLength;
            cache.set(key, entry);
            prepared.push(entry);
        }
        active = prepared;
        trimCache();
        const pathVertices = active.reduce((count, item) => count + item.paths.length / planarVertexStride, 0);
        return { siteCount: active.length, raysPerSite, pathVertices, cachedSites };
    }

    function* evaluateSteps(input, kind, range = Infinity, _output, _progressive, _previewSpotRays, aperture) {
        const directional = kind === 'directional';
        const spot = kind === 'spot';
        const radiusSquared = spot && aperture ? aperture.radiusSquared : lightSofteningSquared;
        const normalization = spot && aperture ? aperture.normalization : 1;
        if (!active.length || (kind !== 'omni' && !directional && !spot) || input?.length !== (spot ? 8 : 3)
            || !Array.from(input).every(Number.isFinite) || !(Number.isFinite(range) || range === Infinity)) {
            throw new RangeError('Geometry guide planar light requires prepared sites and a finite pose.');
        }
        const output = new Float32Array(active.length * 3);
        statistics = { refinedSites: 0, additionalRays: 0 };
        if (!directional && range <= 0) return output;
        const [lx, ly, lz] = input;
        const light = [lx, ly, lz];
        const incoming = directional ? normalized([-lx, -ly, -lz]) : null;
        const emitting = spot ? normalized(input.slice(3, 6)) : null;
        const outer = spot ? Math.max(-1, Math.min(1, input[6])) : 0;
        const softness = spot ? Math.max(0, Math.min(1, input[7])) : 0;
        const solidAngle = twoPi * (1 - outer);
        const lightDensity = emitting && solidAngle > 1e-8 ? raysPerSite / solidAngle : 0;
        const inverseRangeSquared = 1 / (range * range);
        const point = [0, 0, 0];
        const spotSample = { probeWeight: 1, contribution: 0 };

        function* summarize(paths, origin, receiverRayCount, first = 0, end = paths.length) {
            let r = 0;
            let g = 0;
            let b = 0;
            let peak = 0;
            for (let i = first; i < end; i += planarVertexStride) {
                if (i > first && (i - first) % (48 * planarVertexStride) === 0) yield;
                point[0] = paths[i];
                point[1] = paths[i + 1];
                point[2] = paths[i + 2];
                const nx = paths[i + 3];
                const ny = paths[i + 4];
                const nz = paths[i + 5];
                let illumination;
                if (incoming) {
                    illumination = nx * incoming[0] + ny * incoming[1] + nz * incoming[2];
                    if (illumination <= 0 || proxy.occludedDirection(point, incoming)) continue;
                } else {
                    const dx = lx - point[0];
                    const dy = ly - point[1];
                    const dz = lz - point[2];
                    const distanceSquared = dx * dx + dy * dy + dz * dz;
                    const rangeFraction = distanceSquared * inverseRangeSquared;
                    const facing = nx * dx + ny * dy + nz * dz;
                    if (facing <= 0 || distanceSquared <= 1e-7 || rangeFraction >= 1) continue;
                    const distance = Math.sqrt(distanceSquared);
                    const angular = emitting ? spotConeWeight(-(emitting[0] * dx + emitting[1] * dy + emitting[2] * dz) / distance, outer, softness) : 1;
                    if (!angular || proxy.occluded(point, light)) continue;
                    const rangeFade = 1 - rangeFraction * rangeFraction;
                    illumination = normalization * angular * rangeFade * rangeFade * facing / (distance * (distanceSquared + radiusSquared));
                    const receiverCosine = paths[i + 9];
                    if (lightDensity && receiverCosine > 0) {
                        spotFirstBounceWeights(point, nx, ny, nz, origin, receiverRayCount * receiverCosine * reciprocalPi,
                            lightDensity, facing / distance, distanceSquared, spotSample);
                        illumination *= spotSample.probeWeight;
                    }
                }
                const red = paths[i + 6] * illumination;
                const green = paths[i + 7] * illumination;
                const blue = paths[i + 8] * illumination;
                r += red;
                g += green;
                b += blue;
                peak = Math.max(peak, red + green + blue);
            }
            return { r, g, b, peak };
        }

        const samples = new Map();
        const candidates = [];
        for (const receiver of active) {
            yield;
            if (samples.has(receiver)) continue;
            const { origin, paths } = receiver;
            const result = { ...(yield* summarize(paths, origin, raysPerSite)), rayCount: raysPerSite };
            samples.set(receiver, result);
            const total = result.r + result.g + result.b;
            const dominance = result.peak / total;
            if (dominance > planarPathDominance) {
                const span = (dominance - planarPathDominance) / (fullPlanarPathDominance - planarPathDominance);
                const support = Math.min(span, 1);
                candidates.push({ receiver, importance: result.peak / Math.sqrt(total), support: support * support * (3 - 2 * support) });
            }
        }
        // A single bright path can dominate a sparse estimate even when only a tiny angle
        // reaches the source. Divide the budget across a soft cutoff so moving past a
        // competing site does not send an entire receiver back to its starting estimate.
        candidates.sort((a, b) => b.importance - a.importance || (a.receiver.key < b.receiver.key ? -1 : 1));
        const maximumPerSite = refinedPlanarRayCount - raysPerSite;
        const fullSiteCount = Math.floor(maxAdditionalPlanarRays / maximumPerSite);
        const fullImportance = candidates[fullSiteCount]?.importance ?? 0;
        const minimumImportance = Math.min(candidates[2 * fullSiteCount]?.importance ?? 0, fullImportance * 0.8);
        const width = Math.max(fullImportance - minimumImportance, Number.MIN_VALUE);
        const weighted = candidates.map(({ receiver, importance, support }) => {
            const step = Math.max(0, Math.min(1, (importance - minimumImportance) / width));
            return { receiver, maximum: maximumPerSite * support, weight: step * step * (3 - 2 * step) };
        }).filter(({ weight }) => weight > 0);
        let weightLeft = weighted.reduce((sum, item) => sum + item.weight, 0);
        // Reserve one ray per location to cover the fractionally weighted tail.
        let budgetLeft = maxAdditionalPlanarRays - weighted.length;
        for (const { receiver, maximum, weight } of weighted) {
            yield;
            const count = Math.max(0, Math.min(maximum, budgetLeft * (weight / weightLeft),
                maxAdditionalPlanarRays - statistics.additionalRays));
            weightLeft -= weight;
            budgetLeft -= count;
            if (!(count > 0)) continue;
            const { origin, paths } = receiver;
            const whole = Math.floor(count);
            const traced = Math.ceil(count);
            const rayCount = raysPerSite + count;
            const { paths: extraPaths, offsets } = yield* ensureRefinement(receiver, traced);
            const initial = lightDensity ? (yield* summarize(paths, origin, rayCount)) : samples.get(receiver);
            const continuousEnd = offsets[whole];
            const extra = yield* summarize(extraPaths, origin, rayCount, 0, continuousEnd);
            const tail = yield* summarize(extraPaths, origin, rayCount, continuousEnd, offsets[traced]);
            const fraction = count - whole;
            samples.set(receiver, {
                r: initial.r + extra.r + fraction * tail.r,
                g: initial.g + extra.g + fraction * tail.g,
                b: initial.b + extra.b + fraction * tail.b,
                rayCount,
            });
            ++statistics.refinedSites;
            statistics.additionalRays += traced;
        }
        trimCache();

        for (const [site, receiver] of active.entries()) {
            const { r, g, b, rayCount } = samples.get(receiver);
            // The cosine integration contributes pi / N. The diffuse bounce contributes 1 / pi.
            output[site * 3] = r / rayCount;
            output[site * 3 + 1] = g / rayCount;
            output[site * 3 + 2] = b / rayCount;
        }

        if (lightDensity) {
            // Sample narrow spot footprints from the light as well as from the receivers.
            const tangent = spotTangent(emitting);
            for (let ray = 0; ray < raysPerSite; ++ray) {
                yield;
                const axial = 1 - (1 - outer) * (ray + 0.5) / raysPerSite;
                const beam = fromAxis(emitting, axial, Math.sqrt(1 - axial * axial), radicalInverse(ray + 1, 2), tangent);
                const hit = proxy.firstSurfaceHit(light, beam, range);
                if (!hit?.albedo) continue;
                const { normal, distance, albedo } = hit;
                const lightFacing = -normal.reduce((sum, axis, i) => sum + axis * beam[i], 0);
                const distanceSquared = distance * distance;
                const rangeFraction = distanceSquared * inverseRangeSquared;
                const fade = 1 - rangeFraction * rangeFraction;
                const weight = reciprocalPi * normalization * spotConeWeight(axial, outer, softness) * fade * fade
                    * distanceSquared / (distanceSquared + radiusSquared) / lightDensity;
                const patch = light.map((value, axis) => value + distance * beam[axis] + proxy.surfaceBias * normal[axis]);
                for (const [site, receiver] of active.entries()) {
                    if (site > 0 && site % 32 === 0) yield;
                    const dx = patch[0] - receiver.origin[0];
                    const dy = patch[1] - receiver.origin[1];
                    const dz = patch[2] - receiver.origin[2];
                    const length = Math.hypot(dx, dy, dz);
                    const facing = receiver.normal[0] * dx + receiver.normal[1] * dy + receiver.normal[2] * dz;
                    if (!(length > 1e-4 && facing > 0)) continue;
                    const cosine = facing / length;
                    const { rayCount } = samples.get(receiver);
                    spotFirstBounceWeights(patch, normal[0], normal[1], normal[2], receiver.origin, rayCount * cosine * reciprocalPi,
                        lightDensity, lightFacing, distanceSquared, spotSample);
                    if (!(spotSample.contribution > 0) || proxy.occluded(patch, receiver.origin)) continue;
                    const scale = weight * spotSample.contribution * cosine;
                    for (let channel = 0; channel < 3; ++channel) output[site * 3 + channel] += scale * albedo[channel];
                }
            }
        }
        return output;
    }

    return {
        prepare: (sites, rays) => finishGeometryWork(prepareSteps(sites, rays)),
        evaluate: (input, kind, range, aperture) => finishGeometryWork(evaluateSteps(input, kind, range, undefined, false, undefined, aperture)),
        prepareSteps,
        evaluateSteps,
        get statistics() { return statistics; },
    };
}

function probeDirections(raysPerProbe) {
    const directions = [];
    for (let ray = 0; ray < raysPerProbe; ++ray) {
        const y = 1 - 2 * (ray + 0.5) / raysPerProbe;
        const orbit = Math.sqrt(1 - y * y);
        const angle = ray * Math.PI * (3 - Math.sqrt(5));
        const direction = [orbit * Math.cos(angle), y, orbit * Math.sin(angle)];
        directions.push(direction);
    }
    return directions;
}

function* traceProbePaths(proxy, position, directions, maximumBounces, vertices, surfaceCache, footprints) {
    const raysPerProbe = directions.length;
    const cached = surfaceCache?.findProbe(position, raysPerProbe, maximumBounces);
    const trace = surfaceCache?.trace(proxy, cached);
    for (let ray = 0; ray < raysPerProbe; ++ray) {
        if (ray > 0 && ray % 32 === 0) yield;
        let point = Array.from(position);
        let direction = directions[ray];
        let r = 1;
        let g = 1;
        let b = 1;
        let spread = 0;
        let outgoing = 1;
        for (let bounce = 0; bounce < maximumBounces; ++bounce) {
            const hit = trace ? trace.cast(point, direction, ray) : proxy.firstSurfaceHit(point, direction, Infinity);
            if (!hit?.albedo) break;
            const { normal, distance, albedo } = hit;
            point = point.map((component, axis) => component + direction[axis] * distance + normal[axis] * proxy.surfaceBias);
            r *= albedo[0];
            g *= albedo[1];
            b *= albedo[2];
            if (Math.max(r, g, b) < 1e-5) break;
            trace?.record(ray, hit);
            if (footprints) {
                // Project the ray's angular cell onto this hit. A primary uniform sphere
                // sample covers 4*pi/N steradians, giving a disk variance of d^2/N
                // along each surface axis. A single continuation per hit samples two
                // more dimensions, so allow a wider filter for diffuse paths. Bound
                // grazing footprints and keep the spread of previous segments.
                const incoming = -(direction[0] * normal[0] + direction[1] * normal[1] + direction[2] * normal[2]);
                spread += distance * distance * (bounce ? 4 : 1) / (raysPerProbe * Math.max(0.25, incoming * outgoing));
                footprints.push(spread);
            }
            vertices.push(...point, ...normal, r, g, b, ray * shBasisCount, bounce);
            if (bounce + 1 === maximumBounces) break;
            const radiusBase = bounce === 0 ? 2 : bounce === 1 ? 5 : 11;
            const azimuthBase = bounce === 0 ? 3 : bounce === 1 ? 7 : 13;
            const radiusSquared = radicalInverse(ray + 1, radiusBase);
            if (footprints) outgoing = Math.sqrt(1 - radiusSquared);
            direction = cosineHemisphere(normal, radiusSquared, radicalInverse(ray + 1, azimuthBase));
        }
    }
    if (trace && !cached) surfaceCache.rememberProbe(position, raysPerProbe, maximumBounces, trace.finish());
}

// Stream path samples one probe at a time in the training Worker. The temporary
// allocation is independent of scene probe count. No runtime path cache is changed.
export function* trainingProbePaths(proxy, positions, maximumBounces = defaultProbeBounceCount) {
    checkedProbeBounceCount(maximumBounces);
    const directions = probeDirections(1536);
    for (const point of positions) {
        const vertices = [];
        const footprints = [];
        finishGeometryWork(traceProbePaths(proxy, point, directions, maximumBounces, vertices, undefined, footprints));
        yield { directions, paths: Float64Array.from(vertices), stride: vertexStride, footprints };
    }
}

function* createGeometryGuideSteps(proxy, positions, options) {
    const { raysPerProbe = defaultProbeRayCount, maximumBounces = defaultProbeBounceCount, spotRays } = options;
    const { surfaceCache } = proxy;
    checkedProbeBounceCount(maximumBounces);
    if (!Array.isArray(positions) || !positions.length || positions.length > maxProbeCount
        || !positions.every(point => point?.length === 3 && Array.from(point).every(Number.isFinite))
        || !Number.isInteger(raysPerProbe) || raysPerProbe < 12 || raysPerProbe > maxRayCount
        || (spotRays !== undefined && (!Number.isInteger(spotRays) || spotRays < 12 || spotRays > 256))) {
        throw new RangeError('Geometry guide probe layout or path budget is invalid.');
    }

    const directions = probeDirections(raysPerProbe);
    const weights = new Float32Array(raysPerProbe * shBasisCount);
    for (let ray = 0; ray < raysPerProbe; ++ray) {
        const basis = evaluateSHBasis(directions[ray]);
        for (let i = 0; i < shBasisCount; ++i) weights[ray * shBasisCount + i] = basis[i] * fourPi / raysPerProbe;
    }
    const offsets = new Uint32Array(positions.length + 1);
    const vertices = [];
    const footprints = [];
    for (let index = 0; index < positions.length; ++index) {
        yield;
        offsets[index] = vertices.length;
        yield* traceProbePaths(proxy, positions[index], directions, maximumBounces, vertices, surfaceCache, footprints);
    }
    offsets[positions.length] = vertices.length;
    // Keep the surface-normal bias even when source meshes are far from the world origin.
    const paths = Float64Array.from(vertices);
    const footprintSquared = Float32Array.from(footprints);
    const outputLength = positions.length * probeStride;
    const coneRayCount = spotRays ?? Math.min(256, Math.max(defaultProbeRayCount, raysPerProbe));
    const statistics = { probeCount: positions.length, raysPerProbe, maximumBounces, pathVertices: paths.length / vertexStride,
        ...(spotRays === undefined ? {} : { spotRays }) };

    function* evaluateSteps(input, kind, range = Infinity, output = new Float32Array(outputLength), progressive = false, previewSpotRays, aperture) {
        const directional = kind === 'directional';
        const spot = kind === 'spot';
        const radiusSquared = spot && aperture ? aperture.radiusSquared : lightSofteningSquared;
        const normalization = spot && aperture ? aperture.normalization : 1;
        if ((kind !== 'omni' && !directional && !spot) || input?.length !== (spot ? 8 : 3)
            || !Array.from(input).every(Number.isFinite) || !(output instanceof Float32Array) || output.length !== outputLength
            || !(Number.isFinite(range) || range === Infinity)) {
            throw new RangeError('Geometry guide light pose or output is invalid.');
        }
        output.fill(0);
        if (!directional && range <= 0) return output;

        const [lx, ly, lz] = input;
        const origin = [lx, ly, lz];
        const incoming = directional ? normalized([-lx, -ly, -lz]) : null;
        const emitting = spot ? normalized(input.slice(3, 6)) : null;
        const outer = spot ? Math.max(-1, Math.min(1, input[6])) : 0;
        const softness = spot ? Math.max(0, Math.min(1, input[7])) : 0;
        const inverseRangeSquared = 1 / (range * range);
        const point = [0, 0, 0];
        const coneSolidAngle = twoPi * (1 - outer);
        // A shorter cone sequence changes both the lamp and probe MIS weights. Only
        // use it for the early field; a settled light replays the full estimator.
        const preview = progressive && spot && Number.isInteger(previewSpotRays)
            && previewSpotRays >= 12 && previewSpotRays < coneRayCount;
        const samples = preview ? previewSpotRays : coneRayCount;
        const spotDensity = emitting && coneSolidAngle > 1e-8 ? samples / coneSolidAngle : 0;
        const probeDensity = raysPerProbe / fourPi;
        const spotSample = { probeWeight: 1, contribution: 0, direction: [0, 0, 0] };

        if (spotDensity) {
            // Sample small illuminated patches from the lamp as well as from the probes.
            // Combine the two estimates of the first bounce. Later bounces use the cached paths.
            const tangent = spotTangent(emitting);
            for (let ray = 0; ray < samples; ++ray) {
                yield;
                const axial = 1 - (1 - outer) * (ray + 0.5) / samples;
                const beam = fromAxis(emitting, axial, Math.sqrt(1 - axial * axial), radicalInverse(ray + 1, 2), tangent);
                const hit = proxy.firstSurfaceHit(origin, beam, range);
                if (!hit?.albedo) continue;
                const { normal, distance, albedo } = hit;
                const lightFacing = -normal.reduce((sum, axis, i) => sum + axis * beam[i], 0);
                const distanceSquared = distance * distance;
                const rangeFraction = distanceSquared * inverseRangeSquared;
                const fade = 1 - rangeFraction * rangeFraction;
                const weight = reciprocalPi * normalization * spotConeWeight(axial, outer, softness) * fade * fade
                    * distanceSquared / (distanceSquared + radiusSquared) / spotDensity;
                const patch = origin.map((axis, i) => axis + distance * beam[i] + proxy.surfaceBias * normal[i]);
                for (let probe = 0; probe < positions.length; ++probe) {
                    if (probe > 0 && probe % 24 === 0) yield;
                    spotFirstBounceWeights(patch, normal[0], normal[1], normal[2], positions[probe], probeDensity,
                        spotDensity, lightFacing, distanceSquared, spotSample);
                    if (!(spotSample.contribution > 0) || proxy.occluded(patch, positions[probe], probe)) continue;
                    const basis = evaluateSHBasis(spotSample.direction);
                    for (let band = 0; band < shBasisCount; ++band) {
                        const address = probe * probeStride + band * 3;
                        const projection = weight * spotSample.contribution * basis[band];
                        for (let channel = 0; channel < 3; ++channel) output[address + channel] += projection * albedo[channel];
                    }
                }
            }
        }

        function pathIllumination(vertex, probe, firstBounce) {
            point[0] = paths[vertex];
            point[1] = paths[vertex + 1];
            point[2] = paths[vertex + 2];
            const nx = paths[vertex + 3];
            const ny = paths[vertex + 4];
            const nz = paths[vertex + 5];
            if (incoming) {
                const facing = nx * incoming[0] + ny * incoming[1] + nz * incoming[2];
                return facing <= 0 || proxy.occludedDirection(point, incoming) ? NaN : facing * reciprocalPi;
            }
            const dx = lx - point[0];
            const dy = ly - point[1];
            const dz = lz - point[2];
            const facing = nx * dx + ny * dy + nz * dz;
            const distanceSquared = dx * dx + dy * dy + dz * dz;
            const rangeFraction = distanceSquared * inverseRangeSquared;
            if (facing <= 0 || distanceSquared <= 1e-7 || rangeFraction >= 1) return NaN;
            const distance = Math.sqrt(distanceSquared);
            let angular = 1;
            if (emitting) {
                const cone = -(emitting[0] * dx + emitting[1] * dy + emitting[2] * dz) / distance;
                angular = normalization * spotConeWeight(cone, outer, softness);
                if (!angular) return NaN;
            }
            if (proxy.occluded(point, origin)) return NaN;
            const rangeFade = 1 - rangeFraction * rangeFraction;
            if (!emitting || !firstBounce) {
                // The first spot bounce uses paired light/probe samples below.
                // On later bounces, a path landing next to a lamp must not light its
                // entire solid angle at the peak irradiance. Broaden the near-field
                // kernel in the tangent plane, preserving its approximate integral.
                // Visibility, range and sidedness still use the actual segment.
                const variance = footprintSquared[vertex / vertexStride];
                const width = variance * variance / (variance + 0.5 * distanceSquared);
                const d2 = distanceSquared + width;
                const height = facing * Math.sqrt(1 + width / (facing * facing + lightSofteningSquared));
                return reciprocalPi * angular * rangeFade * rangeFade * height / (Math.sqrt(d2) * (d2 + radiusSquared));
            }
            let illumination = reciprocalPi * angular * rangeFade * rangeFade * facing / (distance * (distanceSquared + radiusSquared));
            if (spotDensity && firstBounce) {
                spotFirstBounceWeights(point, nx, ny, nz, positions[probe], probeDensity, spotDensity,
                    facing / distance, distanceSquared, spotSample);
                illumination *= spotSample.probeWeight;
            }
            return illumination;
        }

        function* evaluatePaths(firstIllumination, firstBounceOnly = false) {
            for (let probe = 0; probe < positions.length; ++probe) {
                yield;
                const target = probe * probeStride;
                const first = offsets[probe];
                for (let vertex = first; vertex < offsets[probe + 1]; vertex += vertexStride) {
                    if (vertex > first && (vertex - first) % (48 * vertexStride) === 0) yield;
                    const firstBounce = paths[vertex + 10] === 0;
                    if (firstBounceOnly && !firstBounce) continue;
                    const illumination = firstIllumination && firstBounce && !firstBounceOnly
                        ? firstIllumination[vertex / vertexStride] : pathIllumination(vertex, probe, firstBounce);
                    if (firstBounceOnly && firstIllumination) firstIllumination[vertex / vertexStride] = illumination;
                    if (Number.isNaN(illumination)) continue;
                    const r = illumination * paths[vertex + 6];
                    const g = illumination * paths[vertex + 7];
                    const b = illumination * paths[vertex + 8];
                    const weight = paths[vertex + 9];
                    for (let basis = 0; basis < shBasisCount; ++basis) {
                        const address = target + basis * 3;
                        const projection = weights[weight + basis];
                        output[address] += projection * r;
                        output[address + 1] += projection * g;
                        output[address + 2] += projection * b;
                    }
                }
            }
        }

        if (preview) {
            yield* evaluatePaths(null, true);
            yield output;
            // The early buffer may have been transferred to the renderer.
            return yield* evaluateSteps(input, kind, range, undefined, false, undefined, aperture);
        }
        if (progressive && maximumBounces > 1) {
            const cone = output.slice();
            const firstIllumination = new Float64Array(paths.length / vertexStride);
            yield* evaluatePaths(firstIllumination, true);
            yield output.slice();
            // Repeat only the cheap SH additions in path order, retaining the original Float32 rounding.
            output.set(cone);
            yield* evaluatePaths(firstIllumination);
        } else {
            yield* evaluatePaths();
        }
        return output;
    }

    function packGPUPaths() {
        return {
            paths: Float32Array.from(paths),
            offsets: offsets.slice(),
            weights: weights.slice(),
            positions: Float32Array.from(positions.flat()),
            raysPerProbe,
            spotRays: coneRayCount,
        };
    }

    return {
        evaluate: (input, kind, range, output, aperture) =>
            finishGeometryWork(evaluateSteps(input, kind, range, output, false, undefined, aperture)),
        evaluateSteps,
        statistics,
        packGPUPaths,
    };
}

const envelope = [];
for (const x of [-1, 0, 1]) for (const y of [-1, 0, 1]) for (const z of [-1, 0, 1]) {
    if (x || y || z) envelope.push(evaluateSHBasis(normalized([x, y, z])).map((basis, i) => basis * cosineBandGain[i]));
}

/** Keep a bounded residual around the geometric reference in reconstructed diffuse RGB.
 * The reference is approximate, so this is a conservative filter rather than
 * an assertion that the sampled environment captures every physical path.
 */
export function constrainProbePrediction(prediction, baseline, output = new Float32Array(baseline.length), confidence = 1) {
    if (!(baseline instanceof Float32Array) || !(output instanceof Float32Array) || output.length !== baseline.length
        || baseline.length % probeStride !== 0 || !baseline.every(Number.isFinite)) {
        throw new RangeError('Geometry guide requires matching finite radiance buffers.');
    }
    if (!(confidence > 0) || !(prediction instanceof Float32Array) || prediction.length !== baseline.length || !prediction.every(Number.isFinite)) {
        output.set(baseline);
        return output;
    }

    for (let probe = 0; probe < baseline.length; probe += probeStride) {
        for (let channel = 0; channel < 3; ++channel) {
            const base = probe + channel;
            let weight = baseline[base] > 0 ? 0.25 : 0;
            for (const direction of envelope) {
                if (!(weight > 0)) break;
                let physical = 0;
                let delta = 0;
                for (let basis = 0; basis < shBasisCount; ++basis) {
                    const i = base + 3 * basis;
                    physical += direction[basis] * baseline[i];
                    delta += direction[basis] * (prediction[i] - baseline[i]);
                }
                // Preserve both a dark path and the negative lobes caused by truncation of SH.
                // A coefficient can be negative even though the represented light is positive.
                const bound = Math.max(0, physical) * 0.25;
                if (delta > 1e-12) weight = Math.min(weight, (bound - Math.min(0, physical)) / delta);
                else if (delta < -1e-12) weight = Math.min(weight, bound / -delta);
            }
            weight *= Math.min(1, confidence);
            for (let basis = 0; basis < shBasisCount; ++basis) {
                const i = base + 3 * basis;
                output[i] = baseline[i] + weight * (prediction[i] - baseline[i]);
            }
        }
    }
    return output;
}
