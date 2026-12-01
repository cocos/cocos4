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

import { ccclass, disallowMultiple, displayName, editable, menu, range, requireComponent, serializable, type } from 'cc.decorator';
import { CCInteger, Vec3 } from '../../core';
import { Component } from '../../scene-graph/component';
import { LightProbeGroup } from './light-probe-group';

/**
 * Defines a world-aligned volume for scene-dependent probe placement.
 * The placement solver supplies world positions after evaluating the scene.
 * The underlying LightProbeGroup supplies Cocos' standard probe topology.
 */
@ccclass('cc.NeuralProbeVolume')
@menu('Rendering/NeuralProbeVolume')
@disallowMultiple
@requireComponent(LightProbeGroup)
export class NeuralProbeVolume extends Component {
    @serializable
    @editable
    @type(Vec3)
    @displayName('Minimum Position')
    public minPosition = new Vec3(-8.5, 0.12, -2.9);

    @serializable
    @editable
    @type(Vec3)
    @displayName('Maximum Position')
    public maxPosition = new Vec3(8.5, 5.9, 2.9);

    @serializable
    @editable
    @range([8, 128, 1])
    @type(CCInteger)
    @displayName('Probe Count')
    public probeCount = 24;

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

    /**
     * Apply the fitted positions to the existing Cocos LightProbeGroup.
     */
    public applyPositions (positions: ReadonlyArray<Readonly<Vec3>>): void {
        const scene = this.node.scene;
        const group = this.getComponent(LightProbeGroup);
        if (!scene || !group) {
            throw new Error('NeuralProbeVolume requires a scene and a LightProbeGroup.');
        }
        const { min, max } = this.getWorldBounds();
        if (positions.length !== this.probeCount || positions.some(({ x, y, z }) => (
            !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)
            || x < min.x || y < min.y || z < min.z || x > max.x || y > max.y || z > max.z
        ))) {
            throw new Error('Learned probes must match the configured count and lie inside the volume.');
        }

        const origin = this.node.worldPosition;
        group.probes = positions.map((point) => Vec3.subtract(new Vec3(), point, origin));
        scene.globals.lightProbeInfo.addNode(this.node);
        group.onProbeChanged();
    }
}
