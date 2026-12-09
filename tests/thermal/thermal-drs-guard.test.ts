import { director, DirectorEvent } from '../../cocos/game/director';
import { Layers } from '../../cocos/scene-graph/layers';
import { ClearFlagBit } from '../../cocos/gfx/base/define';
import { ThermalAutoController } from '../../cocos/thermal/auto/thermal-auto-controller';
import { ScaleAction } from '../../cocos/thermal/core/actions/scale-action';
import { FrameRateAction } from '../../cocos/thermal/core/actions/frame-rate-action';
import { MultiCameraDrsGuard } from '../../cocos/thermal/core/multi-camera-drs-guard';
import type { DrsCameraLike } from '../../cocos/thermal/core/multi-camera-drs-guard';
import { warn } from '../../cocos/core/platform/debug';

const threeD = (renderWindowId: number, name = 'Main Camera'): DrsCameraLike => ({
    scene: {},
    window: { renderWindowId },
    visibility: Layers.Enum.DEFAULT,
    node: { name },
});

const guardWarnings = (): string[] => (warn as unknown as jest.Mock).mock.calls
    .map((args: unknown[]) => String(args[0]))
    .filter((msg: string) => msg.includes('[Thermal] Window'));

interface Listener {
    type: string | number;
    cb: () => void;
    thisArg: unknown;
}

describe('ThermalAutoController 多相机 DRS 守卫（只读）', () => {
    let listeners: Listener[];
    let cameras: DrsCameraLike[];
    let guard: MultiCameraDrsGuard;
    let controller: ThermalAutoController;
    let fps: number;
    let scale: number;
    let now: number;

    const fire = (type: string | number): void => {
        for (const l of listeners.filter((x) => x.type === type)) {
            l.cb.call(l.thisArg);
        }
    };

    const makeSampler = (): any => ({
        start: jest.fn(),
        stop: jest.fn(),
        getAverageFrameTimeMs: jest.fn(() => 20),
        getSampleCount: jest.fn(() => 100),
        reset: jest.fn(),
        setFrameTimeCapMs: jest.fn(),
    });

    const makeStrategy = (): any => ({
        update: jest.fn(() => 'NONE'),
        setThreshold: jest.fn(),
        setCooldownSeconds: jest.fn(),
        reset: jest.fn(),
    });

    beforeEach(() => {
        listeners = [];
        cameras = [threeD(1)];
        fps = 60;
        scale = 1;
        now = 0;
        (warn as unknown as jest.Mock).mockClear();
        jest.spyOn(director, 'on').mockImplementation((type: string | number, cb: () => void, thisArg?: unknown) => {
            listeners.push({ type, cb, thisArg });
            return cb;
        });
        jest.spyOn(director, 'off').mockImplementation((type: string | number, cb?: () => void, thisArg?: unknown) => {
            const idx = listeners.findIndex((l) => l.type === type && (!cb || (l.cb === cb && l.thisArg === thisArg)));
            if (idx >= 0) {
                listeners.splice(idx, 1);
            }
        });

        guard = new MultiCameraDrsGuard(() => cameras);
        const frameRateAction = new FrameRateAction(30, [60, 30], () => fps, (v) => { fps = v; });
        const scaleAction = new ScaleAction(0.6, [0.85, 0.7], () => scale, (v) => { scale = v; });
        scaleAction.setDownscaleGuard((): boolean => guard.allowsDownscale());
        controller = new ThermalAutoController(
            { warmupSeconds: 0 }, makeSampler(), makeStrategy(), frameRateAction, scaleAction,
            () => 60, () => now, undefined, undefined, guard,
        );
        controller.enable();
        controller.setDowngradeLadder([{ frameRate: 30, scale: 0.85 }]);
    });

    afterEach(() => {
        controller.disable();
        jest.restoreAllMocks();
    });

    test('多相机时降档：分辨率被拦、帧率仍降', () => {
        cameras.push(threeD(1, 'Second Camera'));

        expect(controller.stepDown()).toBe(true);
        expect(fps).toBe(30);          // 帧率杠杆不受影响
        expect(scale).toBeCloseTo(1.0); // 分辨率没有被写下去

        fire(DirectorEvent.BEFORE_RENDER);
        expect(guardWarnings()).toHaveLength(1);
        expect(scale).toBeCloseTo(1.0);
    });

    test('降档过程中新增第二台相机：BEFORE_RENDER 当帧抬回 1.0', () => {
        expect(controller.stepDown()).toBe(true);
        expect(scale).toBeCloseTo(0.85);

        cameras.push(threeD(1, 'Second Camera'));
        fire(DirectorEvent.BEFORE_RENDER);

        expect(scale).toBeCloseTo(1.0);
        expect(guardWarnings()).toHaveLength(1);
    });

    test('多相机相机消失后自动恢复降档（无需重新 enable）', () => {
        expect(controller.stepDown()).toBe(true);
        expect(scale).toBeCloseTo(0.85);

        cameras.push(threeD(1, 'Second Camera'));
        fire(DirectorEvent.BEFORE_RENDER);
        expect(scale).toBeCloseTo(1.0);

        cameras.length = 0;
        cameras.push(threeD(1));
        fire(DirectorEvent.BEFORE_RENDER);

        expect(scale).toBeCloseTo(0.85); // 回到阶梯当前档位
        expect(fps).toBe(30);            // 帧率没有被恢复动作碰过
        expect(guardWarnings()).toHaveLength(1); // 告警仍然只有一条
    });

    test('cameraList 缺失时不崩、按单相机放行', () => {
        cameras = undefined as unknown as DrsCameraLike[];

        expect(controller.stepDown()).toBe(true);
        expect(scale).toBeCloseTo(0.85);

        fire(DirectorEvent.BEFORE_RENDER);
        expect(scale).toBeCloseTo(0.85);
        expect(guardWarnings()).toHaveLength(0);
    });

    test('告警只打一次', () => {
        cameras.push(threeD(1, 'Second Camera'));
        fire(DirectorEvent.BEFORE_RENDER);
        fire(DirectorEvent.BEFORE_RENDER);
        fire(DirectorEvent.BEFORE_RENDER);

        expect(guardWarnings()).toHaveLength(1);
    });

    describe('默认两轴阶梯：恢复被拦那一刻的缩放', () => {
        // 60/1.0 → 30/1.0 → 30/0.85 → 30/0.7（缺省字段按上一档继承）
        const installDefaultLadder = (): void => {
            controller.setDowngradeLadder([{ frameRate: 30 }, { scale: 0.85 }, { scale: 0.7 }]);
        };
        const addSecondCamera = (): void => { cameras.push(threeD(1, 'Second Camera')); };
        const removeSecondCamera = (): void => { cameras.length = 0; cameras.push(threeD(1)); };

        test('连降两档到 0.7，拦截解除后回到 0.7（不是 1.0 / 0.85），帧率不变', () => {
            installDefaultLadder();
            expect(controller.stepDown()).toBe(true);   // index 1: 30 / 1.0
            expect(controller.stepDown()).toBe(true);   // index 2: 30 / 0.85
            expect(controller.stepDown()).toBe(true);   // index 3: 30 / 0.7
            expect(scale).toBeCloseTo(0.7);
            const fpsBefore = fps;

            addSecondCamera();
            fire(DirectorEvent.BEFORE_RENDER);
            expect(scale).toBeCloseTo(1.0);

            removeSecondCamera();
            fire(DirectorEvent.BEFORE_RENDER);
            expect(scale).toBeCloseTo(0.7);
            expect(fps).toBe(fpsBefore);
        });

        test('在 0.85 档被拦，解除后回到 0.85', () => {
            installDefaultLadder();
            expect(controller.stepDown()).toBe(true);   // 30 / 1.0
            expect(controller.stepDown()).toBe(true);   // 30 / 0.85
            expect(scale).toBeCloseTo(0.85);

            addSecondCamera();
            fire(DirectorEvent.BEFORE_RENDER);
            expect(scale).toBeCloseTo(1.0);

            removeSecondCamera();
            fire(DirectorEvent.BEFORE_RENDER);
            expect(scale).toBeCloseTo(0.85);
        });

        test('多轮拦/解：第二轮按第二轮被拦时的档位恢复', () => {
            installDefaultLadder();
            expect(controller.stepDown()).toBe(true);   // 30 / 1.0
            expect(controller.stepDown()).toBe(true);   // 30 / 0.85
            addSecondCamera();
            fire(DirectorEvent.BEFORE_RENDER);
            expect(scale).toBeCloseTo(1.0);
            removeSecondCamera();
            fire(DirectorEvent.BEFORE_RENDER);
            expect(scale).toBeCloseTo(0.85);

            expect(controller.stepDown()).toBe(true);   // 30 / 0.7
            expect(scale).toBeCloseTo(0.7);
            addSecondCamera();
            fire(DirectorEvent.BEFORE_RENDER);
            expect(scale).toBeCloseTo(1.0);
            removeSecondCamera();
            fire(DirectorEvent.BEFORE_RENDER);
            expect(scale).toBeCloseTo(0.7);
        });

        test('拦截期间帧率再降一档：解除只恢复缩放，帧率不回退', () => {
            // 需要一个更低帧率档（默认 floor=30 走不到 20）：换一个 controller 的帧率梯度。
            controller.disable();
            const frameRateAction = new FrameRateAction(20, [60, 30, 20], () => fps, (v) => { fps = v; });
            const scaleAction = new ScaleAction(0.6, [0.85, 0.7], () => scale, (v) => { scale = v; });
            scaleAction.setDownscaleGuard((): boolean => guard.allowsDownscale());
            controller = new ThermalAutoController(
                { warmupSeconds: 0 }, makeSampler(), makeStrategy(), frameRateAction, scaleAction,
                () => 60, () => now, undefined, undefined, guard,
            );
            controller.enable();
            // 60/1.0 → 30/1.0 → 30/0.85 → 20/0.85
            controller.setDowngradeLadder([{ frameRate: 30 }, { scale: 0.85 }, { frameRate: 20 }]);
            expect(controller.stepDown()).toBe(true);   // 30 / 1.0
            expect(controller.stepDown()).toBe(true);   // 30 / 0.85
            expect(scale).toBeCloseTo(0.85);

            addSecondCamera();
            fire(DirectorEvent.BEFORE_RENDER);
            expect(scale).toBeCloseTo(1.0);

            expect(controller.stepDown()).toBe(true);   // 20 / 0.85 (scale blocked)
            expect(fps).toBe(20);
            expect(scale).toBeCloseTo(1.0);

            removeSecondCamera();
            fire(DirectorEvent.BEFORE_RENDER);
            expect(fps).toBe(20);              // 帧率不回退
            expect(scale).toBeCloseTo(0.85);   // 只恢复缩放
        });

        test('disable 后重新 enable，不误用上一轮记住的状态', () => {
            installDefaultLadder();
            expect(controller.stepDown()).toBe(true);   // 30 / 1.0
            expect(controller.stepDown()).toBe(true);   // 30 / 0.85
            addSecondCamera();
            fire(DirectorEvent.BEFORE_RENDER);
            expect(scale).toBeCloseTo(1.0);

            controller.disable();
            controller.enable();
            expect(scale).toBeCloseTo(1.0);

            fire(DirectorEvent.BEFORE_RENDER);
            expect(scale).toBeCloseTo(1.0);   // 不能把上一轮的 0.85 恢复回来
        });
    });

    describe('拦截期间显式改档 / 开关分辨率：旧的恢复值作废', () => {
        const onlyDepthCamera = (): void => {
            cameras[0].clearFlag = ClearFlagBit.DEPTH | ClearFlagBit.STENCIL;
        };
        const clearingCamera = (): void => {
            cameras[0].clearFlag = ClearFlagBit.ALL;
        };

        test('拦截期间 setTier(0) 回基准档：解除后不被旧的 0.7 覆盖', () => {
            controller.setDowngradeLadder([{ scale: 0.7 }]);
            expect(controller.stepDown()).toBe(true);
            expect(scale).toBeCloseTo(0.7);
            expect(controller.getTier()).toBe(1);

            // 单相机只清深度：守卫按"相机不清色"拦下，缩放临时抬回 1.0。
            onlyDepthCamera();
            fire(DirectorEvent.BEFORE_RENDER);
            expect(scale).toBeCloseTo(1.0);

            // 拦截期间显式回基准档（base = 原生分辨率）。
            expect(controller.setTier(0)).toBe(true);
            fire(DirectorEvent.AFTER_UPDATE);
            expect(controller.getTier()).toBe(0);

            // 相机恢复清色：解除拦截时不能再把拦下前的 0.7 写回去。
            clearingCamera();
            fire(DirectorEvent.BEFORE_RENDER);

            expect(scale).toBeCloseTo(1.0);
            expect(controller.getTier()).toBe(0);
        });

        test('拦截期间 setScaleEnabled(false)：重新打开后不写回旧的 0.7', () => {
            controller.setDowngradeLadder([{ scale: 0.7 }]);
            expect(controller.stepDown()).toBe(true);
            expect(scale).toBeCloseTo(0.7);

            onlyDepthCamera();
            fire(DirectorEvent.BEFORE_RENDER);
            expect(scale).toBeCloseTo(1.0);

            // 关掉分辨率杠杆：缩放还原到原值，守卫在此期间不介入。
            controller.setScaleEnabled(false);
            expect(controller.isScaleEnabled()).toBe(false);
            expect(scale).toBeCloseTo(1.0);

            clearingCamera();
            fire(DirectorEvent.BEFORE_RENDER);
            controller.setScaleEnabled(true);
            fire(DirectorEvent.BEFORE_RENDER);   // 重新打开：旧快照不许生效

            expect(scale).toBeCloseTo(1.0);
            expect(controller.isScaleEnabled()).toBe(true);
        });
    });

    describe('拦截期间步进：档位与恢复值保持一致', () => {
        const addSecondCamera = (): void => { cameras.push(threeD(1, 'Second Camera')); };
        const removeSecondCamera = (): void => { cameras.length = 0; cameras.push(threeD(1)); };

        test('拦截期间 stepUp 回 base：解除后不被旧的 0.7 覆盖', () => {
            controller.setDowngradeLadder(
                [{ frameRate: 30 }, { scale: 0.85 }, { scale: 0.7 }],
                { base: { frameRate: 60, scale: 1.0 } },
            );
            expect(controller.stepDown()).toBe(true);   // 30 / 1.0
            expect(controller.stepDown()).toBe(true);   // 30 / 0.85
            expect(controller.stepDown()).toBe(true);   // 30 / 0.7
            expect(controller.getTier()).toBe(3);
            expect(scale).toBeCloseTo(0.7);

            addSecondCamera();
            fire(DirectorEvent.BEFORE_RENDER);
            expect(scale).toBeCloseTo(1.0);

            expect(controller.stepUp()).toBe(true);     // 帧率回到 60 / 原生分辨率
            expect(controller.getTier()).toBe(0);

            removeSecondCamera();
            fire(DirectorEvent.BEFORE_RENDER);
            // 解除拦截后按当前档位（base 1.0）恢复，不是拦下那一刻的 0.7
            expect(scale).toBeCloseTo(1.0);
            expect(controller.getTier()).toBe(0);
        });

        test('拦截期间只改帧率地再降一档：解除后恢复的是新档位的缩放', () => {
            controller.disable();
            const frameRateAction = new FrameRateAction(20, [60, 30, 20], () => fps, (v) => { fps = v; });
            const scaleAction = new ScaleAction(0.6, [0.85, 0.7], () => scale, (v) => { scale = v; });
            scaleAction.setDownscaleGuard((): boolean => guard.allowsDownscale());
            controller = new ThermalAutoController(
                { warmupSeconds: 0 }, makeSampler(), makeStrategy(), frameRateAction, scaleAction,
                () => 60, () => now, undefined, undefined, guard,
            );
            controller.enable();
            controller.setDowngradeLadder(
                [{ frameRate: 30, scale: 0.85 }, { frameRate: 20, scale: 0.7 }],
                { base: { frameRate: 60, scale: 1.0 } },
            );

            expect(controller.stepDown()).toBe(true);   // 30 / 0.85
            expect(controller.getTier()).toBe(1);
            expect(scale).toBeCloseTo(0.85);

            addSecondCamera();
            fire(DirectorEvent.BEFORE_RENDER);
            expect(scale).toBeCloseTo(1.0);

            // 下一档是 20fps / 0.7：帧率照常降，分辨率被拦
            expect(controller.stepDown()).toBe(true);
            expect(fps).toBe(20);
            expect(controller.getTier()).toBe(2);

            removeSecondCamera();
            fire(DirectorEvent.BEFORE_RENDER);
            // 恢复的是新档位的 0.7，不是拦下那一刻的 0.85
            expect(scale).toBeCloseTo(0.7);
        });

        test('分辨率离基准 ≥2 档时 setTier(0) 不被提前返回吞掉：解除后仍是原生分辨率', () => {
            controller.setDowngradeLadder(
                [{ scale: 0.85 }, { scale: 0.7 }],
                { base: { frameRate: 60, scale: 1.0 } },
            );
            expect(controller.stepDown()).toBe(true);   // 0.85
            expect(controller.stepDown()).toBe(true);   // 0.7
            expect(controller.getTier()).toBe(2);
            expect(scale).toBeCloseTo(0.7);

            addSecondCamera();
            fire(DirectorEvent.BEFORE_RENDER);
            expect(scale).toBeCloseTo(1.0);
            // 被强制的 1.0 让"校正后的索引"看起来已经是 0，setTier(0) 会走提前返回分支
            expect(controller.getTier()).toBe(0);

            expect(controller.setTier(0)).toBe(true);
            removeSecondCamera();
            fire(DirectorEvent.BEFORE_RENDER);

            // 解除后按 base（原生分辨率）恢复，不是拦下时的 0.7
            expect(scale).toBeCloseTo(1.0);
            expect(controller.getTier()).toBe(0);
        });
    });
});
