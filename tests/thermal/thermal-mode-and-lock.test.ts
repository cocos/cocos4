import { director, DirectorEvent } from '../../cocos/game/director';
import { ThermalAutoController as ThermalController } from '../../cocos/thermal/auto/thermal-auto-controller';
import { FrameRateAction } from '../../cocos/thermal/core/actions/frame-rate-action';
import { ScaleAction } from '../../cocos/thermal/core/actions/scale-action';

interface Listener {
    cb: () => void;
    thisArg: unknown;
}

describe('Thermal 收尾补丁 · ① 模式三态与 ④a 未 enable 的 setTier', () => {
    let listeners: Listener[];

    beforeEach(() => {
        listeners = [];
        jest.spyOn(director, 'on').mockImplementation((type: string | number, cb: () => void, thisArg?: unknown) => {
            expect(type).toBe(DirectorEvent.AFTER_UPDATE);
            listeners.push({ cb, thisArg });
            return cb;
        });
        jest.spyOn(director, 'off').mockImplementation((type: string | number, cb?: () => void, thisArg?: unknown) => {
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
            start: () => { /* noop */ },
            stop: () => { /* noop */ },
            reset: jest.fn(),
            getAverageFrameTimeMs: () => 20,
            getSampleCount: () => 100,
        };
        const strategy = {
            update: jest.fn(() => 'NONE' as const),
            setThreshold: jest.fn(),
            setRecoverThreshold: jest.fn(),
            setRecoverWindowSeconds: jest.fn(),
            setCooldownSeconds: jest.fn(),
            reset: jest.fn(),
        };
        const controller = new ThermalController(
            { warmupSeconds: 0 },
            sampler, strategy, frameRateAction, scaleAction, () => fps, () => 0,
        );
        return { controller, strategy, read: () => ({ fps, scale }) };
    };

    test('默认态：getMode() === unset、isAutoMode() === false、setTier 可用', () => {
        const { controller } = build();
        controller.enable();
        expect(controller.getMode()).toBe('unset');
        expect(controller.isAutoMode()).toBe(false);
        // isAutoMode() 为 false 时必须能设档，否则用户按它做判断一定写错
        expect(controller.setTier(1)).toBe(true);
        fire();
        expect(controller.getTier()).toBe(1);
        controller.disable();
    });

    test('显式自动：isAutoMode() === true，且 setTier / stepDown 被拒', () => {
        const { controller } = build();
        controller.enable();
        controller.setAutoMode(true);
        expect(controller.getMode()).toBe('auto');
        expect(controller.isAutoMode()).toBe(true);
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });
        try {
            expect(controller.setTier(1)).toBe(false);
            expect(controller.stepDown()).toBe(false);
            expect(controller.getTier()).toBe(0);
        } finally {
            warn.mockRestore();
        }
        controller.disable();
    });

    test('显式手动：getMode() === manual，自动判定不跑', () => {
        const { controller, strategy } = build();
        controller.enable();
        controller.setAutoMode(false);
        expect(controller.getMode()).toBe('manual');
        expect(controller.isAutoMode()).toBe(false);

        strategy.update.mockClear();
        fire();   // 即使到了评估时刻，也不该走阈值判定
        expect(strategy.update).not.toHaveBeenCalled();
        expect(controller.getTier()).toBe(0);
        controller.disable();
    });

    test('未 enable() 时 setTier() 返回 false 且只告警一次（④a）', () => {
        const { controller } = build();
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });
        try {
            expect(controller.setTier(1)).toBe(false);
            expect(controller.setTier(2)).toBe(false);
            expect(warn).toHaveBeenCalledTimes(1);
            expect(String(warn.mock.calls[0][0])).toContain('setTier() unavailable before enable()');
        } finally {
            warn.mockRestore();
        }
    });
});
