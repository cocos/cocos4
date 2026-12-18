import type { Buffer } from '../../../gfx/base/buffer';
import type { WebGPUBuffer } from '../../../gfx/webgpu/webgpu-buffer';
import { UBOSHEnum } from '../../../rendering/define';
import { RenderScene } from '../../../render-scene/core/render-scene';
import type { RuntimeProbeWeights } from '../../visibility/probe-visibility';

const coefficientCount = 27;
const receiverStride = 12;
const groupSize = 64;

const mixShader = `
@group(0) @binding(0) var<storage, read> radiance: array<f32>;
@group(0) @binding(1) var<storage, read> tints: array<vec4f>;
@group(0) @binding(2) var<uniform> counts: vec4u;
@group(0) @binding(3) var<storage, read_write> irradiance: array<f32>;

@compute @workgroup_size(${groupSize})
fn main(@builtin(global_invocation_id) id: vec3u) {
    let index = id.x;
    if (index >= counts.x) { return; }
    let band = (index / 3u) % 9u;
    let gain = select(select(0.7853981634, 2.0943951024, band < 4u), 3.1415926536, band == 0u);
    var sum = 0.0;
    for (var light = 0u; light < counts.y; light++) {
        sum += radiance[light * counts.x + index] * gain * tints[light][index % 3u];
    }
    irradiance[index] = sum;
}`;

const packShader = `
struct Receiver {
    indices: vec4u,
    weights: vec4f,
    // L1 reduction, L2 reduction, sample flag for the centre UBO, reserved.
    params: vec4f,
};
@group(0) @binding(0) var<storage, read> irradiance: array<f32>;
@group(0) @binding(1) var<storage, read> receivers: array<Receiver>;
@group(0) @binding(2) var<storage, read_write> packed: array<f32>;

fn sample(receiver: Receiver, band: u32, channel: u32) -> f32 {
    let address = band * 3u + channel;
    let components = vec4f(irradiance[receiver.indices.x * 27u + address], irradiance[receiver.indices.y * 27u + address],
        irradiance[receiver.indices.z * 27u + address], irradiance[receiver.indices.w * 27u + address]);
    let ringing = select(select(receiver.params.y, receiver.params.x, band < 4u), 1.0, band == 0u);
    return dot(components, receiver.weights) * ringing;
}

@compute @workgroup_size(${groupSize})
fn main(@builtin(global_invocation_id) id: vec3u) {
    let index = id.x;
    if (index >= arrayLength(&receivers)) { return; }
    let receiver = receivers[index];
    let base = index * 28u;
    for (var channel = 0u; channel < 3u; channel++) {
        let linear = base + channel * 4u;
        let quadratic = base + 12u + channel * 4u;
        let bandSix = sample(receiver, 6u, channel) * 0.301177;
        packed[linear] = sample(receiver, 3u, channel) * 0.155527;
        packed[linear + 1u] = sample(receiver, 1u, channel) * 0.155527;
        packed[linear + 2u] = sample(receiver, 2u, channel) * 0.155527;
        packed[linear + 3u] = sample(receiver, 0u, channel) * 0.0897936 - bandSix / 3.0;
        packed[quadratic] = sample(receiver, 4u, channel) * 0.347769;
        packed[quadratic + 1u] = sample(receiver, 5u, channel) * 0.347769;
        packed[quadratic + 2u] = bandSix;
        packed[quadratic + 3u] = sample(receiver, 7u, channel) * 0.347769;
        packed[base + 24u + channel] = sample(receiver, 8u, channel) * 0.173884;
    }
    packed[base + 27u] = receiver.params.z;
}`;

export interface RuntimeProbeGPUReceiverRange {
    readonly offset: number;
    readonly samples: readonly (RuntimeProbeWeights | null)[];
    readonly centre?: boolean;
}

interface Target {
    readonly native: GPUBuffer;
    readonly offset: number;
    readonly ranges: readonly RuntimeProbeGPUReceiverRange[];
    readonly reduceRinging: number;
}

interface CopyRange {
    readonly native: GPUBuffer;
    readonly offset: number;
    readonly first: number;
    readonly size: number;
}

const pending = new Set<RuntimeProbeGPUCoefficients>();
const deviceFields = new WeakMap<GPUDevice, Set<RuntimeProbeGPUCoefficients>>();
let liveFields = 0;

/** @engineInternal Submit packed coefficients after scene receivers have registered their current weights. */
export function flushRuntimeProbeGPUCoefficients (): void {
    for (const field of pending) field.flush();
}

/** @engineInternal Cocos receiver UBOs are updated on the rendering queue without downloading solved SH. */
export class RuntimeProbeGPUCoefficients {
    private readonly targets = new Map<Buffer, Target>();
    private copies: CopyRange[] = [];
    private readonly irradiance: GPUBuffer;
    private readonly parameters: GPUBuffer;
    private receiverBuffer: GPUBuffer | null = null;
    private packed: GPUBuffer | null = null;
    private tintBuffer: GPUBuffer | null = null;
    private source: GPUBuffer | null = null;
    private tints = new Float32Array();
    private sourceDirty = false;
    private layoutDirty = true;
    private closed = false;
    private sampleCount = 0;
    private readonly state = { publishes: 0, submissions: 0, copies: 0, samples: 0, bytes: 0, targets: 0, encodeMilliseconds: 0 };

    public static async create (device: GPUDevice, probeCount: number, onError: (reason: Error) => void): Promise<RuntimeProbeGPUCoefficients> {
        if (!Number.isInteger(probeCount) || probeCount <= 0 || probeCount > 128) {
            throw new RangeError('GPU runtime probes require a supported probe count.');
        }
        const [mix, pack] = await Promise.all([
            device.createComputePipelineAsync({
                layout: 'auto',
                compute: { module: device.createShaderModule({ code: mixShader }), entryPoint: 'main' },
                label: 'Runtime probe light accumulation',
            }),
            device.createComputePipelineAsync({
                layout: 'auto',
                compute: { module: device.createShaderModule({ code: packShader }), entryPoint: 'main' },
                label: 'Runtime probe receiver packing',
            }),
        ]);
        device.pushErrorScope('validation');
        device.pushErrorScope('out-of-memory');
        let field: RuntimeProbeGPUCoefficients | undefined;
        let errors: (GPUError | null)[];
        try {
            field = new RuntimeProbeGPUCoefficients(device, probeCount, mix, pack, onError);
        } finally {
            errors = await Promise.all([device.popErrorScope(), device.popErrorScope()]);
        }
        const error = errors.find(Boolean);
        if (error || field.closed) {
            field.destroy();
            throw new Error(`GPU runtime probe publication initialization failed: ${error?.message ?? 'device lost'}`);
        }
        return field;
    }

    private constructor (
        private readonly device: GPUDevice,
        private readonly probeCount: number,
        private readonly mix: GPUComputePipeline,
        private readonly pack: GPUComputePipeline,
        private readonly onError: (reason: Error) => void,
    ) {
        this.irradiance = device.createBuffer({
            size: probeCount * coefficientCount * 4,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
            label: 'Runtime probe combined irradiance',
        });
        try {
            this.parameters = device.createBuffer({
                size: 16,
                usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
                label: 'Runtime probe light counts',
            });
        } catch (error) {
            this.irradiance.destroy();
            throw error;
        }
        ++liveFields;
        RenderScene.flushRuntimeProbeGPU = flushRuntimeProbeGPUCoefficients;
        let fields = deviceFields.get(device);
        if (!fields) {
            fields = new Set();
            const observed = fields;
            deviceFields.set(device, fields);
            const notify = (error: Error): void => {
                for (const field of observed) field.fail(error);
            };
            device.lost.then((info) => { notify(new Error(`GPU runtime probe publication lost its device: ${info.message}`)); }, notify);
        }
        fields.add(this);
    }

    public get statistics (): Readonly<typeof this.state> { return this.state; }

    /** The caller keeps this GPU result alive until the next publication. */
    public publish (radiance: GPUBuffer | null, tints: Float32Array): void {
        if (this.closed) return;
        if (tints.length % 4 !== 0 || !tints.every(Number.isFinite) || (tints.length > 0 && (!radiance
            || !(radiance.usage & GPUBufferUsage.STORAGE) || radiance.size < tints.length * this.probeCount * coefficientCount))) {
            throw new Error('Invalid GPU runtime probe radiance or light tints.');
        }
        this.source = radiance;
        this.tints = tints.slice();
        this.sourceDirty = true;
        ++this.state.publishes;
        pending.add(this);
    }

    public setTarget (buffer: Buffer, ranges: readonly RuntimeProbeGPUReceiverRange[], reduceRinging: number): void {
        if (this.closed) return;
        const target = (buffer as WebGPUBuffer).gpuBuffer;
        if (!target?.gpuBuffer || !(target.gpuBuffer.usage & GPUBufferUsage.COPY_DST) || target.gpuOffset % 4 !== 0
            || target.gpuOffset < 0 || target.gpuOffset + buffer.size > target.gpuBuffer.size) {
            this.fail(new Error('GPU runtime probe receiver needs a valid native COPY_DST uniform range.'));
            return;
        }
        let previousEnd = 0;
        for (const { offset, samples } of ranges) {
            const end = offset + samples.length * UBOSHEnum.COUNT;
            if (!Number.isInteger(offset) || offset < previousEnd || end * 4 > buffer.size
                || samples.some((sample) => sample && (sample.indices.length !== sample.weights.length || sample.indices.length > 4
                    || sample.indices.some((index) => !Number.isInteger(index) || index < 0 || index >= this.probeCount)
                    || !sample.weights.every(Number.isFinite)))) {
                this.fail(new Error('GPU runtime probe receiver ranges or interpolation weights are invalid.'));
                return;
            }
            previousEnd = end;
        }
        this.targets.set(buffer, { native: target.gpuBuffer, offset: target.gpuOffset, ranges, reduceRinging });
        this.layoutDirty = true;
        pending.add(this);
    }

    public removeTarget (buffer: Buffer): void {
        if (!this.targets.delete(buffer)) return;
        this.layoutDirty = true;
        pending.add(this);
    }

    public requireCPU (reason: string): void {
        this.fail(new Error(reason));
    }

    public flush (): void {
        pending.delete(this);
        if (this.closed || !this.targets.size || (!this.sourceDirty && !this.layoutDirty)) return;
        const started = performance.now();
        this.device.pushErrorScope('validation');
        this.device.pushErrorScope('out-of-memory');
        try {
            if (this.layoutDirty) this.updateReceivers();
            if (!this.sampleCount || !this.receiverBuffer || !this.packed) return;
            const commands = this.device.createCommandEncoder({ label: 'Runtime probe SH publication' });
            if (this.sourceDirty) this.accumulateLights(commands);
            const pass = commands.beginComputePass();
            pass.setPipeline(this.pack);
            pass.setBindGroup(0, this.device.createBindGroup({ layout: this.pack.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: { buffer: this.irradiance } },
                    { binding: 1, resource: { buffer: this.receiverBuffer, size: this.sampleCount * receiverStride * 4 } },
                    { binding: 2, resource: { buffer: this.packed } },
                ] }));
            pass.dispatchWorkgroups(Math.ceil(this.sampleCount / groupSize));
            pass.end();
            for (const { native, offset, first, size } of this.copies) {
                commands.copyBufferToBuffer(this.packed, first * UBOSHEnum.SIZE, native, offset, size);
            }
            this.device.queue.submit([commands.finish()]);
            this.sourceDirty = false;
            this.layoutDirty = false;
            ++this.state.submissions;
            this.state.copies = this.copies.length;
            this.state.samples = this.sampleCount;
            this.state.targets = this.targets.size;
            this.state.bytes = this.sampleCount * UBOSHEnum.SIZE;
            this.state.encodeMilliseconds = performance.now() - started;
        } catch (error) {
            this.fail(error instanceof Error ? error : new Error(String(error)));
        } finally {
            Promise.all([this.device.popErrorScope(), this.device.popErrorScope()]).then((errors) => {
                const error = errors.find(Boolean);
                if (error) this.fail(new Error(`GPU runtime probe publication failed: ${error.message}`));
            }, (error: Error) => { this.fail(error); });
        }
    }

    public destroy (): void {
        if (this.closed) return;
        this.closed = true;
        pending.delete(this);
        deviceFields.get(this.device)?.delete(this);
        if (--liveFields === 0) RenderScene.flushRuntimeProbeGPU = null;
        this.targets.clear();
        this.copies.length = 0;
        this.source = null;
        this.irradiance.destroy();
        this.parameters.destroy();
        this.receiverBuffer?.destroy();
        this.packed?.destroy();
        this.tintBuffer?.destroy();
    }

    private fail (error: Error): void {
        if (this.closed) return;
        this.destroy();
        this.onError(error);
    }

    private ensureBuffer (existing: GPUBuffer | null, size: number, usage: number): GPUBuffer {
        if (existing && existing.size >= size) return existing;
        if (size > this.device.limits.maxStorageBufferBindingSize || size > this.device.limits.maxBufferSize) {
            throw new Error('GPU runtime probe receivers exceed storage buffer limits.');
        }
        const next = this.device.createBuffer({ size, usage });
        existing?.destroy();
        return next;
    }

    private updateReceivers (): void {
        this.sampleCount = 0;
        this.copies = [];
        for (const { native, offset, ranges } of this.targets.values()) {
            for (const range of ranges) {
                if (!range.samples.length) continue;
                this.copies.push({ native, offset: offset + range.offset * 4, first: this.sampleCount, size: range.samples.length * UBOSHEnum.SIZE });
                this.sampleCount += range.samples.length;
            }
        }
        const workgroups = Math.ceil(this.sampleCount / groupSize);
        if (!workgroups || workgroups > this.device.limits.maxComputeWorkgroupsPerDimension) {
            if (workgroups) throw new Error('GPU runtime probe receiver dispatch exceeds compute limits.');
            return;
        }
        const data = new ArrayBuffer(this.sampleCount * receiverStride * 4);
        const integers = new Uint32Array(data);
        const floats = new Float32Array(data);
        let offset = 0;
        for (const { ranges, reduceRinging } of this.targets.values()) {
            for (const range of ranges) {
                for (const sample of range.samples) {
                    if (sample) {
                        integers.set(sample.indices, offset);
                        floats.set(sample.weights, offset + 4);
                        floats[offset + 10] = range.centre ? 1 : 0;
                    }
                    floats[offset + 8] = 1 / (1 + reduceRinging * 4);
                    floats[offset + 9] = 1 / (1 + reduceRinging * 36);
                    offset += receiverStride;
                }
            }
        }
        this.receiverBuffer = this.ensureBuffer(this.receiverBuffer, data.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
        this.packed = this.ensureBuffer(this.packed, this.sampleCount * UBOSHEnum.SIZE, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
        this.device.queue.writeBuffer(this.receiverBuffer, 0, data);
    }

    private accumulateLights (commands: GPUCommandEncoder): void {
        const { source, tints } = this;
        if (!source || !tints.length) {
            commands.clearBuffer(this.irradiance);
            return;
        }
        this.tintBuffer = this.ensureBuffer(this.tintBuffer, tints.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
        this.device.queue.writeBuffer(this.tintBuffer, 0, tints);
        const count = this.probeCount * coefficientCount;
        this.device.queue.writeBuffer(this.parameters, 0, new Uint32Array([count, tints.length / 4, 0, 0]));
        const pass = commands.beginComputePass();
        pass.setPipeline(this.mix);
        pass.setBindGroup(0, this.device.createBindGroup({ layout: this.mix.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: { buffer: source, size: count * tints.length } },
                { binding: 1, resource: { buffer: this.tintBuffer, size: tints.byteLength } },
                { binding: 2, resource: { buffer: this.parameters } },
                { binding: 3, resource: { buffer: this.irradiance } },
            ] }));
        pass.dispatchWorkgroups(Math.ceil(count / groupSize));
        pass.end();
    }
}
