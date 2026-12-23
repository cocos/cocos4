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
import { API, AttributeName, BufferUsageBit, Feature, Format, FormatInfos, MemoryUsageBit, PrimitiveMode,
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
// A separate edge needs at least two samples and a live head (six vertices).
const MAX_VERTICES_WITH_EDGES = MAX_RIBBON_VERTICES + Math.floor(MAX_RIBBON_VERTICES / 6) * 2;

const _tempTransform = new Mat4();
const _temp_vec3 = new Vec3();
const _temp_vec3_1 = new Vec3();
const _temp_color = new Color();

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
        if (trailNum === 2) {
            const lastSecondTrail = trail.getElement(trail.end - 2)!;
            Vec3.subtract(lastSecondTrail.velocity, lastSeg.position, lastSecondTrail.position);
            Vec3.normalize(lastSecondTrail.velocity, lastSecondTrail.velocity);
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
            if (!count || vertexCount + (count + 1) * 2 > MAX_RIBBON_VERTICES) continue;
            const last = trail.getElement(trail.end - 1)!;
            const sampledHead = movedAfterSimulation && last.lifetime === 0
                && Vec3.strictEquals(last.position, Vec3.transformMat4(_temp_vec3, p.position, this._psTransform));
            // Motion after simulation cannot create the first ribbon. An older sample
            // can still form a short ribbon below minParticleDistance.
            if (sampledHead && count === 1) continue;
            trail.renderCount = count;
            vertexCount += count * 2;
            const head = trail.head;
            if (this._needTransform) Vec3.transformMat4(head.position, p.position, this._headTransform);
            else Vec3.copy(head.position, p.position);
            Vec3.subtract(head.velocity, head.position, last.position);
            trail.connectHead = sampledHead && !Vec3.strictEquals(head.velocity, Vec3.ZERO);
            trail.separateEdge = false;
            // Keep short ribbons' distance test. Reject late jitter before normalizing it.
            if (trail.connectHead && Vec3.equals(head.velocity, Vec3.ZERO)) continue;
            if (trail.connectHead || count > 2) Vec3.normalize(head.velocity, head.velocity);
            if (Vec3.equals(head.velocity, Vec3.ZERO)) continue;
            vertexCount += 2;
            if (!trail.connectHead) continue;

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
        this.vbOffset = 0;
        this.ibOffset = 0;
        const vertexCount = this._prepareRibbons();
        // Initialization preallocates the estimated capacity; grow only if that estimate is exceeded.
        if (!this._ensureBufferCapacity(vertexCount)) {
            // Do not upload or draw with a partially resized pair of GPU buffers.
            this.updateIA(0);
            if (this._trailModel) this._trailModel.enabled = false;
            return;
        }
        for (const [p, trailSeg] of this._particleTrail) {
            const trailNum = trailSeg.renderCount;
            if (!trailNum) continue;
            const indexOffset = this.vbOffset * 4 / this._vertSize;
            const end = trailSeg.start + trailNum;
            // const lastSegRatio = vec3.distance(trailSeg.getTailElement()!.position, p.position) / this._minParticleDistance;
            const textCoordSeg = 1 / (trailNum /* - 1 + lastSegRatio */);
            const startSegEle = trailSeg.trailElements[trailSeg.start];
            const lastSecondTrail = trailSeg.getElement(trailSeg.end - 1)!;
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

            const { head, connectHead, separateEdge } = trailSeg;
            let headIndex = trailNum;
            if (trailNum <= 2 && !connectHead) {
                Vec3.copy(lastSecondTrail.velocity, head.velocity);
                const vbF32 = this._vbF32!;
                const vbOffset = this.vbOffset;
                const vertSizeDiv4 = this._vertSize / 4;
                const lastSecondTrailVelocity = lastSecondTrail.velocity;
                vbF32[vbOffset - vertSizeDiv4 - 4] = lastSecondTrailVelocity.x;
                vbF32[vbOffset - vertSizeDiv4 - 3] = lastSecondTrailVelocity.y;
                vbF32[vbOffset - vertSizeDiv4 - 2] = lastSecondTrailVelocity.z;
                vbF32[vbOffset - 4] = lastSecondTrailVelocity.x;
                vbF32[vbOffset - 3] = lastSecondTrailVelocity.y;
                vbF32[vbOffset - 2] = lastSecondTrailVelocity.z;
                this._checkDirectionReverse(head, lastSecondTrail);
            } else {
                const lastThirdTrail = trailSeg.getElement(trailSeg.end - 2)!;
                if (connectHead) {
                    // Preserve the sampled ribbon's incoming tangent. Only the connector turns toward the live head.
                    Vec3.subtract(lastSecondTrail.velocity, lastSecondTrail.position, lastThirdTrail.position);
                } else {
                    Vec3.subtract(_temp_vec3, lastThirdTrail.position, lastSecondTrail.position);
                    Vec3.normalize(_temp_vec3, _temp_vec3);
                    Vec3.subtract(lastSecondTrail.velocity, head.velocity, _temp_vec3);
                }
                Vec3.normalize(lastSecondTrail.velocity, lastSecondTrail.velocity);
                this._checkDirectionReverse(lastSecondTrail, lastThirdTrail);
                this._checkDirectionReverse(head, lastSecondTrail);
                // refresh last trail segment data
                this.vbOffset -= this._vertSize / 4 * 2;
                this.ibOffset -= 6;
                // _bcIdx = (_bcIdx - 6 + 9) % 9;  // <wireframe debug>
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
        if (this._particleSystem?.isPaused && !this._headTransformDirty) return;
        this.updateRenderData();
        this.updateIA(this.ibOffset);
        this._headTransformDirty = false;
    }

    private _ensureBufferCapacity (vertexCount: number): boolean {
        if (!this._subMeshData || vertexCount > MAX_VERTICES_WITH_EDGES) return false;
        // A preallocated buffer can fit 65536 vertices even though its indices cannot.
        if (vertexCount > MAX_UINT16_VERTICES && this._iBuffer instanceof Uint16Array) {
            return this.rebuild(MAX_VERTICES_WITH_EDGES, true);
        }
        if (vertexCount <= this._iaVertCount) return true;
        const capacity = Math.min(MAX_RIBBON_VERTICES, Math.max(vertexCount, this._iaVertCount * 2));
        const vertexBytes = capacity * this._vertSize;
        const indexBytes = capacity * 3 * Uint16Array.BYTES_PER_ELEMENT;
        const vertexBuffer = this._subMeshData.vertexBuffers[0];
        const indexBuffer = this._subMeshData.indexBuffer!;
        if (vertexBuffer.size < vertexBytes) vertexBuffer.resize(vertexBytes);
        if (indexBuffer.size < indexBytes) indexBuffer.resize(indexBytes);
        if (vertexBuffer.size < vertexBytes || indexBuffer.size < indexBytes) return false;

        // Commit CPU storage and capacity only after both GPU allocations succeed.
        const buffer = new ArrayBuffer(vertexBytes);
        this._vbF32 = new Float32Array(buffer);
        this._vbUint32 = new Uint32Array(buffer);
        this._iBuffer = new Uint16Array(capacity * 3);
        this._iaVertCount = capacity;
        this._iaIndexCount = this._iBuffer.length;
        return true;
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
        // WebGL createBuffer records the requested size. Allocate via resize instead,
        // which queries BUFFER_SIZE and reports the actual backing store.
        const webGL = device.gfxAPI === API.WEBGL || device.gfxAPI === API.WEBGL2;
        const vertexBuffer = device.createBuffer(new BufferInfo(
            BufferUsageBit.VERTEX | BufferUsageBit.TRANSFER_DST,
            MemoryUsageBit.HOST | MemoryUsageBit.DEVICE,
            webGL ? 0 : vertexBytes,
            self._vertSize,
        ));
        if (webGL) vertexBuffer.resize(vertexBytes);
        if (vertexBuffer.size < vertexBytes) {
            vertexBuffer.destroy();
            return false;
        }
        const indexBuffer = indexed ? device.createBuffer(new BufferInfo(
            BufferUsageBit.INDEX | BufferUsageBit.TRANSFER_DST,
            MemoryUsageBit.HOST | MemoryUsageBit.DEVICE,
            webGL ? 0 : indexBytes,
            IndexArray.BYTES_PER_ELEMENT,
        )) : null;
        if (webGL) indexBuffer?.resize(indexBytes);
        if (indexBuffer && indexBuffer.size < indexBytes) {
            vertexBuffer.destroy();
            indexBuffer.destroy();
            return false;
        }
        const vBuffer = new ArrayBuffer(self._vertSize * capacity);
        self._vbF32 = new Float32Array(vBuffer);
        self._vbUint32 = new Uint32Array(vBuffer);
        self._expandedVertices = indexed ? null : new Uint32Array(vertexBytes / 4);
        self._iBuffer = new IndexArray(indexCount);
        self._iaVertCount = capacity;
        self._iaIndexCount = indexCount;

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
        this._vbF32![this.vbOffset++] = orientation.velocity.x;
        this._vbF32![this.vbOffset++] = orientation.velocity.y;
        this._vbF32![this.vbOffset++] = orientation.velocity.z;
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
        this._vbF32![this.vbOffset++] = orientation.velocity.x;
        this._vbF32![this.vbOffset++] = orientation.velocity.y;
        this._vbF32![this.vbOffset++] = orientation.velocity.z;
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
