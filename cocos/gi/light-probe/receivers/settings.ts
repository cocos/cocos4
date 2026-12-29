import { EDITOR_NOT_IN_PREVIEW, JSB, MINIGAME, PREVIEW, USE_RUNTIME_PROBES, USE_POINT_LIGHT_SHADOW, WECHAT } from 'internal:constants';

// Shared by the CPU sampler, baked site order and shader layout.
export const PROBE_SURFACE_GRID_SIZE = 4;

// Only Web receivers consume the extra local UBOs. Native keeps the baked probe layout.
export const HAS_RUNTIME_PROBE_LAYOUT = USE_RUNTIME_PROBES && !JSB;
export const NEURAL_SURFACE_SH_NAME = 'CCNeuralSurfaceSH';
export const HAS_POINT_SHADOW_LAYOUT = USE_POINT_LIGHT_SHADOW && !JSB;
export const NEURAL_POINT_SHADOW_NAME = 'CCNeuralPointShadow';
export const NEURAL_VOLUME_SH_NAME = 'CCNeuralVolumeSH';

// Ordinary Creator previews keep their layout unless the WebGL2 probe experiment is requested at startup.
const previewNeuralVolumeSH = HAS_RUNTIME_PROBE_LAYOUT && PREVIEW && typeof globalThis.location !== 'undefined'
    && new URLSearchParams(globalThis.location.search).get('neuralProbeSharedSH') === '1';
export const HAS_NEURAL_VOLUME_SH_LAYOUT = HAS_RUNTIME_PROBE_LAYOUT && ((MINIGAME && WECHAT) || previewNeuralVolumeSH);

// Effect metadata and guarded GLSL declarations are shared by all feature sets.
export function isInactiveProbeBlock (name: string): boolean {
    return (!HAS_RUNTIME_PROBE_LAYOUT && name === NEURAL_SURFACE_SH_NAME)
        || (!HAS_POINT_SHADOW_LAYOUT && name === NEURAL_POINT_SHADOW_NAME)
        || (!HAS_NEURAL_VOLUME_SH_LAYOUT && name === NEURAL_VOLUME_SH_NAME);
}

// Receiver preparation and refresh do not require the optional shared UBO.
export const USE_PREVIEW_NEURAL_RECEIVER_BUDGET = HAS_RUNTIME_PROBE_LAYOUT && PREVIEW && !EDITOR_NOT_IN_PREVIEW && !MINIGAME;
// Only the incremental receiver preparation path consumes precomputed visibility records.
export const USE_NEURAL_RECEIVER_BUDGET = USE_PREVIEW_NEURAL_RECEIVER_BUDGET || HAS_NEURAL_VOLUME_SH_LAYOUT;
