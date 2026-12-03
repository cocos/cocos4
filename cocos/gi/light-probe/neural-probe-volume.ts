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

import { JSB } from 'internal:constants';
import { ccclass, disallowMultiple, displayName, editable, menu, range, serializable, type } from 'cc.decorator';
import { Light } from '../../3d/lights/light-component';
import { SphereLight } from '../../3d/lights/sphere-light-component';
import { CCFloat, CCInteger, Vec3, warn } from '../../core';
import { Director, director } from '../../game/director';
import { Component } from '../../scene-graph/component';
import { Node } from '../../scene-graph/node';
import type { LightProbeInfo } from '../../scene-graph/scene-globals';
import { LightProbesData } from './light-probe';
import { captureNeuralScene } from './neural-scene';
import type { NeuralSceneCapture } from './neural-scene';
import { createNeuralProbeController } from './neural/controller';
import type { NeuralProbeRuntimeState } from './neural/controller';

/**
 * Defines a world-aligned volume for training and applying indirect light from configured lights.
 * Uses the same tetrahedral probe interpolation as LightProbeGroup.
 */
@ccclass('cc.NeuralProbeVolume')
@menu('Rendering/NeuralProbeVolume')
@disallowMultiple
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

    public verifyInference = false;

    private _started = false;
    private _controller: ReturnType<typeof createNeuralProbeController> | null = null;
    private _probeInfo: LightProbeInfo | null = null;
    private _runtimeProbeData: LightProbesData | null = null;

    public get runtimeState (): Readonly<NeuralProbeRuntimeState> | null {
        return this._controller?.state ?? null;
    }

    public get runtimeProbeData (): LightProbesData | null {
        return this._runtimeProbeData;
    }

    protected start (): void {
        this._started = true;
        this.scheduleTraining();
    }

    protected onEnable (): void {
        if (this._started) this.scheduleTraining();
    }

    protected onDisable (): void {
        director.off(Director.EVENT_AFTER_DRAW, this.startTraining, this);
        this._controller?.dispose();
        this._controller = null;
        this._probeInfo?.clearNeuralProbeField(this);
        this._probeInfo = null;
        this._runtimeProbeData = null;
    }

    protected update (): void {
        this._controller?.update();
    }

    public async retrain (): Promise<void> {
        director.off(Director.EVENT_AFTER_DRAW, this.startTraining, this);
        return this.getController().start(true);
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
        const origin = this.node.worldPosition;
        const { min, max } = this.useProbeBoundsForLight ? this.getWorldBounds() : {
            min: Vec3.add(new Vec3(), this.minLightPosition, origin),
            max: Vec3.add(new Vec3(), this.maxLightPosition, origin),
        };
        const lightMin: [number, number, number] = [min.x, min.y, min.z];
        const lightMax: [number, number, number] = [max.x, max.y, max.z];
        if (lightMin.some((value, i) => !Number.isFinite(value) || !Number.isFinite(lightMax[i]) || value >= lightMax[i])) {
            throw new Error('The light training bounds must enclose a finite volume.');
        }
        return captureNeuralScene(root, { min: lightMin, max: lightMax }, () => !this.enabledInHierarchy || this.node.scene !== scene);
    }

    /**
     * Install a runtime probe field using the same topology as an authored LightProbeGroup.
     * Runtime training never rewrites the scene's baked probe positions or coefficients.
     */
    public applyPositions (positions: ReadonlyArray<Readonly<Vec3>>): LightProbesData {
        const scene = this.node.scene;
        if (JSB || !scene) {
            throw new Error('Runtime neural probe fields require a Web scene.');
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
        probeInfo.setNeuralProbeField({ owner: this, data, min, max });
        if (this._probeInfo !== probeInfo) this._probeInfo?.clearNeuralProbeField(this);
        this._probeInfo = probeInfo;
        this._runtimeProbeData = data;
        return data;
    }

    private scheduleTraining (): void {
        if (!JSB && this.autoTrain) director.once(Director.EVENT_AFTER_DRAW, this.startTraining, this);
    }

    private startTraining (): void {
        try {
            this.getController().start().catch(warn);
        } catch (error) {
            warn(error);
        }
    }

    private getController (): ReturnType<typeof createNeuralProbeController> {
        if (JSB || !this.enabledInHierarchy || !this.node.scene) {
            throw new Error('NeuralProbeVolume requires an active Web scene.');
        }
        this._controller ??= createNeuralProbeController(this);
        return this._controller;
    }
}
