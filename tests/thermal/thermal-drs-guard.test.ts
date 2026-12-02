import { director, DirectorEvent } from '../../cocos/game/director';
import { Layers } from '../../cocos/scene-graph/layers';
import { ThermalAutoController } from '../../cocos/thermal/auto/thermal-auto-controller';
import { ScaleAction } from '../../cocos/thermal/auto/actions/scale-action';
import { FrameRateAction } from '../../cocos/thermal/auto/actions/frame-rate-action';
import { MultiCameraDrsGuard } from '../../cocos/thermal/auto/multi-camera-drs-guard';
import type { DrsCameraLike } from '../../cocos/thermal/auto/multi-camera-drs-guard';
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

        expect(controller.manualStepDown()).toBe(true);
        expect(fps).toBe(30);          // 帧率杠杆不受影响
        expect(scale).toBeCloseTo(1.0); // 分辨率没有被写下去

        fire(DirectorEvent.BEFORE_RENDER);
        expect(guardWarnings()).toHaveLength(1);
        expect(scale).toBeCloseTo(1.0);
    });

    test('降档过程中新增第二台相机：BEFORE_RENDER 当帧抬回 1.0', () => {
        expect(controller.manualStepDown()).toBe(true);
        expect(scale).toBeCloseTo(0.85);

        cameras.push(threeD(1, 'Second Camera'));
        fire(DirectorEvent.BEFORE_RENDER);

        expect(scale).toBeCloseTo(1.0);
        expect(guardWarnings()).toHaveLength(1);
    });

    test('多相机相机消失后自动恢复降档（无需重新 enable）', () => {
        expect(controller.manualStepDown()).toBe(true);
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

        expect(controller.manualStepDown()).toBe(true);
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
});
