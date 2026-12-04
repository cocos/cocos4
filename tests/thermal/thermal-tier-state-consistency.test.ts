import { director, DirectorEvent } from '../../cocos/game/director';
import { ThermalAutoController } from '../../cocos/thermal/auto/thermal-auto-controller';
import { FrameRateAction } from '../../cocos/thermal/core/actions/frame-rate-action';
import { ScaleAction } from '../../cocos/thermal/core/actions/scale-action';
import type { ThermalTier } from '../../cocos/thermal/core/types';

interface Listener {
    cb: () => void;
    thisArg: unknown;
}

describe('Thermal tier state consistency', () => {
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

    const build = () => {
        let fps = 60;
        let scale = 1;
        const frameRateAction = new FrameRateAction(30, [60, 30], () => fps, (v: number) => { fps = v; });
        const scaleAction = new ScaleAction(0.7, [0.85, 0.7], () => scale, (v: number) => { scale = v; });
        const sampler = {
            start: jest.fn(),
            stop: jest.fn(),
            reset: jest.fn(),
            getAverageFrameTimeMs: jest.fn(() => 20),
            getSampleCount: jest.fn(() => 100),
            getWindowSpanMs: jest.fn(() => 20000),
            setFrameTimeCapMs: jest.fn(),
            windowSeconds: 20,
        };
        const strategy = {
            update: jest.fn(() => 'NONE' as const),
            setThreshold: jest.fn(),
            setCooldownSeconds: jest.fn(),
            reset: jest.fn(),
        };
        const controller = new ThermalAutoController(
            { warmupSeconds: 0, windowSeconds: 20 },
            sampler,
            strategy,
            frameRateAction,
            scaleAction,
            () => fps,
            () => 0,
        );
        return { controller };
    };

    test('replacing the ladder drops an out-of-range pending setTier request', () => {
        const { controller } = build();
        controller.enable();
        controller.setDowngradeLadder(
            [{ scale: 0.85 }, { scale: 0.70 }],
            { base: { frameRate: 60, scale: 1 } },
        );
        const actions: string[] = [];
        controller.onAction((event) => { actions.push(`${event.direction}:${event.lever}`); });

        expect(controller.setTier(2)).toBe(true);
        // Same frame: the new ladder has only base + one tier (indices 0 and 1).
        controller.setDowngradeLadder(
            [{ scale: 0.70 }],
            { base: { frameRate: 60, scale: 1 } },
        );

        fire();

        expect(controller.getTier()).toBeLessThanOrEqual(1);
        expect(actions).toEqual([]);
        controller.disable();
    });

    test('a tier-change callback that disables thermal must not apply the old tier onApply', () => {
        const { controller } = build();
        let tier1Apply = 0;
        let tier2Apply = 0;
        const ladder: ThermalTier[] = [
            { scale: 0.85, onApply: () => { tier1Apply += 1; } },
            { scale: 0.70, onApply: () => { tier2Apply += 1; } },
        ];
        controller.enable();
        controller.setDowngradeLadder(ladder, {
            base: { frameRate: 60, scale: 1 },
        });
        controller.onTierChange(() => { controller.disable(); });

        expect(controller.stepDown()).toBe(true);

        expect(controller.getShadingScale()).toBe(1);
        expect(tier1Apply).toBe(0);
        expect(tier2Apply).toBe(0);
    });
});
