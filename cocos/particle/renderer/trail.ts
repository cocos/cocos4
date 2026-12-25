/*
 Copyright (c) 2020-2023 Xiamen Yaji Software Co., Ltd.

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

import { ccclass, tooltip, displayOrder, type, serializable, range } from 'cc.decorator';
import { Material } from '../../asset/assets/material';
import { RenderingSubMesh } from '../../asset/assets/rendering-sub-mesh';
import { director } from '../../game/director';
import { AttributeName, BufferUsageBit, Feature, Format, FormatInfos, MemoryUsageBit, PrimitiveMode,
    Device, Attribute, BufferInfo } from '../../gfx';
import { Color, Mat4, toRadian, Vec3, Pool, warnID } from '../../core';
import { scene } from '../../render-scene';
import CurveRange from '../animator/curve-range';
import GradientRange from '../animator/gradient-range';
import { ParticleSpace, ParticleTextureMode, ParticleTrailMode } from '../enum';
import { Particle } from '../particle';
import { TransformBit } from '../../scene-graph/node-enum';
import type { ParticleSystem } from '../particle-system';

const PRE_TRIANGLE_INDEX = 1;
const NEXT_TRIANGLE_INDEX = 1 << 2;
const DIRECTION_THRESHOLD = Math.cos(toRadian(100));
const MAX_RIBBON_VERTICES = 65536; // Preserve the original budget for sampled ribbons.
const MAX_UINT16_VERTICES = 0xffff; // WebGL2 reserves index 0xffff for primitive restart.
// A turn can need a separate pair even when the live head is too close to emit.
const MAX_VERTICES_WITH_EDGES = MAX_RIBBON_VERTICES + Math.floor(MAX_RIBBON_VERTICES / 4) * 2;

const enum EdgeOrientation {
    Forward,
    Reversed,
    Separate,
}

const _renderSample = { velocity: new Vec3() } as ITrailElement;
const _tempTransform = new Mat4();
const _temp_vec3 = new Vec3();
const _temp_vec3_1 = new Vec3();
const _temp_color = new Color();
const _firstOffset = new Vec3();
const _secondOffset = new Vec3();
const _edge = new Vec3();
const _firstPosition = new Vec3();
const _secondPosition = new Vec3();

// const barycentric = [1, 0, 0, 0, 1, 0, 0, 0, 1]; // <wireframe debug>

// let _bcIdx = 0; // <wireframe debug>

interface ITrailElement {
    position: Vec3;
    lifetime: number;
    width: number;
    velocity: Vec3;
    direction: number; // if one element's direction differs from the previous one,it means the trail's direction reverse.
    color: Color;
}

// the valid element is in [start,end) range.if start equals -1,it represents the array is empty.
class TrailSegment {
    public start: number;
    public end: number;
    public trailElements: ITrailElement[];
    // Recomputed for each draw, including segments recycled from the pool.
    public renderCount = 0;
    public readonly head = { position: new Vec3(), velocity: new Vec3() } as ITrailElement;
    public connectHead = false;
    public separateEdge = false;
    public reversedStart = false;
    public lengthReversal = false;

    constructor (maxTrailElementNum: number) {
        this.start = -1;
        this.end = -1;
        this.trailElements = [];
        while (maxTrailElementNum--) {
            this.trailElements.push({
                position: new Vec3(),
                lifetime: 0,
                width: 0,
                velocity: new Vec3(),
                direction: 0,
                color: new Color(),
            });
        }
    }

    public getElement (idx: number): ITrailElement | null {
        if (this.start === -1) {
            return null;
        }
        if (idx < 0) {
            idx = (idx + this.trailElements.length) % this.trailElements.length;
        }
        if (idx >= this.trailElements.length) {
            idx %= this.trailElements.length;
        }
        return this.trailElements[idx];
    }

    public addElement (): ITrailElement | null {
        if (this.trailElements.length === 0) {
            return null;
        }
        if (this.start === -1) {
            this.start = 0;
            this.end = 1 % this.trailElements.length;
            return this.trailElements[0];
        }
        if (this.start === this.end) {
            this.trailElements.splice(this.end, 0, {
                position: new Vec3(),
                lifetime: 0,
                width: 0,
                velocity: new Vec3(),
                direction: 0,
                color: new Color(),
            });
            this.start++;
            this.start %= this.trailElements.length;
        }
        const newEleLoc = this.end++;
        this.end %= this.trailElements.length;
        return this.trailElements[newEleLoc];
    }

    public iterateElement (
        target: TrailModule,
        f: (target: TrailModule, e: ITrailElement, p: Particle, dt: number) => boolean,
        p: Particle,
        dt: number,
    ): void {
        if (this.start === -1) return;
        const count = this.count();
        const start = this.start;
        let removed = 0;
        for (let i = start; i < start + count; i++) {
            if (f(target, this.trailElements[i % this.trailElements.length], p, dt)) {
                this.start++;
                this.start %= this.trailElements.length;
                removed++;
            }
        }
        if (removed === count) {
            this.start = -1;
            this.end = -1;
        }
    }

    public count (): number {
        if (this.start === -1) return 0;
        if (this.start < this.end) {
            return this.end - this.start;
        } else {
            return this.trailElements.length + this.end - this.start;
        }
    }

    public clear (): void {
        this.start = -1;
        this.end = -1;
    }

    // <debug>
    // public _print () {
    //     let msg = String();
    //     this.iterateElement(this, (target: object, e: ITrailElement, p: Particle, dt: number) => {
    //         msg += 'pos:' + e.position.toString() + ' lifetime:' + e.lifetime + ' dir:' + e.direction +
    //                ' velocity:' + e.velocity.toString() + '\n';
    //         return false;
    //     }, null, 0);
    //     console.log(msg);
    // }
}

@ccclass('cc.TrailModule')
export default class TrailModule {
    /**
     * 是否启用。
     */
    @displayOrder(0)
    public get enable (): boolean {
        return this._enable;
    }

    public set enable (val) {
        if (val === this._enable && this._trailModel) {
            return;
        }
        this._enable = val;
        if (!this._particleSystem) return;
        if (!val) {
            this.onDisable();
        } else {
            this._initModel();
            this._attachToScene();
        }
    }

    /**
     * @deprecated since v3.5.0, this is an engine private interface that will be removed in the future.
     */
    @serializable
    public _enable = false;

    /**
     * 设定粒子生成轨迹的方式。
     */
    @type(ParticleTrailMode)
    @serializable
    @displayOrder(1)
    @tooltip('i18n:trailSegment.mode')
    public mode = ParticleTrailMode.Particles;

    /**
     * 轨迹存在的生命周期。
     */
    @type(CurveRange)
    @serializable
    @range([0, Number.POSITIVE_INFINITY])
    @displayOrder(3)
    @tooltip('i18n:trailSegment.lifeTime')
    public lifeTime = new CurveRange();

    /**
     * @deprecated since v3.5.0, this is an engine private interface that will be removed in the future.
     */
    @serializable
    public _minParticleDistance = 0.1;

    /**
     * 每个轨迹粒子之间的最小间距。
     */
    @displayOrder(5)
    @tooltip('i18n:trailSegment.minParticleDistance')
    public get minParticleDistance (): number {
        return this._minParticleDistance;
    }

    public set minParticleDistance (val) {
        this._minParticleDistance = val;
        this._minSquaredDistance = val * val;
    }

    @type(ParticleSpace)
    @displayOrder(6)
    @tooltip('i18n:trailSegment.space')
    public get space (): number {
        return this._space;
    }

    public set space (val) {
        this._space = val;
        const ps = this._particleSystem;
        if (ps && ps.processor) {
            ps.processor.updateTrailMaterial();
        }
    }

    /**
     * 粒子本身是否存在。
     */
    @serializable
    public existWithParticles = true;

    /**
     * 设定纹理填充方式。
     */
    @type(ParticleTextureMode)
    @serializable
    @displayOrder(8)
    @tooltip('i18n:trailSegment.textureMode')
    public textureMode = ParticleTextureMode.Stretch;

    @serializable
    @displayOrder(9)
    @tooltip('i18n:trailSegment.widthFromParticle')
    public widthFromParticle = true;

    /**
     * 控制轨迹长度的曲线。
     */
    @type(CurveRange)
    @serializable
    @range([0, Number.POSITIVE_INFINITY])
    @displayOrder(10)
    @tooltip('i18n:trailSegment.widthRatio')
    public widthRatio = new CurveRange();

    @serializable
    @displayOrder(11)
    @tooltip('i18n:trailSegment.colorFromParticle')
    public colorFromParticle = false;

    @type(GradientRange)
    @serializable
    @displayOrder(12)
    @tooltip('i18n:trailSegment.colorOverTrail')
    public colorOverTrail = new GradientRange();

    @type(GradientRange)
    @serializable
    @displayOrder(13)
    @tooltip('i18n:trailSegment.colorOvertime')
    public colorOvertime = new GradientRange();

    /**
     * @en Get trail model
     * @zh 获取拖尾模型
     * @return Model of this trail and type is scene.Model
     */
    public getModel (): scene.Model | null {
        return this._trailModel;
    }

    /**
     * 轨迹设定时的坐标系。
     */
    @type(ParticleSpace)
    private _space = ParticleSpace.World;

    @serializable
    private _particleSystem: ParticleSystem | null = null;

    private _minSquaredDistance = 0;
    private _vertSize: number;
    private _trailNum = 0;
    private _trailLifetime = 0;
    private vbOffset = 0;
    private ibOffset = 0;
    private _trailSegments: Pool<TrailSegment> | null = null;
    private _particleTrail: Map<Particle, TrailSegment>;
    private _trailModel: scene.Model | null = null;
    private _subMeshData: RenderingSubMesh | null = null;
    private _vertAttrs: Attribute[];
    private _vbF32: Float32Array | null = null;
    private _vbUint32: Uint32Array | null = null;
    private _iBuffer: Uint16Array | Uint32Array | null = null;
    private _expandedVertices: Uint32Array | null = null;
    private _needTransform = false;
    private _historyInWorld = false;
    private _material: Material | null = null;
    private _psTransform = new Mat4();
    private _headTransform = new Mat4();
    private _headTransformDirty = false;
    // Triples of vertex data offset, index offset and the current camera decision.
    private readonly _reversedPairs: number[] = [];
    private _ribbonEnd = 0;
    private _iaVertCount = 0;
    private _iaIndexCount = 0;
    /**
     * @engineInternal
     */
    public get inited (): boolean {
        return this._inited;
    }
    private declare _inited: boolean;

    constructor () {
        this._vertAttrs = [
            new Attribute(AttributeName.ATTR_POSITION, Format.RGB32F),   // xyz:position
            new Attribute(AttributeName.ATTR_TEX_COORD, Format.RGBA32F), // x:index y:size zw:texcoord
            // new Attribute(AttributeName.ATTR_TEX_COORD2, Format.RGB32F), // <wireframe debug>
            new Attribute(AttributeName.ATTR_TEX_COORD1, Format.RGB32F), // xyz:velocity
            new Attribute(AttributeName.ATTR_COLOR, Format.RGBA8, true),
        ];
        this._vertSize = this._vertAttrs.reduce((size, attr) => size + FormatInfos[attr.format].size, 0);

        this._particleTrail = new Map<Particle, TrailSegment>();
        this._inited = false;
    }

    public onInit (ps: ParticleSystem): void {
        this._particleSystem = ps;
        this.minParticleDistance = this._minParticleDistance;
        let burstCount = 0;
        const psTime = ps.startLifetime.getMax();
        const psRate = ps.rateOverTime.getMax();
        const duration = ps.duration;
        for (let i = 0, len = ps.bursts.length; i < len; i++) {
            const b = ps.bursts[i];
            burstCount += b.getMaxCount(ps) * Math.ceil(psTime / duration);
        }
        if (this.lifeTime.getMax() < 1.0) {
            warnID(6036);
        }
        let pCount: number = psRate * duration; // potential particle count
        pCount = ps.prewarm ? pCount * 2 : pCount; // if prewarm we need double space
        pCount = pCount > ps.capacity ? ps.capacity : pCount; // max particle count is less/equal than capacity
        this._trailNum = Math.ceil(psTime * Math.ceil(this.lifeTime.getMax()) * 60 * (pCount + burstCount));
        this._trailSegments = new Pool(
            (): TrailSegment => new TrailSegment(10),
            Math.ceil(psRate * duration),
            (obj: TrailSegment): void => { obj.trailElements.length = 0; },
        );
        this._inited = true;
    }

    /** @engineInternal */
    public _initModel (): void {
        const ps = this._particleSystem;
        if (!ps?.processor || ps._trailModule !== this || ps.renderer.useGPU) return;
        ps.processor.updateTrailMaterial();
        if (this._trailModel) return;
        const root = director.root!;
        this._trailModel = root.createModel(scene.Model);
        if (!this.rebuild()) {
            root.destroyModel(this._trailModel);
            this._trailModel = null;
            this._enable = false;
        }
    }

    public onEnable (): void {
        this._attachToScene();
    }

    public onDisable (): void {
        this.clear();
        this._detachFromScene();
    }

    /**
     * @deprecated since v3.5.0, this is an engine private interface that will be removed in the future.
     */
    public _attachToScene (): void {
        const model = this._trailModel;
        if (!model || !this._enable) return;
        const renderScene = this._particleSystem!._getTrailRenderScene(this);
        if (model.scene === renderScene) return;
        this._detachFromScene();
        renderScene?.addModel(model);
    }

    /**
     * @deprecated since v3.5.0, this is an engine private interface that will be removed in the future.
     */
    public _detachFromScene (): void {
        if (this._trailModel && this._trailModel.scene) {
            this._trailModel.scene.removeModel(this._trailModel);
        }
    }

    public destroy (): void {
        this.clear();
        this.destroySubMeshData();
        if (this._trailModel) {
            director.root!.destroyModel(this._trailModel);
            this._trailModel = null;
        }
        if (this._trailSegments) {
            this._trailSegments.destroy();
            this._trailSegments = null;
        }
    }

    public play (): void {
        if (this._trailModel && this._enable) {
            this._trailModel.enabled = true;
        }
    }

    public clear (): void {
        for (const trail of this._particleTrail.values()) {
            trail.clear();
            this._trailSegments?.free(trail);
        }
        this._particleTrail.clear();
        this._reversedPairs.length = 0;
        this._headTransformDirty = false;
        this.vbOffset = 0;
        this.ibOffset = 0;
        if (this._trailModel) this._trailModel.enabled = false;
    }

    public updateMaterial (): void {
        if (this._particleSystem) {
            this._material = this._particleSystem.getMaterialInstance(1)
                || this._particleSystem.processor.getDefaultTrailMaterial();
            if (this._trailModel) {
                this._trailModel.setSubModelMaterial(0, this._material!);
            }
        }
    }

    private _usesParticleMatrix (material?: Material | null): boolean {
        const ps = this._particleSystem!;
        if (ps.scaleSpace !== ParticleSpace.Local) return false;
        // Follow the particle's main pass. Auxiliary passes can use unrelated effects.
        const pass = (material ?? ps.getMaterialInstance(0) ?? ps.processor.getDefaultMaterial())?.passes[0];
        return !!pass?.getHandle('particleWorldMatrix') && !!pass.getHandle('particleTransformParams');
    }

    private _syncSpace (ps: ParticleSystem): void {
        const world = this.space === ParticleSpace.World || ps.simulationSpace === ParticleSpace.World;
        const transform = world && ps.simulationSpace === ParticleSpace.Local;
        if (this._needTransform !== transform) this._headTransformDirty = true;
        this._needTransform = transform;
        if (world === this._historyInWorld) return;
        this._historyInWorld = world;
        if (!this._particleTrail.size) return;

        // Changing the shader's space must not transform the existing ribbon twice.
        const matrix = this._usesParticleMatrix(this._material)
            ? ps.getParticleWorldMatrix(_tempTransform) : ps.node.getWorldMatrix(_tempTransform);
        if (!world) {
            if (Mat4.determinant(matrix) === 0) {
                this.clear();
                return;
            }
            Mat4.invert(matrix, matrix);
        }
        for (const segment of this._particleTrail.values()) {
            const count = segment.count();
            for (let i = 0; i < count; ++i) {
                const element = segment.getElement(segment.start + i)!;
                Vec3.transformMat4(element.position, element.position, matrix);
                Vec3.transformMat4Normal(element.velocity, element.velocity, matrix);
                Vec3.normalize(element.velocity, element.velocity);
            }
        }
        this._headTransformDirty = true;
    }

    public update (_dt = 0, material: Material | null = null): void {
        const ps = this._particleSystem!;
        this._trailLifetime = this.lifeTime.evaluate(ps.time, 1)!;
        this._syncSpace(ps);
        if (!this._needTransform) return;
        if (this._usesParticleMatrix(material)) ps.getParticleWorldMatrix(this._psTransform);
        else ps.node.getWorldMatrix(this._psTransform);
    }

    /** @engineInternal */
    public updateRenderTransform (particleMatrix: Readonly<Mat4> | undefined): void {
        const ps = this._particleSystem;
        if (!ps) return;
        // Scripts can change simulation or trail space between update and draw.
        this._syncSpace(ps);
        if (!this._needTransform) return;
        // Only the live head follows the particle's draw matrix. History stays at its simulation samples.
        const transform = particleMatrix && this._usesParticleMatrix() ? particleMatrix : ps.node.worldMatrix;
        if (!Mat4.strictEquals(this._headTransform, transform)) {
            Mat4.copy(this._headTransform, transform);
            this._headTransformDirty = true;
        }
    }

    public animate (p: Particle, scaledDt: number): void {
        if (!this._trailSegments) {
            return;
        }

        if (p.loopCount > p.lastLoop) {
            if (p.trailDelay > 1) {
                p.lastLoop = p.loopCount;
                p.trailDelay = 0;
            } else {
                p.trailDelay++;
            }
            return;
        }

        let trail = this._particleTrail.get(p);
        if (!trail) {
            trail = this._trailSegments.alloc();
            this._particleTrail.set(p, trail);
            // Avoid position and trail are one frame apart at the end of the particle animation.
            return;
        }
        let lastSeg = trail.getElement(trail.end - 1);
        if (this._needTransform) {
            Vec3.transformMat4(_temp_vec3, p.position, this._psTransform);
        } else {
            Vec3.copy(_temp_vec3, p.position);
        }
        if (lastSeg) {
            trail.iterateElement(this, this._updateTrailElement, p, scaledDt);
            if (trail.count() > 0 && Vec3.squaredDistance(lastSeg.position, _temp_vec3) < this._minSquaredDistance) {
                return;
            }
        }
        lastSeg = trail.addElement();
        if (!lastSeg) {
            return;
        }

        Vec3.copy(lastSeg.position, _temp_vec3);
        lastSeg.lifetime = 0;
        lastSeg.direction = 0;
        lastSeg.velocity.set(0, 0, 0);
        if (this.widthFromParticle) {
            lastSeg.width = p.size.x * this.widthRatio.evaluate(0, 1)!;
        } else {
            lastSeg.width = this.widthRatio.evaluate(0, 1)!;
        }

        const trailNum = trail.count();
        trail.reversedStart = false;
        if (trailNum === 1) trail.lengthReversal = false;
        if (trailNum === 2) {
            const lastSecondTrail = trail.getElement(trail.end - 2)!;
            // A first edge that has expired can no longer affect the orientation of a new strip.
            // Preserve actual turns, including their direction at the next sample.
            trail.reversedStart = trail.lengthReversal && lastSecondTrail.direction !== 0;
            if (trail.reversedStart) lastSecondTrail.direction = 0;
            trail.lengthReversal = false;
            // The original reversal test uses the full first displacement. Normalize it only for the vertex buffer.
            Vec3.subtract(lastSecondTrail.velocity, lastSeg.position, lastSecondTrail.position);
        } else if (trailNum > 2) {
            const lastSecondTrail = trail.getElement(trail.end - 2)!;
            const lastThirdTrail = trail.getElement(trail.end - 3)!;
            Vec3.subtract(_temp_vec3, lastThirdTrail.position, lastSecondTrail.position);
            Vec3.subtract(_temp_vec3_1, lastSeg.position, lastSecondTrail.position);
            Vec3.subtract(lastSecondTrail.velocity, _temp_vec3_1, _temp_vec3);
            if (Vec3.equals(Vec3.ZERO, lastSecondTrail.velocity)) {
                Vec3.copy(lastSecondTrail.velocity, _temp_vec3);
            }
            Vec3.normalize(lastSecondTrail.velocity, lastSecondTrail.velocity);
            this._checkDirectionReverse(lastSecondTrail, lastThirdTrail);
            // Only the first edge carries its length into the legacy dot product. Remember
            // whether its magnitude alone triggered a reversal while that strip is alive.
            if (trailNum === 3 && lastSecondTrail.direction !== lastThirdTrail.direction
                && Vec3.dot(lastSecondTrail.velocity, Vec3.normalize(_temp_vec3, lastThirdTrail.velocity)) >= DIRECTION_THRESHOLD) {
                trail.lengthReversal = true;
            }
        }
        if (this.colorFromParticle) {
            lastSeg.color.set(p.color);
        } else {
            lastSeg.color.set(this.colorOvertime.evaluate(0, 1));
        }
    }

    public removeParticle (p: Particle): void {
        const trail = this._particleTrail.get(p);
        if (trail && this._trailSegments) {
            trail.clear();
            this._trailSegments.free(trail);
            this._particleTrail.delete(p);
        }
    }

    private _prepareRibbons (): number {
        const movedAfterSimulation = this._needTransform && !Mat4.strictEquals(this._psTransform, this._headTransform);
        let vertexCount = 0;
        let connectorVertices = 0;
        for (const [p, trail] of this._particleTrail) {
            trail.renderCount = 0;
            const count = trail.count();
            if (!count || vertexCount + count * 2 > MAX_RIBBON_VERTICES) continue;
            const last = trail.getElement(trail.end - 1)!;
            const sampledHead = movedAfterSimulation && last.lifetime === 0
                && Vec3.strictEquals(last.position, Vec3.transformMat4(_temp_vec3, p.position, this._psTransform));
            // Motion after simulation cannot create the first ribbon. An older sample
            // can still form a short ribbon below minParticleDistance.
            if (sampledHead && count === 1) continue;
            const head = trail.head;
            if (this._needTransform) Vec3.transformMat4(head.position, p.position, this._headTransform);
            else Vec3.copy(head.position, p.position);
            Vec3.subtract(head.velocity, head.position, last.position);
            trail.connectHead = sampledHead && !Vec3.strictEquals(head.velocity, Vec3.ZERO);
            trail.separateEdge = false;
            // Keep short ribbons' distance test. Reject late jitter before normalizing it.
            if (trail.connectHead && Vec3.equals(head.velocity, Vec3.ZERO)) {
                head.velocity.set(0, 0, 0);
            } else if (trail.connectHead || count > 2) {
                Vec3.normalize(head.velocity, head.velocity);
            }
            const hasHead = !Vec3.equals(head.velocity, Vec3.ZERO);
            const vertices = (count + (hasHead ? 1 : 0)) * 2;
            if (vertexCount + vertices > MAX_RIBBON_VERTICES) continue;
            trail.renderCount = count;
            vertexCount += vertices;
            if (!trail.connectHead || !hasHead) continue;

            // The shader expands the ribbon perpendicular to the view ray. Only collinear
            // tangents can safely share an edge for every camera, including a reversed turn.
            const previous = trail.getElement(trail.end - 2)!;
            const incoming = Vec3.subtract(_temp_vec3, last.position, previous.position);
            trail.separateEdge = Vec3.strictEquals(incoming, Vec3.ZERO)
                || !Vec3.strictEquals(Vec3.cross(_temp_vec3_1, incoming, head.velocity), Vec3.ZERO);
            if (trail.separateEdge) connectorVertices += 2;
        }
        return vertexCount + connectorVertices;
    }

    public updateRenderData (): void {
        this._reversedPairs.length = 0;
        this.vbOffset = 0;
        this.ibOffset = 0;
        if (!this._ensureBufferCapacity(this._prepareRibbons())) {
            this.updateIA(0);
            if (this._trailModel) this._trailModel.enabled = false;
            return;
        }
        const paused = this._particleSystem?.isPaused;
        const headMoved = this._needTransform && !Mat4.strictEquals(this._headTransform, this._psTransform);
        for (const [p, trailSeg] of this._particleTrail) {
            const trailNum = trailSeg.renderCount;
            if (!trailNum) continue;
            const indexOffset = this.vbOffset * 4 / this._vertSize;
            const end = trailSeg.start + trailNum;
            // const lastSegRatio = vec3.distance(trailSeg.getTailElement()!.position, p.position) / this._minParticleDistance;
            const textCoordSeg = 1 / (trailNum /* - 1 + lastSegRatio */);
            const firstIndex = this.ibOffset;
            const startSegEle = trailSeg.trailElements[trailSeg.start];
            this._fillVertexBuffer(startSegEle, this.colorOverTrail.evaluate(1, 1), indexOffset, 1, 0, NEXT_TRIANGLE_INDEX);
            for (let i = trailSeg.start + 1; i < end; i++) {
                const segEle = trailSeg.trailElements[i % trailSeg.trailElements.length];
                const j = i - trailSeg.start;
                this._fillVertexBuffer(
                    segEle,
                    this.colorOverTrail.evaluate(1 - j / trailNum, 1),
                    indexOffset,
                    1 - j * textCoordSeg,
                    j,
                    PRE_TRIANGLE_INDEX | NEXT_TRIANGLE_INDEX,
                );
            }
            // refresh particle node position to update emit position
            const trailModel = this._trailModel;
            if (trailModel) {
                trailModel.node.invalidateChildren(TransformBit.POSITION);
            }

            const lastSample = trailSeg.getElement(trailSeg.end - 1)!;
            const { head, connectHead, separateEdge } = trailSeg;
            let headIndex = trailNum;
            if (trailNum <= 2 && !connectHead) {
                const lastSecondTrailVelocity = head.velocity;
                const vbF32 = this._vbF32!;
                const vbOffset = this.vbOffset;
                const vertSizeDiv4 = this._vertSize / 4;
                vbF32[vbOffset - vertSizeDiv4 - 4] = lastSecondTrailVelocity.x;
                vbF32[vbOffset - vertSizeDiv4 - 3] = lastSecondTrailVelocity.y;
                vbF32[vbOffset - vertSizeDiv4 - 2] = lastSecondTrailVelocity.z;
                vbF32[vbOffset - 4] = lastSecondTrailVelocity.x;
                vbF32[vbOffset - 3] = lastSecondTrailVelocity.y;
                vbF32[vbOffset - 2] = lastSecondTrailVelocity.z;
                head.direction = lastSample.direction;
                // The live edge can still be a turn. Resolve its visible orientation only in the vertex buffer.
                if (trailNum === 2 && trailSeg.reversedStart && startSegEle.width > 0 && lastSample.width > 0) {
                    this._reversedPairs.push(indexOffset * vertSizeDiv4, firstIndex, EdgeOrientation.Forward);
                }
            } else {
                const lastThirdTrail = trailSeg.getElement(trailSeg.end - 2)!;
                let lastSecondTrail = lastSample;
                if (paused || headMoved) {
                    // Only the simulation-time head may set the direction inherited by later samples.
                    if (!paused && trailNum > 2) {
                        Vec3.transformMat4(_temp_vec3, p.position, this._psTransform);
                        this._updateLastSample(lastSample, lastThirdTrail, _temp_vec3);
                    }
                    _renderSample.position = lastSample.position;
                    _renderSample.width = lastSample.width;
                    _renderSample.color = lastSample.color;
                    lastSecondTrail = _renderSample;
                }
                if (connectHead) {
                    // Late motion must not bend the last sampled edge or change its stored direction.
                    Vec3.subtract(lastSecondTrail.velocity, lastSample.position, lastThirdTrail.position).normalize();
                    this._checkDirectionReverse(lastSecondTrail, lastThirdTrail);
                } else {
                    this._updateLastSample(lastSecondTrail, lastThirdTrail, head.position);
                }
                // refresh last trail segment data
                this.vbOffset -= this._vertSize / 4 * 2;
                this.ibOffset -= 6;
                // _bcIdx = (_bcIdx - 6 + 9) % 9;  // <wireframe debug>
                this._checkDirectionReverse(head, lastSecondTrail);
                const sampleColor = this.colorOverTrail.evaluate(textCoordSeg, 1);
                this._fillVertexBuffer(
                    lastSecondTrail,
                    sampleColor,
                    indexOffset,
                    textCoordSeg,
                    trailNum - 1,
                    separateEdge ? PRE_TRIANGLE_INDEX : PRE_TRIANGLE_INDEX | NEXT_TRIANGLE_INDEX,
                );
                if (separateEdge) {
                    // Keep the sampled ribbon intact. Only the new quad uses the outgoing tangent at both ends.
                    this._fillVertexBuffer(lastSecondTrail, sampleColor, indexOffset, textCoordSeg, trailNum, NEXT_TRIANGLE_INDEX, head);
                    ++headIndex;
                }
            }
            if (this.widthFromParticle) {
                head.width = p.size.x * this.widthRatio.evaluate(0, 1)!;
            } else {
                head.width = this.widthRatio.evaluate(0, 1)!;
            }
            head.color = p.color;

            if (Vec3.equals(head.velocity, Vec3.ZERO)) {
                this.ibOffset -= 3;
            } else {
                this._fillVertexBuffer(head, this.colorOverTrail.evaluate(0, 1), indexOffset, 0, headIndex, PRE_TRIANGLE_INDEX);
            }
        }
        if (this._trailModel) {
            this._trailModel.enabled = this.ibOffset > 0;
        }
    }

    public updateIA (count: number): void {
        const subModels = this._trailModel && this._trailModel.subModels;
        if (subModels && subModels.length > 0) {
            const ia = subModels[0].inputAssembler;
            const expanded = this._expandedVertices;
            if (count > 0) {
                const indices = this._iBuffer!;
                if (expanded) {
                    // Devices without 32-bit indices can draw the same triangles without an index buffer.
                    // Copy words so that the packed color is preserved bit for bit.
                    const stride = this._vertSize / 4;
                    const vertices = this._vbUint32!;
                    for (let i = 0, dst = 0; i < count; ++i) {
                        const src = indices[i] * stride;
                        for (let j = 0; j < stride; ++j) expanded[dst++] = vertices[src + j];
                    }
                    ia.vertexBuffers[0].update(expanded, count * this._vertSize);
                } else {
                    ia.vertexBuffers[0].update(this._vbF32!, this.vbOffset * 4);
                    ia.indexBuffer!.update(indices, count * indices.BYTES_PER_ELEMENT);
                }
            }
            ia.firstIndex = 0;
            ia.indexCount = expanded ? 0 : count;
            ia.vertexCount = expanded ? count : this.vbOffset * 4 / this._vertSize;
        }
    }

    public beforeRender (): void {
        let upload = !this._particleSystem?.isPaused || this._headTransformDirty;
        if (upload) {
            this.updateRenderData();
            this._ribbonEnd = this.vbOffset;
        } else if (!this._reversedPairs.length) return;
        // Cameras can move while paused. Only update the displayed side, never the sampled history.
        const stride = this._vertSize / 4;
        this.vbOffset = this._ribbonEnd;
        let vertices = this.vbOffset / stride;
        for (let i = 0; i < this._reversedPairs.length; i += 3) {
            const first = this._reversedPairs[i];
            const orientation = this._edgeOrientation(first, first + 2 * stride);
            this._reversedPairs[i + 2] = orientation;
            if (orientation === EdgeOrientation.Separate) vertices += 2;
        }
        if (vertices > this.vbOffset / stride && !this._ensureBufferCapacity(vertices)) {
            this.vbOffset = 0;
            this.ibOffset = 0;
            this.updateIA(0);
            if (this._trailModel) this._trailModel.enabled = false;
            this._headTransformDirty = true;
            return;
        }
        const vb = this._vbF32!;
        const indices = this._iBuffer!;
        for (let i = 0; i < this._reversedPairs.length; i += 3) {
            const first = this._reversedPairs[i];
            const firstIndex = this._reversedPairs[i + 1];
            const second = first + 2 * stride;
            const orientation = this._reversedPairs[i + 2];
            const side = orientation === EdgeOrientation.Reversed ? 1 - vb[second + 3] : vb[second + 3];
            let end = second;
            if (orientation === EdgeOrientation.Separate) {
                // The two views need different sides at the turn. Give the incoming quad its own
                // end with the incoming tangent, leaving the outgoing quad and its UVs untouched.
                end = this.vbOffset;
                this._vbUint32!.copyWithin(end, second, second + 2 * stride);
                vb.copyWithin(end + 7, first + 7, first + 10);
                vb.copyWithin(end + stride + 7, first + 7, first + 10);
                this.vbOffset += 2 * stride;
            }
            const next = end / stride;
            if (vb[first + 3] === side && indices[firstIndex + 2] === next) continue;
            vb[first + 3] = side;
            vb[first + stride + 3] = 1 - side;
            // The first two triangles share this edge again when the cameras agree.
            indices[firstIndex + 2] = next;
            indices[firstIndex + 3] = next;
            indices[firstIndex + 5] = next + 1;
            upload = true;
        }
        if (!upload) return;
        this.updateIA(this.ibOffset);
        this._headTransformDirty = false;
    }

    private _edgeOrientation (first: number, second: number): EdgeOrientation {
        const model = this._trailModel!;
        const cameras = model.scene?.cameras;
        if (!cameras?.length) return EdgeOrientation.Reversed;
        let orientation: EdgeOrientation | undefined;
        const vb = this._vbF32!;
        Vec3.fromArray(_firstPosition, vb, first);
        Vec3.fromArray(_secondPosition, vb, second);
        // Match the trail vertex shader before testing either edge against a world-space camera.
        const ps = this._particleSystem!;
        let transform: Readonly<Mat4> | undefined;
        if (!this._historyInWorld) {
            transform = this._usesParticleMatrix(this._material) ? ps.getParticleWorldMatrix(_tempTransform) : ps.node.worldMatrix;
            Vec3.transformMat4(_firstPosition, _firstPosition, transform);
            Vec3.transformMat4(_secondPosition, _secondPosition, transform);
        }
        Vec3.subtract(_edge, _secondPosition, _firstPosition);
        for (const camera of cameras) {
            const mask = camera.visibility;
            if (!camera.enabled || ((mask & model.node.layer) !== model.node.layer && !(mask & model.visFlags))) continue;
            // Reproduce the half-width offsets in particle-trail.chunk using the packed tangents.
            const a = Vec3.subtract(_temp_vec3, _firstPosition, camera.position);
            const b = Vec3.subtract(_temp_vec3_1, _secondPosition, camera.position);
            Vec3.fromArray(_firstOffset, vb, first + 7);
            Vec3.fromArray(_secondOffset, vb, second + 7);
            if (transform) {
                Vec3.transformMat4Normal(_firstOffset, _firstOffset, transform);
                Vec3.transformMat4Normal(_secondOffset, _secondOffset, transform);
            }
            Vec3.cross(_firstOffset, a, _firstOffset).normalize().multiplyScalar(vb[first + 4] * 0.5);
            Vec3.cross(_secondOffset, b, _secondOffset).normalize().multiplyScalar(vb[second + 4] * 0.5);
            // Both orientations have the same four corners. Ignore cameras that cannot see this edge.
            if (camera.frustum.planes.some(({ n, d }) => Vec3.dot(n, _firstPosition) + Math.abs(Vec3.dot(n, _firstOffset)) < d
                && Vec3.dot(n, _secondPosition) + Math.abs(Vec3.dot(n, _secondOffset)) < d)) continue;
            // Both endpoints of each section must lie beyond the other section in this view.
            const ortho = camera.projectionType === scene.CameraProjection.ORTHO;
            Vec3.cross(a, _firstOffset, ortho ? camera.forward : a);
            Vec3.cross(b, _secondOffset, ortho ? camera.forward : b);
            const forward = Vec3.dot(a, _edge) > Math.abs(Vec3.dot(a, _secondOffset))
                && Vec3.dot(b, _edge) > Math.abs(Vec3.dot(b, _firstOffset));
            const view = forward ? EdgeOrientation.Forward : EdgeOrientation.Reversed;
            if (orientation !== undefined && orientation !== view) return EdgeOrientation.Separate;
            orientation = view;
        }
        return orientation ?? EdgeOrientation.Reversed;
    }

    private _ensureBufferCapacity (vertexCount: number): boolean {
        if (!this._subMeshData || vertexCount > MAX_VERTICES_WITH_EDGES) return false;
        // A preallocated buffer can fit 65536 vertices even though its indices cannot.
        const promote = vertexCount > MAX_UINT16_VERTICES && this._iBuffer instanceof Uint16Array;
        if (vertexCount <= this._iaVertCount && !promote) return true;
        const capacity = vertexCount > MAX_RIBBON_VERTICES ? MAX_VERTICES_WITH_EDGES
            : Math.min(MAX_RIBBON_VERTICES, Math.max(vertexCount, this._iaVertCount * 2));
        if (promote) return this.rebuild(capacity, true);

        // Resize in place when the index format has not changed.
        const vb = this._subMeshData.vertexBuffers[0];
        const ib = this._subMeshData.indexBuffer;
        const vertexBytes = capacity * this._vertSize * (ib ? 1 : 3);
        const indexBytes = capacity * 3 * this._iBuffer!.BYTES_PER_ELEMENT;
        if (vb.size < vertexBytes) vb.resize(vertexBytes);
        if (ib && ib.size < indexBytes) ib.resize(indexBytes);
        if (vb.size < vertexBytes || vb.isAllocated === false || (ib && (ib.size < indexBytes || ib.isAllocated === false))) {
            this._iaVertCount = 0;
            return false;
        }
        this._allocateStorage(capacity, this._iBuffer instanceof Uint32Array, !!ib);
        return true;
    }

    private _allocateStorage (capacity: number, wide: boolean, indexed: boolean): void {
        const vertices = new Uint32Array(capacity * this._vertSize / 4);
        const indices = wide ? new Uint32Array(capacity * 3) : new Uint16Array(capacity * 3);
        // A second view may require an extra edge after the sampled ribbons have been packed.
        if (this.vbOffset) vertices.set(this._vbUint32!.subarray(0, this.vbOffset));
        if (this.ibOffset) indices.set(this._iBuffer!.subarray(0, this.ibOffset));
        this._vbUint32 = vertices;
        this._vbF32 = new Float32Array(vertices.buffer);
        this._iBuffer = indices;
        this._expandedVertices = indexed ? null : new Uint32Array(vertices.length * 3);
        this._iaVertCount = capacity;
        this._iaIndexCount = indices.length;
    }

    private rebuild (capacity = Math.min((this._trailNum + 1) * 2, MAX_RIBBON_VERTICES), wide = false): boolean {
        const self = this;
        const device: Device = director.root!.device;
        const indexed = !wide || device.hasFeature(Feature.ELEMENT_INDEX_UINT);
        const IndexArray = wide ? Uint32Array : Uint16Array;
        // Each vertex pair writes up to six indices before the final triangle is trimmed.
        const indexCount = capacity * 3;
        const vertexBytes = (indexed ? capacity : indexCount) * self._vertSize;
        const indexBytes = indexCount * IndexArray.BYTES_PER_ELEMENT;
        const vertexBuffer = device.createBuffer(new BufferInfo(
            BufferUsageBit.VERTEX | BufferUsageBit.TRANSFER_DST,
            MemoryUsageBit.HOST | MemoryUsageBit.DEVICE,
            vertexBytes,
            self._vertSize,
        ));
        if (vertexBuffer.size < vertexBytes || vertexBuffer.isAllocated === false) {
            vertexBuffer.destroy();
            return false;
        }
        const indexBuffer = indexed ? device.createBuffer(new BufferInfo(
            BufferUsageBit.INDEX | BufferUsageBit.TRANSFER_DST,
            MemoryUsageBit.HOST | MemoryUsageBit.DEVICE,
            indexBytes,
            IndexArray.BYTES_PER_ELEMENT,
        )) : null;
        if (indexBuffer && (indexBuffer.size < indexBytes || indexBuffer.isAllocated === false)) {
            vertexBuffer.destroy();
            indexBuffer.destroy();
            return false;
        }
        self._allocateStorage(capacity, wide, indexed);

        const previous = self._subMeshData;
        self._subMeshData = new RenderingSubMesh([vertexBuffer], self._vertAttrs, PrimitiveMode.TRIANGLE_LIST, indexBuffer);

        const trailModel = self._trailModel;
        if (previous) {
            trailModel?.setSubModelMesh(0, self._subMeshData);
            previous.destroy();
        } else if (trailModel && self._material) {
            trailModel.node = trailModel.transform = self._particleSystem!.node;
            trailModel.visFlags = self._particleSystem!.visibility;
            trailModel.initSubModel(0, self._subMeshData, self._material);
            trailModel.enabled = true;
        }
        return true;
    }

    private _updateTrailElement (module: TrailModule, trailEle: ITrailElement, p: Particle, dt: number): boolean {
        trailEle.lifetime += dt;
        if (module._trailLifetime <= 0 || trailEle.lifetime > module._trailLifetime) return true;
        if (module.colorFromParticle) {
            trailEle.color.set(p.color);
            trailEle.color.multiply(module.colorOvertime.evaluate(1.0 - p.remainingLifetime / p.startLifetime, 1));
        } else {
            trailEle.color.set(module.colorOvertime.evaluate(1.0 - p.remainingLifetime / p.startLifetime, 1));
        }
        if (module.widthFromParticle) {
            trailEle.width = p.size.x * module.widthRatio.evaluate(trailEle.lifetime / module._trailLifetime, 1)!;
        } else {
            trailEle.width = module.widthRatio.evaluate(trailEle.lifetime / module._trailLifetime, 1)!;
        }
        return trailEle.lifetime > module._trailLifetime;
    }

    private _fillVertexBuffer (
        trailSeg: ITrailElement,
        colorModifer: Color,
        indexOffset: number,
        xTexCoord: number,
        trailEleIdx: number,
        indexSet: number,
        orientation = trailSeg,
    ): void {
        const velocity = trailEleIdx === 0 ? Vec3.normalize(_temp_vec3, orientation.velocity) : orientation.velocity;
        this._vbF32![this.vbOffset++] = trailSeg.position.x;
        this._vbF32![this.vbOffset++] = trailSeg.position.y;
        this._vbF32![this.vbOffset++] = trailSeg.position.z;
        this._vbF32![this.vbOffset++] = orientation.direction;
        this._vbF32![this.vbOffset++] = trailSeg.width;
        this._vbF32![this.vbOffset++] = xTexCoord;
        this._vbF32![this.vbOffset++] = 0;
        // this._vbF32![this.vbOffset++] = barycentric[_bcIdx++];  // <wireframe debug>
        // this._vbF32![this.vbOffset++] = barycentric[_bcIdx++];
        // this._vbF32![this.vbOffset++] = barycentric[_bcIdx++];
        // _bcIdx %= 9;
        this._vbF32![this.vbOffset++] = velocity.x;
        this._vbF32![this.vbOffset++] = velocity.y;
        this._vbF32![this.vbOffset++] = velocity.z;
        _temp_color.set(trailSeg.color);
        _temp_color.multiply(colorModifer);
        this._vbUint32![this.vbOffset++] = Color.toUint32(_temp_color);
        this._vbF32![this.vbOffset++] = trailSeg.position.x;
        this._vbF32![this.vbOffset++] = trailSeg.position.y;
        this._vbF32![this.vbOffset++] = trailSeg.position.z;
        this._vbF32![this.vbOffset++] = 1 - orientation.direction;
        this._vbF32![this.vbOffset++] = trailSeg.width;
        this._vbF32![this.vbOffset++] = xTexCoord;
        this._vbF32![this.vbOffset++] = 1;
        // this._vbF32![this.vbOffset++] = barycentric[_bcIdx++];  // <wireframe debug>
        // this._vbF32![this.vbOffset++] = barycentric[_bcIdx++];
        // this._vbF32![this.vbOffset++] = barycentric[_bcIdx++];
        // _bcIdx %= 9;
        this._vbF32![this.vbOffset++] = velocity.x;
        this._vbF32![this.vbOffset++] = velocity.y;
        this._vbF32![this.vbOffset++] = velocity.z;
        this._vbUint32![this.vbOffset++] = Color.toUint32(_temp_color);
        if (indexSet & PRE_TRIANGLE_INDEX) {
            this._iBuffer![this.ibOffset++] = indexOffset + 2 * trailEleIdx;
            this._iBuffer![this.ibOffset++] = indexOffset + 2 * trailEleIdx - 1;
            this._iBuffer![this.ibOffset++] = indexOffset + 2 * trailEleIdx + 1;
        }
        if (indexSet & NEXT_TRIANGLE_INDEX) {
            this._iBuffer![this.ibOffset++] = indexOffset + 2 * trailEleIdx;
            this._iBuffer![this.ibOffset++] = indexOffset + 2 * trailEleIdx + 1;
            this._iBuffer![this.ibOffset++] = indexOffset + 2 * trailEleIdx + 2;
        }
    }

    private _updateLastSample (sample: ITrailElement, previous: ITrailElement, head: Vec3): void {
        Vec3.subtract(_temp_vec3_1, head, sample.position);
        Vec3.subtract(_temp_vec3, previous.position, sample.position);
        Vec3.normalize(_temp_vec3, _temp_vec3);
        Vec3.normalize(_temp_vec3_1, _temp_vec3_1);
        Vec3.subtract(sample.velocity, _temp_vec3_1, _temp_vec3);
        Vec3.normalize(sample.velocity, sample.velocity);
        this._checkDirectionReverse(sample, previous);
    }

    private _checkDirectionReverse (currElement: ITrailElement, prevElement: ITrailElement): void {
        if (Vec3.dot(currElement.velocity, prevElement.velocity) < DIRECTION_THRESHOLD) {
            currElement.direction = 1 - prevElement.direction;
        } else {
            currElement.direction = prevElement.direction;
        }
    }

    private destroySubMeshData (): void {
        this._expandedVertices = null;
        if (this._subMeshData) {
            this._subMeshData.destroy();
            this._subMeshData = null;
        }
    }

    // <debug use>
    // private _printVB() {
    //     let log = new String();
    //     for (let i = 0; i < this.vbOffset; i++) {
    //         log += 'pos:' + this._vbF32![i++].toFixed(2) + ',' + this._vbF32![i++].toFixed(2) + ',' +
    //                this._vbF32![i++].toFixed(2) + ' dir:' + this._vbF32![i++].toFixed(0) + ' ';
    //         i += 6;
    //         log += 'vel:' + this._vbF32![i++].toFixed(2) + ',' + this._vbF32![i++].toFixed(2) + ',' + this._vbF32![i++].toFixed(2) + '\n';
    //     }
    //     if (log.length > 0) {
    //         console.log(log);
    //     }
    // }
}
