import { Vec3 } from '../../core';
import type { Light } from '../../3d/lights/light-component';
import type { Scene } from '../../scene-graph/scene';
import type { LightProbeInfo, NeuralProbeField } from '../../scene-graph/scene-globals';
import { LightProbesData } from './light-probe';
import { includesProbeLight } from './probe-volume-settings';

/** Builds the same receiver layout for every runtime indirect lighting source. */
export function createRuntimeProbeData (
    positions: ReadonlyArray<Readonly<Vec3>>,
    initialCoefficients?: Float32Array | null,
): LightProbesData {
    const data = new LightProbesData();
    data.updateProbes(positions.map(({ x, y, z }) => new Vec3(x, y, z)));
    data.updateTetrahedrons();
    if (data.empty()) throw new Error('Probe positions do not form a tetrahedral volume.');
    if (initialCoefficients !== undefined) data.setRuntimeCoefficients(initialCoefficients);
    return data;
}

interface ProbeFieldOwner {
    readonly uuid: string;
    readonly priority: number;
    readonly lights: readonly (Light | null)[];
    readonly light?: Light | null;
    readonly useSharedReceiverSH: boolean;
}

/** One scene registration per installed layout. Keep its identity while visibility work is pending. */
export class RuntimeProbeFieldBinding implements NeuralProbeField {
    public readonly id: string;
    public priority: number;
    private readonly info: LightProbeInfo;

    constructor (
        public readonly owner: ProbeFieldOwner,
        public readonly scene: Scene,
        public readonly data: LightProbesData,
        public readonly min: Readonly<Vec3>,
        public readonly max: Readonly<Vec3>,
    ) {
        this.info = scene.globals.lightProbeInfo;
        this.id = owner.uuid;
        this.priority = owner.priority | 0;
        data.useSharedReceiverSH = owner.useSharedReceiverSH;
    }

    public usesLight (source: object): boolean {
        return includesProbeLight(this.owner.lights, source, this.owner.light);
    }

    public install (previous: RuntimeProbeFieldBinding | null): this {
        // Register first. A rejected native layout must not remove the last usable field.
        this.info.setNeuralProbeField(this);
        if (previous && previous.info !== this.info) previous.clear();
        return this;
    }

    public syncPriority (): boolean {
        const priority = this.owner.priority | 0;
        const previous = this.priority;
        if (previous === priority) return false;
        this.priority = priority;
        try {
            // The native registry copies the priority at registration.
            this.info.setNeuralProbeField(this);
        } catch (error) {
            this.priority = previous;
            throw error;
        }
        return true;
    }

    public clear (): void {
        this.info.clearNeuralProbeField(this.owner);
    }
}
