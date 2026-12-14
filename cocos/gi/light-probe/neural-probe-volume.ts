/*
 Copyright (c) 2022-2023 Xiamen Yaji Software Co., Ltd.

 https://www.cocos.com/

 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated documentation files (the "Software"), to deal
 in the Software without restriction, including without limitation the rights to
 use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
 of the Software, and to permit persons to whom the Software is furnished to do so,
 subject to the following conditions:

 The above copyright notice and this permission notice shall be included in
 all copies or substantial portions of the Software.

 THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 THE SOFTWARE.
*/

import { EDITOR_NOT_IN_PREVIEW, JSB, MINIGAME, NODEJS, PREVIEW, RUNTIME_BASED } from 'internal:constants';
import { ccclass, disallowMultiple, displayName, editable, executeInEditMode, menu, range, serializable, tooltip, type, visible } from 'cc.decorator';
import { Light } from '../../3d/lights/light-component';
import { SphereLight } from '../../3d/lights/sphere-light-component';
import { SpotLight } from '../../3d/lights/spot-light-component';
import assetManager from '../../asset/asset-manager/asset-manager';
import { BufferAsset } from '../../asset/assets/buffer-asset';
import JsonAsset from '../../asset/assets/json-asset';
import { CCFloat, CCInteger, Color, Enum, Vec3, cclegacy, geometry, warn } from '../../core';
import { Director, director } from '../../game/director';
import { CameraUsage } from '../../render-scene/scene/camera';
import { Component } from '../../scene-graph/component';
import { Node } from '../../scene-graph/node';
import { NodeEventType } from '../../scene-graph/node-event';
import type { LightProbeInfo, NeuralProbeField } from '../../scene-graph/scene-globals';
import { LightProbesData } from './light-probe';
import { captureNeuralScene, getEditorTrainingInputRevision } from './neural-scene';
import type { NeuralSceneCapture } from './neural-scene';
import { bakeProbeCorrectionInWorker } from './neural/automatic-probe-correction';
import type {
    AutomaticProbeCorrectionLight, AutomaticProbeCorrectionOptions, AutomaticProbeCorrectionProgress, AutomaticProbeCorrectionResult,
} from './neural/automatic-probe-correction';
import { getProbeTrainingRecipes, maxNeuralProbeTrainingPoses, NeuralProbeTrainingQuality, sceneModelKeys } from './neural/cache';
import type { ProbeTrainingRecipes } from './neural/cache';
import { createNeuralProbeController } from './neural/controller';
import type { NeuralProbeController, NeuralProbeRuntimeState } from './neural/controller';
import { createExactProbeVisibility } from './neural/exact-probe-visibility';
import { copyProbeSceneSnapshot, ProbeGeometryGuideClient } from './neural/geometry-guide-client';
import type { ProbeSurfaceCacheStatistics } from './neural/geometry-guide-client';
import { getProbeLightTint, isProbeLight, lightKind, sampleTrainingLightPath } from './neural/light-sources';
import { getProbePlanarRayCount, NeuralProbeSurfaceQuality } from './neural/local-receivers';
import { deserializeProbeModels, readSavedProbeLayout, serializeProbeModels } from './neural/model-asset';
import { drawProbeDiagnostics, removeProbeDiagnostics } from './neural/preview-diagnostics';
import { openProbeWorker, supportsGeometryProbeWorker } from './neural/probe-worker';
import { createProbeDepthVisibility } from './neural/probe-visibility';
import { decodeReceiverVisibilityPayload } from './neural/receiver-visibility-cache';
import type { RuntimeProbeVisibility } from './neural/probe-visibility';
import { bakeVisibilityInWorker, readProbeVisibility } from './neural/probe-visibility-asset';
import type { NeuralProbeVisibilityAssetData } from './neural/probe-visibility-asset';
import {
    deferSceneViewProbeSave, deferSceneViewProbeSurfaceCacheSave, getSceneViewSubtleCrypto,
    importSceneViewProbeAsset, importSceneViewProbeCorrection,
} from './neural/scene-view-model-asset';
import type { SceneViewProbeBinding } from './neural/scene-view-model-asset';
import { collectProbeSurfaceCacheSites } from './neural/surface-cache-receivers';
import type { ProbeBounds, ProbeLightKind, ProbeModel, ProbePlacement, ProbePoint, ProbeSceneSnapshot } from './neural/types';
import { drawProbePositionGizmos } from './probe-position-gizmo';
import { createRuntimeProbeData } from './runtime-probe-field';

const probeBoundsColor = EDITOR_NOT_IN_PREVIEW ? new Color(65, 225, 209, 255) : null;
const lightBoundsColor = EDITOR_NOT_IN_PREVIEW ? new Color(255, 183, 74, 255) : null;
const probePositionsColor = EDITOR_NOT_IN_PREVIEW ? new Color(255, 221, 110, 255) : null;
const editorBounds = EDITOR_NOT_IN_PREVIEW ? new geometry.AABB() : null;
const editorPreviewIntervalMs = 1000 / 15;
const editorTrainingPollMs = 200;
const editorTrainingQuietMs = 750;

export { NeuralProbeTrainingQuality, NeuralProbeSurfaceQuality };

interface ModelProbeOcclusionState {
    readonly phase: 'off' | 'preparing' | 'ready' | 'fallback';
    readonly method?: 'triangles' | 'depth';
    readonly milliseconds?: number;
    readonly reason?: string;
    readonly surfaceCache?: ProbeSurfaceCacheStatistics;
}

interface ModelProbeOcclusionPreparation {
    readonly source: Node | null;
    readonly cacheEnabled: boolean;
    readonly result: Promise<{
        query: RuntimeProbeVisibility;
        method: 'triangles' | 'depth';
        milliseconds: number;
        surfaceCache?: ProbeSurfaceCacheStatistics;
    }>;
    snapshot?: ProbeSceneSnapshot;
    client?: ProbeGeometryGuideClient;
}

function isEditorSceneView (): boolean {
    return EDITOR_NOT_IN_PREVIEW && !NODEJS && !cclegacy.GAME_VIEW;
}

/**
 * Defines a world-aligned volume for training and applying indirect light from configured lights.
 * Uses the same tetrahedral probe interpolation as LightProbeGroup.
 */
@ccclass('cc.NeuralProbeVolume')
@menu('Rendering/Neural Probe Volume (Experimental)')
@disallowMultiple
@executeInEditMode
export class NeuralProbeVolume extends Component {
    @serializable
    @editable
    @type(Vec3)
    @displayName('Minimum Position')
    public minPosition = new Vec3(-5, -5, -5);

    @serializable
    @editable
    @type(Vec3)
    @displayName('Maximum Position')
    public maxPosition = new Vec3(5, 5, 5);

    @editable
    @type(Vec3)
    @displayName('Center')
    public get boundsCenter (): Vec3 {
        return Vec3.add(new Vec3(), this.minPosition, this.maxPosition).multiplyScalar(0.5);
    }

    public set boundsCenter (center: Vec3) {
        if (![center.x, center.y, center.z].every(Number.isFinite)) return;
        const offset = Vec3.subtract(new Vec3(), center, this.boundsCenter);
        this.minPosition.add(offset);
        this.maxPosition.add(offset);
    }

    @editable
    @type(Vec3)
    @displayName('Size')
    public get boundsSize (): Vec3 {
        return Vec3.subtract(new Vec3(), this.maxPosition, this.minPosition);
    }

    public set boundsSize (size: Vec3) {
        if (![size.x, size.y, size.z].every((value) => Number.isFinite(value) && value > 0)) return;
        const center = this.boundsCenter;
        const halfSize = Vec3.multiplyScalar(new Vec3(), size, 0.5);
        Vec3.subtract(this.minPosition, center, halfSize);
        Vec3.add(this.maxPosition, center, halfSize);
    }

    @serializable
    @editable
    @range([8, 128, 1])
    @type(CCInteger)
    @displayName('Probe Count')
    public probeCount = 24;

    /** Training quality affects preparation time and the coverage of emitter poses. */
    @serializable
    @editable
    @type(Enum(NeuralProbeTrainingQuality))
    @displayName('Training Quality')
    @tooltip('Auto adapts sphere and point light sampling. Fast uses a smaller fixed recipe. Detailed allows more training poses.')
    public trainingQuality = NeuralProbeTrainingQuality.Auto;

    /** An optional per-light-kind cap. Zero uses the quality preset. */
    @serializable
    @editable
    @type(CCInteger)
    @range([0, maxNeuralProbeTrainingPoses, 1])
    @displayName('Max Training Poses')
    @tooltip('Override the per-light-kind budget between 32 and 2048 poses. Zero uses the quality preset.')
    public maxTrainingPoses = 0;

    @serializable
    @editable
    @type(SphereLight)
    @displayName('Legacy Sphere Light')
    public light: SphereLight | null = null;

    /**
     * Light components contributing to this volume. Supports sphere, point, spot and directional lights.
     * An empty list uses the legacy sphere light or discovers supported lights when training starts.
     */
    @serializable
    @editable
    @type([Light])
    @displayName('Lights')
    public lights: (Light | null)[] = [];

    /** Optional indirect intensity multipliers in the same order as Lights. */
    @serializable
    @editable
    @type([CCFloat])
    @displayName('Light Indirect Scales')
    @tooltip('Scales the indirect contribution of each configured light. An omitted entry uses 1.')
    public lightIndirectScales: number[] = [];

    /** Gets the effective indirect multiplier for a light. */
    public getLightIndirectScale (light: Light): number {
        const index = this.lights.indexOf(light);
        const scale = this.lightIndirectScales[index];
        return Number.isFinite(scale) ? Math.max(0, scale) : 1;
    }

    /** Gets the configured probe light tint for a comparison renderer or custom lighting path. */
    public getLightIndirectTint (light: Light, intensity = this.indirectIntensity): ProbePoint | null {
        return isProbeLight(light) ? getProbeLightTint(light, intensity * this.getLightIndirectScale(light), this.matchSceneExposure) : null;
    }

    @serializable
    @editable
    @type([Node])
    @displayName('Training Light Path')
    @tooltip('Ordered waypoints for explicit refinement in Web Preview. Their rotations aim spot and directional lights.')
    public trainingLightPath: (Node | null)[] = [];

    @serializable
    @editable
    @type(Node)
    public sourceRoot: Node | null = null;

    @serializable
    @editable
    @displayName('Use Probe Bounds For Light')
    public useProbeBoundsForLight = true;

    @serializable
    @editable
    @type(Vec3)
    @displayName('Minimum Light Position')
    public minLightPosition = new Vec3(-5, -5, -5);

    @serializable
    @editable
    @type(Vec3)
    @displayName('Maximum Light Position')
    public maxLightPosition = new Vec3(5, 5, 5);

    @serializable
    @editable
    @type(CCFloat)
    @range([0, 100, 0.1])
    public indirectIntensity = 1;

    /** Pre-exposes neural probe lighting using the same HDR convention as the existing probe shader. */
    @serializable
    @editable
    @displayName('Match Scene Exposure')
    @tooltip('Applies standard camera exposure to HDR neural lighting. Enable for matched direct and indirect exposure.')
    public matchSceneExposure = false;

    /** Uses captured static geometry to constrain the trained indirect lighting on Web. */
    @serializable
    @editable
    @displayName('Geometry-Guided Indirect Lighting')
    @tooltip('Prepare geometry visibility in a Worker when the volume starts. Uses the existing model as a bounded correction.')
    public geometryGuidedIndirect = false;

    @serializable
    @editable
    @type(BufferAsset)
    @displayName('Surface Cache Asset')
    @tooltip('Baked, scene-specific visibility and static receiver paths. Stale data is ignored.')
    public surfaceCacheAsset: BufferAsset | null = null;

    @serializable
    @editable
    @type(BufferAsset)
    @displayName('Receiver Visibility Cache')
    @tooltip('Optional baked static receiver visibility. Used only when its geometry and probe layout match exactly.')
    public receiverVisibilityCacheAsset: BufferAsset | null = null;

    private _useSharedReceiverSH = false;

    /** @experimental Shares the light field's SH buffer on compatible WebGL2 receivers. */
    public get useSharedReceiverSH (): boolean { return this._useSharedReceiverSH; }

    public set useSharedReceiverSH (value: boolean) {
        this._useSharedReceiverSH = value;
        if (this._runtimeProbeField) this._runtimeProbeField.data.useSharedReceiverSH = value;
    }

    @serializable
    private _useSurfaceCache = true;

    @editable
    @displayName('Use Surface Cache')
    @tooltip('Use a saved Surface Cache Asset when preparing geometry lighting or model visibility.')
    public get useSurfaceCache (): boolean { return this._useSurfaceCache; }

    public set useSurfaceCache (enabled: boolean) {
        this.setSurfaceCacheEnabled(enabled).catch(warn);
    }

    /** Switches static surface preparation without retraining or changing the bound asset. */
    public async setSurfaceCacheEnabled (enabled: boolean): Promise<boolean> {
        if (enabled === this._useSurfaceCache) return false;
        this._useSurfaceCache = enabled;
        if (!this.enabledInHierarchy || !this.surfaceCacheAsset?.validate()) return false;
        if (this.geometryGuidedIndirect) return this._controller?.refreshSurfaceCache() ?? false;
        return this._modelProbeOcclusion ? this.setModelProbeOcclusion(true) : false;
    }

    @serializable
    private _bakeSurfaceCacheOnSave = false;

    @editable
    @displayName('Bake Surface Cache on Save')
    @tooltip('Updates the optional Surface Cache Asset when saving the scene in Creator.')
    public get bakeSurfaceCacheOnSave (): boolean { return this._bakeSurfaceCacheOnSave; }

    public set bakeSurfaceCacheOnSave (value: boolean) {
        this._bakeSurfaceCacheOnSave = value;
        if (isEditorSceneView() && this.enabledInHierarchy) this.registerSurfaceCacheSave();
    }

    private _cancelSurfaceCacheSave: (() => void) | null = null;

    @serializable
    private _modelProbeOcclusion = false;

    @editable
    @displayName('Model Probe Occlusion')
    @tooltip('Filter the trained model’s probe interpolation by static geometry. Reuses the existing model and does not solve light transport.')
    @visible(function usesModelOcclusion (this: NeuralProbeVolume) { return !this.geometryGuidedIndirect; })
    public get modelProbeOcclusion (): boolean { return this._modelProbeOcclusion; }

    public set modelProbeOcclusion (value: boolean) {
        this.setModelProbeOcclusion(value).catch(warn);
    }

    @serializable
    @editable
    @displayName('Geometry-Guided Point Shadows')
    @tooltip('Use captured static geometry to cast direct shadows from one configured point light on Web.')
    @visible(function usesPointShadowGeometry (this: NeuralProbeVolume) { return this.geometryGuidedIndirect; })
    public geometryPointShadows = false;

    @serializable
    private _surfaceLightingQuality = NeuralProbeSurfaceQuality.Balanced;

    /** Changes the local diffuse solve budget without retraining the model. */
    @editable
    @type(Enum(NeuralProbeSurfaceQuality))
    @displayName('Surface Lighting Quality')
    @tooltip('Changes the number of static receiving surfaces and rays used for local diffuse lighting. The trained model is reused.')
    @visible(function usesGeometryGuidance (this: NeuralProbeVolume) { return this.geometryGuidedIndirect; })
    public get surfaceLightingQuality (): NeuralProbeSurfaceQuality {
        return this._surfaceLightingQuality;
    }

    public set surfaceLightingQuality (value: NeuralProbeSurfaceQuality) {
        this._surfaceLightingQuality = value;
        if (isEditorSceneView() && this.editorPreview) this.repaintSceneView();
    }

    /** Updates nearby probes with a local bounce from movable renderers. */
    @serializable
    @editable
    @displayName('Dynamic Indirect Lighting')
    @tooltip('Add a local bounce from nearby Movable meshes to the neural probe field in Web and Scene View.')
    public dynamicIndirectLighting = false;

    @serializable
    @editable
    public autoTrain = true;

    /** Automatically replace outdated saved models in a local Creator browser preview. */
    @serializable
    @editable
    @displayName('Auto Retrain on Edit')
    @tooltip('Update an outdated saved model when the local Creator browser preview opens or reloads after an edit.')
    public autoRetrainOnEdit = false;

    @serializable
    private _editorPreview = 0;

    @serializable
    private _showProbePositions = false;

    @editable
    @displayName('i18n:ENGINE.components.probeVolume.showPositions')
    @tooltip('i18n:ENGINE.components.neuralProbeVolume.showPositionsTip')
    public get showProbePositions (): boolean { return this._showProbePositions; }
    public set showProbePositions (value: boolean) {
        if (value === this._showProbePositions) return;
        this._showProbePositions = value;
        if (isEditorSceneView()) this.repaintSceneView();
    }

    /** Use the bound model for live lighting in Creator's Scene View. */
    @editable
    @type(CCInteger)
    @range([0, 1, 1])
    @displayName('Editor Realtime Preview')
    @tooltip('Set 1 to preview the bound model in Scene View. Set 0 to stop and restore scene lighting.')
    public set editorPreview (value: number) {
        const next = value === 1 ? 1 : 0;
        if (next === this._editorPreview) return;
        this._editorPreview = next;
        if (isEditorSceneView()) {
            if (next === 0) this.stopEditorPreview();
            else if (this.enabledInHierarchy) this.startEditorPreview();
        }
    }

    public get editorPreview (): number {
        return this._editorPreview === 1 ? 1 : 0;
    }

    @serializable
    private _editorAutoRetrain = false;

    @editable
    @displayName('Scene View Auto Retrain')
    @tooltip('Retrain after edits settle in Scene View. Save the scene to store and bind the current trained model.')
    public set editorAutoRetrain (value: boolean) {
        if (value === this._editorAutoRetrain) return;
        this._editorAutoRetrain = value;
        if (!isEditorSceneView()) return;
        if (value) this.scheduleEditorTrainingCheck(0);
        else this.stopEditorTrainingChecks();
    }

    public get editorAutoRetrain (): boolean {
        return this._editorAutoRetrain;
    }

    @serializable
    @editable
    @type(CCInteger)
    @displayName('Probe Priority')
    public priority = 0;

    @serializable
    @editable
    @displayName('Show Probe Diagnostics')
    public showProbeDiagnostics = false;

    @serializable
    @editable
    @type(Node)
    @displayName('Probe Diagnostic Receiver')
    public diagnosticReceiver: Node | null = null;

    /** File packaged under the Worker directory in a mini-game build. */
    @serializable
    @editable
    @displayName('Mini-game Probe Worker Script')
    public workerScriptPath = 'workers/neural-probe.js';

    /** A pre-trained model resource saved for this scene. Takes precedence over runtime training. */
    @serializable
    @editable
    @type(JsonAsset)
    @displayName('Probe Model Asset')
    public modelAsset: JsonAsset | null = null;

    @serializable
    private _localProbeCorrectionAsset: JsonAsset | null = null;

    @editable
    @type(JsonAsset)
    @displayName('Local Probe Correction Asset (Experimental)')
    @tooltip('Optional calibration for the saved probe model. Applies only to matching pure-model light poses.')
    @visible(function usesLocalCorrection (this: NeuralProbeVolume) { return !this.geometryGuidedIndirect; })
    public get localProbeCorrectionAsset (): JsonAsset | null { return this._localProbeCorrectionAsset; }

    public set localProbeCorrectionAsset (value: JsonAsset | null) {
        if (this._localProbeCorrectionAsset === value) return;
        this._localProbeCorrectionAsset = value;
        this._controller?.refreshLocalProbeCorrection();
    }

    @serializable
    private _probeVisibilityAsset: JsonAsset | null = null;

    @editable
    @type(JsonAsset)
    @displayName('Probe Visibility Asset')
    @tooltip('Optional baked static geometry visibility for the current model and probe layout.')
    public get probeVisibilityAsset (): JsonAsset | null { return this._probeVisibilityAsset; }

    public set probeVisibilityAsset (value: JsonAsset | null) {
        if (this._probeVisibilityAsset === value) return;
        this._probeVisibilityAsset = value;
        if (this._runtimeProbeField) {
            this.applyProbeVisibility(this._runtimeProbeField.data, this._probeVisibilitySourceKeys);
            if (isEditorSceneView()) this.repaintSceneView();
        }
    }

    private _probeVisibilitySourceKeys: readonly string[] = [];
    private _automaticProbeBake: AbortController | null = null;
    private _modelOcclusion: ModelProbeOcclusionPreparation | null = null;
    private _modelOcclusionState: ModelProbeOcclusionState = { phase: 'off' };

    public verifyInference = false;

    private _started = false;
    private _controller: ReturnType<typeof createNeuralProbeController> | null = null;
    private _probeInfo: LightProbeInfo | null = null;
    private _runtimeProbeField: NeuralProbeField | null = null;
    private _diagnosticsEntry: HTMLElement | null = null;
    private _nextDiagnosticsUpdate = 0;
    private _editorPreviewAsset: JsonAsset | null = null;
    private _editorPreviewModel: unknown = null;
    private _editorPreviewSettings = '';
    private _nextEditorPreviewUpdate = 0;
    private _editorPreviewTimer: ReturnType<typeof setTimeout> | null = null;
    private _editorPreviewRepaintQueued = false;
    private readonly _editorPreviewLightNodes = new Set<Node>();
    private _editorTrainingTimer: ReturnType<typeof setTimeout> | null = null;
    private _editorTrainingRoot: Node | null = null;
    private _editorTrainingRevision: string | null = null;
    private _editorTrainingPendingAt: number | null = null;
    private _cancelEditorModelSave: (() => void) | null = null;
    private _editorRecipeCheckedModels: readonly ProbeModel[] | null = null;
    private _probeGizmoModel: unknown;
    private _probeGizmoSettings = '';
    private _probeGizmoPositions: Vec3[] = [];

    public get runtimeState (): Readonly<NeuralProbeRuntimeState> | null {
        return this._controller?.state ?? null;
    }

    public get runtimeProbeData (): LightProbesData | null {
        return this._runtimeProbeField?.data ?? null;
    }

    public get modelProbeOcclusionState (): ModelProbeOcclusionState {
        return this._modelOcclusionState;
    }

    /** Toggle receiver visibility on the installed model without replacing its SH or probe layout. */
    public async setModelProbeOcclusion (enabled: boolean): Promise<boolean> {
        this._modelProbeOcclusion = enabled;
        const field = this._runtimeProbeField;
        if (!field || this.geometryGuidedIndirect || typeof field.data.setRuntimeMovableVisibility !== 'function') return false;
        if (!enabled) {
            field.data.setRuntimeMovableVisibility(null);
            this._modelOcclusionState = { phase: 'off' };
            if (isEditorSceneView()) this.repaintSceneView();
            return false;
        }
        if (this._modelOcclusion && this._modelOcclusion.source !== this.sourceRoot) {
            field.data.setRuntimeMovableVisibility(null);
            this.clearModelProbeOcclusion();
        }
        if (!this._modelOcclusion || this._modelOcclusion.cacheEnabled !== this.useSurfaceCache) {
            const previous = this._modelOcclusion;
            previous?.client?.destroy();
            this._modelOcclusionState = { phase: 'preparing' };
            const preparation = this.prepareModelProbeOcclusion(field, isEditorSceneView() ? undefined : previous?.snapshot);
            this._modelOcclusion = preparation;
        }
        const preparation = this._modelOcclusion;
        try {
            const { query, method, milliseconds, surfaceCache } = await preparation.result;
            if (this._modelOcclusion !== preparation || this._runtimeProbeField !== field
                || !this._modelProbeOcclusion || !this.enabledInHierarchy || this.geometryGuidedIndirect) return false;
            field.data.setRuntimeMovableVisibility(query);
            this._modelOcclusionState = { phase: 'ready', method, milliseconds, surfaceCache };
            if (isEditorSceneView()) this.repaintSceneView();
            return true;
        } catch (error) {
            if (this._modelOcclusion === preparation) {
                this._modelOcclusion = null;
                if (this._modelProbeOcclusion) {
                    this._modelOcclusionState = { phase: 'fallback', reason: String(error) };
                    warn(`[NeuralProbe] Model probe occlusion unavailable. ${String(error)}`);
                }
            }
            return false;
        }
    }

    private prepareModelProbeOcclusion (field: NeuralProbeField, previous?: ProbeSceneSnapshot): ModelProbeOcclusionPreparation {
        const source = this.sourceRoot;
        const cacheEnabled = this.useSurfaceCache;
        const active = (): boolean => this._runtimeProbeField === field && this.sourceRoot === source
            && this.enabledInHierarchy && !this.geometryGuidedIndirect;
        const started = performance.now();
        const result = async (): Promise<Awaited<ModelProbeOcclusionPreparation['result']>> => {
            if (!supportsGeometryProbeWorker()) throw new Error('Model probe occlusion requires a supported Worker.');
            const hasCache = this.surfaceCacheAsset?.validate();
            const surfaceCache = this.copySurfaceCacheBytes();
            const snapshot = previous ? copyProbeSceneSnapshot(previous) : (await this.captureScene(
                () => !active() || this.useSurfaceCache !== cacheEnabled,
                { occlusionOnly: true },
            )).snapshot;
            // Yield even when reusing the capture so the preparation is registered before opening its Worker.
            await Promise.resolve();
            if (!active()) throw new Error('The active model or capture root changed.');
            if (this._modelOcclusion !== preparation) throw new Error('Model probe occlusion preparation was superseded.');
            if (!snapshot.positions.length) throw new Error('No opaque static geometry was captured.');
            preparation.snapshot = previous ?? (hasCache ? copyProbeSceneSnapshot(snapshot) : undefined);
            const positions = field.data.probes.map(({ position }) => position);
            const points: ProbePoint[] = positions.map(({ x, y, z }) => [x, y, z]);
            const client = new ProbeGeometryGuideClient(openProbeWorker(this.workerScriptPath));
            preparation.client = client;
            try {
                const receiverDistance = Vec3.distance(field.min, field.max) * 1.001;
                const { occluders, visibility, surfaceCache: statistics } = await client.prepareProbeOcclusion(snapshot, points, receiverDistance, surfaceCache);
                if (!active()) throw new Error('The active model or capture root changed.');
                const asset = this.receiverVisibilityCacheAsset;
                const cached = asset?.validate()
                    ? await decodeReceiverVisibilityPayload(asset.buffer(), client.decodeReceiverVisibilityCache.bind(client)) : undefined;
                if (!active()) throw new Error('The active model or capture root changed.');
                const query = occluders ? createExactProbeVisibility(positions, occluders, cached) : createProbeDepthVisibility(positions, visibility);
                return { query, method: occluders ? 'triangles' : 'depth', milliseconds: performance.now() - started, surfaceCache: statistics };
            } finally {
                client.destroy();
                preparation.client = undefined;
            }
        };
        const preparation: ModelProbeOcclusionPreparation = { source, cacheEnabled, snapshot: previous, result: result() };
        return preparation;
    }

    private clearModelProbeOcclusion (): void {
        const pending = this._modelOcclusion;
        this._modelOcclusion = null;
        this._modelOcclusionState = { phase: 'off' };
        pending?.client?.destroy();
    }

    /** Lights contributing to this volume's current inferred SH. */
    public getContributingLights (): readonly Light[] {
        return this._controller?.getContributingLights() ?? [];
    }

    protected start (): void {
        this._started = true;
        this.scheduleTraining();
    }

    protected onLoad (): void {
        if (isEditorSceneView()) director.on(Director.EVENT_BEFORE_COMMIT, this.drawEditorBounds, this);
    }

    protected onDestroy (): void {
        this._cancelSurfaceCacheSave?.();
        this._cancelSurfaceCacheSave = null;
        this.cancelAutomaticProbeCorrectionBake();
        if (isEditorSceneView()) director.off(Director.EVENT_BEFORE_COMMIT, this.drawEditorBounds, this);
    }

    protected onEnable (): void {
        if (isEditorSceneView()) {
            this.registerSurfaceCacheSave();
            if (this.editorPreview) this.startEditorPreview();
        }
        if (this._started) this.scheduleTraining();
    }

    protected onDisable (): void {
        this._cancelSurfaceCacheSave?.();
        this._cancelSurfaceCacheSave = null;
        this.cancelAutomaticProbeCorrectionBake();
        if (EDITOR_NOT_IN_PREVIEW) {
            this.stopEditorPreview();
        } else this.disposeController();
        director.off(Director.EVENT_AFTER_DRAW, this.startTraining, this);
        if (PREVIEW && !JSB) {
            removeProbeDiagnostics(this._diagnosticsEntry);
            this._diagnosticsEntry = null;
        }
    }

    protected update (): void {
        if (!isEditorSceneView()) this._controller?.update();
        if (PREVIEW && !JSB) {
            if (this.showProbeDiagnostics || this.runtimeState?.modelNotice || this.runtimeState?.editorSaveError) {
                const now = performance.now();
                if (now >= this._nextDiagnosticsUpdate) {
                    this._nextDiagnosticsUpdate = now + 250;
                    this._diagnosticsEntry = drawProbeDiagnostics(this, this._diagnosticsEntry);
                }
            } else if (this._diagnosticsEntry) {
                removeProbeDiagnostics(this._diagnosticsEntry);
                this._diagnosticsEntry = null;
            }
        }
    }

    public async retrain (): Promise<void> {
        if (isEditorSceneView()) return;
        director.off(Director.EVENT_AFTER_DRAW, this.startTraining, this);
        if (this.trainingLightPath.some((node) => !!node)) await this.refineTrainingAlongLightPath();
        else await this.getController().start(true);
    }

    /** Train a model explicitly in Creator Scene View. A regular scene save persists the accepted result. */
    public async trainModelInEditor (): Promise<boolean> {
        if (!isEditorSceneView() || !supportsGeometryProbeWorker() || !this.enabledInHierarchy) return false;
        const scene = this.node.scene;
        const root = this.sourceRoot ?? scene;
        if (!scene || !root || root.scene !== scene) return false;
        const controller = this.getController();
        const settings = this.getEditorPlacementRevision();
        const revision = this.getEditorInputRevision(root, settings);
        const asset = this.modelAsset;
        const previousModels = controller.state.models;
        this._editorPreviewAsset = asset;
        this._editorPreviewModel = asset?.json ?? null;
        this._editorPreviewSettings = settings;
        this._editorTrainingRoot = root;
        this._editorTrainingRevision = revision;
        this._editorTrainingPendingAt = null;
        this._cancelEditorModelSave?.();
        this._cancelEditorModelSave = null;
        this.editorPreview = 1;

        const current = (): boolean => this._controller === controller && this.editorPreview === 1
            && this.enabledInHierarchy && this.node.scene === scene && (this.sourceRoot ?? scene) === root && this.modelAsset === asset;
        const confirm = (): boolean => current() && this.getEditorInputRevision(root) === revision;
        await controller.refreshEditorTraining(current, confirm, true);
        return this.stageEditorModelSave(controller, previousModels, asset, confirm);
    }

    /** @engineInternal Read-only status used by the built-in Creator Inspector. */
    public getModelPreviewStatus (): { phase: string; error?: string; pendingSave: boolean } {
        return { phase: this.runtimeState?.phase ?? 'idle', error: this.runtimeState?.error, pendingSave: !!this._cancelEditorModelSave };
    }

    /**
     * Adds labels for a light trajectory, replays compatible cached labels, and
     * activates improved models in Web Preview. The path consists of scene
     * nodes in order. Their world rotation controls the emitter direction.
     * Returns whether a candidate was activated.
     */
    public async refineTrainingAlongLightPath (waypoints: readonly (Node | null)[] = this.trainingLightPath): Promise<boolean> {
        const scene = this.node.scene;
        if (!scene || !this.enabledInHierarchy || JSB || isEditorSceneView()) return false;
        const nodes = waypoints.filter((node): node is Node => !!node?.isValid && node.scene === scene);
        if (!nodes.length) return false;
        const configured = this.lights.length ? this.lights : this.light ? [this.light] : scene.getComponentsInChildren(Light);
        const lights = configured.filter(isProbeLight).filter((source) => source.isValid && source.node.scene === scene);
        return this.getController().refineLightPath(sampleTrainingLightPath(lights, nodes, this.getLightDomain()));
    }

    /** Exports the active models as JSON data suitable for a JsonAsset. */
    public exportModelAsset (): ReturnType<typeof serializeProbeModels> | null {
        const state = this.runtimeState;
        return state?.phase === 'ready' && state.models?.length ? serializeProbeModels(state.models) : null;
    }

    /** Produce an optional calibration asset without changing the model, active probe field or scene. */
    public async bakeAutomaticProbeCorrection (
        options: AutomaticProbeCorrectionOptions = {},
        onProgress: AutomaticProbeCorrectionProgress = (): void => {},
    ): Promise<AutomaticProbeCorrectionResult> {
        if (JSB || MINIGAME || NODEJS || RUNTIME_BASED || typeof Worker !== 'function') {
            throw new Error('Bake automatic probe correction in Creator or desktop Web Preview.');
        }
        if (this._automaticProbeBake) throw new Error('Automatic probe correction is already baking for this volume.');
        const scene = this.node.scene;
        const source = this.sourceRoot;
        const root = source ?? scene;
        if (!scene || !root || root.scene !== scene) throw new Error('Automatic probe correction requires a source in the same scene.');
        const modelAsset = this.modelAsset;
        const modelContents = modelAsset?.json;
        const models = modelAsset
            ? Array.from(deserializeProbeModels(modelContents, this.getProbePlacement(), this.getLightDomain()).values())
            : this.runtimeState?.phase === 'ready' ? this.runtimeState.models : undefined;
        if (!models?.length || models.some((model) => !model.sourceKey)) throw new Error('Bake a saved neural probe model before calibrating it.');
        const kinds = new Set(models.map((model) => model.lightKind ?? 'omni'));
        const configured = this.lights.length ? this.lights : this.light ? [this.light] : scene.getComponentsInChildren(Light);
        const lights: AutomaticProbeCorrectionLight[] = [];
        for (const light of new Set(configured)) {
            if (!isProbeLight(light) || !light.isValid || light.node.scene !== scene || !('range' in light)
                || !kinds.has(lightKind(light)) || !(light.range > 0) || !Number.isFinite(light.range)) continue;
            lights.push(light instanceof SpotLight
                ? {
                    kind: 'spot',
                    range: light.range,
                    coneCosine: Math.max(0, Math.cos(light.spotAngle * Math.PI / 360)),
                    softness: light.angleAttenuationStrength,
                }
                : { kind: 'omni', range: light.range });
        }
        if (!lights.length) throw new Error('Automatic correction needs a supported point or spot light for the saved model.');

        const job = new AbortController();
        const started = performance.now();
        const editorScene = isEditorSceneView();
        const placementRevision = this.getEditorPlacementRevision();
        const inputRevision = editorScene ? this.getEditorInputRevision(root, placementRevision) : undefined;
        const current = (): boolean => !job.signal.aborted && this.isValid && this.node.scene === scene && this.sourceRoot === source
            && this.modelAsset === modelAsset && this.modelAsset?.json === modelContents;
        this._automaticProbeBake = job;
        try {
            onProgress('capture', 0);
            const { snapshot, diagnostics } = await captureNeuralScene(root, this.getLightDomain(), () => !current());
            if (!current() || !diagnostics.sourceTriangles) throw new Error('No current opaque static geometry was captured.');
            const captureMs = performance.now() - started;
            onProgress('capture', 1);
            const result = await bakeProbeCorrectionInWorker(snapshot, models, lights, options, job.signal, onProgress);
            if (!current() || this.getEditorPlacementRevision() !== placementRevision
                || (inputRevision !== undefined && this.getEditorInputRevision(root) !== inputRevision)) {
                throw new Error('The model or static scene changed during the automatic probe correction bake.');
            }
            return { asset: result.asset, report: { ...result.report, captureMs, totalMs: performance.now() - started } };
        } finally {
            if (this._automaticProbeBake === job) this._automaticProbeBake = null;
        }
    }

    public cancelAutomaticProbeCorrectionBake (): void {
        this._automaticProbeBake?.abort();
    }

    /** AssetDB import is explicit. Assigning the generated calibration and saving the scene are separate edits. */
    public async bakeAutomaticProbeCorrectionInEditor (): Promise<{ count: number; url?: string }> {
        const scene = this.node.scene;
        if (!scene || !isEditorSceneView()) return { count: 0 };
        const asset = this.modelAsset;
        const modelContents = asset?.json;
        const root = this.sourceRoot ?? scene;
        const revision = this.getEditorInputRevision(root);
        const result = await this.bakeAutomaticProbeCorrection();
        const count = result.asset.models.length;
        const owner = { sceneUuid: scene.uuid, componentUuid: this.uuid };
        const current = (): boolean => this.isValid && this.node.scene === scene && this.modelAsset === asset && asset?.json === modelContents
            && (this.sourceRoot ?? scene) === root && this.getEditorInputRevision(root) === revision;
        const imported = await importSceneViewProbeCorrection(owner, result.asset, current);
        return imported ? { count, url: imported.url } : { count: 0 };
    }

    private registerSurfaceCacheSave (): void {
        this._cancelSurfaceCacheSave?.();
        this._cancelSurfaceCacheSave = null;
        const scene = this.node.scene;
        if (!this.bakeSurfaceCacheOnSave || !scene) return;
        this._cancelSurfaceCacheSave = deferSceneViewProbeSurfaceCacheSave({
            scene,
            componentUuid: this.uuid,
            prepare: async () => {
                const baked = await this.bakeSurfaceCache();
                return baked.cache ? { cache: baked.cache, current: baked.current } : null;
            },
            getAsset: () => this.surfaceCacheAsset,
            bind: (asset) => { this.surfaceCacheAsset = asset; },
        });
    }

    /** @engineInternal Makes a transferable copy without detaching the bound asset. */
    public copySurfaceCacheBytes (enabled = this.useSurfaceCache): ArrayBuffer | undefined {
        const asset = this.surfaceCacheAsset;
        return enabled && asset?.validate() ? asset.buffer().slice(0) : undefined;
    }

    /** @engineInternal Bakes static transport in a Worker and reuses matching previously saved paths. */
    public async bakeSurfaceCache (): Promise<{ cache: ArrayBuffer | null; statistics: ProbeSurfaceCacheStatistics; current(): boolean }> {
        const scene = this.node.scene;
        const root = this.sourceRoot ?? scene;
        if (!scene || !root || !this.enabledInHierarchy || !supportsGeometryProbeWorker()) {
            throw new Error('Surface Cache requires an active scene and a supported Worker.');
        }
        const { min, max } = this.getWorldBounds();
        const layout = collectProbeSurfaceCacheSites(scene, min, max);
        const layoutRevision = JSON.stringify(layout);
        const materialRevision = this.getEditorInputRevision(root);
        const modelAsset = this.modelAsset;
        const modelContents = modelAsset?.json;
        const fineRayCount = getProbePlanarRayCount(this.surfaceLightingQuality);
        const active = (): boolean => this.isValid && this.enabledInHierarchy && this.node.scene === scene
            && (this.sourceRoot ?? scene) === root && this.modelAsset === modelAsset && this.modelAsset?.json === modelContents;
        const current = (): boolean => active() && this.getEditorInputRevision(root) === materialRevision
            && getProbePlanarRayCount(this.surfaceLightingQuality) === fineRayCount
            && JSON.stringify(collectProbeSurfaceCacheSites(scene, min, max)) === layoutRevision;
        const { snapshot, diagnostics } = await this.captureScene(() => !active());
        if (!active() || !diagnostics.sourceTriangles) throw new Error('Surface Cache requires captured static geometry.');
        let points: readonly ProbePoint[] = [];
        if (modelAsset) {
            try {
                points = readSavedProbeLayout(modelContents, this.getProbePlacement(), this.getLightDomain());
            } catch {
                // A stale model can still use the independently baked static receiver paths after retraining.
            }
        }
        const client = new ProbeGeometryGuideClient(openProbeWorker(this.workerScriptPath));
        try {
            const baked = await client.bakeSurfaceCache(snapshot, points, layout, fineRayCount, this.copySurfaceCacheBytes(true));
            if (!current()) throw new Error('The static scene or receiver layout changed while baking Surface Cache.');
            return { ...baked, current };
        } finally {
            client.destroy();
        }
    }

    /** Bakes reusable receiver-to-probe visibility for the active model in Web Preview. */
    public async bakeProbeVisibility (): Promise<NeuralProbeVisibilityAssetData> {
        if (JSB || MINIGAME || NODEJS || RUNTIME_BASED || isEditorSceneView()) {
            throw new Error('Bake neural probe visibility in Web Preview.');
        }
        const state = this.runtimeState;
        const field = this._runtimeProbeField;
        if (!field || state?.phase !== 'ready' || !state.models?.length || state.models.some((model) => !model.sourceKey)) {
            throw new Error('Probe visibility requires a ready model with a training fingerprint.');
        }
        const positions: ProbePoint[] = field.data.probes.map(({ position: { x, y, z } }) => [x, y, z]);
        const { snapshot, diagnostics } = await this.captureScene(() => this._runtimeProbeField !== field);
        if (!diagnostics.sourceTriangles || this._runtimeProbeField !== field) throw new Error('No current static geometry to bake.');
        const kinds = state.models.map((model): ProbeLightKind => model.lightKind ?? 'omni');
        const keys = await sceneModelKeys(snapshot, this.getProbePlacement(), kinds, undefined, this.getTrainingRecipes());
        if (state.models.some((model) => keys.get(model.lightKind ?? 'omni') !== model.sourceKey) || this._runtimeProbeField !== field) {
            throw new Error('Capture no longer matches the active neural probe model.');
        }
        const distance = Vec3.distance(field.min, field.max) * 1.001;
        return bakeVisibilityInWorker(snapshot, positions, distance, Array.from(keys.values()));
    }

    /**
     * Get the axis-aligned probe placement region in world space.
     * LightProbeGroup's points use the node's world translation.
     */
    public getWorldBounds (): { min: Vec3; max: Vec3 } {
        const origin = this.node.worldPosition;
        return {
            min: Vec3.add(new Vec3(), this.minPosition, origin),
            max: Vec3.add(new Vec3(), this.maxPosition, origin),
        };
    }

    public async captureScene (interrupted?: () => boolean, options?: { occlusionOnly: boolean }): Promise<NeuralSceneCapture> {
        const scene = this.node.scene;
        const root = this.sourceRoot ?? scene;
        if (!scene || !root || root.scene !== scene) {
            throw new Error('NeuralProbeVolume requires a scene and a capture root in the same scene.');
        }
        return captureNeuralScene(root, this.getLightDomain(), () => (
            !!interrupted?.() || !this.enabledInHierarchy || this.node.scene !== scene
        ), options);
    }

    /** @engineInternal */
    public getProbePlacement (): ProbePlacement {
        const { min, max } = this.getWorldBounds();
        return { min: [min.x, min.y, min.z], max: [max.x, max.y, max.z], count: this.probeCount };
    }

    /** @engineInternal */
    public getTrainingRecipes (): ProbeTrainingRecipes {
        return getProbeTrainingRecipes(this.trainingQuality, this.maxTrainingPoses);
    }

    /** @engineInternal */
    public async getTrainingSourceKeys (
        kinds: readonly ProbeLightKind[],
        subtle?: SubtleCrypto,
        interrupted?: () => boolean,
    ): Promise<[ProbeLightKind, string][]> {
        const placement = this.getProbePlacement();
        const recipes = this.getTrainingRecipes();
        const { snapshot } = await this.captureScene(interrupted);
        return Array.from(await sceneModelKeys(snapshot, placement, kinds, subtle, recipes));
    }

    /** @engineInternal */
    public async checkTrainingSources (
        models: ReadonlyMap<ProbeLightKind, Pick<ProbeModel, 'sourceKey'>>,
        subtle?: SubtleCrypto,
        interrupted?: () => boolean,
    ): Promise<'current' | 'stale' | 'unverified'> {
        const fingerprinted = Array.from(models).filter(([, model]) => model.sourceKey !== undefined);
        if (fingerprinted.length) {
            const keys = new Map(await this.getTrainingSourceKeys(fingerprinted.map(([kind]) => kind), subtle, interrupted));
            if (fingerprinted.some(([kind, model]) => keys.get(kind) !== model.sourceKey)) return 'stale';
        }
        return fingerprinted.length === models.size ? 'current' : 'unverified';
    }

    /** @engineInternal */
    public async checkModelAssetInEditor (subtle?: SubtleCrypto): Promise<'none' | 'current' | 'stale' | 'unverified' | 'unavailable'> {
        if (!EDITOR_NOT_IN_PREVIEW || !this.modelAsset) return 'none';
        if (this.editorPreview) return 'unavailable';
        let models: Map<ProbeLightKind, ProbeModel>;
        try {
            models = deserializeProbeModels(this.modelAsset.json, this.getProbePlacement(), this.getLightDomain());
        } catch {
            return 'stale';
        }
        try {
            return await this.checkTrainingSources(models, subtle ?? getSceneViewSubtleCrypto(), () => this.editorPreview === 1);
        } catch {
            return 'unavailable';
        }
    }

    /** World-space light bounds to pass to a GeometryProbeVolume that shares this Surface Cache. */
    public getLightDomain (): ProbeBounds {
        const { min, max } = this.getWorldLightBounds();
        const lightMin: ProbeBounds['min'] = [min.x, min.y, min.z];
        const lightMax: ProbeBounds['max'] = [max.x, max.y, max.z];
        if (lightMin.some((value, i) => !Number.isFinite(value) || !Number.isFinite(lightMax[i]) || value >= lightMax[i])) {
            throw new Error('The light training bounds must enclose a finite volume.');
        }
        return { min: lightMin, max: lightMax };
    }

    /**
     * Install a runtime probe field using the same topology as an authored LightProbeGroup.
     * Runtime training never rewrites the scene's baked probe positions or coefficients.
     */
    public applyPositions (
        positions: ReadonlyArray<Readonly<Vec3>>,
        initialCoefficients?: Float32Array | null,
        sourceKeys: readonly string[] = [],
    ): LightProbesData {
        const scene = this.node.scene;
        if (!scene) {
            throw new Error('Runtime neural probe fields require an active scene.');
        }
        const { min, max } = this.getWorldBounds();
        if (positions.length !== this.probeCount || positions.some(({ x, y, z }) => (
            !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)
            || x < min.x || y < min.y || z < min.z || x > max.x || y > max.y || z > max.z
        ))) {
            throw new Error('Learned probes must match the configured count and lie inside the volume.');
        }

        const data = createRuntimeProbeData(positions, initialCoefficients);
        data.useSharedReceiverSH = this._useSharedReceiverSH;
        this.applyProbeVisibility(data, sourceKeys);
        this._probeVisibilitySourceKeys = sourceKeys;
        const probeInfo = scene.globals.lightProbeInfo;
        const field = { owner: this, id: this.uuid, priority: this.priority | 0, data, min, max };
        this.clearModelProbeOcclusion();
        probeInfo.setNeuralProbeField(field);
        if (this._probeInfo !== probeInfo) this._probeInfo?.clearNeuralProbeField(this);
        this._probeInfo = probeInfo;
        this._runtimeProbeField = field;
        if (this._modelProbeOcclusion) this.setModelProbeOcclusion(true).catch(warn);
        return data;
    }

    private applyProbeVisibility (data: LightProbesData, sourceKeys: readonly string[]): void {
        // The native probe binding accepts runtime SH, while the visibility query is implemented in TypeScript.
        if (typeof data.setRuntimeVisibility !== 'function') return;
        const { min, max } = this.getWorldBounds();
        const query = readProbeVisibility(
            this._probeVisibilityAsset?.json,
            data.probes.map(({ position }) => position),
            sourceKeys,
            Vec3.distance(min, max),
        );
        if (this._probeVisibilityAsset && !query) warn('Neural probe visibility asset does not match the scene model or probe layout.');
        data.setRuntimeVisibility(query);
    }

    /** @engineInternal */
    public clearRuntimeProbeField (): void {
        this.clearModelProbeOcclusion();
        this._probeInfo?.clearNeuralProbeField(this);
        this._probeInfo = null;
        this._runtimeProbeField = null;
        this._probeVisibilitySourceKeys = [];
    }

    private scheduleTraining (): void {
        if ((!EDITOR_NOT_IN_PREVIEW || cclegacy.GAME_VIEW) && (this.modelAsset || (!JSB && this.autoTrain))) {
            director.once(Director.EVENT_AFTER_DRAW, this.startTraining, this);
        }
    }

    private startEditorPreview (): void {
        director.on(Director.EVENT_BEFORE_DRAW, this.updateEditorPreview, this);
        this.scheduleEditorTrainingCheck(0);
        this.repaintSceneView();
    }

    private getEditorTrainingRoot (): Node | null {
        if (!this.editorAutoRetrain || !this.editorPreview || !this.enabledInHierarchy
            || !this.modelAsset || !isEditorSceneView()) return null;
        const scene = this.node.scene;
        const root = this.sourceRoot ?? scene;
        return root && root.scene === scene ? root : null;
    }

    private scheduleEditorTrainingCheck (delay = editorTrainingPollMs): void {
        if (this._editorTrainingTimer !== null || !this.getEditorTrainingRoot()) return;
        // Scene View sleeps between redraws. Poll edit metadata without requesting new frames.
        this._editorTrainingTimer = setTimeout(() => {
            this._editorTrainingTimer = null;
            this.checkEditorTrainingInputs();
        }, delay);
    }

    private getEditorPlacementRevision (): string {
        const { min, max } = this.getWorldBounds();
        const light = this.useProbeBoundsForLight ? { min, max } : this.getWorldLightBounds();
        const bounds = [min, max, light.min, light.max];
        return [this.probeCount, ...bounds.map(({ x, y, z }) => `${x},${y},${z}`)].join('|');
    }

    private getEditorInputRevision (root: Node, placement = this.getEditorPlacementRevision()): string {
        return `${placement}:${JSON.stringify(this.getTrainingRecipes())}:${getEditorTrainingInputRevision(root)}`;
    }

    private checkEditorTrainingModel (models: readonly ProbeModel[] | undefined, boundAsset: boolean, now: number): void {
        if (!models || models === this._editorRecipeCheckedModels) return;
        this._editorRecipeCheckedModels = models;
        // The scene may have changed before automatic retraining was enabled. A bound model's
        // fingerprint is checked once, and the controller skips the Worker when it still matches.
        const checkBoundInputs = boundAsset && models.length > 0 && models.every(({ sourceKey }) => !!sourceKey);
        const recipes = this.getTrainingRecipes();
        const staleRecipe = models.some(({ lightKind = 'omni', training }) => {
            const recipe = recipes[lightKind];
            const { samples, epochs, adaptiveSampling, sampleBudget } = training;
            if (sampleBudget !== undefined) {
                return !!adaptiveSampling !== !!recipe.adaptiveSampling || sampleBudget !== recipe.trainingCount || epochs !== recipe.epochs;
            }
            const legacyOmni = lightKind === 'omni' && ((samples === 320 && epochs === 320) || (samples === 640 && epochs === 420));
            return legacyOmni && (!!recipe.adaptiveSampling || samples !== recipe.trainingCount || epochs !== recipe.epochs);
        });
        if (checkBoundInputs || staleRecipe) this._editorTrainingPendingAt ??= now + editorTrainingQuietMs;
    }

    private checkEditorTrainingInputs (): void {
        const root = this.getEditorTrainingRoot();
        if (!root) {
            this.stopEditorTrainingChecks();
            return;
        }
        try {
            const placement = this.getEditorPlacementRevision();
            const revision = this.getEditorInputRevision(root, placement);
            const now = performance.now();
            const controller = this._controller;
            this.checkEditorTrainingModel(controller?.state.models, controller?.state.modelSource === 'asset', now);
            if (root !== this._editorTrainingRoot || revision !== this._editorTrainingRevision) {
                if (this._editorTrainingRevision !== null || (this._editorPreviewSettings && this._editorPreviewSettings !== placement)) {
                    this._editorTrainingPendingAt = now + editorTrainingQuietMs;
                    this._cancelEditorModelSave?.();
                    this._cancelEditorModelSave = null;
                    controller?.cancelEditorTraining();
                }
                this._editorTrainingRoot = root;
                this._editorTrainingRevision = revision;
            } else if (this._editorTrainingPendingAt !== null && now >= this._editorTrainingPendingAt
                && controller?.state.modelSource) {
                this._editorTrainingPendingAt = null;
                const current = (): boolean => this._controller === controller
                    && this.getEditorTrainingRoot() === root && this._editorTrainingRevision === revision;
                const confirm = (): boolean => current() && this.getEditorInputRevision(root) === revision;
                const previousModels = controller.state.models;
                const previousAsset = this.modelAsset;
                controller.refreshEditorTraining(current, confirm).then(() => {
                    this.stageEditorModelSave(controller, previousModels, previousAsset, confirm);
                }).catch(warn);
            }
        } finally {
            this.scheduleEditorTrainingCheck();
        }
    }

    private stageEditorModelSave (
        controller: NeuralProbeController,
        previous: readonly ProbeModel[] | undefined,
        asset: JsonAsset | null,
        current: () => boolean,
    ): boolean {
        const models = controller.state.models;
        const scene = this.node.scene;
        if (!scene || !models?.length || models === previous || !current()) return false;
        this._cancelEditorModelSave?.();
        this._cancelEditorModelSave = deferSceneViewProbeSave({
            scene,
            prepare: async (): Promise<SceneViewProbeBinding | null> => {
                const binding = await this.prepareEditorModelBinding(models, () => controller.state.models === models
                    && this.modelAsset === asset && current());
                if (!binding) return null;
                return {
                    current: binding.current,
                    bind: (): (() => void) => {
                        const pending = this._cancelEditorModelSave;
                        const rollback = binding.bind();
                        this._cancelEditorModelSave = null;
                        return (): void => {
                            rollback();
                            if (!this._cancelEditorModelSave && current()) this._cancelEditorModelSave = pending;
                        };
                    },
                };
            },
        });
        if (!this._cancelEditorModelSave) warn('This Creator Scene View has no supported neural probe model save hook.');
        return !!this._cancelEditorModelSave;
    }

    private stopEditorTrainingChecks (): void {
        if (this._editorTrainingTimer !== null) clearTimeout(this._editorTrainingTimer);
        this._editorTrainingTimer = null;
        this._editorTrainingRoot = null;
        this._editorTrainingRevision = null;
        this._editorTrainingPendingAt = null;
        this._editorRecipeCheckedModels = null;
        this._cancelEditorModelSave?.();
        this._cancelEditorModelSave = null;
        this._controller?.cancelEditorTraining();
    }

    private async prepareEditorModelBinding (models: readonly ProbeModel[], current: () => boolean): Promise<SceneViewProbeBinding | null> {
        const sceneUuid = this.node.scene?.uuid;
        if (!sceneUuid || !current()) return null;
        const sceneAsset = await Editor.Message.request('asset-db', 'query-asset-info', sceneUuid);
        if (typeof sceneAsset?.url !== 'string' || !sceneAsset.url.endsWith('.scene') || !current()) return null;
        const imported = await importSceneViewProbeAsset({ sceneUuid, componentUuid: this.uuid }, models, current);
        if (!imported || !current()) return null;
        const asset = await new Promise<JsonAsset>((resolve, reject) => {
            assetManager.loadAny<JsonAsset>(imported.uuid, (error, value) => {
                if (error || !(value instanceof JsonAsset)) reject(error ?? new Error('Creator did not import a probe JsonAsset.'));
                else resolve(value);
            });
        });
        if (!current()) return null;

        const apply = (value: JsonAsset | null): void => {
            this.modelAsset = value;
            // Binding or rolling back the asset must not rebuild the viewport's active field.
            this._editorPreviewAsset = value;
            this._editorPreviewModel = value?.json ?? null;
            this.repaintSceneView();
        };
        return {
            current,
            bind: (): (() => void) => {
                const previous = this.modelAsset;
                apply(asset);
                return (): void => {
                    if (this.modelAsset === asset) apply(previous);
                };
            },
        };
    }

    private repaintSceneView (): void {
        if (this._editorPreviewRepaintQueued) return;
        this._editorPreviewRepaintQueued = true;
        queueMicrotask(() => {
            this._editorPreviewRepaintQueued = false;
            if (isEditorSceneView()) globalThis.cce?.Engine?.repaintInEditMode?.();
        });
    }

    private watchEditorPreviewLights (): void {
        const nodes = new Set<Node>();
        for (const light of this._controller?.getSourceLights() ?? []) {
            for (let node: Node | null = light.node; node; node = node.parent) nodes.add(node);
        }
        for (const node of this._editorPreviewLightNodes) {
            if (nodes.has(node)) continue;
            node.off(NodeEventType.TRANSFORM_CHANGED, this.repaintSceneView, this);
            this._editorPreviewLightNodes.delete(node);
        }
        for (const node of nodes) {
            if (this._editorPreviewLightNodes.has(node)) continue;
            // Scene View can be idle when an Inspector edit or a parent transform moves a light.
            node.on(NodeEventType.TRANSFORM_CHANGED, this.repaintSceneView, this);
            this._editorPreviewLightNodes.add(node);
        }
    }

    private updateEditorPreview (): void {
        if (!this.editorPreview || !this.enabledInHierarchy || !isEditorSceneView()) {
            this.stopEditorPreview();
            return;
        }
        const now = performance.now();
        if (now < this._nextEditorPreviewUpdate) {
            // Scene View sleeps between edits, so a coalesced edit needs one trailing update.
            if (this._editorPreviewTimer === null) {
                this._editorPreviewTimer = setTimeout(() => {
                    this._editorPreviewTimer = null;
                    this.updateEditorPreview();
                }, this._nextEditorPreviewUpdate - now);
            }
            return;
        }
        this._nextEditorPreviewUpdate = now + editorPreviewIntervalMs;
        const asset = this.modelAsset;
        const model = asset?.json ?? null;
        if (!model && !this._editorPreviewModel && !this._controller) return;
        const settings = this.getEditorPlacementRevision();
        const field = this._runtimeProbeField;
        const priority = this.priority | 0;
        const priorityChanged = field !== null && field.priority !== priority;
        const settingsChanged = this._editorPreviewSettings !== settings;
        const keepField = field !== null && this.getEditorTrainingRoot() !== null;
        if (this._editorPreviewAsset !== asset || this._editorPreviewModel !== model || (!keepField && (settingsChanged || priorityChanged))) {
            this.disposeController();
            this._editorPreviewAsset = asset;
            this._editorPreviewModel = model;
            this._editorPreviewSettings = settings;
            if (model) this.startTraining();
            this.scheduleEditorTrainingCheck(0);
            this.watchEditorPreviewLights();
            return;
        }
        if (settingsChanged && this._editorTrainingRevision === null) {
            // An edit can reach the renderer before the first polling sample after enabling auto retrain.
            this._editorTrainingPendingAt = now + editorTrainingQuietMs;
        }
        this._editorPreviewSettings = settings;
        if (field && priorityChanged) {
            this._runtimeProbeField = { ...field, priority };
            this._probeInfo?.setNeuralProbeField(this._runtimeProbeField);
        }
        this._controller?.update();
        this.scheduleEditorTrainingCheck();
        this.watchEditorPreviewLights();
    }

    private stopEditorPreview (): void {
        director.off(Director.EVENT_BEFORE_DRAW, this.updateEditorPreview, this);
        if (this._editorPreviewTimer !== null) clearTimeout(this._editorPreviewTimer);
        this._editorPreviewTimer = null;
        this._editorPreviewAsset = null;
        this._editorPreviewModel = null;
        this._editorPreviewSettings = '';
        this._nextEditorPreviewUpdate = 0;
        this.disposeController();
        this.watchEditorPreviewLights();
    }

    private disposeController (): void {
        const repaint = !!this._runtimeProbeField && isEditorSceneView();
        this.stopEditorTrainingChecks();
        this._controller?.dispose();
        this._controller = null;
        this.clearRuntimeProbeField();
        if (repaint) this.repaintSceneView();
    }

    private getWorldLightBounds (): { min: Vec3; max: Vec3 } {
        if (this.useProbeBoundsForLight) return this.getWorldBounds();
        const origin = this.node.worldPosition;
        return {
            min: Vec3.add(new Vec3(), this.minLightPosition, origin),
            max: Vec3.add(new Vec3(), this.maxLightPosition, origin),
        };
    }

    private getEditorProbePositions (): readonly Vec3[] {
        const installed = this.runtimeProbeData;
        if (installed) return installed.probes.map(({ position }) => position);
        const model = this.modelAsset?.json;
        const settings = this.getEditorPlacementRevision();
        if (model === this._probeGizmoModel && settings === this._probeGizmoSettings) return this._probeGizmoPositions;
        this._probeGizmoModel = model;
        this._probeGizmoSettings = settings;
        this._probeGizmoPositions = [];
        if (model) {
            try {
                const models = deserializeProbeModels(model, this.getProbePlacement(), this.getLightDomain());
                const first = models.values().next().value as ProbeModel | undefined;
                this._probeGizmoPositions = first?.placement.positions.map((position) => new Vec3(...position)) ?? [];
            } catch {
                // The bound model cannot provide locations for this volume.
            }
        }
        return this._probeGizmoPositions;
    }

    private drawEditorBounds (): void {
        if (!isEditorSceneView() || !editorBounds || !probeBoundsColor || !lightBoundsColor || !probePositionsColor
            || !this.node.activeInHierarchy || (!this.enabledInHierarchy && !this.showProbePositions)
            || Editor.Selection.getLastSelected('node') !== this.node.uuid) return;
        const scene = this.node.scene?.renderScene;
        const root = director.root;
        if (!scene || !root) return;
        const bounds = this.getWorldBounds();
        const volumes = [{ ...bounds, color: probeBoundsColor }];
        if (!this.useProbeBoundsForLight) volumes.push({ ...this.getWorldLightBounds(), color: lightBoundsColor });
        const positions = this.showProbePositions ? this.getEditorProbePositions() : [];
        for (const window of root.windows) {
            for (const camera of window.cameras) {
                if (!camera.enabled || camera.scene !== scene
                    || (camera.cameraUsage !== CameraUsage.SCENE_VIEW && camera.cameraUsage !== CameraUsage.EDITOR)) continue;
                camera.initGeometryRenderer();
                const renderer = camera.geometryRenderer;
                if (!renderer) continue;
                if (this.enabledInHierarchy) {
                    for (const { min, max, color } of volumes) {
                        if (!(min.x < max.x && min.y < max.y && min.z < max.z)
                            || ![min.x, min.y, min.z, max.x, max.y, max.z].every(Number.isFinite)) continue;
                        geometry.AABB.fromPoints(editorBounds, min, max);
                        renderer.addBoundingBox(editorBounds, color, true, false);
                    }
                }
                if (positions.length) drawProbePositionGizmos(renderer, positions, probePositionsColor, Vec3.distance(bounds.min, bounds.max));
            }
        }
    }

    private startTraining (): void {
        try {
            this.getController().start().catch(warn);
        } catch (error) {
            warn(error);
        }
    }

    private getController (): ReturnType<typeof createNeuralProbeController> {
        if (!this.enabledInHierarchy || !this.node.scene) {
            throw new Error('NeuralProbeVolume requires an active scene.');
        }
        this._controller ??= createNeuralProbeController(this, isEditorSceneView() ? (): void => this.repaintSceneView() : undefined);
        return this._controller;
    }
}
