import { director, DirectorEvent } from '../../cocos/game/director';
import { ThermalAutoController } from '../../cocos/thermal/auto/thermal-auto-controller';

interface Listener {
    cb: () => void;
    thisArg: unknown;
}

describe('ThermalController spike cap vs trigger line', () => {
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

    test('30fps + trigger 20% + cap factor 1 keeps the cap above the trigger line and still downgrades', () => {
        let fps = 60;
        const capCalls: number[] = [];
        const sampler = {
            start: jest.fn(),
            stop: jest.fn(),
            reset: jest.fn(),
            getAverageFrameTimeMs: jest.fn(() => 60),
            getSampleCount: jest.fn(() => 100),
            getWindowSpanMs: jest.fn(() => 20000),
            setFrameTimeCapMs: jest.fn((value: number) => { capCalls.push(value); }),
            windowSeconds: 20,
        };
        const strategy = {
            update: jest.fn(() => 'DOWN' as const),
            setThreshold: jest.fn(),
            setCooldownSeconds: jest.fn(),
            reset: jest.fn(),
        };
        const frameRateAction = {
            stepDown: jest.fn(() => { fps = 30; return true; }),
            stepUp: jest.fn(() => { fps = 60; return true; }),
            restore: jest.fn(() => { fps = 60; }),
            getCurrent: jest.fn(() => fps),
            getTiers: jest.fn(() => [60, 30]),
        };
        const controller = new ThermalAutoController(
            { warmupSeconds: 0, triggerPercent: 20, spikeCapFactor: 1, windowSeconds: 20 },
            sampler,
            strategy,
            frameRateAction,
            undefined,
            () => 30,
            () => 0,
        );
        controller.enable();
        controller.setDowngradeLadder([{ frameRate: 30 }], { base: { frameRate: 60, scale: 1 } });

        fire();

        // target = 1000/30 = 33.3ms; trigger line = 33.3 * 1.20 = 40ms.
        // The cap must not sit below the trigger line, otherwise a sustained 40~60ms frame is
        // clamped below 40ms and the controller can never decide DOWN.
        expect(Math.max(...capCalls)).toBeGreaterThanOrEqual(41);
        expect(strategy.update).toHaveBeenCalled();
        expect(frameRateAction.stepDown).toHaveBeenCalled();
        controller.disable();
    });
});
