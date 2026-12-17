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

import { EDITOR_NOT_IN_PREVIEW, NODEJS } from 'internal:constants';
import { ccclass, disallowMultiple, displayName, editable, executeInEditMode, menu, range, serializable, tooltip, type, visible } from 'cc.decorator';
import { Light } from '../../3d/lights/light-component';
import { BufferAsset } from '../../asset/assets/buffer-asset';
import { CCFloat, CCInteger, Color, Enum, Vec3, cclegacy, deserializeTag, geometry, warn } from '../../core';
import type { SerializationInput } from '../../core';
import { Director, director } from '../../game/director';
import { CameraUsage } from '../../render-scene/scene/camera';
import { Component } from '../../scene-graph/component';
import { Node } from '../../scene-graph/node';
import { finiteVolume, includesProbeLight, probeLightScale, setProbeVolumeBounds, useMobileProbeDefaults } from './probe-volume-settings';
import type { LightProbeInfo, NeuralProbeField } from '../../scene-graph/scene-globals';
import type { LightProbesData } from './light-probe';
import { GeometryProbeController } from './geometry-probe-controller';
import type { GeometryProbeInputs, GeometryProbeRuntimeState } from './geometry-probe-controller';
import { getEditorTrainingInputRevision } from './neural-scene';
import type { ProbeGeometryBackendPreference } from './neural/geometry-gpu-contract';
import type { ProbeBounds, ProbePoint } from './neural/types';
import { drawProbePositionGizmos } from './probe-position-gizmo';

export enum GeometryProbeQuality {
    Balanced,
    High,
}

const editorBounds = EDITOR_NOT_IN_PREVIEW ? new geometry.AABB() : null;
const boundsColor = EDITOR_NOT_IN_PREVIEW ? new Color(65, 225, 209, 255) : null;
const editorPollDelay = 200;
const editorEditQuietTime = 500;

function worldPoint (offset: Readonly<Vec3>, origin: Readonly<Vec3>, scale: Readonly<Vec3>): ProbePoint {
    return [origin.x + scale.x * offset.x, origin.y + scale.y * offset.y, origin.z + scale.z * offset.z];
}

function isSceneView (): boolean {
    return EDITOR_NOT_IN_PREVIEW && !NODEJS && !cclegacy.GAME_VIEW;
}

/** A world-aligned volume for live diffuse indirect lighting from opaque static geometry. */
@ccclass('cc.GeometryProbeVolume')
@menu('Rendering/GeometryProbeVolume')
@disallowMultiple
@executeInEditMode
export class GeometryProbeVolume extends Component {
    @serializable
    @editable
    @displayName('Minimum Position')
    public minPosition = new Vec3(-5, -5, -5);

    @serializable
    @editable
    @displayName('Maximum Position')
    public maxPosition = new Vec3(5, 5, 5);

    @editable
    @type(Vec3)
    @displayName('i18n:ENGINE.components.probeVolume.center')
    public get boundsCenter (): Vec3 {
        return Vec3.lerp(new Vec3(), this.minPosition, this.maxPosition, 0.5);
    }

    public set boundsCenter (value: Readonly<Vec3>) {
        setProbeVolumeBounds(this, value, this.boundsSize);
    }

    @editable
    @type(Vec3)
    @displayName('i18n:ENGINE.components.probeVolume.size')
    public get boundsSize (): Vec3 {
        return Vec3.subtract(new Vec3(), this.maxPosition, this.minPosition);
    }

    public set boundsSize (value: Readonly<Vec3>) {
        setProbeVolumeBounds(this, this.boundsCenter, value);
    }

    @serializable
    @editable
    @type(CCInteger)
    @range([8, 128, 1])
    @displayName('i18n:ENGINE.components.probeVolume.probeCount')
    @tooltip('i18n:ENGINE.components.probeVolume.probeCountTip')
    public probeCount = 24;

    /** Maximum static diffuse bounces. Rebuild geometry or retrain a saved model after changing this. */
    @serializable
    @editable
    @type(CCInteger)
    @range([1, 4, 1])
    @displayName('i18n:ENGINE.components.probeVolume.maximumBounces')
    @tooltip('i18n:ENGINE.components.probeVolume.maximumBouncesTip')
    public maximumBounces = 3;

    /** Optional positions measured relative to this node in world axes. */
    @serializable
    @editable
    @type([Vec3])
    @displayName('i18n:ENGINE.components.probeVolume.layoutPositions')
    @tooltip('i18n:ENGINE.components.probeVolume.layoutPositionsTip')
    public layoutPositions: Vec3[] = [];

    @serializable
    @editable
    @type(Enum(GeometryProbeQuality))
    @displayName('i18n:ENGINE.components.probeVolume.quality')
    public geometryQuality = GeometryProbeQuality.Balanced;

    @serializable
    @editable
    @type([Light])
    @displayName('i18n:ENGINE.components.probeVolume.lights')
    @tooltip('i18n:ENGINE.components.probeVolume.lightsTip')
    public lights: (Light | null)[] = [];

    /** Optional runtime indirect multipliers in the same order as Lights. */
    public lightIndirectScales: number[] = [];

    public getLightIndirectScale (light: Light): number {
        return probeLightScale(this.lights, this.lightIndirectScales, light);
    }

    @serializable
    @editable
    @type(CCFloat)
    @range([0, 100, 0.01])
    @displayName('i18n:ENGINE.components.probeVolume.intensity')
    @tooltip('i18n:ENGINE.components.probeVolume.intensityTip')
    public indirectIntensity = 1;

    /** @engineInternal Retain the former units for existing scenes and prefabs. */
    @serializable
    public automaticProbeExposure = true;

    /** @internal */
    public [deserializeTag] (input: SerializationInput): void {
        input.readThis();
        this.automaticProbeExposure = input.readProperty('automaticProbeExposure') === true;
    }

    @serializable
    @editable
    @type(Node)
    @displayName('i18n:ENGINE.components.probeVolume.sourceRoot')
    @tooltip('i18n:ENGINE.components.probeVolume.sourceRootTip')
    public sourceRoot: Node | null = null;

    @serializable
    @editable
    @type(BufferAsset)
    @displayName('i18n:ENGINE.components.probeVolume.surfaceCacheAsset')
    @tooltip('i18n:ENGINE.components.probeVolume.surfaceCacheAssetTip')
    public surfaceCacheAsset: BufferAsset | null = null;

    @serializable
    @editable
    @type(BufferAsset)
    @displayName('i18n:ENGINE.components.probeVolume.receiverVisibilityCacheAsset')
    @tooltip('i18n:ENGINE.components.probeVolume.receiverVisibilityCacheAssetTip')
    public receiverVisibilityCacheAsset: BufferAsset | null = null;

    private _useSharedReceiverSH = useMobileProbeDefaults;

    /** @experimental Shares the light field's SH buffer on compatible WebGL2 receivers. */
    public get useSharedReceiverSH (): boolean { return this._useSharedReceiverSH; }

    public set useSharedReceiverSH (value: boolean) {
        this._useSharedReceiverSH = value;
        if (this._field) this._field.data.useSharedReceiverSH = value;
    }

    @serializable
    private _useSurfaceCache = true;

    @editable
    @visible(function showUseSurfaceCache (this: GeometryProbeVolume) { return !!this.surfaceCacheAsset; })
    @displayName('i18n:ENGINE.components.probeVolume.useSurfaceCache')
    @tooltip('i18n:ENGINE.components.probeVolume.useSurfaceCacheTip')
    public get useSurfaceCache (): boolean { return this._useSurfaceCache; }

    public set useSurfaceCache (enabled: boolean) {
        this.setSurfaceCacheEnabled(enabled).catch(warn);
    }

    /** Changes cache use while retaining the current field until its replacement is evaluated. */
    public async setSurfaceCacheEnabled (enabled: boolean): Promise<boolean> {
        if (enabled === this._useSurfaceCache) return false;
        this._useSurfaceCache = enabled;
        if (!this.enabledInHierarchy || !this.surfaceCacheAsset?.validate()) return false;
        return this._controller?.refreshSurfaceCache() ?? false;
    }

    /** Optional transport domain for sharing a scene capture with a NeuralProbeVolume. */
    public lightDomain: ProbeBounds | null = null;

    /** File packaged under the Worker directory in a mini-game build. */
    @serializable
    @editable
    @displayName('i18n:ENGINE.components.probeVolume.workerScriptPath')
    public workerScriptPath = 'workers/neural-probe.js';

    /** @engineInternal Selects the experimental evaluator on the next refresh. */
    public experimentalGeometryBackend: ProbeGeometryBackendPreference = 'worker';

    @serializable
    @editable
    @displayName('i18n:ENGINE.components.probeVolume.experimentalProgressiveBounces')
    @tooltip('i18n:ENGINE.components.probeVolume.experimentalProgressiveBouncesTip')
    public experimentalProgressiveBounces = useMobileProbeDefaults;

    @serializable
    @editable
    @type(CCInteger)
    @displayName('i18n:ENGINE.components.probeVolume.priority')
    public priority = 0;

    @serializable
    private _editorPreview = 0;

    @serializable
    private _showProbePositions = false;

    @editable
    @displayName('i18n:ENGINE.components.probeVolume.showPositions')
    @tooltip('i18n:ENGINE.components.geometryProbeVolume.showPositionsTip')
    public get showProbePositions (): boolean { return this._showProbePositions; }
    public set showProbePositions (value: boolean) {
        if (value === this._showProbePositions) return;
        this._showProbePositions = value;
        if (isSceneView()) this.repaintSceneView();
    }

    @editable
    @type(CCInteger)
    @range([0, 1, 1])
    @displayName('i18n:ENGINE.components.probeVolume.editorPreview')
    @tooltip('i18n:ENGINE.components.probeVolume.editorPreviewTip')
    public set editorPreview (value: number) {
        const preview = value === 1 ? 1 : 0;
        if (preview === this._editorPreview) return;
        this._editorPreview = preview;
        if (!isSceneView() || !this.enabledInHierarchy) return;
        if (preview) this.startEditorPreview();
        else this.stopEditorPreview();
    }

    public get editorPreview (): number {
        return this._editorPreview === 1 ? 1 : 0;
    }

    private _controller: GeometryProbeController | null = null;
    private _started = false;
    private _field: NeuralProbeField | null = null;
    private _probeInfo: LightProbeInfo | null = null;
    private _editorTimer: ReturnType<typeof setTimeout> | null = null;
    private _editorRevision: string | null = null;
    private _editorRefreshAt: number | null = null;
    private _editorRepaintQueued = false;

    public get runtimeState (): Readonly<GeometryProbeRuntimeState> | null {
        return this._controller?.state ?? null;
    }

    public get runtimeProbeData (): LightProbesData | null {
        return this._field?.data ?? null;
    }

    /** Returns the current probe layout as independent, volume-relative vectors. */
    public getComputedLayout (): Vec3[] {
        return this._controller?.getComputedLayout() ?? [];
    }

    /** Computes volume-relative positions for authoring a reusable probe layout. */
    public async generateLayout (): Promise<Vec3[]> {
        if (!this.enabledInHierarchy || this._editorRefreshAt !== null) return [];
        const reuseCurrent = !isSceneView() || (this._editorRevision !== null && this._editorRevision === this.getEditorRevision());
        return this.getController().generateLayout(reuseCurrent);
    }

    /** @engineInternal Used by the Creator Inspector. */
    public getPreviewStatus (): Pick<GeometryProbeRuntimeState, 'phase' | 'reason' | 'lightCount'> {
        const state = this.runtimeState;
        return { phase: state?.phase ?? 'idle', reason: state?.reason, lightCount: state?.lightCount ?? 0 };
    }

    /** Rebuilds the runtime field after a static scene or volume change. */
    public async refresh (): Promise<boolean> {
        if (!this.enabledInHierarchy || (isSceneView() && !this.editorPreview)) return false;
        return this.getController().refresh();
    }

    /** @engineInternal */
    public getGeometryInputs (): GeometryProbeInputs {
        const scene = this.node.scene;
        const root = this.sourceRoot ?? scene;
        if (!scene || !root || (root !== scene && root.scene !== scene)) {
            throw new Error('Geometry probe capture root must belong to the same scene.');
        }
        const { origin, scale, min, max } = this.getWorldVolume();
        const savedPositions = this.layoutPositions.map((offset) => worldPoint(offset, origin, scale));
        if (!finiteVolume(min, max)) {
            throw new RangeError('Geometry probe bounds must enclose a finite volume.');
        }
        if (savedPositions.length && (savedPositions.length < 8 || savedPositions.length > 128
            || !savedPositions.every((position) => position.every(Number.isFinite)))) {
            throw new RangeError('A saved geometry probe layout must contain between 8 and 128 finite positions.');
        }
        const layoutStale = !savedPositions.every((position) => position.every((value, i) => value >= min[i] && value <= max[i]));
        const positions = layoutStale ? [] : savedPositions;
        const count = positions.length || this.probeCount;
        if (!Number.isInteger(count) || count < 8 || count > 128) {
            throw new RangeError('Geometry probe layout must contain between 8 and 128 probes.');
        }
        return {
            root,
            bounds: { min, max, count },
            positions,
            origin,
            scale,
            highQuality: this.geometryQuality === GeometryProbeQuality.High,
            layoutStale,
        };
    }

    /** @engineInternal */
    public setGeometryField (data: LightProbesData | null, bounds?: GeometryProbeInputs['bounds']): void {
        const probeInfo = this.node.scene?.globals.lightProbeInfo;
        if (!data || !bounds || !probeInfo) {
            this._probeInfo?.clearNeuralProbeField(this);
            this._probeInfo = null;
            this._field = null;
            return;
        }
        if (this._probeInfo && this._probeInfo !== probeInfo) this._probeInfo.clearNeuralProbeField(this);
        this._probeInfo = probeInfo;
        const { min, max } = bounds;
        data.useSharedReceiverSH = this._useSharedReceiverSH;
        this._field = {
            owner: this,
            id: this.uuid,
            priority: this.priority | 0,
            data,
            min: new Vec3(...min),
            max: new Vec3(...max),
            usesLight: (source: object) => includesProbeLight(this.lights, source),
        };
        probeInfo.setNeuralProbeField(this._field);
    }

    protected start (): void {
        this._started = true;
        this.scheduleRuntimeStart();
    }

    protected onLoad (): void {
        if (isSceneView()) director.on(Director.EVENT_BEFORE_COMMIT, this.drawEditorBounds, this);
    }

    protected onDestroy (): void {
        if (isSceneView()) director.off(Director.EVENT_BEFORE_COMMIT, this.drawEditorBounds, this);
    }

    protected onEnable (): void {
        if (isSceneView()) {
            if (this.editorPreview) this.startEditorPreview();
        } else if (this._started) this.scheduleRuntimeStart();
    }

    protected onDisable (): void {
        director.off(Director.EVENT_AFTER_DRAW, this.startRuntimeField, this);
        this.stopEditorPreview();
    }

    protected update (): void {
        if (!isSceneView()) this.updateLighting();
    }

    private getController (): GeometryProbeController {
        this._controller ??= new GeometryProbeController(this, isSceneView() ? (): void => this.repaintSceneView() : undefined);
        return this._controller;
    }

    private scheduleRuntimeStart (): void {
        if (!EDITOR_NOT_IN_PREVIEW || cclegacy.GAME_VIEW) director.once(Director.EVENT_AFTER_DRAW, this.startRuntimeField, this);
    }

    private startRuntimeField (): void {
        this.refresh().catch(warn);
    }

    private updateLighting (): void {
        const priority = this.priority | 0;
        if (this._field && this._field.priority !== priority) {
            this._field = { ...this._field, priority };
            this._probeInfo?.setNeuralProbeField(this._field);
            if (isSceneView()) this.repaintSceneView();
        }
        this._controller?.update();
    }

    private startEditorPreview (): void {
        director.on(Director.EVENT_BEFORE_DRAW, this.updateLighting, this);
        this._editorRevision = this.getEditorRevision();
        this.scheduleEditorPoll();
        this.refresh().catch(warn);
        this.repaintSceneView();
    }

    private stopEditorPreview (): void {
        director.off(Director.EVENT_BEFORE_DRAW, this.updateLighting, this);
        if (this._editorTimer !== null) clearTimeout(this._editorTimer);
        this._editorTimer = null;
        this._editorRevision = null;
        this._editorRefreshAt = null;
        this._controller?.dispose();
        this._controller = null;
    }

    private getWorldVolume (): { origin: Vec3; scale: Vec3; min: ProbePoint; max: ProbePoint } {
        const origin = this.node.worldPosition.clone();
        const { x, y, z } = this.node.worldScale;
        const scale = new Vec3(Math.abs(x), Math.abs(y), Math.abs(z));
        return { origin, scale, min: worldPoint(this.minPosition, origin, scale), max: worldPoint(this.maxPosition, origin, scale) };
    }

    private getEditorRevision (): string {
        const scene = this.node.scene;
        const root = this.sourceRoot ?? scene;
        const { origin, scale } = this.getWorldVolume();
        return JSON.stringify([origin, scale, this.minPosition, this.maxPosition, this.probeCount, this.layoutPositions,
            this.geometryQuality, this.maximumBounces, root?.uuid,
            root && (root === scene || root.scene === scene) ? getEditorTrainingInputRevision(root) : null]);
    }

    private scheduleEditorPoll (): void {
        if (this._editorTimer !== null || !this.editorPreview || !this.enabledInHierarchy) return;
        this._editorTimer = setTimeout(() => {
            this._editorTimer = null;
            try {
                const revision = this.getEditorRevision();
                const now = performance.now();
                if (revision !== this._editorRevision) {
                    this._editorRevision = revision;
                    this._editorRefreshAt = now + editorEditQuietTime;
                    this._controller?.cancelRefresh();
                } else if (this._editorRefreshAt !== null && now >= this._editorRefreshAt) {
                    this._editorRefreshAt = null;
                    this.refresh().catch(warn);
                }
                // Polling also observes light properties when Scene View is idle. Publishing a change requests one repaint.
                this.updateLighting();
            } catch (error) {
                warn(error);
            } finally {
                this.scheduleEditorPoll();
            }
        }, editorPollDelay);
    }

    private repaintSceneView (): void {
        if (this._editorRepaintQueued) return;
        this._editorRepaintQueued = true;
        queueMicrotask(() => {
            this._editorRepaintQueued = false;
            if (isSceneView()) globalThis.cce?.Engine?.repaintInEditMode?.();
        });
    }

    private getEditorProbePositions (): Vec3[] {
        const installed = this.runtimeProbeData;
        if (installed) return installed.probes.map(({ position }) => position);
        if (!this.layoutPositions.length) return [];
        try {
            return this.getGeometryInputs().positions.map((point) => new Vec3(...point));
        } catch {
            return [];
        }
    }

    private drawEditorBounds (): void {
        if (!EDITOR_NOT_IN_PREVIEW || !isSceneView() || !editorBounds || !boundsColor
            || !this.node.activeInHierarchy || (!this.enabledInHierarchy && !this.showProbePositions)
            || Editor.Selection.getLastSelected('node') !== this.node.uuid) return;
        const scene = this.node.scene?.renderScene;
        const root = director.root;
        if (!scene || !root) return;
        const { min, max } = this.getWorldVolume();
        if (!finiteVolume(min, max)) return;
        geometry.AABB.fromPoints(editorBounds, new Vec3(...min), new Vec3(...max));
        const positions = this.showProbePositions ? this.getEditorProbePositions() : [];
        for (const window of root.windows) {
            for (const camera of window.cameras) {
                if (!camera.enabled || camera.scene !== scene
                    || (camera.cameraUsage !== CameraUsage.SCENE_VIEW && camera.cameraUsage !== CameraUsage.EDITOR)) continue;
                camera.initGeometryRenderer();
                const renderer = camera.geometryRenderer;
                if (!renderer) continue;
                if (this.enabledInHierarchy) renderer.addBoundingBox(editorBounds, boundsColor, true, false);
                if (positions.length) drawProbePositionGizmos(renderer, positions, boundsColor, editorBounds.halfExtents.length() * 2);
            }
        }
    }
}
