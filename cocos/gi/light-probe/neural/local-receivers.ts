import { Vec3, warn } from '../../../core';
import type { ProbeGeometryPose, ProbePlanarRayCount, ProbePlanarSite } from './geometry-guide-client';
import type { ProbePoint } from './types';

const bandGains = [Math.PI, 2 * Math.PI / 3, 2 * Math.PI / 3, 2 * Math.PI / 3, Math.PI / 4,
    Math.PI / 4, Math.PI / 4, Math.PI / 4, Math.PI / 4];
const faceCount = 6;
const receiverBudget = 20;
const planarGridSize = 4;
const planarPointCount = planarGridSize ** 2;
const coarsePlanarPointCount = 5;
const coarsePlanarBudget = 153;
const coarsePlanarIntervalMs = 140;
const lightsPerBatch = 4;
const minimumIntervalMs = 100;
const transitionMs = 220;
const repaintIntervalMs = 1000 / 30;

export enum NeuralProbeSurfaceQuality {
    Low,
    Balanced,
    High,
}

const planarQualitySettings = [
    { receiverBudget: 12, floorBudget: 4, raysPerSite: 32 },
    { receiverBudget: 30, floorBudget: 12, raysPerSite: 64 },
    { receiverBudget: 48, floorBudget: 16, raysPerSite: 96 },
] as const;

export function getProbePlanarRayCount (quality: NeuralProbeSurfaceQuality): ProbePlanarRayCount {
    return (planarQualitySettings[quality] ?? planarQualitySettings[NeuralProbeSurfaceQuality.Balanced]).raysPerSite;
}

export function accumulateProbeLighting (target: Float32Array, radiance: Float32Array, tint: readonly number[]): void {
    for (let i = 0; i < target.length; ++i) {
        target[i] += radiance[i] * bandGains[Math.floor(i / 3) % 9] * tint[i % 3];
    }
}

export interface LocalReceiverLight extends ProbeGeometryPose {
    readonly id: string;
    readonly tint: readonly number[];
}

export interface LocalReceiverLighting {
    readonly revision: number;
    readonly result: { readonly coefficients: Float32Array; readonly weight: number } | null;
    release(): void;
}

interface Receiver extends LocalReceiverLighting {
    readonly id: number;
    readonly points: readonly ProbePoint[];
    readonly center: Vec3;
    readonly normal?: ProbePoint;
    readonly min?: Vec3;
    readonly max?: Vec3;
    readonly area?: number;
    revision: number;
    result: LocalReceiverLighting['result'];
    transition?: {
        start: number;
        from: LocalReceiverLighting['result'];
        to: LocalReceiverLighting['result'];
    };
}

interface ReceiverGuide {
    prepareReceivers(positions: readonly ProbePoint[], sites: readonly ProbePlanarSite[], raysPerSite: ProbePlanarRayCount): Promise<void>;
    evaluateReceivers(poses: readonly ProbeGeometryPose[], coefficientCount: number): Promise<Float32Array[]>;
}

interface ReceiverPriority {
    box: Receiver;
    priority: number;
    unbiasedPriority: number;
}

function sameValues (a: readonly number[], b: readonly number[]): boolean {
    return a.length === b.length && a.every((value, i) => value === b[i]);
}

/** Reuses static surface paths and coalesces rapid lighting updates into one in-flight job. */
export class ProbeLocalReceivers {
    private readonly receivers = new Set<Receiver>();
    private prepared: Receiver[] = [];
    private quality = planarQualitySettings[NeuralProbeSurfaceQuality.Balanced] as typeof planarQualitySettings[number];
    private preparedQuality: typeof planarQualitySettings[number] | undefined;
    private nextId = 0;
    private epoch = 0;
    private lights: readonly LocalReceiverLight[] = [];
    private timer: ReturnType<typeof setTimeout> | null = null;
    private repaintTimer: ReturnType<typeof setTimeout> | null = null;
    private boxCount = 0;
    private solveMs = 0;
    private nextUpdate = 0;
    private motionResumeAt = 0;
    private pending = false;
    private dirty = false;
    private disposed = false;
    private guideFailed = false;

    constructor (
        private guide: ReceiverGuide,
        private readonly center: Vec3,
        private readonly onUpdated: (surfaces: number, milliseconds: number) => void,
        private disposeGuide?: () => void,
        private readonly planar: boolean | 'coarse' = false,
        private readonly minimumPlanarArea = 0,
        private readonly settleDuringMotion = false,
    ) {}

    /** Reprepare static paths and keep the last local lighting until the new guide publishes. */
    public replaceGuide (guide: ReceiverGuide, disposeGuide: () => void): void {
        if (this.disposed) return;
        this.disposeGuide?.();
        this.guide = guide;
        this.disposeGuide = disposeGuide;
        this.guideFailed = false;
        this.prepared = [];
        this.preparedQuality = undefined;
        ++this.epoch;
        this.schedule();
    }

    public setPlanarQuality (value: NeuralProbeSurfaceQuality): void {
        const quality = planarQualitySettings[value] ?? planarQualitySettings[NeuralProbeSurfaceQuality.Balanced];
        if (this.planar !== true || quality === this.quality) return;
        this.quality = quality;
        ++this.epoch;
        this.schedule();
    }

    public register (points: readonly Readonly<Vec3>[], normal?: Readonly<Vec3>): LocalReceiverLighting | null {
        if (this.disposed || points.length !== (this.planar ? planarPointCount : faceCount) || !!normal !== !!this.planar) return null;
        const center = Vec3.lerp(new Vec3(), points[0], points[normal ? points.length - 1 : 1], 0.5);
        let min: Vec3 | undefined;
        let max: Vec3 | undefined;
        let area: number | undefined;
        if (normal) {
            const edgeU = Vec3.subtract(new Vec3(), points[planarGridSize - 1], points[0]);
            const edgeV = Vec3.subtract(new Vec3(), points[planarPointCount - planarGridSize], points[0]);
            // Spend the planar budget on receivers large enough to expose spatial discontinuities.
            area = Vec3.cross(new Vec3(), edgeU, edgeV).length();
            if (!(area > 0) || area < this.minimumPlanarArea) return null;
            min = Vec3.copy(new Vec3(), points[0]);
            max = min.clone();
            for (const point of points) {
                Vec3.min(min, min, point);
                Vec3.max(max, max, point);
            }
        }
        const receiverPoints = this.planar === 'coarse'
            ? [points[0], points[planarGridSize - 1], points[planarPointCount - planarGridSize], points[planarPointCount - 1], center]
            : points;
        const box: Receiver = {
            id: ++this.nextId,
            points: receiverPoints.map(({ x, y, z }) => [x, y, z]),
            center,
            normal: normal && [normal.x, normal.y, normal.z],
            min,
            max,
            area,
            revision: 0,
            result: null,
            release: (): void => {
                if (!this.receivers.delete(box)) return;
                this.clear(box);
                this.schedule();
            },
        };
        this.receivers.add(box);
        this.schedule();
        return box;
    }

    public setLights (lights: readonly LocalReceiverLight[]): void {
        if (this.disposed) return;
        const sameSources = lights.length === this.lights.length
            && lights.every((light, i) => light.id === this.lights[i].id && light.kind === this.lights[i].kind);
        if (sameSources && lights.every((light, i) => {
            const previous = this.lights[i];
            return light.range === previous.range && sameValues(light.input, previous.input) && sameValues(light.tint, previous.tint);
        })) return;
        this.lights = lights;
        if (!sameSources) {
            this.motionResumeAt = 0;
            ++this.epoch;
            for (const box of this.receivers) this.clear(box);
            this.boxCount = 0;
            this.solveMs = 0;
            this.onUpdated(0, 0);
        } else if (this.settleDuringMotion && lights.length) {
            // While a mobile light moves, the primary field follows it without competing with all three local solves.
            const now = performance.now();
            this.motionResumeAt = now + 180;
            ++this.epoch;
            for (const box of this.receivers) {
                if (box.transition?.to !== null) this.retarget(box, null, now);
            }
            if (this.boxCount) {
                this.boxCount = 0;
                this.solveMs = 0;
                this.onUpdated(0, 0);
                this.scheduleRepaint();
            }
        }
        this.schedule();
    }

    public dispose (): void {
        this.disposed = true;
        if (this.timer !== null) clearTimeout(this.timer);
        if (this.repaintTimer !== null) clearTimeout(this.repaintTimer);
        for (const box of this.receivers) this.clear(box);
        this.receivers.clear();
        this.prepared = [];
        this.disposeGuide?.();
    }

    private clear (box: Receiver): void {
        box.transition = undefined;
        if (!box.result) return;
        box.result = null;
        ++box.revision;
    }

    private retarget (box: Receiver, to: LocalReceiverLighting['result'], start: number): void {
        if (to || box.result) box.transition = { start, from: box.result, to };
        else box.transition = undefined;
    }

    private scheduleRepaint (): void {
        if (this.disposed || this.repaintTimer !== null) return;
        this.repaintTimer = setTimeout(() => {
            this.repaintTimer = null;
            let changed = false;
            let animating = false;
            const now = performance.now();
            for (const box of this.receivers) {
                if (!box.transition) continue;
                const { from, to, start } = box.transition;
                const fraction = Math.min(1, (now - start) / transitionMs);
                if (fraction < 1) {
                    box.result = this.blend(from, to, fraction);
                    animating = true;
                } else {
                    box.result = to;
                    box.transition = undefined;
                }
                ++box.revision;
                changed = true;
            }
            if (changed) this.onUpdated(this.boxCount, this.solveMs);
            if (animating) this.scheduleRepaint();
        }, repaintIntervalMs);
    }

    private blend (from: LocalReceiverLighting['result'], to: LocalReceiverLighting['result'], fraction: number): LocalReceiverLighting['result'] {
        const fromWeight = (from?.weight ?? 0) * (1 - fraction);
        const toWeight = (to?.weight ?? 0) * fraction;
        const weight = fromWeight + toWeight;
        if (!weight) return null;
        if (!from) return { coefficients: to!.coefficients, weight };
        if (!to) return { coefficients: from.coefficients, weight };
        const amount = toWeight / weight;
        const coefficients = from.coefficients.map((value, i) => value * (1 - amount) + to.coefficients[i] * amount);
        return { coefficients, weight };
    }

    private schedule (changed = true): void {
        this.dirty ||= changed;
        if (this.disposed || this.guideFailed || this.pending || this.timer !== null || !this.dirty || !this.lights.length || !this.receivers.size) return;
        this.timer = setTimeout(() => {
            this.timer = null;
            if (performance.now() < this.motionResumeAt) {
                this.schedule(false);
                return;
            }
            const guide = this.guide;
            this.evaluate(guide).catch((error: unknown) => {
                if (this.disposed || this.guide !== guide) return;
                this.guideFailed = true;
                if (this.timer !== null) clearTimeout(this.timer);
                this.timer = null;
                for (const box of this.receivers) this.clear(box);
                this.disposeGuide?.();
                this.disposeGuide = undefined;
                this.onUpdated(0, 0);
                warn(`Local indirect lighting for ${this.planar ? 'planes' : 'box faces'} reverted to the probe field. ${String(error)}`);
            });
        }, Math.max(0, Math.max(this.nextUpdate, this.motionResumeAt) - performance.now()));
    }

    private select (lights: readonly LocalReceiverLight[]): { box: Receiver; weight: number }[] {
        const positions = lights.filter(({ kind }) => kind !== 'directional').map(({ input }) => new Vec3(input[0], input[1], input[2]));
        if (!positions.length) positions.push(this.center);
        const previous = new Set(this.prepared);
        const ranked = Array.from(this.receivers, (box): ReceiverPriority => {
            const { min, max } = box;
            const distance = Math.min(...positions.map((position) => (min && max ? Math.hypot(
                Math.max(min.x - position.x, position.x - max.x, 0),
                Math.max(min.y - position.y, position.y - max.y, 0),
                Math.max(min.z - position.z, position.z - max.z, 0),
            ) : Vec3.distance(position, box.center))));
            // Compare horizontal receivers by distance relative to their linear size.
            // Otherwise a nearby roof cap can leave a large bright/dark seam between floor panels.
            const areaScale = box.area && box.normal && Math.abs(box.normal[1]) >= 0.6
                ? Math.sqrt((this.minimumPlanarArea || 1) / box.area) : 1;
            // Hold a small margin around the previous set while a light moves.
            const priority = distance * areaScale;
            return { box, priority: previous.has(box) ? priority * 0.9 : priority, unbiasedPriority: priority };
        }).sort((a, b) => a.priority - b.priority || a.box.id - b.box.id);
        if (this.planar === 'coarse') {
            return ranked.slice(0, coarsePlanarBudget).map(({ box }) => ({ box, weight: 1 })).sort((a, b) => a.box.id - b.box.id);
        }
        if (this.planar) {
            const { receiverBudget: budget, floorBudget } = this.quality;
            // A foreground full of floor tiles must leave budget for the vertical surfaces receiving their bounce.
            const floors = ranked.filter(({ box }) => Math.abs(box.normal![1]) >= 0.6);
            const walls = ranked.filter(({ box }) => Math.abs(box.normal![1]) < 0.6);
            const active = new Set([...floors.slice(0, floorBudget), ...walls.slice(0, budget - floorBudget)]);
            for (const candidate of ranked) {
                if (active.size >= budget) break;
                active.add(candidate);
            }
            const cutoff = (surfaces: ReceiverPriority[]): number => surfaces.reduce(
                (boundary, candidate) => (active.has(candidate) ? boundary : Math.min(boundary, candidate.unbiasedPriority)),
                Infinity,
            );
            const floorCutoff = cutoff(floors);
            const wallCutoff = cutoff(walls);
            // Fade to coarse geometry before crossing the fine budget. Ranking hysteresis keeps paths cached but
            // must not preserve a bright detailed result when the receiver is already beyond the unbiased cutoff.
            return Array.from(active, ({ box, unbiasedPriority }) => {
                const boundary = Math.abs(box.normal![1]) >= 0.6 ? floorCutoff : wallCutoff;
                const linear = Number.isFinite(boundary)
                    ? Math.max(0, Math.min(1, (boundary - unbiasedPriority) / Math.max(0.5, boundary * 0.2)))
                    : 1;
                return { box, weight: linear * linear * (3 - 2 * linear) };
            }).sort((a, b) => a.box.id - b.box.id);
        }
        const boundary = ranked[receiverBudget]?.priority ?? Infinity;
        const fadeLength = Math.max(1, boundary * 0.25);
        return ranked.slice(0, receiverBudget).map(({ box, priority }) => {
            const linear = Number.isFinite(boundary) ? Math.min(1, (boundary - priority) / fadeLength) : 1;
            return { box, weight: linear * linear * (3 - 2 * linear) };
        }).sort((a, b) => a.box.id - b.box.id);
    }

    private async evaluate (guide: ReceiverGuide): Promise<void> {
        this.pending = true;
        this.dirty = false;
        const started = performance.now();
        this.nextUpdate = started + (this.planar === 'coarse' ? coarsePlanarIntervalMs : minimumIntervalMs);
        const epoch = this.epoch;
        const quality = this.quality;
        const lights = this.lights;
        const selection = this.select(lights);
        const boxes = selection.map(({ box }) => box);
        try {
            if (!boxes.length || !lights.length) return;
            if (this.preparedQuality !== quality || boxes.length !== this.prepared.length || boxes.some((box, i) => box !== this.prepared[i])) {
                const points: ProbePoint[] = [];
                const sites: ProbePlanarSite[] = [];
                for (const box of boxes) {
                    if (box.normal) {
                        for (const point of box.points) sites.push([...point, ...box.normal]);
                    } else points.push(...box.points);
                }
                await guide.prepareReceivers(points, sites, this.planar === 'coarse' ? 32 : quality.raysPerSite);
                if (this.disposed || this.guide !== guide) return;
                this.prepared = boxes;
                this.preparedQuality = quality;
                if (epoch !== this.epoch) return;
            }
            const planarPoints = this.planar === 'coarse' ? coarsePlanarPointCount : planarPointCount;
            const boxStride = this.planar ? planarPoints * 3 : faceCount * 27;
            const coefficients = new Float32Array(boxes.length * boxStride);
            for (let i = 0; i < lights.length; i += lightsPerBatch) {
                const batch = lights.slice(i, i + lightsPerBatch);
                // eslint-disable-next-line no-await-in-loop -- Keep a single local solver request in flight.
                const values = await guide.evaluateReceivers(batch, coefficients.length);
                if (this.disposed || epoch !== this.epoch) return;
                for (const [j, radiance] of values.entries()) {
                    if (this.planar) {
                        // The worker has already integrated these directions against the surface normal.
                        for (let k = 0; k < coefficients.length; ++k) coefficients[k] += radiance[k] * batch[j].tint[k % 3];
                    } else accumulateProbeLighting(coefficients, radiance, batch[j].tint);
                }
            }
            const selected = new Set(boxes);
            const now = performance.now();
            for (const box of this.receivers) if (!selected.has(box) && box.transition?.to !== null) this.retarget(box, null, now);
            for (const [i, { box, weight }] of selection.entries()) {
                if (!this.receivers.has(box)) continue;
                this.retarget(box, weight ? { coefficients: coefficients.subarray(i * boxStride, (i + 1) * boxStride), weight } : null, now);
            }
            this.boxCount = boxes.length;
            this.solveMs = now - started;
            this.scheduleRepaint();
        } finally {
            this.pending = false;
            this.schedule(false);
        }
    }
}
