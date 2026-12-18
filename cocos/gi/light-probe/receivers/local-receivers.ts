import { Vec3, warn } from '../../../core';
import { PROBE_SURFACE_GRID_SIZE as planarGridSize } from './settings';
import { getCoarsePlanePoints } from './shape';
import type { ProbeGeometryPose } from '../solvers/geometry-guide-client';
import type { ProbePlanarRayCount, ProbePlanarSite } from '../../cache/surface/types';
import type { RuntimeProbeWeights } from '../../visibility/probe-visibility';
import type { ProbePoint } from '../runtime/types';

export { nominalProbeSpacing } from '../../visibility/probe-visibility';

const bandGains = [Math.PI, 2 * Math.PI / 3, 2 * Math.PI / 3, 2 * Math.PI / 3, Math.PI / 4,
    Math.PI / 4, Math.PI / 4, Math.PI / 4, Math.PI / 4];
const faceCount = 6;
const receiverBudget = 20;
const planarPointCount = planarGridSize ** 2;
const sparsePlaneBudget = 4;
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
    readonly sparse: boolean;
    readonly coverage: number;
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

// Inspect the interior of a plane, not its perimeter where adjacent walls
// naturally cut out probes. A single donor across most of the interior
// cannot reproduce a gradient, even if it is visible through a doorway.
function needsPlaneFallback (weights: readonly (RuntimeProbeWeights | null)[]): boolean {
    const counts = new Map<number, number>();
    for (let y = 1; y < planarGridSize - 1; ++y) {
        for (let x = 1; x < planarGridSize - 1; ++x) {
            const ids = weights[y * planarGridSize + x]?.indices;
            if (ids?.length !== 1) continue;
            const count = (counts.get(ids[0]) ?? 0) + 1;
            if (count > (planarGridSize - 2) ** 2 / 2) return true;
            counts.set(ids[0], count);
        }
    }
    return false;
}

/** Reuses static surface paths and coalesces rapid lighting updates into one in-flight job. */
export class ProbeLocalReceivers {
    private readonly receivers = new Set<Receiver>();
    private prepared: Receiver[] = [];
    private quality = planarQualitySettings[NeuralProbeSurfaceQuality.Balanced] as typeof planarQualitySettings[number];
    private preparedQuality: typeof planarQualitySettings[number] | undefined;
    private nextId = 0;
    private sparseCount = 0;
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
        private readonly planar: boolean | 'coarse' | 'fallback' = false,
        private readonly minimumPlanarArea = 0,
        private readonly settleDuringMotion = false,
        private readonly probeSpacing = Infinity,
    ) {}

    private get coarse (): boolean {
        return this.planar === 'coarse' || this.planar === 'fallback';
    }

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

    public register (
        points: readonly Readonly<Vec3>[],
        normal?: Readonly<Vec3>,
        weights?: readonly (RuntimeProbeWeights | null)[],
    ): LocalReceiverLighting | null {
        if (this.disposed || points.length !== (this.planar ? planarPointCount : faceCount) || !!normal !== !!this.planar) return null;
        let sparse = false;
        let coverage = 1;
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
            // A cell wider than the probe field's characteristic spacing can miss a whole pool
            // of light even with several donors. Exclude thin strips such as wall caps.
            if (area > (2 * this.probeSpacing) ** 2) {
                const span = (planarGridSize - 1) * this.probeSpacing;
                const u2 = edgeU.lengthSqr();
                const v2 = edgeV.lengthSqr();
                if (Math.max(u2, v2) > (1.5 * span) ** 2) {
                    sparse = this.planar !== 'coarse';
                    // If both axes undersample the field, a local grid can miss an
                    // entire light cone. Reserve the uncovered area for masked SH.
                    // Wide strips still resolve the short axis and keep full detail.
                    coverage = Math.min(1, span * span / Math.min(u2, v2));
                }
            }
            if (this.planar === 'fallback') {
                // One geometry Worker owns both registration paths. Only the coarse entry provides weights.
                if (weights ? sparse || !needsPlaneFallback(weights) : !sparse) return null;
            }
            min = Vec3.copy(new Vec3(), points[0]);
            max = min.clone();
            for (const point of points) {
                Vec3.min(min, min, point);
                Vec3.max(max, max, point);
            }
        }
        const receiverPoints = this.coarse && !sparse ? getCoarsePlanePoints(points, center) : points;
        const box: Receiver = {
            id: ++this.nextId,
            sparse,
            coverage,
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
                if (box.sparse) --this.sparseCount;
                this.clear(box);
                this.schedule();
            },
        };
        this.receivers.add(box);
        if (sparse) ++this.sparseCount;
        this.schedule();
        return box;
    }

    public setLights (lights: readonly LocalReceiverLight[]): void {
        if (this.disposed) return;
        const sameSources = lights.length === this.lights.length
            && lights.every((light, i) => light.id === this.lights[i].id && light.kind === this.lights[i].kind);
        if (sameSources && lights.every((light, i) => {
            const previous = this.lights[i];
            return light.range === previous.range && light.aperture?.radiusSquared === previous.aperture?.radiusSquared
                && sameValues(light.input, previous.input) && sameValues(light.tint, previous.tint);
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
            if (this.boxCount) {
                // Fade the last local solve once, then only advance the resume deadline during motion.
                for (const box of this.receivers) {
                    if (box.transition?.to !== null) this.retarget(box, null, now);
                }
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
                const duration = this.planar === 'fallback' && !this.settleDuringMotion ? repaintIntervalMs : transitionMs;
                const fraction = Math.min(1, (now - start) / duration);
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
        if (this.disposed || this.guideFailed || this.pending || this.timer !== null
            || !this.dirty || !this.lights.length || !this.receivers.size) return;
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
        const budget = this.planar === 'coarse' ? coarsePlanarBudget : this.planar ? this.quality.receiverBudget : receiverBudget;
        const limitSparse = this.planar === 'fallback' && this.sparseCount > sparsePlaneBudget;
        // Set iteration already follows receiver ID order. Only rank and fade when something must be dropped.
        if (this.receivers.size <= budget && !limitSparse) return Array.from(this.receivers, (box) => ({ box, weight: 1 }));
        const positions = lights.filter(({ kind }) => kind !== 'directional').map(({ input }) => new Vec3(input[0], input[1], input[2]));
        if (!positions.length) positions.push(this.center);
        // A new set of emitters starts with an unbiased ranking. Keep the
        // prepared paths for reuse if the same receivers win again.
        const previous = this.boxCount ? new Set(this.prepared) : undefined;
        const ranked = Array.from(this.receivers, (box): ReceiverPriority => {
            const { min, max } = box;
            const distance = Math.min(...positions.map((position) => (min && max ? Math.hypot(
                Math.max(min.x - position.x, position.x - max.x, 0),
                Math.max(min.y - position.y, position.y - max.y, 0),
                Math.max(min.z - position.z, position.z - max.z, 0),
            ) : Vec3.distance(position, box.center))));
            // Compare horizontal receivers by distance relative to their linear size.
            // Otherwise a nearby roof cap can leave a large bright/dark seam between floor panels.
            const areaScale = box.area && box.normal && (box.sparse || Math.abs(box.normal[1]) >= 0.6)
                ? Math.sqrt((this.minimumPlanarArea || 1) / box.area) : 1;
            // Hold a small margin around the previous set while a light moves.
            const priority = distance * areaScale;
            return { box, priority: previous?.has(box) ? priority * 0.9 : priority, unbiasedPriority: priority };
        }).sort((a, b) => a.priority - b.priority || a.box.id - b.box.id);
        if (this.planar === 'coarse') {
            return ranked.slice(0, budget).map(({ box }) => ({ box, weight: 1 })).sort((a, b) => a.box.id - b.box.id);
        }
        if (this.planar) {
            const { floorBudget } = this.quality;
            // Keep the five-site fallback's full budget and bound extra work to four detailed grids.
            let spare = sparsePlaneBudget;
            let sparseCutoff = Infinity;
            const eligible = limitSparse ? ranked.filter((candidate) => {
                if (!candidate.box.sparse || spare-- > 0) return true;
                sparseCutoff = Math.min(sparseCutoff, candidate.unbiasedPriority);
                return false;
            }) : ranked;
            // A foreground full of floor tiles must leave budget for the vertical surfaces receiving their bounce.
            const floors = eligible.filter(({ box }) => Math.abs(box.normal![1]) >= 0.6);
            const walls = eligible.filter(({ box }) => Math.abs(box.normal![1]) < 0.6);
            const active = new Set([...floors.slice(0, floorBudget), ...walls.slice(0, budget - floorBudget)]);
            for (const candidate of eligible) {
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
                const boundary = Math.min(box.sparse ? sparseCutoff : Infinity, Math.abs(box.normal![1]) >= 0.6 ? floorCutoff : wallCutoff);
                const linear = Number.isFinite(boundary)
                    ? Math.max(0, Math.min(1, (boundary - unbiasedPriority) / Math.max(0.5, boundary * 0.2)))
                    : 1;
                return { box, weight: linear * linear * (3 - 2 * linear) };
            }).sort((a, b) => a.box.id - b.box.id);
        }
        // Hysteresis can keep a path in the budget, but must never boost its lighting.
        let boundary = Infinity;
        for (let i = budget; i < ranked.length; ++i) boundary = Math.min(boundary, ranked[i].unbiasedPriority);
        const fadeLength = Math.max(1, boundary * 0.25);
        return ranked.slice(0, budget).map(({ box, unbiasedPriority }) => {
            const linear = Math.max(0, Math.min(1, (boundary - unbiasedPriority) / fadeLength));
            return { box, weight: linear * linear * (3 - 2 * linear) };
        }).sort((a, b) => a.box.id - b.box.id);
    }

    private async evaluate (guide: ReceiverGuide): Promise<void> {
        this.pending = true;
        this.dirty = false;
        const started = performance.now();
        this.nextUpdate = started + (this.planar === 'fallback' ? repaintIntervalMs
            : this.planar === 'coarse' ? coarsePlanarIntervalMs : minimumIntervalMs);
        const epoch = this.epoch;
        const quality = this.quality;
        const lights = this.lights;
        const selection = this.select(lights);
        const allSelected = selection.length === this.receivers.size;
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
                await guide.prepareReceivers(points, sites, this.coarse ? 32 : quality.raysPerSite);
                if (this.disposed || this.guide !== guide) return;
                this.prepared = boxes;
                this.preparedQuality = quality;
                if (epoch !== this.epoch) return;
            }
            const channels = this.planar ? 3 : 27;
            const coefficients = new Float32Array(boxes.reduce((sum, box) => sum + box.points.length, 0) * channels);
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
            const now = performance.now();
            if (!allSelected) {
                const selected = new Set(boxes);
                for (const box of this.receivers) if (!selected.has(box) && box.transition?.to !== null) this.retarget(box, null, now);
            }
            let offset = 0;
            for (const { box, weight } of selection) {
                const start = offset;
                offset += box.points.length * channels;
                if (!this.receivers.has(box)) continue;
                this.retarget(box, weight ? { coefficients: coefficients.subarray(start, offset), weight: weight * box.coverage } : null, now);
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
