import { director, DirectorEvent } from '../../cocos/game/director';
import { ThermalAutoController } from '../../cocos/thermal/auto/thermal-auto-controller';
import { FrameRateAction } from '../../cocos/thermal/core/actions/frame-rate-action';
import { ScaleAction } from '../../cocos/thermal/core/actions/scale-action';
import type { ThermalTier } from '../../cocos/thermal/core/types';

interface Listener {
    cb: () => void;
    thisArg: unknown;
}

/**
 * 不变量：`disable()` 必须把**业务侧**也还原到 base。
 * 引擎杠杆（帧率/分辨率）由 `_applyTierSilently(0)` 还原，业务侧（关阴影这类降级）只能靠
 * base 档的 `onApply` —— 而 `disable()` 先把 `_enabled` 置 false 再还原，守卫会把它一起拦掉，
 * 于是出现「帧率恢复、档位归零、阴影还关着」的半还原状态，且 `enable()` 也补不回来。
 */
describe('Thermal · disable() 还原业务侧（base.onApply）', () => {
    let listeners: Listener[];

    beforeEach(() => {
        listeners = [];
        jest.spyOn(director, 'on').mockImplementation((type: string | number, cb: () => void, thisArg?: unknown) => {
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

    const build = (opts: { enable?: boolean } = {}) => {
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
        if (opts.enable !== false) {
            controller.enable();
        }
        return { controller, getFps: () => fps, getScale: () => scale };
    };

    test('从低档 disable()：base 的 onApply 跑且只跑一次（reason=restore），引擎与档位一并回 base', () => {
        const { controller, getFps, getScale } = build();
        const applied: string[] = [];
        controller.setDowngradeLadder(
            [{ frameRate: 30, scale: 0.85, onApply: () => applied.push('tier1') }],
            { base: { frameRate: 60, scale: 1, onApply: (ctx: any) => applied.push(`base:${ctx.reason}`) } },
        );
        controller.stepDown();
        expect(controller.getTier()).toBe(1);
        expect(getFps()).toBe(30);
        expect(getScale()).toBe(0.85);
        applied.length = 0;

        controller.disable();

        // 业务侧：base 的 onApply 必须跑（这就是「开阴影」的那一刀）
        expect(applied).toEqual(['base:restore']);
        // 引擎侧：帧率/分辨率/档位同时回 base —— 两边不能互相打架
        expect(getFps()).toBe(60);
        expect(getScale()).toBe(1);
        expect(controller.getTier()).toBe(0);
    });

    test('在 onTierChange 里 disable()：旧档 onApply 仍然不跑（黎斌 12/4 那条），但 base 会跑', () => {
        const { controller } = build();
        let tier1Apply = 0;
        let baseApply = 0;
        const ladder: ThermalTier[] = [
            { scale: 0.85, onApply: () => { tier1Apply += 1; } },
        ];
        controller.setDowngradeLadder(ladder, {
            base: { frameRate: 60, scale: 1, onApply: () => { baseApply += 1; } },
        });
        controller.onTierChange(() => { controller.disable(); });
        tier1Apply = 0;
        baseApply = 0;

        expect(controller.stepDown()).toBe(true);

        expect(tier1Apply).toBe(0);    // 旧档的剩余操作终止
        expect(baseApply).toBe(1);     // 但关闭时的「回 base」照样还原业务侧
        expect(controller.getShadingScale()).toBe(1);
    });

    test('重复 disable() 不会重复跑 base onApply', () => {
        const { controller } = build();
        let baseApply = 0;
        controller.setDowngradeLadder(
            [{ scale: 0.85 }],
            { base: { frameRate: 60, scale: 1, onApply: () => { baseApply += 1; } } },
        );
        baseApply = 0;
        controller.disable();
        controller.disable();
        expect(baseApply).toBe(1);
    });

    test('未 enable 时 setDowngradeLadder() 仍然不触发业务回调（不扩大改动范围）', () => {
        const { controller } = build({ enable: false });
        let baseApply = 0;
        controller.setDowngradeLadder(
            [{ scale: 0.85 }],
            { base: { frameRate: 60, scale: 1, onApply: () => { baseApply += 1; } } },
        );
        expect(baseApply).toBe(0);
        // enable() 只把引擎推到当前档，不补发业务回调（此时业务侧本来就没被降过）
        controller.enable();
        expect(baseApply).toBe(0);
        controller.disable();
        // disable 之后业务侧必须等于 base（enable 前没降过，这里也只是同一档）
        expect(controller.getTier()).toBe(0);
    });
});
