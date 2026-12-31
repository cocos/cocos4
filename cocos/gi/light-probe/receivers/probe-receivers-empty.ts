import type { Vec3 } from '../../../core';

// The native TS builder also type-checks the Web LightProbesData class. Keep the
// members it references behind USE_RUNTIME_PROBES without allocating receiver state.
export abstract class ProbeReceivers {
    protected declare _runtimeCoefficients: Vec3[][] | null;
    protected declare _runtimeVisibility: null;
    protected declare setRuntimeVisibility: (query: null) => void;
    protected declare setRuntimeMovableVisibility: (query: null) => void;
}
