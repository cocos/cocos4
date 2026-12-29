// Native loads trained probe assets and never creates a Web Worker. The OpenHarmony
// TypeScript build traverses imports even behind JSB guards, so omit the script bodies.
export const neuralProbeWorkerSource = '';
export const neuralProbeRuntimeWorkerSource = '';
export const neuralProbeOcclusionWorkerSource = '';
export const pointShadowWorkerSource = '';
