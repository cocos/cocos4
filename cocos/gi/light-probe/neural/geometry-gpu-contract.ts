import type { ProbeGeometryPose } from './geometry-guide-client';

export type ProbeGeometryBackendPreference = 'worker' | 'webgpu-resident';
export type ProbeGeometryBackendName = ProbeGeometryBackendPreference;

/** Static data prepared by the same Worker used for the CPU reference. */
export interface ProbeGeometryGPUData {
    paths: Float32Array;
    offsets: Uint32Array;
    weights: Float32Array;
    positions: Float32Array;
    bounds: Float32Array;
    links: Int32Array;
    triangles: Float32Array;
    materials: Float32Array;
    surfaceBias: number;
    raysPerProbe: number;
    spotRays: number;
}

export type PackagedGeometryGPUData = {
    [Key in keyof ProbeGeometryGPUData]: ProbeGeometryGPUData[Key] extends number ? number : ArrayBuffer;
};

export interface ProbeGeometryResidentResult {
    readonly device: GPUDevice;
    /** Interleaved RGB SH, in light, probe, coefficient order. */
    readonly buffer: GPUBuffer;
    readonly probeCount: number;
    readonly lightCount: number;
    release(): void;
}

export interface ProbeGeometryGPUBackend {
    readonly backend: 'webgpu-resident';
    evaluateResident(
        poses: readonly ProbeGeometryPose[],
        onFailure?: (error: Error) => void,
    ): Promise<ProbeGeometryResidentResult>;
    destroy(): void;
}
