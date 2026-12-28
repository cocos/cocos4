// Build-only entry for model lighting. Keep the shared code, but never import the
// solver classes: downlevel class initializers can survive removal of their callers.
export { copyProbeSceneSnapshot, ProbeOcclusionClient } from './probe-occlusion-client';
export { accumulateProbeLighting, getProbePlanarRayCount, NeuralProbeSurfaceQuality, nominalProbeSpacing } from '../receivers/receiver-lighting';
export { ProbeBounceBlend } from '../runtime/probe-bounce-blend';

// All consumers of these bindings are guarded by PROBE_INFERENCE_ONLY.
export const ProbeGeometryGuideClient = null;
export const ProbeLocalReceivers = null;
export const createPointShadowSolver = null;
export const ProbeBounceStage = null;
