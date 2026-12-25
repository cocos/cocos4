import { EDITOR_NOT_IN_PREVIEW, JSB, MINIGAME, PREVIEW, WECHAT } from 'internal:constants';

// Shared by the CPU sampler, baked site order and shader layout.
export const PROBE_SURFACE_GRID_SIZE = 4;

// Ordinary Creator previews keep their layout unless the WebGL2 probe experiment is requested at startup.
const previewNeuralVolumeSH = PREVIEW && typeof globalThis.location !== 'undefined'
    && new URLSearchParams(globalThis.location.search).get('neuralProbeSharedSH') === '1';
export const HAS_NEURAL_VOLUME_SH_LAYOUT = !JSB && ((MINIGAME && WECHAT) || previewNeuralVolumeSH);

// Receiver preparation and refresh do not require the optional shared UBO.
export const USE_PREVIEW_NEURAL_RECEIVER_BUDGET = PREVIEW && !EDITOR_NOT_IN_PREVIEW && !MINIGAME;
// Only the incremental receiver preparation path consumes precomputed visibility records.
export const USE_NEURAL_RECEIVER_BUDGET = USE_PREVIEW_NEURAL_RECEIVER_BUDGET || HAS_NEURAL_VOLUME_SH_LAYOUT;
