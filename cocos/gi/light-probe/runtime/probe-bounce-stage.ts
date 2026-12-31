import { director, Director } from '../../../game/director';

export { ProbeBounceBlend } from './probe-bounce-blend';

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
