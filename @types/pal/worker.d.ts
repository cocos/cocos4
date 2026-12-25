// Type checking must also work with the JS-only fallback for older PAL packages.
// tests/scripts/pal-worker-types.test.cjs checks the shared contract against cocos-pal.
declare module 'pal/worker' {
    export type IWorker = import('../../cocos/misc/worker-types').IWorker;
    export type IWorkerDiagnosis = import('../../cocos/misc/worker-types').IWorkerDiagnosis;
    export type IWorkerBackend = import('../../cocos/misc/worker-types').IWorkerBackend;
    export type IPlatformWorkerBackend = import('../../cocos/misc/worker-types').IPlatformWorkerBackend;
    export type IWorkerResolution = import('../../cocos/misc/worker-types').IWorkerResolution;
    export type IWorkerCapabilities = import('../../cocos/misc/worker-types').IWorkerCapabilities;
    export function createWorkerBackend (): IPlatformWorkerBackend;
}
