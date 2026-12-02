import { Thermal } from '../../cocos/thermal';
import '../../cocos/thermal/auto';
import * as controllerModule from '../../cocos/thermal/auto/thermal-auto-controller';

jest.mock('../../cocos/thermal/core/fsr-binding', () => ({ DynamicResolutionFsrBinding: jest.fn().mockImplementation(() => ({ setMaterial: jest.fn() })) }));
jest.mock('../../cocos/thermal/core/frame-time-sampler', () => ({ FrameTimeSampler: jest.fn() }));
jest.mock('../../cocos/thermal/core/thermal-strategy', () => ({ ThermalStrategy: jest.fn() }));
jest.mock('../../cocos/thermal/auto/actions/frame-rate-action', () => ({ FrameRateAction: jest.fn() }));
jest.mock('../../cocos/thermal/auto/actions/scale-action', () => ({ ScaleAction: jest.fn() }));
jest.mock('../../cocos/thermal/auto/thermal-auto-controller', () => {
    const instances: unknown[] = [];
    const stub = (): any => ({
        enable: jest.fn(),
        disable: jest.fn(),
        onAction: jest.fn(),
        onTierChange: jest.fn(),
        getState: jest.fn(() => ({ frameRate: 60, shadingScale: 1, scaleEnabled: true, enabled: true, paused: false })),
        getFrameRate: jest.fn(() => 60),
        getShadingScale: jest.fn(() => 1),
        getTier: jest.fn(() => 0),
        getBase: jest.fn(() => ({ frameRate: 60, scale: 1 })),
        getDowngradeLadder: jest.fn(() => []),
        setThreshold: jest.fn(),
        setDowngradeLadder: jest.fn(),
        setBase: jest.fn(),
        setTier: jest.fn(() => true),
        setAutoMode: jest.fn(),
        isAutoMode: jest.fn(() => true),
        getMode: jest.fn(() => 'unset'),
        setAutoPolicy: jest.fn(),
        setScaleEnabled: jest.fn(),
        setFrameRateEnabled: jest.fn(),
        setScaleTiers: jest.fn(),
        setFrameRateTiers: jest.fn(),
        stepDown: jest.fn(() => true),
        stepUp: jest.fn(() => true),
        restore: jest.fn(),
        reset: jest.fn(),
        pause: jest.fn(),
        resume: jest.fn(),
    });
    return {
        ThermalAutoController: jest.fn().mockImplementation(() => {
            const instance = stub();
            instances.push(instance);
            return instance;
        }),
        __instances: instances,
    };
});

function instances (): any[] {
    return (controllerModule as unknown as { __instances: any[] }).__instances;
}

describe('Thermal facade · 档位 API 转发与缓冲', () => {
    beforeEach(() => {
        instances().length = 0;
    });

    test('enable 之后：9 个档位 API 全部转发给 controller', () => {
        const facade = new Thermal();
        facade.enable();
        const controller = instances()[0];

        facade.setDowngradeLadder([{ scale: 0.85 }], { base: { frameRate: 60 } });
        expect(controller.setDowngradeLadder).toHaveBeenCalledWith([{ scale: 0.85 }], { base: { frameRate: 60 } });

        facade.getDowngradeLadder();
        expect(controller.getDowngradeLadder).toHaveBeenCalled();

        facade.setBase({ scale: 0.9 });
        expect(controller.setBase).toHaveBeenCalledWith({ scale: 0.9 });

        facade.getBase();
        expect(controller.getBase).toHaveBeenCalled();

        expect(facade.setTier(2)).toBe(true);
        expect(controller.setTier).toHaveBeenCalledWith(2);

        facade.getTier();
        expect(controller.getTier).toHaveBeenCalled();

        const cb = jest.fn();
        facade.onTierChange(cb);
        expect(controller.onTierChange).toHaveBeenCalledWith(cb);

        facade.setAutoMode(true);
        expect(controller.setAutoMode).toHaveBeenCalledWith(true);

        facade.setAutoPolicy({ cooldownSeconds: 5 });
        expect(controller.setAutoPolicy).toHaveBeenCalledWith({ cooldownSeconds: 5 });
    });

    test('enable 之前调用：先缓冲，enable 后按"阶梯 → base → 自动模式"补上', () => {
        const facade = new Thermal();
        facade.setDowngradeLadder([{ scale: 0.85 }], { base: { scale: 1 } });
        facade.setBase({ scale: 0.9 });
        facade.setAutoMode(true);

        expect(instances().length).toBe(0);   // 控制器还没建

        facade.enable();
        const controller = instances()[0];
        expect(controller.setDowngradeLadder).toHaveBeenCalledWith([{ scale: 0.85 }], { base: { scale: 1 } });
        expect(controller.setBase).toHaveBeenCalledWith({ scale: 0.9 });
        expect(controller.setAutoMode).toHaveBeenCalledWith(true);
        // setTier 不缓冲：它需要帧末的 AFTER_UPDATE，enable() 之前一律拒绝（④a）
        expect(controller.setTier).not.toHaveBeenCalled();
        // 顺序：阶梯先于 base，base 先于自动模式
        const order = [
            controller.setDowngradeLadder.mock.invocationCallOrder[0],
            controller.setBase.mock.invocationCallOrder[0],
            controller.setAutoMode.mock.invocationCallOrder[0],
        ];
        expect(order).toEqual([...order].sort((a, b) => a - b));
    });

    test('enable 之前 setTier：拒绝 + 只告警一次（④a）', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });
        try {
            const facade = new Thermal();
            expect(facade.setTier(1)).toBe(false);
            expect(facade.setTier(2)).toBe(false);
            expect(warn).toHaveBeenCalledTimes(1);
            facade.enable();
            expect(instances()[0].setTier).not.toHaveBeenCalled();
        } finally {
            warn.mockRestore();
        }
    });

    test('模式读接口转发：getMode() / isAutoMode() 都委托给 controller（①）', () => {
        const facade = new Thermal();
        facade.enable();
        const controller = instances()[0];
        expect(facade.getMode()).toBe('unset');
        expect(controller.getMode).toHaveBeenCalled();
        expect(facade.isAutoMode()).toBe(true);
        expect(controller.isAutoMode).toHaveBeenCalled();
    });

    test('enable 之前注册的 onTierChange 会在 enable 后挂到 controller 上（disable 后重新 enable 也重新挂）', () => {
        const facade = new Thermal();
        const cb = jest.fn();
        facade.onTierChange(cb);
        facade.enable();
        facade.disable();
        facade.enable();
        const controller = instances()[0];
        expect(controller.onTierChange).toHaveBeenCalledTimes(2);
        expect(controller.onTierChange).toHaveBeenCalledWith(cb);
    });

    test('enable 之前 setAutoPolicy：写进配置（构造时校验），enable 后不再重复转发', () => {
        const facade = new Thermal();
        facade.setAutoPolicy({ cooldownSeconds: 5, triggerPercent: 25 });
        expect((facade as any)._config.cooldownSeconds).toBe(5);
        expect((facade as any)._config.triggerPercent).toBe(25);
        facade.enable();
        expect(instances()[0].setAutoPolicy).not.toHaveBeenCalled();
    });

    test('没有 controller 时读接口返回安全默认值', () => {
        const facade = new Thermal();
        expect(facade.getTier()).toBe(0);
        expect(facade.getDowngradeLadder()).toEqual([]);
        expect(facade.getBase()).toEqual({});
        // ① 未表态：三态是 unset，isAutoMode() 只有"显式开启自动"才是 true
        expect(facade.getMode()).toBe('unset');
        expect(facade.isAutoMode()).toBe(false);
    });
});
