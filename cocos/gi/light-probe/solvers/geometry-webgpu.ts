import { API, deviceManager } from '../../../gfx';
import type { ProbeGeometryPose } from './geometry-guide-client';
import type { ProbeGeometryGPUBackend, ProbeGeometryGPUData, ProbeGeometryResidentResult } from './geometry-gpu-contract';

const workgroupSize = 64;
const basisCount = 9;
const probeStride = basisCount * 3;
const poseStride = 13;
const spotStride = 16;
const floatMax = 3.4028234663852886e38;
const maxBatch = 64;
const maxResidentSlots = 3;

interface GeometryBuffers {
    readonly input: GPUBuffer;
    readonly output: GPUBuffer;
    readonly bindGroup: GPUBindGroup;
    readonly capacity: number;
    destroy(): void;
}

interface ResidentSlot {
    readonly buffers: GeometryBuffers;
    leased: boolean;
}

const deviceHealth = new WeakMap<GPUDevice, { error?: Error }>();

function getDeviceHealth (device: GPUDevice): { error?: Error } {
    let health = deviceHealth.get(device);
    if (!health) {
        const state: { error?: Error } = {};
        deviceHealth.set(device, state);
        device.lost.then((info) => {
            state.error = new Error(`Geometry probe WebGPU device was lost: ${info.message || info.reason}`);
        }, (reason: unknown) => {
            state.error = new Error(`Geometry probe WebGPU device was lost: ${String(reason)}`);
        });
        health = state;
    }
    return health;
}

// The Worker supplies a pre-order BVH and already sampled surface paths. A threaded
// traversal skips an entire rejected subtree without a per-invocation traversal stack.
const source = /* wgsl */ `
const GROUP_SIZE = ${workgroupSize}u;
const PI_INV = 0.3183098861837907;
const FOUR_PI = 12.566370614359172;
const TWO_PI = 6.283185307179586;
const FLT_MAX = 3.4028234663852886e38;
const POS = 0u;
const PATHS = 1u;
const OFFSETS = 2u;
const WEIGHTS = 3u;
const BOUNDS = 4u;
const LINKS = 5u;
const TRIANGLES = 6u;
const MATERIALS = 7u;
const NODE_COUNT = 8u;
const PROBE_COUNT = 9u;
const RAYS_PER_PROBE = 10u;
const SPOT_RAYS = 11u;
const BIAS = 12u;
const RAY_LENGTH = 13u;

@group(0) @binding(0) var<storage, read> scene: array<u32>;
@group(0) @binding(1) var<storage, read> lights: array<f32>;
@group(0) @binding(2) var<storage, read_write> spots: array<f32>;
@group(0) @binding(3) var<storage, read_write> output: array<f32>;
var<workgroup> reductions: array<vec4f, ${workgroupSize * basisCount}>;

fn scf(address: u32) -> f32 { return bitcast<f32>(scene[address]); }
fn vec_at(address: u32) -> vec3f { return vec3f(scf(address), scf(address + 1u), scf(address + 2u)); }

struct Hit { distance: f32, triangle: i32 }

fn crosses_box(origin: vec3f, direction: vec3f, node: u32, near: f32, far: f32) -> bool {
    let address = scene[BOUNDS] + 6u * node;
    let lo = vec_at(address);
    let hi = vec_at(address + 3u);
    var entry = near;
    var exit = far;
    for (var axis = 0u; axis < 3u; axis++) {
        if (direction[axis] == 0.0) {
            if (origin[axis] < lo[axis] || origin[axis] > hi[axis]) { return false; }
        } else {
            let a = (lo[axis] - origin[axis]) / direction[axis];
            let b = (hi[axis] - origin[axis]) / direction[axis];
            entry = max(entry, min(a, b));
            exit = min(exit, max(a, b));
            if (entry > exit) { return false; }
        }
    }
    return true;
}

fn triangle_distance(origin: vec3f, direction: vec3f, triangle: u32) -> f32 {
    let address = scene[TRIANGLES] + 9u * triangle;
    let e1 = vec_at(address + 3u);
    let e2 = vec_at(address + 6u);
    let h = cross(direction, e2);
    let det = dot(e1, h);
    if (det == 0.0) { return FLT_MAX; }
    let relative = origin - vec_at(address);
    let inv = 1.0 / det;
    let u = dot(relative, h) * inv;
    if (u < -1e-7 || u > 1.0000001) { return FLT_MAX; }
    let q = cross(relative, e1);
    let v = dot(direction, q) * inv;
    if (v < -1e-7 || u + v > 1.0000001) { return FLT_MAX; }
    return dot(e2, q) * inv;
}

fn trace(origin: vec3f, direction: vec3f, near: f32, far: f32, any_hit: bool) -> Hit {
    var hit = Hit(far, -1);
    var node = 0u;
    while (node < scene[NODE_COUNT]) {
        let address = scene[LINKS] + node * 4u;
        let escape = scene[address + 3u];
        if (!crosses_box(origin, direction, node, near, hit.distance)) {
            node = escape;
            continue;
        }
        if (scene[address + 2u] == 0xffffffffu) {
            for (var triangle = scene[address]; triangle < scene[address + 1u]; triangle++) {
                let distance = triangle_distance(origin, direction, triangle);
                if (distance > near && distance < hit.distance) {
                    hit = Hit(distance, i32(triangle));
                    if (any_hit) { return hit; }
                }
            }
        }
        node++;
    }
    return hit;
}

fn occluded(start: vec3f, end: vec3f) -> bool {
    let direction = end - start;
    let distance = length(direction);
    let bias = scf(BIAS);
    if (distance <= bias) { return false; }
    let epsilon = 0.5 * bias / distance;
    return trace(start, direction, epsilon, 1.0 - epsilon, true).triangle >= 0;
}

struct Light {
    origin: vec3f,
    kind: u32,
    direction: vec3f,
    outer: f32,
    softness: f32,
    range: f32,
    inverse_range_squared: f32,
    radius_squared: f32,
    normalization: f32,
}

fn light_at(index: u32) -> Light {
    let i = index * ${poseStride}u;
    return Light(vec3f(lights[i], lights[i + 1u], lights[i + 2u]), u32(lights[i + 3u]),
        vec3f(lights[i + 4u], lights[i + 5u], lights[i + 6u]), lights[i + 7u], lights[i + 8u],
        lights[i + 9u], lights[i + 10u], lights[i + 11u], lights[i + 12u]);
}

fn spot_density(light: Light) -> f32 {
    let solid_angle = TWO_PI * (1.0 - light.outer);
    if (light.kind != 1u || solid_angle <= 1e-8) { return 0.0; }
    return f32(scene[SPOT_RAYS]) / solid_angle;
}

fn cone_weight(cosine: f32, outer: f32, softness: f32) -> f32 {
    if (cosine <= outer) { return 0.0; }
    let inner = (1.0 - softness) * max(cosine, 0.01) + softness;
    let t = min(1.0, (cosine - outer) / max(0.001, inner - outer));
    return t * t;
}

fn sampled_beam(axis: vec3f, axial: f32, index: u32) -> vec3f {
    // Same rotation as spotTangent in geometry-guide.mjs, including vertical beams.
    let horizontal = dot(axis.xz, axis.xz);
    var scale = 0.0;
    if (axis.y <= 0.0) { scale = 1.0 / (1.0 - axis.y); }
    else if (horizontal > 0.0) { scale = (1.0 + axis.y) / horizontal; }
    let tangent = vec3f(scale * axis.x * axis.x - 1.0, -axis.x, scale * axis.x * axis.z);
    let bitangent = cross(axis, tangent);
    let radial = sqrt(max(0.0, 1.0 - axial * axial));
    let angle = f32(reverseBits(index)) * 2.3283064365386963e-10 * TWO_PI;
    return axis * axial + tangent * (radial * cos(angle)) + bitangent * (radial * sin(angle));
}

// The first intersection and BRDF terms are shared by all probes receiving this cone sample.
@compute @workgroup_size(${workgroupSize})
fn sample_spot(@builtin(global_invocation_id) id: vec3u) {
    let ray_count = scene[SPOT_RAYS];
    if (id.x >= ray_count) { return; }
    let address = (id.y * ray_count + id.x) * ${spotStride}u;
    spots[address + 9u] = 0.0;
    let light = light_at(id.y);
    let density = spot_density(light);
    if (density <= 0.0 || light.range <= 0.0) { return; }
    let axial = 1.0 - (1.0 - light.outer) * (f32(id.x) + 0.5) / f32(ray_count);
    let beam = sampled_beam(light.direction, axial, id.x + 1u);
    let hit = trace(light.origin, beam, scf(BIAS) * 0.5, light.range, false);
    if (hit.triangle < 0) { return; }
    let material = scene[MATERIALS] + 7u * u32(hit.triangle);
    var normal = vec_at(material);
    if (dot(normal, beam) >= 0.0) {
        if (scf(material + 6u) == 0.0) { return; }
        normal = -normal;
    }
    let d2 = hit.distance * hit.distance;
    let fraction = d2 * light.inverse_range_squared;
    let fade = 1.0 - fraction * fraction;
    let scale = PI_INV * light.normalization * cone_weight(axial, light.outer, light.softness)
        * fade * fade * d2 / (d2 + light.radius_squared) / density;
    let surface = light.origin + hit.distance * beam + scf(BIAS) * normal;
    let albedo = vec_at(material + 3u);
    for (var channel = 0u; channel < 3u; channel++) {
        spots[address + channel] = surface[channel];
        spots[address + 3u + channel] = normal[channel];
        spots[address + 6u + channel] = albedo[channel];
    }
    spots[address + 9u] = scale;
    spots[address + 10u] = -dot(normal, beam);
    spots[address + 11u] = d2;
}

struct MIS { path_weight: f32, spot_weight: f32, direction: vec3f }
fn spot_mis(surface: vec3f, normal: vec3f, probe: vec3f, light_density: f32, light_facing: f32, light_d2: f32) -> MIS {
    let delta = surface - probe;
    let d2 = dot(delta, delta);
    if (d2 <= 1e-8) { return MIS(1.0, 0.0, vec3f(0.0)); }
    let direction = delta / sqrt(d2);
    let facing = -dot(direction, normal);
    if (facing <= 0.0) { return MIS(1.0, 0.0, direction); }
    let projected_area = facing / d2;
    let from_probe = f32(scene[RAYS_PER_PROBE]) / FOUR_PI * projected_area;
    let from_light = light_density * light_facing / light_d2;
    let total = from_probe + from_light;
    return MIS(from_probe / total, projected_area * from_light / total, direction);
}

fn evaluate_basis(direction: vec3f) -> array<f32, 9> {
    let x = direction.x;
    let y = direction.y;
    let z = direction.z;
    return array<f32, 9>(0.282095, 0.488603 * y, 0.488603 * z, 0.488603 * x, 1.09255 * y * x,
        1.09255 * y * z, 0.946175 * (z * z - 1.0 / 3.0), 1.09255 * z * x, 0.546274 * (x * x - y * y));
}

fn path_illumination(vertex: u32, light: Light, probe: vec3f, density: f32) -> f32 {
    let point = vec_at(vertex);
    let normal = vec_at(vertex + 3u);
    if (light.kind == 2u) {
        let facing = dot(normal, light.direction);
        if (facing <= 0.0 || occluded(point, point + light.direction * scf(RAY_LENGTH))) { return 0.0; }
        return facing * PI_INV;
    }
    let delta = light.origin - point;
    let facing = dot(normal, delta);
    let d2 = dot(delta, delta);
    let fraction = d2 * light.inverse_range_squared;
    if (facing <= 0.0 || d2 <= 1e-7 || fraction >= 1.0) { return 0.0; }
    let distance = sqrt(d2);
    var angular = 1.0;
    if (light.kind == 1u) { angular = light.normalization * cone_weight(-dot(light.direction, delta) / distance, light.outer, light.softness); }
    if (angular <= 0.0 || occluded(point, light.origin)) { return 0.0; }
    let fade = 1.0 - fraction * fraction;
    var scale = PI_INV * angular * fade * fade * facing / (distance * (d2 + light.radius_squared));
    if (density > 0.0 && scf(vertex + 10u) == 0.0) {
        scale *= spot_mis(point, normal, probe, density, facing / distance, d2).path_weight;
    }
    return scale;
}

@compute @workgroup_size(${workgroupSize})
fn accumulate(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
    let probe = vec_at(scene[POS] + group.x * 3u);
    let light = light_at(group.y);
    let density = spot_density(light);
    var coefficients: array<vec3f, 9>;
    if (light.kind == 2u || light.range > 0.0) {
        if (density > 0.0) {
            let count = scene[SPOT_RAYS];
            for (var ray = lane; ray < count; ray += GROUP_SIZE) {
                let i = (group.y * count + ray) * ${spotStride}u;
                let spot_scale = spots[i + 9u];
                if (spot_scale <= 0.0) { continue; }
                let surface = vec3f(spots[i], spots[i + 1u], spots[i + 2u]);
                let normal = vec3f(spots[i + 3u], spots[i + 4u], spots[i + 5u]);
                let mis = spot_mis(surface, normal, probe, density, spots[i + 10u], spots[i + 11u]);
                if (mis.spot_weight <= 0.0 || occluded(surface, probe)) { continue; }
                let radiance = vec3f(spots[i + 6u], spots[i + 7u], spots[i + 8u]) * (spot_scale * mis.spot_weight);
                let basis = evaluate_basis(mis.direction);
                for (var sh = 0u; sh < 9u; sh++) { coefficients[sh] += radiance * basis[sh]; }
            }
        }
        let start = scene[scene[OFFSETS] + group.x];
        let end = scene[scene[OFFSETS] + group.x + 1u];
        for (var offset = start + lane * 11u; offset < end; offset += GROUP_SIZE * 11u) {
            let vertex = scene[PATHS] + offset;
            let illumination = path_illumination(vertex, light, probe, density);
            if (illumination <= 0.0) { continue; }
            let radiance = vec_at(vertex + 6u) * illumination;
            let basis = scene[WEIGHTS] + u32(scf(vertex + 9u));
            for (var sh = 0u; sh < 9u; sh++) { coefficients[sh] += radiance * scf(basis + sh); }
        }
    }
    for (var sh = 0u; sh < 9u; sh++) { reductions[sh * GROUP_SIZE + lane] = vec4f(coefficients[sh], 0.0); }
    for (var stride = GROUP_SIZE / 2u; stride > 0u; stride /= 2u) {
        workgroupBarrier();
        if (lane < stride) {
            for (var sh = 0u; sh < 9u; sh++) {
                let address = sh * GROUP_SIZE + lane;
                reductions[address] += reductions[address + stride];
            }
        }
    }
    if (lane == 0u) {
        let base = (group.y * scene[PROBE_COUNT] + group.x) * 27u;
        for (var sh = 0u; sh < 9u; sh++) {
            let value = reductions[sh * GROUP_SIZE].xyz;
            output[base + sh * 3u] = value.x;
            output[base + sh * 3u + 1u] = value.y;
            output[base + sh * 3u + 2u] = value.z;
        }
    }
}
`;

function packScene (data: ProbeGeometryGPUData, storageLimit: number): Uint32Array {
    const { bounds, offsets, links, paths, positions, weights, triangles, materials, surfaceBias, raysPerProbe, spotRays } = data;
    const nodeCount = bounds.length / 6;
    const probeCount = positions.length / 3;
    const triangleCount = triangles.length / 9;
    if (![nodeCount, probeCount, triangleCount].every((count) => Number.isSafeInteger(count) && count > 0)
        || links.length !== nodeCount * 4 || materials.length !== triangleCount * 7 || paths.length % 11
        || offsets.length !== probeCount + 1 || offsets[0] !== 0 || offsets[probeCount] !== paths.length
        || !Number.isInteger(spotRays) || spotRays < 12 || spotRays > 256
        || !Number.isInteger(raysPerProbe) || raysPerProbe < 12 || raysPerProbe > 512
        || weights.length !== raysPerProbe * basisCount || !(surfaceBias > 0 && Number.isFinite(surfaceBias))) {
        throw new RangeError('Geometry WebGPU data has an invalid layout.');
    }
    const headerLength = 14;
    const words = headerLength + [positions, paths, offsets, weights, bounds, links, triangles, materials]
        .reduce((sum, array) => sum + array.length, 0);
    if (words * Uint32Array.BYTES_PER_ELEMENT > storageLimit) throw new RangeError('Geometry WebGPU data exceeds the storage buffer limit.');
    if (offsets.some((offset, index) => offset % 11 !== 0 || (index > 0 && offset < offsets[index - 1]))) {
        throw new RangeError('Geometry WebGPU path offsets must be ordered and aligned to the vertex stride.');
    }
    const maximumCoordinate = Math.max(...bounds.subarray(0, 6).map(Math.abs));
    if (!Number.isFinite(maximumCoordinate) || maximumCoordinate * 2 ** -23 > surfaceBias * 0.25) {
        throw new RangeError('Geometry WebGPU requires enough float32 world-space precision for the surface bias.');
    }
    const threadedLinks = new Uint32Array(links.length);
    threadedLinks[3] = nodeCount;
    for (let node = 0; node < nodeCount; ++node) {
        const address = node * 4;
        const left = links[address + 2];
        const right = links[address + 3];
        const escape = threadedLinks[address + 3];
        if (escape <= node || (left >= 0 && (left !== node + 1 || !(right > left && right < escape)))
            || (left < 0 && (right >= 0 || links[address] < 0 || links[address + 1] > triangleCount || links[address] >= links[address + 1]))) {
            throw new RangeError('Geometry WebGPU expected a pre-order BVH.');
        }
        threadedLinks[address] = links[address];
        threadedLinks[address + 1] = links[address + 1];
        threadedLinks[address + 2] = left >= 0 ? left : 0xffffffff;
        if (left >= 0) {
            threadedLinks[left * 4 + 3] = right;
            threadedLinks[right * 4 + 3] = escape;
        }
    }
    const arrays = [positions, paths, offsets, weights, bounds, threadedLinks, triangles, materials];
    const packed = new Uint32Array(words);
    packed.set([nodeCount, probeCount, raysPerProbe, spotRays], 8);
    const header = new Float32Array(packed.buffer, 0, headerLength);
    header[12] = surfaceBias;
    header[13] = Math.hypot(bounds[3] - bounds[0], bounds[4] - bounds[1], bounds[5] - bounds[2]) + surfaceBias * 2;
    let address = headerLength;
    arrays.forEach((array, index) => {
        packed[index] = address;
        packed.set(new Uint32Array(array.buffer, array.byteOffset, array.length), address);
        address += array.length;
    });
    return packed;
}

function encodeLight (lights: Float32Array, pose: ProbeGeometryPose, index: number): void {
    const { kind, input, range = Infinity } = pose;
    const spot = kind === 'spot';
    const directional = kind === 'directional';
    if ((!spot && !directional && kind !== 'omni') || input.length !== (spot ? 8 : 3)
        || !input.every((value) => Number.isFinite(value) && Math.abs(value) <= floatMax)
        || !(Number.isFinite(range) || range === Infinity)) {
        throw new RangeError('Geometry WebGPU light pose is invalid.');
    }
    const address = index * poseStride;
    lights[address] = input[0];
    lights[address + 1] = input[1];
    lights[address + 2] = input[2];
    lights[address + 3] = spot ? 1 : directional ? 2 : 0;
    if (spot || directional) {
        const [x, y, z] = spot ? input.slice(3, 6) : input;
        const length = Math.hypot(x, y, z);
        if (!(length > 1e-8)) throw new RangeError('Geometry WebGPU requires a nonzero light direction.');
        const scale = (spot ? 1 : -1) / length;
        lights[address + 4] = scale * x;
        lights[address + 5] = scale * y;
        lights[address + 6] = scale * z;
    }
    lights[address + 7] = spot ? Math.max(-1, Math.min(1, input[6])) : 0;
    lights[address + 8] = spot ? Math.max(0, Math.min(1, input[7])) : 0;
    lights[address + 9] = Math.max(-floatMax, Math.min(floatMax, range));
    lights[address + 10] = Math.min(floatMax, 1 / (range * range));
    const aperture = spot ? pose.aperture : undefined;
    lights[address + 11] = aperture?.radiusSquared ?? 0.18 ** 2;
    lights[address + 12] = aperture?.normalization ?? 1;
}

function pushSubmissionScopes (gpu: GPUDevice): void {
    gpu.pushErrorScope('internal');
    gpu.pushErrorScope('out-of-memory');
    gpu.pushErrorScope('validation');
}

async function popSubmissionScopes (gpu: GPUDevice): Promise<GPUError | null> {
    // Pop before awaiting so normal Cocos rendering retains its own validation handling.
    const [validation, memory, internal] = await Promise.all([gpu.popErrorScope(), gpu.popErrorScope(), gpu.popErrorScope()]);
    return memory ?? validation ?? internal;
}

async function scoped<T> (gpu: GPUDevice, perform: () => T | Promise<T>): Promise<T> {
    pushSubmissionScopes(gpu);
    let result: Promise<T>;
    try {
        result = Promise.resolve(perform());
    } catch (error) {
        result = Promise.reject(error);
    }
    const [value, error] = await Promise.all([result, popSubmissionScopes(gpu)]);
    if (error) throw new Error(error.message);
    return value;
}

/** Solve the same cached paths as the Worker on the active Cocos WebGPU device. */
export async function createWebGPUProbeGeometry (data: ProbeGeometryGPUData): Promise<ProbeGeometryGPUBackend> {
    const device = deviceManager.gfxDevice;
    const gpu = (device as unknown as { nativeDevice?: GPUDevice | null })?.nativeDevice;
    if (!gpu || device.gfxAPI !== API.WEBGPU) throw new Error('Geometry probe compute requires the active WebGPU device.');
    const { spotRays } = data;
    const probeCount = data.positions.length / 3;
    const width = probeCount * probeStride;
    const storageLimit = Math.min(gpu.limits.maxStorageBufferBindingSize, gpu.limits.maxBufferSize);
    const maxWorkgroups = gpu.limits.maxComputeWorkgroupsPerDimension;
    if (probeCount > maxWorkgroups || Math.ceil(spotRays / workgroupSize) > maxWorkgroups
        || gpu.limits.maxStorageBuffersPerShaderStage < 4 || gpu.limits.maxComputeInvocationsPerWorkgroup < workgroupSize
        || gpu.limits.maxComputeWorkgroupSizeX < workgroupSize || gpu.limits.maxComputeWorkgroupStorageSize < workgroupSize * basisCount * 16) {
        throw new Error('Geometry probe compute exceeds the WebGPU device limits.');
    }
    const pack = packScene(data, storageLimit);
    const { layout, sample, accumulate } = await scoped(gpu, async () => {
        const layout = gpu.createBindGroupLayout({ entries: [0, 1, 2, 3].map((binding) => ({
            binding,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: binding < 2 ? 'read-only-storage' : 'storage' },
        })) });
        const pipelineLayout = gpu.createPipelineLayout({ bindGroupLayouts: [layout] });
        const module = gpu.createShaderModule({ label: 'Geometry probe WebGPU solver', code: source });
        const compile = (entryPoint: string): Promise<GPUComputePipeline> | GPUComputePipeline => {
            const descriptor = { label: `Geometry probe ${entryPoint}`, layout: pipelineLayout, compute: { module, entryPoint } };
            return gpu.createComputePipelineAsync ? gpu.createComputePipelineAsync(descriptor) : gpu.createComputePipeline(descriptor);
        };
        const [sample, accumulate] = await Promise.all([compile('sample_spot'), compile('accumulate')]);
        return { layout, sample, accumulate };
    });
    let createdScene: GPUBuffer | undefined;
    const scene = await scoped(gpu, () => {
        createdScene = gpu.createBuffer({
            label: 'Geometry probe scene', size: pack.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        gpu.queue.writeBuffer(createdScene, 0, pack);
        return createdScene;
    }).catch((error: unknown) => {
        createdScene?.destroy();
        throw error;
    });
    const health = getDeviceHealth(gpu);
    let closed = false;
    let residentFailure: Error | undefined;
    const slots = new Set<ResidentSlot>();

    const validate = (poses: readonly ProbeGeometryPose[]): void => {
        if (closed) throw new Error('The Geometry WebGPU solver was disposed.');
        const bytes = poses.length * 4 * Math.max(poseStride, width, spotStride * spotRays);
        if (poses.length > maxBatch || poses.length > maxWorkgroups || bytes > storageLimit) {
            throw new RangeError('Geometry probe light batch exceeds WebGPU device limits.');
        }
    };
    const allocateBuffers = (capacity: number): GeometryBuffers => {
        const all: GPUBuffer[] = [];
        const allocate = (label: string, stride: number, usage: GPUBufferUsageFlags): GPUBuffer => {
            const buffer = gpu.createBuffer({ label, size: capacity * stride * 4, usage });
            all.push(buffer);
            return buffer;
        };
        const destroy = (): void => { all.forEach((buffer) => buffer.destroy()); };
        try {
            const input = allocate('Geometry probe lights', poseStride, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
            const spots = allocate('Geometry probe spot samples', spotRays * spotStride, GPUBufferUsage.STORAGE);
            const output = allocate('Geometry probe coefficients', width, GPUBufferUsage.STORAGE);
            const bindGroup = gpu.createBindGroup({
                layout,
                entries: [scene, input, spots, output].map((buffer, binding) => ({ binding, resource: { buffer } })),
            });
            return { input, output, bindGroup, capacity, destroy };
        } catch (error) {
            destroy();
            throw error;
        }
    };
    const submit = (buffers: GeometryBuffers, poses: readonly ProbeGeometryPose[], lights: Float32Array): void => {
        const { input, bindGroup } = buffers;
        gpu.queue.writeBuffer(input, 0, lights);
        const encoder = gpu.createCommandEncoder({ label: 'Geometry probe lighting' });
        const pass = encoder.beginComputePass();
        pass.setBindGroup(0, bindGroup);
        if (poses.some(({ kind }) => kind === 'spot')) {
            pass.setPipeline(sample);
            pass.dispatchWorkgroups(Math.ceil(spotRays / workgroupSize), poses.length);
        }
        pass.setPipeline(accumulate);
        pass.dispatchWorkgroups(probeCount, poses.length);
        pass.end();
        gpu.queue.submit([encoder.finish()]);
    };
    const destroySlot = (slot: ResidentSlot): void => {
        if (slots.delete(slot)) slot.buffers.destroy();
    };
    const evaluateResident = async (
        poses: readonly ProbeGeometryPose[],
        onFailure?: (error: Error) => void,
    ): Promise<ProbeGeometryResidentResult> => {
        validate(poses);
        if (health.error) throw health.error;
        if (residentFailure) throw residentFailure;
        const lightCount = poses.length;
        if (!lightCount) throw new RangeError('Geometry probe resident evaluation requires at least one light.');
        const lights = new Float32Array(lightCount * poseStride);
        poses.forEach((pose, index) => encodeLight(lights, pose, index));
        let slot = Array.from(slots).find((candidate) => !candidate.leased && candidate.buffers.capacity >= lightCount);
        if (slot) {
            slot.leased = true;
            const report = (error: unknown): void => {
                if (closed || residentFailure) return;
                residentFailure = new Error(`Geometry probe WebGPU dispatch failed: ${error instanceof Error ? error.message : String(error)}`);
                onFailure?.(residentFailure);
            };
            pushSubmissionScopes(gpu);
            try {
                // The GPU consumer submits to the same queue immediately. Validation still
                // runs asynchronously and can switch future updates to the Worker.
                submit(slot.buffers, poses, lights);
            } catch (error) {
                destroySlot(slot);
                throw error;
            } finally {
                popSubmissionScopes(gpu).then((error) => {
                    if (error) report(error.message);
                }, report);
            }
        } else {
            const spare = Array.from(slots).find((candidate) => !candidate.leased);
            if (spare) destroySlot(spare);
            if (slots.size >= maxResidentSlots) throw new Error('Geometry probe resident outputs are still in use.');
            try {
                await scoped(gpu, () => {
                    const buffers = allocateBuffers(lightCount);
                    slot = { buffers, leased: true };
                    slots.add(slot);
                    submit(buffers, poses, lights);
                });
                if (closed) throw new Error('The Geometry WebGPU solver was disposed.');
                if (health.error) throw health.error;
            } catch (error) {
                if (slot) destroySlot(slot);
                throw error;
            }
        }
        const leasedSlot = slot!;
        let released = false;
        return {
            device: gpu,
            buffer: leasedSlot.buffers.output,
            probeCount,
            lightCount,
            release (): void {
                if (released) return;
                released = true;
                if (closed) destroySlot(leasedSlot);
                else leasedSlot.leased = false;
            },
        };
    };
    return {
        backend: 'webgpu-resident',
        evaluateResident,
        destroy (): void {
            if (closed) return;
            closed = true;
            for (const slot of slots) if (!slot.leased) destroySlot(slot);
            scene.destroy();
        },
    };
}
