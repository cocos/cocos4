import { director, DirectorEvent } from '../../cocos/game/director';
import { ThermalAutoController } from '../../cocos/thermal/auto/thermal-auto-controller';

interface Listener {
    cb: () => void;
    thisArg: unknown;
}

interface SamplerOptions {
    avgMs: number;
    count: number;
    spanMs: number;
    windowSeconds: number;
    withSpan?: boolean;
}

describe('ThermalAutoController sample gate (window coverage)', () => {
    let listeners: Listener[];

    beforeEach(() => {
        listeners = [];
        jest.spyOn(director, 'on').mockImplementation((type: string | number, cb: () => void, thisArg?: unknown) => {
            expect(type).toBe(DirectorEvent.AFTER_UPDATE);
            listeners.push({ cb, thisArg });
            return cb;
        });
        jest.spyOn(director, 'off').mockImplementation((type: string | number, cb?: () => void, thisArg?: unknown) => {
            expect(type).toBe(DirectorEvent.AFTER_UPDATE);
            if (cb) {
                const idx = listeners.findIndex((l) => l.cb === cb && l.thisArg === thisArg);
                if (idx >= 0) {
                    listeners.splice(idx, 1);
                }
            }
        });
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    const fire = (): void => {
        for (const { cb, thisArg } of listeners.slice()) {
            cb.call(thisArg);
        }
    };

    const makeController = (options: SamplerOptions) => {
        const sampler: {
            start: jest.Mock;
            stop: jest.Mock;
            reset: jest.Mock;
            getAverageFrameTimeMs: jest.Mock;
            getSampleCount: jest.Mock;
            getWindowSpanMs?: jest.Mock;
            setFrameTimeCapMs: jest.Mock;
            windowSeconds: number;
        } = {
            start: jest.fn(),
            stop: jest.fn(),
            reset: jest.fn(),
            getAverageFrameTimeMs: jest.fn(() => options.avgMs),
            getSampleCount: jest.fn(() => options.count),
            setFrameTimeCapMs: jest.fn(),
            windowSeconds: options.windowSeconds,
        };
        if (options.withSpan !== false) {
            sampler.getWindowSpanMs = jest.fn(() => options.spanMs);
        }
        const strategy = {
            update: jest.fn(() => 'DOWN' as const),
            setThreshold: jest.fn(),
            setCooldownSeconds: jest.fn(),
            reset: jest.fn(),
        };
        let fps = 60;
        const frameRateAction = {
            stepDown: jest.fn(() => { fps = Math.max(30, fps - 30); return true; }),
            stepUp: jest.fn(() => { fps = Math.min(60, fps + 30); return true; }),
            restore: jest.fn(() => { fps = 60; }),
            getCurrent: jest.fn(() => fps),
            getTiers: jest.fn(() => [60, 30]),
        };
        const controller = new ThermalAutoController(
            { warmupSeconds: 0, windowSeconds: options.windowSeconds },
            sampler,
            strategy,
            frameRateAction,
            undefined,
            () => 30,
            () => 0,
        );
        controller.enable();
        controller.setDowngradeLadder([{ frameRate: 30 }], { base: { frameRate: 60, scale: 1 } });
        return { controller, sampler, strategy, frameRateAction };
    };

    test('5s window at 5fps: decides once the window has 2.5s of coverage', () => {
        // 5fps => a sample every 200ms. 13 samples span 2.5s, exactly the half-window line.
        const { controller, sampler, strategy, frameRateAction } = makeController({
            avgMs: 200, count: 13, spanMs: 2500, windowSeconds: 5,
        });

        fire();

        expect(strategy.update).toHaveBeenCalled();
        expect(frameRateAction.stepDown).toHaveBeenCalled();
        controller.disable();
    });

    test('nearly empty window (2 samples, 200ms span) does not decide', () => {
        const { controller, sampler, strategy, frameRateAction } = makeController({
            avgMs: 200, count: 2, spanMs: 200, windowSeconds: 5,
        });

        fire();

        expect(strategy.update).not.toHaveBeenCalled();
        expect(frameRateAction.stepDown).not.toHaveBeenCalled();
        controller.disable();
    });

    test('60fps + 20s window still decides (regression)', () => {
        const { controller, sampler, strategy, frameRateAction } = makeController({
            avgMs: 20, count: 100, spanMs: 19000, windowSeconds: 20,
        });

        fire();

        expect(strategy.update).toHaveBeenCalled();
        expect(frameRateAction.stepDown).toHaveBeenCalled();
        controller.disable();
    });

    test("uses the sampler's actual window, not the runtime config window", () => {
        // The sampler was constructed with a 5s window; setAutoPolicy only changes _config.
        // The gate must use the sampler's real window, otherwise it requires 15s of coverage
        // from a window that can only ever span 5s and never decides.
        const { controller, strategy, frameRateAction } = makeController({
            avgMs: 200, count: 25, spanMs: 5000, windowSeconds: 5,
        });
        controller.setAutoPolicy({ windowSeconds: 30 });

        fire();

        expect(strategy.update).toHaveBeenCalled();
        expect(frameRateAction.stepDown).toHaveBeenCalled();
        controller.disable();
    });

    test('custom sampler without span keeps the legacy 30-sample gate', () => {
        const low = makeController({ avgMs: 200, count: 8, spanMs: 0, windowSeconds: 5, withSpan: false });
        fire();
        expect(low.strategy.update).not.toHaveBeenCalled();
        low.controller.disable();

        const high = makeController({ avgMs: 200, count: 30, spanMs: 0, windowSeconds: 5, withSpan: false });
        fire();
        expect(high.strategy.update).toHaveBeenCalled();
        high.controller.disable();
    });
});
