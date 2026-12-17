import { director, Director } from '../../../game/director';

interface BouncePose {
    input: readonly number[];
    range?: number;
    aperture?: { readonly radiusSquared: number };
}

const blendSteps = 5;

function isNearbyPose (previous: BouncePose, next: BouncePose): boolean {
    const { input, range } = next;
    return previous.range === range && previous.aperture?.radiusSquared === next.aperture?.radiusSquared
        && previous.input.length === input.length
        && input.every((x, i) => Math.abs(x - previous.input[i]) <= (i < 3 && range ? Math.min(0.25, range * 0.03) : 0.08));
}

/** Per-light display history, independent of Worker scheduling and the raw solve. */
export class ProbeBounceBlend {
    private remaining = 0;
    private output?: Float32Array;
    private first?: Float32Array;
    private refining = false;
    private moving = false;

    public get values (): Float32Array | undefined { return this.remaining ? this.output : undefined; }

    /** Limit isolated energy spikes, never reproject old directions through a moving occlusion boundary. */
    public acceptMotion (previous: BouncePose, next: BouncePose, before: Float32Array, target: Float32Array): void {
        const start = this.values ?? before;
        this.moving = true;
        this.refining = false;
        this.remaining = 0;
        if (start.length !== target.length || !isNearbyPose(previous, next)) return;
        // Use the DC band to scale all 27 new coefficients together. Ordinary changes, darkness,
        // range edits and teleports are immediate. Release the limiter within two more frames.
        for (let i = 0; i < target.length; i += 27) {
            const a = Math.max(0, start[i] + start[i + 1] + start[i + 2]);
            const b = target[i] + target[i + 1] + target[i + 2];
            if (b <= a * 1.25 || b <= 1e-8) {
                if (this.remaining && this.output === start) {
                    for (let j = i; j < i + 27; ++j) start[j] = target[j];
                }
                continue;
            }
            if (!this.remaining) {
                if (this.output?.length !== target.length) this.output = new Float32Array(target.length);
                if (this.output !== start) this.output.set(target);
                else this.output.set(target.subarray(0, i));
                this.remaining = 2;
            }
            const scale = 0.5 + 0.625 * a / b;
            for (let j = i; j < i + 27; ++j) this.output![j] = target[j] * scale;
        }
    }

    public accept (previous: BouncePose, next: BouncePose, before: Float32Array, target: Float32Array, first: boolean): void {
        if (first && !this.refining && (this.moving || !this.remaining)) {
            this.acceptMotion(previous, next, before, target);
            this.first = target;
            return;
        }
        const close = isNearbyPose(previous, next);
        const start = this.values ?? before;
        this.moving = false;
        if (!close || (first && !this.first)) {
            this.remaining = 0;
        } else if (!first || this.refining) {
            this.remaining = blendSteps;
            this.output ??= new Float32Array(target.length);
            if (start !== this.output) this.output.set(start);
        }
        this.refining = !first;
        this.advance(target);
        this.first = first ? target : before;
    }

    public advance (target: Float32Array): boolean {
        if (!this.remaining) return false;
        const ticks = this.remaining--;
        if (!this.remaining) return true; // Use the exact target on the last tick.
        const out = this.output!;
        if (this.moving) {
            for (let i = 0; i < out.length; ++i) out[i] += (target[i] - out[i]) * 0.5;
        } else if (this.refining) {
            // Ease in the same-pose correction. A linear ramp flashes on very dark surfaces after gamma conversion.
            const step = blendSteps - ticks;
            const weight = (2 * step + 1) / (blendSteps * blendSteps - step * step);
            for (let i = 0; i < out.length; ++i) out[i] += (target[i] - out[i]) * weight;
        } else {
            // Replace the first bounce immediately. Fade only the previously measured higher-order
            // residual, discarding it on a visibility change. Never apply the old direct lobe to a new pose.
            const old = this.first;
            for (let i = 0; i < out.length; i += 27) {
                const a = old ? old[i] + old[i + 1] + old[i + 2] : 0;
                const b = target[i] + target[i + 1] + target[i + 2];
                const agreement = a > 0 && b > 0 ? Math.min(a, b) / Math.max(a, b) : 0;
                const keep = Math.max(0, 2 * agreement - 1) * (1 - 1 / ticks);
                for (let j = i; j < i + 27; ++j) out[j] = target[j] + (keep ? (out[j] - old![j]) * keep : 0);
            }
        }
        return true;
    }
}

/** A single request can own a Worker continuation and an after-draw wait.
 * Mini-game hosts need not implement the browser AbortController API.
 */
export class ProbeBounceStage {
    public aborted = false;
    public interrupt?: () => void;
    private finishDraw?: () => void;

    public abort (): void {
        if (this.aborted) return;
        this.aborted = true;
        this.interrupt?.();
        this.finishDraw?.();
    }

    public waitForDraw (): Promise<void> {
        if (this.aborted) return Promise.resolve();
        return new Promise((resolve) => {
            const finished = (): void => {
                director.off(Director.EVENT_AFTER_DRAW, finished);
                this.finishDraw = undefined;
                resolve();
            };
            this.finishDraw = finished;
            director.once(Director.EVENT_AFTER_DRAW, finished);
        });
    }
}
