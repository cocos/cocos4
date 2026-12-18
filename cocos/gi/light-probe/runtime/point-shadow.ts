import { warn } from '../../../core';
import { BufferInfo, BufferUsageBit, MemoryUsageBit } from '../../../gfx';
import type { Buffer, Device } from '../../../gfx';
import { UBONeuralPointShadow } from '../../../rendering/define';
import { ProbeGeometryGuideClient } from '../solvers/geometry-guide-client';
import { openProbeWorker } from './probe-worker';
import type { ProbePoint, ProbeSceneSnapshot } from './types';

export interface NeuralPointShadowPose {
    id: string;
    position: ProbePoint;
    range: number;
}

const updateInterval = 1000 / 30;

function samePose (a: NeuralPointShadowPose | null, b: NeuralPointShadowPose | null): boolean {
    if (!a || !b) return a === b;
    return a.id === b.id && a.range === b.range && a.position.every((value, i) => value === b.position[i]);
}

/** Publishes a single shared depth map per field and coalesces rapid point-light motion. */
export class NeuralPointShadow {
    private readonly bytes = new ArrayBuffer(UBONeuralPointShadow.SIZE);
    private readonly header = new Float32Array(this.bytes, 0, 4);
    private readonly depth = new Uint32Array(this.bytes, this.header.byteLength);
    private buffer: Buffer | null = null;
    private device: Device | null = null;
    private wanted: NeuralPointShadowPose | null = null;
    private published: NeuralPointShadowPose | null = null;
    private timer: ReturnType<typeof setTimeout> | null = null;
    private nextUpdate = 0;
    private pending = false;
    private unavailable = false;

    constructor (
        private readonly trace: (position: ProbePoint, range: number, resolution: number) => Promise<Uint16Array | null>,
        private readonly onUpdated: (pose: NeuralPointShadowPose | null, milliseconds: number) => void,
        private readonly close: () => void,
    ) {}

    public get available (): boolean { return !this.unavailable; }

    public getBuffer (device: Device): Buffer {
        if (this.device !== device || !this.buffer) {
            this.buffer?.destroy();
            this.device = device;
            this.buffer = device.createBuffer(new BufferInfo(
                BufferUsageBit.UNIFORM | BufferUsageBit.TRANSFER_DST,
                MemoryUsageBit.DEVICE,
                UBONeuralPointShadow.SIZE,
                UBONeuralPointShadow.SIZE,
            ));
            this.buffer.update(this.bytes);
        }
        return this.buffer;
    }

    public setLight (pose: NeuralPointShadowPose | null): void {
        if (this.unavailable || samePose(pose, this.wanted)) return;
        this.wanted = pose;
        if (this.published && (!pose || pose.id !== this.published.id || pose.range !== this.published.range)) this.clear();
        this.schedule();
    }

    public dispose (): void {
        if (this.timer !== null) clearTimeout(this.timer);
        this.timer = null;
        this.wanted = null;
        this.unavailable = true;
        this.buffer?.destroy();
        this.buffer = null;
        this.device = null;
        this.close();
    }

    private clear (): void {
        this.published = null;
        this.header[3] = 0;
        this.buffer?.update(this.bytes);
        this.onUpdated(null, 0);
    }

    private schedule (): void {
        if (this.unavailable || this.pending || this.timer !== null || !this.wanted || samePose(this.published, this.wanted)) return;
        const delay = this.nextUpdate - performance.now();
        if (delay <= 0) {
            this.evaluate(this.wanted).catch((reason) => warn(String(reason)));
            return;
        }
        this.timer = setTimeout(() => {
            this.timer = null;
            this.schedule();
        }, delay);
    }

    private async evaluate (pose: NeuralPointShadowPose): Promise<void> {
        this.pending = true;
        const start = performance.now();
        this.nextUpdate = start + updateInterval;
        try {
            const next = await this.trace(pose.position, pose.range, UBONeuralPointShadow.RESOLUTION);
            if (this.unavailable) return;
            if (!next) {
                this.unavailable = true;
                this.clear();
                this.close();
                return;
            }
            if (this.wanted?.id !== pose.id || this.wanted.range !== pose.range) return;
            this.header.set(pose.position);
            this.header[3] = pose.range;
            for (let word = 0; word < this.depth.length; ++word) {
                this.depth[word] = next[2 * word] | (next[2 * word + 1] << 16);
            }
            this.published = pose;
            this.buffer?.update(this.bytes);
            this.onUpdated(pose, performance.now() - start);
        } catch (reason) {
            if (!this.unavailable) {
                this.unavailable = true;
                this.clear();
                this.close();
                warn(`Geometry-guided point light shadows are unavailable. ${String(reason)}`);
            }
        } finally {
            this.pending = false;
            this.schedule();
        }
    }
}

/** The Worker owns the static capture once the first shadow map is requested. */
export function createPointShadowSolver (
    acquireSnapshot: () => ProbeSceneSnapshot | Promise<ProbeSceneSnapshot>,
    onUpdated: (pose: NeuralPointShadowPose | null, milliseconds: number) => void,
    workerScriptPath?: string,
): NeuralPointShadow {
    let client: ProbeGeometryGuideClient | undefined;
    const shadow = new NeuralPointShadow(async (position, range, resolution) => {
        if (!client) {
            const snapshot = await acquireSnapshot();
            if (!shadow.available || !snapshot.positions.length) return null;
            client = new ProbeGeometryGuideClient(openProbeWorker(workerScriptPath));
            await client.prepareReceiverScene(snapshot);
        }
        return client.evaluatePointDepth(position, range, resolution);
    }, onUpdated, () => client?.destroy());
    return shadow;
}
