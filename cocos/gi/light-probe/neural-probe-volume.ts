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

import { EDITOR_NOT_IN_PREVIEW, JSB, NODEJS, PREVIEW } from 'internal:constants';
import { ccclass, disallowMultiple, displayName, editable, executeInEditMode, menu, range, serializable, type } from 'cc.decorator';
import { Light } from '../../3d/lights/light-component';
import { SphereLight } from '../../3d/lights/sphere-light-component';
import JsonAsset from '../../asset/assets/json-asset';
import { CCFloat, CCInteger, Color, Vec3, cclegacy, geometry, warn } from '../../core';
import { Director, director } from '../../game/director';
import { CameraUsage } from '../../render-scene/scene/camera';
import { Component } from '../../scene-graph/component';
import { Node } from '../../scene-graph/node';
import type { LightProbeInfo } from '../../scene-graph/scene-globals';
import { LightProbesData } from './light-probe';
import { captureNeuralScene } from './neural-scene';
import type { NeuralSceneCapture } from './neural-scene';
import { createNeuralProbeController } from './neural/controller';
import type { NeuralProbeRuntimeState } from './neural/controller';
import { serializeProbeModels } from './neural/model-asset';
import { drawProbeDiagnostics, removeProbeDiagnostics } from './neural/preview-diagnostics';
import type { ProbeBounds } from './neural/types';

const probeBoundsColor = EDITOR_NOT_IN_PREVIEW ? new Color(65, 225, 209, 255) : null;
const lightBoundsColor = EDITOR_NOT_IN_PREVIEW ? new Color(255, 183, 74, 255) : null;
const editorBounds = EDITOR_NOT_IN_PREVIEW ? new geometry.AABB() : null;

/**
 * Defines a world-aligned volume for training and applying indirect light from configured lights.
 * Uses the same tetrahedral probe interpolation as LightProbeGroup.
 */
@ccclass('cc.NeuralProbeVolume')
@menu('Rendering/NeuralProbeVolume')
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

    @serializable
    @editable
    @range([8, 128, 1])
    @type(CCInteger)
    @displayName('Probe Count')
    public probeCount = 24;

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

    @serializable
    @editable
    public autoTrain = true;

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
    @displayName('Mini-game Training Worker Script')
    public workerScriptPath = 'workers/neural-probe.js';

    /** A pre-trained model resource saved for this scene. Takes precedence over runtime training. */
    @serializable
    @editable
    @type(JsonAsset)
    @displayName('Probe Model Asset')
    public modelAsset: JsonAsset | null = null;

    public verifyInference = false;

    private _started = false;
    private _controller: ReturnType<typeof createNeuralProbeController> | null = null;
    private _probeInfo: LightProbeInfo | null = null;
    private _runtimeProbeData: LightProbesData | null = null;
    private _diagnosticsEntry: HTMLElement | null = null;
    private _nextDiagnosticsUpdate = 0;

    public get runtimeState (): Readonly<NeuralProbeRuntimeState> | null {
        return this._controller?.state ?? null;
    }

    public get runtimeProbeData (): LightProbesData | null {
        return this._runtimeProbeData;
    }

    /** Lights contributing to this volume's current inferred SH. */
    public getContributingLights (): readonly Light[] {
        return this._controller?.getContributingLights() ?? [];
    }

    protected start (): void {
        this._started = true;
        this.scheduleTraining();
    }

    protected onEnable (): void {
        if (EDITOR_NOT_IN_PREVIEW && !NODEJS && !cclegacy.GAME_VIEW) {
            director.on(Director.EVENT_BEFORE_COMMIT, this.drawEditorBounds, this);
        }
        if (this._started) this.scheduleTraining();
    }

    protected onDisable (): void {
        if (EDITOR_NOT_IN_PREVIEW) director.off(Director.EVENT_BEFORE_COMMIT, this.drawEditorBounds, this);
        director.off(Director.EVENT_AFTER_DRAW, this.startTraining, this);
        this._controller?.dispose();
        this._controller = null;
        this._probeInfo?.clearNeuralProbeField(this);
        this._probeInfo = null;
        this._runtimeProbeData = null;
        if (PREVIEW && !JSB) {
            removeProbeDiagnostics(this._diagnosticsEntry);
            this._diagnosticsEntry = null;
        }
    }

    protected update (): void {
        this._controller?.update();
        if (PREVIEW && !JSB) {
            if (this.showProbeDiagnostics) {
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
        director.off(Director.EVENT_AFTER_DRAW, this.startTraining, this);
        return this.getController().start(true);
    }

    /** Exports the active models as JSON data suitable for a JsonAsset. */
    public exportModelAsset (): ReturnType<typeof serializeProbeModels> | null {
        const state = this.runtimeState;
        return state?.phase === 'ready' && state.models?.length ? serializeProbeModels(state.models) : null;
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

    public async captureScene (): Promise<NeuralSceneCapture> {
        const scene = this.node.scene;
        const root = this.sourceRoot ?? scene;
        if (!scene || !root || root.scene !== scene) {
            throw new Error('NeuralProbeVolume requires a scene and a capture root in the same scene.');
        }
        return captureNeuralScene(root, this.getLightDomain(), () => !this.enabledInHierarchy || this.node.scene !== scene);
    }

    /** @engineInternal */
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
    public applyPositions (positions: ReadonlyArray<Readonly<Vec3>>): LightProbesData {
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

        const data = new LightProbesData();
        data.updateProbes(positions.map(({ x, y, z }) => new Vec3(x, y, z)));
        data.updateTetrahedrons();
        if (data.empty()) throw new Error('Probe positions do not form a tetrahedral volume.');
        const probeInfo = scene.globals.lightProbeInfo;
        probeInfo.setNeuralProbeField({ owner: this, id: this.uuid, priority: this.priority | 0, data, min, max });
        if (this._probeInfo !== probeInfo) this._probeInfo?.clearNeuralProbeField(this);
        this._probeInfo = probeInfo;
        this._runtimeProbeData = data;
        return data;
    }

    private scheduleTraining (): void {
        if ((!EDITOR_NOT_IN_PREVIEW || cclegacy.GAME_VIEW) && (this.modelAsset || (!JSB && this.autoTrain))) {
            director.once(Director.EVENT_AFTER_DRAW, this.startTraining, this);
        }
    }

    private getWorldLightBounds (): { min: Vec3; max: Vec3 } {
        if (this.useProbeBoundsForLight) return this.getWorldBounds();
        const origin = this.node.worldPosition;
        return {
            min: Vec3.add(new Vec3(), this.minLightPosition, origin),
            max: Vec3.add(new Vec3(), this.maxLightPosition, origin),
        };
    }

    private drawEditorBounds (): void {
        if (!EDITOR_NOT_IN_PREVIEW || NODEJS || cclegacy.GAME_VIEW
            || !editorBounds || !probeBoundsColor || !lightBoundsColor
            || Editor.Selection.getLastSelected('node') !== this.node.uuid) return;
        const scene = this.node.scene?.renderScene;
        const root = director.root;
        if (!scene || !root) return;
        const volumes = [{ ...this.getWorldBounds(), color: probeBoundsColor }];
        if (!this.useProbeBoundsForLight) volumes.push({ ...this.getWorldLightBounds(), color: lightBoundsColor });
        for (const window of root.windows) {
            for (const camera of window.cameras) {
                if (!camera.enabled || camera.scene !== scene
                    || (camera.cameraUsage !== CameraUsage.SCENE_VIEW && camera.cameraUsage !== CameraUsage.EDITOR)) continue;
                camera.initGeometryRenderer();
                for (const { min, max, color } of volumes) {
                    if (!(min.x < max.x && min.y < max.y && min.z < max.z)
                        || ![min.x, min.y, min.z, max.x, max.y, max.z].every(Number.isFinite)) continue;
                    geometry.AABB.fromPoints(editorBounds, min, max);
                    camera.geometryRenderer?.addBoundingBox(editorBounds, color, true, false);
                }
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
        this._controller ??= createNeuralProbeController(this);
        return this._controller;
    }
}
