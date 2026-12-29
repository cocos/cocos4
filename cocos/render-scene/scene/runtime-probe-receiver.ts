import { EDITOR } from 'internal:constants';
import { Vec3, Vec4, geometry, cclegacy, v3 } from '../../core';
import { API, AttributeName, BufferInfo, BufferUsageBit, MemoryUsageBit } from '../../gfx';
import type { Buffer, DescriptorSet, Device } from '../../gfx';
import { UBOSHEnum, UBONeuralSurfaceSH, UBONeuralVolumeSH, UBONeuralPointShadow, HAS_NEURAL_VOLUME_SH_LAYOUT } from '../../rendering/define';
import type { IMacroPatch } from '../core/pass';
import type { RenderingSubMesh } from '../../asset/assets/rendering-sub-mesh';
import { MobilityMode } from '../../scene-graph/node-enum';
import type { Model } from './model';
import type { LightProbesData } from '../../gi/light-probe/light-probe';
import type { RuntimeProbeWeights } from '../../gi/visibility/probe-visibility';
import type { SH } from '../../gi/light-probe/sh';
import { getPipelineSceneData } from '../../rendering/pipeline-scene-data-utils';
import {
    getNeuralSurfacePlane, isLargeNeuralPlane, makeNeuralSurfaceSamples, NeuralSurfacePreparation, NeuralSurfaceProbeSamples,
    NeuralSurfaceRefresh, uploadRuntimeProbeSH, SharedNeuralVolumeSH, USE_PREVIEW_NEURAL_RECEIVER_BUDGET,
    USE_NEURAL_RECEIVER_BUDGET as budgetNeuralReceivers,
} from './neural-surface-sh';
import type { NeuralSurfacePlane } from './neural-surface-sh';
import { getNeuralReceiverBox, makeNeuralBoxSamples } from './neural-box-sh';

const neuralSurfaceProbePatches: IMacroPatch[] = [{ name: 'CC_USE_NEURAL_SURFACE_SH', value: true }];
const optimizedNeuralSurfaceProbePatches: IMacroPatch[] = [
    { name: 'CC_USE_NEURAL_SURFACE_SH', value: true },
    { name: 'CC_USE_OPTIMIZED_NEURAL_SURFACE_SH', value: true },
];
const sharedNeuralSurfaceProbePatches: IMacroPatch[] = [
    ...optimizedNeuralSurfaceProbePatches,
    { name: 'CC_USE_SHARED_NEURAL_SURFACE_SH', value: true },
];
const sharedLocalBlend = 'CC_USE_SHARED_NEURAL_LOCAL_BLEND';
// All coefficients are consumed synchronously by updateUBOData before the upload.
const receiverCoefficients: Vec3[] = [];
// Shader metadata is shared by all instances of a program. Avoid rescanning the
// same macro list on every hybrid receiver every frame. Reimports get a new list.
const localBlendSupport = new WeakMap<object, boolean>();
const sharedLocalNeuralSurfaceProbePatches: IMacroPatch[] = [
    ...sharedNeuralSurfaceProbePatches,
    { name: sharedLocalBlend, value: true },
];
const neuralPointShadowPatches: IMacroPatch[] = [{ name: 'CC_USE_NEURAL_POINT_SHADOW', value: true }];
const probeSpotPatches: IMacroPatch[] = [{ name: 'CC_USE_PROBE_SPOT_LIGHTING', value: true }];

/** Per-model state for the optional Web receiver. The baked SH path stays in Model. */
export class RuntimeProbeReceiver {
    private _lastWorldBoundCenter = v3(Infinity, Infinity, Infinity);
    private _lastLightProbesData: LightProbesData | null = null;
    private _activeNeuralProbeOwner = '';
    private _lastLightProbeRevision = -1;
    private _neuralProbeWeights: Vec4 | null = null;
    private _neuralProbeTopology: LightProbesData['tetrahedrons'] | null = null;
    private _visibleNeuralProbeWeights: RuntimeProbeWeights | null = null;
    private _lastNeuralProbeVisibilityRevision = -1;
    private _lastNeuralProbeMovableVisibility = false;
    private _useNeuralProbe = false;
    private _useProbeSpotLighting = false;
    private _useNeuralSurfaceProbe = false;
    private _useSharedNeuralSurfaceProbe = false;
    private _neuralPointShadowBuffer: Buffer | null = null;
    private _neuralSurfaceMesh: RenderingSubMesh | null = null;
    private _neuralSurfaceShape: NeuralSurfacePlane | geometry.AABB | null = null;
    private _neuralSurfaceSamples: NeuralSurfaceProbeSamples | null = null;
    private _neuralSurfacePreparation: NeuralSurfacePreparation | null = null;
    private _neuralSurfaceRefresh: NeuralSurfaceRefresh | null = null;
    private _neuralSurfaceLightingPending = false;
    private _localNeuralSurfaceSHBuffer: Buffer | null = null;
    private _sharedNeuralVolumeSH: SharedNeuralVolumeSH | null = null;

    constructor (
        private readonly _model: Model,
        private readonly _device: Device,
        private readonly _isDefaultModel: boolean,
        private readonly _rebind: () => Float32Array | null,
        private readonly _upload: () => void,
    ) {}

    public get owner (): string { return this._activeNeuralProbeOwner; }
    public get active (): boolean { return this._useNeuralProbe; }

    public suspend (): void {
        if (!budgetNeuralReceivers) return;
        this.cancelNeuralSurfacePreparation();
        this._neuralSurfaceRefresh?.cancel();
    }

    public clear (): void {
        this._lastLightProbesData = null;
        this._neuralSurfaceRefresh?.cancel();
        this._activeNeuralProbeOwner = '';
    }

    public detach (): void {
        this._sharedNeuralVolumeSH?.release();
        this._sharedNeuralVolumeSH = null;
        this.invalidateNeuralSurface();
    }

    public destroy (): void {
        this.detach();
        this._localNeuralSurfaceSHBuffer?.destroy();
        this._localNeuralSurfaceSHBuffer = null;
    }

    public upload (target: Buffer, values: Float32Array): void {
        if (this._device.gfxAPI === API.WEBGPU) {
            uploadRuntimeProbeSH(this._device, target, values.buffer as ArrayBuffer, values.byteLength);
        } else {
            target.update(values);
        }
    }

    public getPatches (patches: IMacroPatch[] | null): IMacroPatch[] | null {
        if (this._useProbeSpotLighting) {
            patches = patches ? patches.concat(probeSpotPatches) : probeSpotPatches;
        }
        if (this._useNeuralSurfaceProbe) {
            let surfacePatches = neuralSurfaceProbePatches;
            if (this._useSharedNeuralSurfaceProbe) {
                surfacePatches = this._neuralSurfaceSamples?.hasLocalLighting
                    ? sharedLocalNeuralSurfaceProbePatches : sharedNeuralSurfaceProbePatches;
            } else if (this._device?.gfxAPI === API.WEBGPU || (HAS_NEURAL_VOLUME_SH_LAYOUT && this._device?.gfxAPI === API.WEBGL2)) {
                surfacePatches = optimizedNeuralSurfaceProbePatches;
            }
            patches = patches ? patches.concat(surfacePatches) : surfacePatches;
        }
        if (this._neuralPointShadowBuffer) {
            patches = patches ? patches.concat(neuralPointShadowPatches) : neuralPointShadowPatches;
        }
        return patches;
    }

    public bind (descriptorSet: DescriptorSet): void {
        const shared = this._sharedNeuralVolumeSH;
        if (shared && descriptorSet.layout.bindings.some(({ binding }) => binding === UBONeuralVolumeSH.BINDING)) {
            descriptorSet.bindBuffer(UBONeuralVolumeSH.BINDING, shared.buffer);
        }
        if (this._neuralPointShadowBuffer && descriptorSet.layout.bindings.some(({ binding }) => binding === UBONeuralPointShadow.BINDING)) {
            descriptorSet.bindBuffer(UBONeuralPointShadow.BINDING, this._neuralPointShadowBuffer);
        }
        if (this._useNeuralSurfaceProbe && descriptorSet.layout.bindings.some(({ binding }) => binding === UBONeuralSurfaceSH.BINDING)) {
            if (!this._localNeuralSurfaceSHBuffer) {
                this._localNeuralSurfaceSHBuffer = this._device.createBuffer(new BufferInfo(
                    BufferUsageBit.UNIFORM | BufferUsageBit.TRANSFER_DST,
                    MemoryUsageBit.DEVICE,
                    UBONeuralSurfaceSH.SIZE,
                    UBONeuralSurfaceSH.SIZE,
                ));
            }
            descriptorSet.bindBuffer(UBONeuralSurfaceSH.BINDING, this._localNeuralSurfaceSHBuffer);
        }
        // A probe variant can activate after SubModel.update(). Commit all its bindings
        // together so even a center-only receiver sees the SH buffer on its first draw.
        if (this._useNeuralProbe || this._neuralPointShadowBuffer) descriptorSet.update();
    }

    public invalidateNeuralSurface (): void {
        this._neuralSurfaceRefresh?.cancel();
        this._neuralSurfaceMesh = null;
        this._neuralSurfaceShape = null;
        this._neuralSurfaceSamples?.dispose();
        this._neuralSurfaceSamples = null;
        this.cancelNeuralSurfacePreparation();
    }

    private selectSharedVolumeSH (surface: NeuralSurfaceProbeSamples | null, api: API | undefined): boolean {
        const previous = this._sharedNeuralVolumeSH;
        const data = surface?.data;
        const shared = HAS_NEURAL_VOLUME_SH_LAYOUT && data?.useSharedReceiverSH && this._model.scene && surface
            && api === API.WEBGL2 && data.probes.length <= UBONeuralVolumeSH.MAX_PROBES
            && this.hasSharedSurfaceShader(surface.hasLocalLighting) ? data : null;
        if ((previous?.data ?? null) === shared) return this._useSharedNeuralSurfaceProbe !== !!shared;
        this._sharedNeuralVolumeSH = shared ? SharedNeuralVolumeSH.acquire(shared, this._device) : null;
        previous?.release();
        return true;
    }

    private hasSharedSurfaceShader (requiresLocalBlend = false): boolean {
        const subModel = this._model.subModels[0];
        if (!subModel || !subModel.descriptorSet.layout.bindings.some(({ binding }) => binding === UBONeuralVolumeSH.BINDING)) return false;
        let capable = false;
        for (const pass of subModel.passes) {
            const blocks = pass.shaderInfo?.builtins.locals.blocks;
            if (!blocks) continue;
            let surface = false;
            let volume = false;
            for (let i = 0; i < blocks.length; ++i) {
                const name = blocks[i].name;
                if (name === UBONeuralSurfaceSH.NAME) surface = true;
                if (name === UBONeuralVolumeSH.NAME) volume = true;
            }
            if (!surface) continue;
            if (!volume) return false;
            if (requiresLocalBlend) {
                const defines = pass.shaderInfo.defines;
                if (!defines) return false;
                let blend = localBlendSupport.get(defines);
                if (blend === undefined) {
                    blend = defines.some(({ name }) => name === sharedLocalBlend);
                    localBlendSupport.set(defines, blend);
                }
                if (!blend) return false;
            }
            capable = true;
        }
        return capable;
    }

    private cancelNeuralSurfacePreparation (): void {
        this._neuralSurfacePreparation?.cancel();
        this._neuralSurfacePreparation = null;
    }

    private getNeuralSurfaceSamples (data: LightProbesData | undefined): NeuralSurfaceProbeSamples | null {
        const api = this._device?.gfxAPI;
        const subMesh = this._model.subModels[0]?.subMesh;
        if (!data || !this._model.modelBounds || this._model.node?.mobility !== MobilityMode.Static
            || !this._isDefaultModel || this._model.subModels.length !== 1 || (api !== API.WEBGL2 && api !== API.WEBGPU)
            || !subMesh?.mesh || subMesh.subMeshIdx === undefined
            || (!data.hasRuntimeMovableVisibility
                && (!data.hasRuntimeCoefficients || !isLargeNeuralPlane(this._model.modelBounds, this._model.node.worldScale)))) {
            this.cancelNeuralSurfacePreparation();
            return null;
        }
        if (this._neuralSurfaceMesh !== subMesh) {
            this.cancelNeuralSurfacePreparation();
            this._neuralSurfaceMesh = subMesh;
            const normals = subMesh.mesh.readAttribute(subMesh.subMeshIdx, AttributeName.ATTR_NORMAL);
            this._neuralSurfaceShape = normals ? getNeuralSurfacePlane(this._model.modelBounds, normals) : null;
            if (normals && !this._neuralSurfaceShape) {
                const vertices = subMesh.mesh.readAttribute(subMesh.subMeshIdx, AttributeName.ATTR_POSITION);
                this._neuralSurfaceShape = vertices ? getNeuralReceiverBox(this._model.modelBounds, vertices, normals) : null;
            }
            this._neuralSurfaceSamples?.dispose();
            this._neuralSurfaceSamples = null;
        }
        const shape = this._neuralSurfaceShape;
        if (!shape || (!data.hasRuntimeMovableVisibility && !('normalAxis' in shape))) {
            this.cancelNeuralSurfacePreparation();
            return null;
        }
        const world = this._model.node.worldMatrix;
        if (this._neuralSurfaceSamples?.matches(data, world)) return this._neuralSurfaceSamples;
        if (budgetNeuralReceivers) {
            const preparation = this._neuralSurfacePreparation;
            if (preparation?.matches(data, world)) {
                const samples = preparation.take();
                if (samples) this._neuralSurfacePreparation = null;
                return samples;
            }
            preparation?.cancel();
            this._neuralSurfacePreparation = null;
            this._neuralSurfacePreparation = new NeuralSurfacePreparation(data, world, (matrix) => ('normalAxis' in shape
                ? makeNeuralSurfaceSamples(shape, matrix) : makeNeuralBoxSamples(shape, matrix)), data.hasRuntimeMovableVisibility);
            return null;
        }
        const samples = 'normalAxis' in shape ? makeNeuralSurfaceSamples(shape, world) : makeNeuralBoxSamples(shape, world);
        return samples ? new NeuralSurfaceProbeSamples(data, world, samples) : null;
    }

    public update (localSHData: Float32Array | null, hasLightmap: boolean): void {
        if ((!this._model.useLightProbe && !this._model.allowNeuralProbe && !this._useNeuralProbe && !this._useProbeSpotLighting
            && !this._neuralPointShadowBuffer) || !this._model.worldBounds) {
            this._neuralSurfaceRefresh?.cancel();
            this.selectSharedVolumeSH(null, undefined);
            return;
        }

        const center = this._model.worldBounds.center;
        const sceneGlobals = this._model.node?.scene?.globals;
        const probeInfo = this._model.allowNeuralProbe && !this._model.isDynamicBatching && (!hasLightmap || sceneGlobals?.disableLightmap)
            ? sceneGlobals?.lightProbeInfo : null;
        const field = probeInfo?.findNeuralProbeField(center);
        // Never switch direct-light falloff at a volume boundary or when only indirect light is muted.
        const probeSpotLighting = !!probeInfo?.hasRuntimeProbeVolumes;
        const useNeural = !!field;
        const surface = this.getNeuralSurfaceSamples(field?.data);
        // Keep center lighting until an unfiltered grid is ready. Occluded meshes must wait for visibility.
        const surfacePending = this._neuralSurfacePreparation?.isPending
            && (field?.data.hasRuntimeMovableVisibility || field?.data.hasRuntimeVisibility);
        const surfaceChanged = surface !== this._neuralSurfaceSamples;
        const blendChanged = surfaceChanged && surface?.hasLocalLighting !== this._neuralSurfaceSamples?.hasLocalLighting;
        if (surfaceChanged) this._neuralSurfaceSamples?.dispose();
        this._neuralSurfaceSamples = surface;
        const useSurface = !!surface;
        const api = this._device?.gfxAPI;
        const sharedChanged = this.selectSharedVolumeSH(surface, api) || (this._useSharedNeuralSurfaceProbe && blendChanged);
        const shared = this._sharedNeuralVolumeSH;
        const pointShadowBuffer = this._model.receiveShadow && (api === API.WEBGL2 || api === API.WEBGPU)
            ? probeInfo?.findNeuralProbeField(center, 'point-shadow')?.data.runtimePointShadow?.getBuffer(this._device) ?? null : null;
        if (useNeural !== this._useNeuralProbe || useSurface !== this._useNeuralSurfaceProbe || sharedChanged
            || probeSpotLighting !== this._useProbeSpotLighting || pointShadowBuffer !== this._neuralPointShadowBuffer) {
            this._useProbeSpotLighting = probeSpotLighting;
            this._useNeuralProbe = useNeural;
            this._useNeuralSurfaceProbe = useSurface;
            this._useSharedNeuralSurfaceProbe = !!shared;
            this._neuralPointShadowBuffer = pointShadowBuffer;
            this._model.tetrahedronIndex = -1;
            this._neuralProbeTopology = null;
            this._visibleNeuralProbeWeights = null;
            this._lastNeuralProbeVisibilityRevision = -1;
            this._lastNeuralProbeMovableVisibility = false;
            localSHData = this._rebind();
            if (!useNeural) this.clear();
        }

        if (!field || !localSHData) {
            this._neuralSurfaceRefresh?.cancel();
            this._neuralSurfaceLightingPending = false;
            return;
        }

        if (surfacePending) {
            this._neuralSurfaceRefresh?.cancel();
            // A static mesh's center can borrow SH from the wrong side of a wall. While its
            // receiver is queued, keep its neural contribution dark and leave direct lighting intact.
            if (!this._neuralSurfaceLightingPending) this._model.clearSHUBOs();
            this._neuralSurfaceLightingPending = true;
            return;
        }
        const surfaceWasPending = this._neuralSurfaceLightingPending;
        this._neuralSurfaceLightingPending = false;

        const lightProbes = getPipelineSceneData().lightProbes;
        const data = field.data;
        if (data.empty()) {
            this._neuralSurfaceRefresh?.cancel();
            if (this._lastLightProbesData) {
                this._lastLightProbesData = null;
                this._model.tetrahedronIndex = -1;
                this._model.clearSHUBOs();
            }
            return;
        }

        const last = this._lastWorldBoundCenter;
        const sameProbes = data === this._lastLightProbesData;
        const sameCenter = Vec3.strictEquals(center, last);
        // A static mesh may have its bounds center inside its own occluding surface.
        const useMovableVisibility = !data.hasRuntimeVisibility && data.hasRuntimeMovableVisibility
            && this._model.node?.mobility === MobilityMode.Movable;
        const sameMovableVisibility = useMovableVisibility === this._lastNeuralProbeMovableVisibility;
        const reduceRinging = lightProbes?.reduceRinging ?? 0;
        if (surface && shared) {
            shared.update(reduceRinging);
            if ((surfaceChanged || sharedChanged) && this._localNeuralSurfaceSHBuffer) {
                surface.uploadSharedLayout(this._device, this._localNeuralSurfaceSHBuffer, reduceRinging);
            }
        }
        const localChanged = shared && surface?.needsSharedLocalUpload(reduceRinging);
        if ((!EDITOR || USE_PREVIEW_NEURAL_RECEIVER_BUDGET) && sameProbes
            && data.revision === this._lastLightProbeRevision && sameCenter && sameMovableVisibility
            && !surfaceWasPending && !surfaceChanged && !sharedChanged
            && (shared ? !localChanged : !surface?.needsUpload)) {
            this._neuralSurfaceRefresh?.cancel();
            return;
        }

        // A warmed static receiver can retain its current local SH until its scheduled upload.
        // New owners, changed surfaces and disabled lighting must take effect in the same frame.
        if (budgetNeuralReceivers && surface && data.hasRuntimeCoefficients
            && field.id === this._activeNeuralProbeOwner
            && sameProbes && sameCenter && !surfaceChanged && !surfaceWasPending && !sharedChanged && this._model.scene) {
            const refresh = this._neuralSurfaceRefresh ??= new NeuralSurfaceRefresh(() => {
                if (this._model.enabled && this._model.scene) this._model.updateSHUBOs();
            });
            if (!refresh.isFlushing) {
                if (!refresh.isQueued) {
                    const layer = this._model.node.layer;
                    const bounds = this._model.worldBounds;
                    const visible = this._model.scene.cameras.some((camera) => camera.enabled
                        && ((camera.visibility & layer) === layer || (camera.visibility & this._model.visFlags))
                        && geometry.intersect.aabbFrustum(bounds, camera.frustum));
                    refresh.enqueue(visible, !!localChanged);
                } else if (localChanged) {
                    refresh.prioritizeLocal();
                }
                return;
            }
        }
        this._neuralSurfaceRefresh?.cancel();

        if (localChanged && surface && this._localNeuralSurfaceSHBuffer) {
            surface.uploadSharedLocal(this._device, this._localNeuralSurfaceSHBuffer, reduceRinging);
        }
        if (!shared && surface && (surface.needsUpload || sharedChanged)) {
            surface.update(reduceRinging);
            // Masks stay fixed while lights move. Upload them with a new geometry sample set only.
            // WebGL2 uses the ArrayBuffer to view exactly the requested byte range.
            if (this._localNeuralSurfaceSHBuffer) {
                const byteLength = surfaceChanged || sharedChanged ? surface.buffer.byteLength : surface.coefficientUploadSize;
                uploadRuntimeProbeSH(this._device, this._localNeuralSurfaceSHBuffer, surface.buffer, byteLength);
            }
        }

        const weights = this._neuralProbeWeights ??= new Vec4();
        const topology = data.tetrahedrons;
        const sameTopology = sameProbes && topology === this._neuralProbeTopology;
        const visibilityRevision = data.runtimeVisibilityRevision;
        const useVisibility = data.hasRuntimeVisibility || useMovableVisibility;
        // A new light prediction changes coefficients without moving the probes.
        if (!sameTopology || !sameCenter || !sameMovableVisibility || this._model.tetrahedronIndex < 0
            || visibilityRevision !== this._lastNeuralProbeVisibilityRevision) {
            this._model.tetrahedronIndex = data.getInterpolationWeights(center, sameTopology ? this._model.tetrahedronIndex : -1, weights);
            this._neuralProbeTopology = topology;
            this._lastNeuralProbeVisibilityRevision = visibilityRevision;
            this._lastNeuralProbeMovableVisibility = useMovableVisibility;
            this._visibleNeuralProbeWeights = useVisibility
                ? data.getVisibleRuntimeProbeWeights(center, this._model.tetrahedronIndex, weights, useMovableVisibility) : null;
        }

        const coefficients = receiverCoefficients;
        const sampled = useVisibility
            ? data.getVisibleRuntimeSHCoefficients(this._visibleNeuralProbeWeights, coefficients)
            : data.getInterpolationSHCoefficients(this._model.tetrahedronIndex, weights, coefficients);
        if (sampled) {
            const SHCls: typeof SH = cclegacy.internal.SH;
            SHCls.reduceRinging(coefficients, reduceRinging);
            SHCls.updateUBOData(localSHData, UBOSHEnum.SH_LINEAR_CONST_R_OFFSET, coefficients);
            localSHData[UBOSHEnum.COUNT - 1] = 1;
            this._upload();
            this._activeNeuralProbeOwner = field.id;
        } else {
            this._model.clearSHUBOs();
            if (surface) this._activeNeuralProbeOwner = field.id;
        }

        this._lastWorldBoundCenter.set(center);
        this._lastLightProbesData = data;
        this._lastLightProbeRevision = data.revision;
    }
}
