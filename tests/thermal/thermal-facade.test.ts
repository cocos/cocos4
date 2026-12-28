import { Thermal } from '../../cocos/thermal';
import '../../cocos/thermal/auto';
import { FrameRateAction } from '../../cocos/thermal/core/actions/frame-rate-action';
import { ScaleAction } from '../../cocos/thermal/core/actions/scale-action';
import { ThermalStrategy } from '../../cocos/thermal/auto/thermal-strategy';
import * as controllerModule from '../../cocos/thermal/auto/thermal-auto-controller';

jest.mock('../../cocos/thermal/core/fsr-binding', () => ({ DynamicResolutionFsrBinding: jest.fn().mockImplementation(() => ({ setMaterial: jest.fn() })) }));
jest.mock('../../cocos/thermal/auto/frame-time-sampler', () => ({ FrameTimeSampler: jest.fn() }));
jest.mock('../../cocos/thermal/auto/thermal-strategy', () => ({ ThermalStrategy: jest.fn() }));
jest.mock('../../cocos/thermal/core/actions/frame-rate-action', () => ({ FrameRateAction: jest.fn() }));
jest.mock('../../cocos/thermal/core/actions/scale-action', () => ({ ScaleAction: jest.fn() }));
jest.mock('../../cocos/thermal/auto/thermal-auto-controller', () => {
    const instances: unknown[] = [];
    return {
        ThermalAutoController: jest.fn().mockImplementation(() => {
            const instance = {
                enable: jest.fn(),
                disable: jest.fn(),
                onAction: jest.fn(),
                getState: jest.fn(() => ({
                    frameRate: 60,
                    shadingScale: 1.0,
                    enabled: true,
                    paused: false,
                })),
                getFrameRate: jest.fn(() => 60),
                getShadingScale: jest.fn(() => 1.0),
                setThreshold: jest.fn(),
                setScaleEnabled: jest.fn(),
                setFrameRateEnabled: jest.fn(),
                reset: jest.fn(),
                stepDown: jest.fn(() => true),
                stepUp: jest.fn(() => true),
                restore: jest.fn(),
                pause: jest.fn(),
                resume: jest.fn(),
            };
            instances.push(instance);
            return instance;
        }),
        __instances: instances,
    };
});

interface MockControllerInstance {
    onAction: jest.Mock;
    getState: jest.Mock;
}

function getInstances (): MockControllerInstance[] {
    return (controllerModule as unknown as { __instances: MockControllerInstance[] }).__instances;
}

describe('Thermal facade', () => {
    beforeEach(() => {
        getInstances().length = 0;
    });

    test('enable 之前注册的 onAction 会在 enable 后挂到 controller 上', () => {
        const facade = new Thermal();
        const cb = jest.fn();

        facade.onAction(cb);
        facade.enable();

        const instances = getInstances();
        expect(instances.length).toBe(1);
        expect(instances[0].onAction).toHaveBeenCalledWith(cb);
    });

    test('E05：minFrameRate=60 → buildLevels 退化成单元素，帧率杠杆 no-op', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });
        const facade = new Thermal();
        (FrameRateAction as unknown as jest.Mock).mockClear();
        facade.enable({ minFrameRate: 60 });

        // 传的是 60 而不是 30：buildLevels(60,[60,30],60) → [60]，帧率杠杆自然 no-op
        expect(FrameRateAction).toHaveBeenCalledWith(60, [60, 30]);
        expect(warn).not.toHaveBeenCalled();
        warn.mockRestore();
    });

    test('E05：minFrameRate=45 被拒（60Hz 下非整数分频会 judder）→ 回退 30 并告警', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });
        try {
            const facade = new Thermal();
            (FrameRateAction as unknown as jest.Mock).mockClear();
            facade.enable({ minFrameRate: 45 });

            // 45 不是 60 的整数分频：拒绝，回退到"不超过 30 的最大合法值"
            expect(FrameRateAction).toHaveBeenCalledWith(30, [60, 30]);
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('minFrameRate=45 rejected'));
        } finally {
            warn.mockRestore();
        }
    });

    test('minFrameRate=NaN / Infinity 回落 30（非有限值不进杠杆）', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });

        (FrameRateAction as unknown as jest.Mock).mockClear();
        const nanFacade = new Thermal();
        nanFacade.enable({ minFrameRate: NaN });
        expect(FrameRateAction).toHaveBeenCalledWith(30, [60, 30]);

        (FrameRateAction as unknown as jest.Mock).mockClear();
        const infFacade = new Thermal();
        infFacade.enable({ minFrameRate: Infinity });
        expect(FrameRateAction).toHaveBeenCalledWith(30, [60, 30]);

        expect(warn).not.toHaveBeenCalled();
        warn.mockRestore();
    });

    test('E09：minScale=0 视为未提供，回落默认 0.7（不会产出 scale=0 档）', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });
        const facade = new Thermal();
        (ScaleAction as unknown as jest.Mock).mockClear();
        facade.enable({ minScale: 0 });

        expect(ScaleAction).toHaveBeenCalledWith(0.7, undefined, undefined, undefined);
        warn.mockRestore();
    });

    test('E09：minScale=1.5（地板高于原值）钳到 1（等于不降分辨率）', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });
        const facade = new Thermal();
        (ScaleAction as unknown as jest.Mock).mockClear();
        facade.enable({ minScale: 1.5 });

        expect(ScaleAction).toHaveBeenCalledWith(1, undefined, undefined, undefined);
        warn.mockRestore();
    });

    test('E08：triggerPercent 越界（0 / 200 / NaN）静默回落 10', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });
        const strategyMock = ThermalStrategy as unknown as jest.Mock;
        for (const bad of [0, 200, NaN]) {
            strategyMock.mockClear();
            const facade = new Thermal();
            facade.enable({ triggerPercent: bad });
            expect(strategyMock.mock.calls[0][0].triggerPercent).toBe(10);
        }
        expect(warn).not.toHaveBeenCalled();
        warn.mockRestore();
    });

    test('E08：triggerPercent 合法值（1 / 25 / 100）原样传给策略', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });
        const strategyMock = ThermalStrategy as unknown as jest.Mock;
        for (const good of [1, 25, 100]) {
            strategyMock.mockClear();
            const facade = new Thermal();
            facade.enable({ triggerPercent: good });
            expect(strategyMock.mock.calls[0][0].triggerPercent).toBe(good);
        }
        expect(warn).not.toHaveBeenCalled();
        warn.mockRestore();
    });

    test('enable 之前调用 setThreshold(25)：写进配置，enable 时传入策略', () => {
        const strategyMock = ThermalStrategy as unknown as jest.Mock;
        strategyMock.mockClear();
        const facade = new Thermal();

        facade.setThreshold(25);
        facade.enable();

        expect(strategyMock.mock.calls[0][0].triggerPercent).toBe(25);
    });

    test('getState 委托给 controller', () => {
        const facade = new Thermal();
        facade.enable();

        const state = facade.getState();
        expect(state.frameRate).toBe(60);
        expect(state.shadingScale).toBe(1.0);
        expect(state.enabled).toBe(true);
    });

    test('enable 之前调用 setFrameRateEnabled(false)：写进配置，控制器创建时补上', () => {
        const facade = new Thermal();
        facade.setFrameRateEnabled(false);

        // 控制器还没建，设置不能丢，要落到配置里
        expect((facade as any)._config.enableFrameRate).toBe(false);

        facade.enable({ minFrameRate: 30, warmupSeconds: 0, enableAutoUpgrade: false });
        const controller = (facade as any)._controller;
        expect(controller.setFrameRateEnabled).toHaveBeenCalledWith(false);
    });

    test('enable({ enableFrameRate: false }) 时控制器创建后帧率杠杆被关掉', () => {
        const facade = new Thermal();
        facade.enable({ minFrameRate: 30, warmupSeconds: 0, enableAutoUpgrade: false, enableFrameRate: false });

        const controller = (facade as any)._controller;
        expect(controller.setFrameRateEnabled).toHaveBeenCalledWith(false);
    });

});
