import { sanitizeAutoPolicy, sanitizeConfig } from '../../cocos/thermal/core/config-guard';
import { ThermalAutoController as ThermalController } from '../../cocos/thermal/auto/thermal-auto-controller';
import type { ThermalConfig } from '../../cocos/thermal/core/types';

describe('config-guard · §5.3 参数范围保护', () => {
    let warn: jest.SpyInstance;

    beforeEach(() => {
        warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });
    });

    afterEach(() => {
        warn.mockRestore();
    });

    test('越界值静默钳制', () => {
        const config: ThermalConfig = { cooldownSeconds: 999 };
        sanitizeConfig(config);
        expect(config.cooldownSeconds).toBe(60);
        expect(warn).not.toHaveBeenCalled();
    });

    test('NaN / Infinity 按"未提供"处理，不参与钳制', () => {
        const config: ThermalConfig = { cooldownSeconds: NaN, windowSeconds: Infinity };
        sanitizeConfig(config);
        expect(config.cooldownSeconds).toBeUndefined();
        expect(config.windowSeconds).toBeUndefined();
        expect(warn).not.toHaveBeenCalled();
    });

    test('全量表的下界边界', () => {
        const config: ThermalConfig = {
            cooldownSeconds: -1,
            probeIntervalSeconds: 1,
            recoveryProbeSeconds: 1,
            recoveryBackoffSeconds: 1,
            windowSeconds: 1,
            warmupSeconds: -5,
            fsrSharpness: 2,
        };
        sanitizeConfig(config);
        expect(config.cooldownSeconds).toBe(0);
        expect(config.probeIntervalSeconds).toBe(5);
        expect(config.recoveryProbeSeconds).toBe(5);
        expect(config.recoveryBackoffSeconds).toBe(5);
        expect(config.windowSeconds).toBe(5);
        expect(config.warmupSeconds).toBe(0);
        expect(config.fsrSharpness).toBe(1);
        expect(warn).not.toHaveBeenCalled();
    });

    test('默认值不落盘：没提供的字段保持未提供', () => {
        const config: ThermalConfig = {};
        sanitizeConfig(config);
        expect(config.cooldownSeconds).toBeUndefined();
        expect(config.windowSeconds).toBeUndefined();
        expect(warn).not.toHaveBeenCalled();
    });
});

describe('config-guard · ThermalAutoPolicy', () => {
    let warn: jest.SpyInstance;

    beforeEach(() => {
        warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });
    });

    afterEach(() => {
        warn.mockRestore();
    });

    test('triggerPercent 非法 → 静默回落 10（与构造路径同一契约）', () => {
        expect(sanitizeAutoPolicy({ triggerPercent: NaN }).triggerPercent).toBe(10);
        expect(sanitizeAutoPolicy({ triggerPercent: 0 }).triggerPercent).toBe(10);
        expect(sanitizeAutoPolicy({ triggerPercent: 200 }).triggerPercent).toBe(10);
        expect(sanitizeAutoPolicy({ triggerPercent: 25 }).triggerPercent).toBe(25);
        expect(warn).not.toHaveBeenCalled();
    });

    test('未提供的字段保持未提供（不覆盖已有配置）', () => {
        const out = sanitizeAutoPolicy({ cooldownSeconds: 5 });
        expect(out.cooldownSeconds).toBe(5);
        expect(out.triggerPercent).toBeUndefined();
        expect(out.warmupSeconds).toBeUndefined();
        expect(out.enableAutoUpgrade).toBeUndefined();
    });

    test('越界字段被钳制', () => {
        const out = sanitizeAutoPolicy({ cooldownSeconds: 999, probeIntervalSeconds: 1 });
        expect(out.cooldownSeconds).toBe(60);
        expect(out.probeIntervalSeconds).toBe(5);
    });
});

describe('controller · ④ 校验只在构造 / setAutoPolicy 时做一次', () => {
    const makeController = (config: ThermalConfig = {}) => {
        const strategy = {
            update: () => 'NONE' as const,
            setThreshold: jest.fn(),
            setRecoverThreshold: jest.fn(),
            setRecoverWindowSeconds: jest.fn(),
            setCooldownSeconds: jest.fn(),
            reset: jest.fn(),
        };
        const action = {
            stepDown: () => true,
            stepUp: () => true,
            restore: () => { /* noop */ },
            getCurrent: () => 60,
        };
        const sampler = {
            start: () => { /* noop */ },
            stop: () => { /* noop */ },
            reset: () => { /* noop */ },
            getAverageFrameTimeMs: () => 20,
            getSampleCount: () => 100,
        };
        const controller = new ThermalController(
            { warmupSeconds: 0, ...config }, sampler, strategy, action, undefined, () => 60, () => 0,
        );
        return { controller, strategy };
    };

    test('构造时就把越界配置静默钳掉', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });
        const { controller } = makeController({ cooldownSeconds: 999 });
        expect((controller as any)._config.cooldownSeconds).toBe(60);
        expect(warn).not.toHaveBeenCalled();
        warn.mockRestore();
    });

    test('连续三次 setAutoPolicy 越界都静默钳制到 60', () => {
        const { controller, strategy } = makeController();
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });
        controller.setAutoPolicy({ cooldownSeconds: 999 });
        controller.setAutoPolicy({ cooldownSeconds: 999 });
        controller.setAutoPolicy({ cooldownSeconds: 999 });
        expect(strategy.setCooldownSeconds).toHaveBeenLastCalledWith(60);
        expect(warn).not.toHaveBeenCalled();
        warn.mockRestore();
    });

    test('setAutoPolicy：triggerPercent 生效到策略，NaN 走默认 10', () => {
        const { controller, strategy } = makeController();
        controller.setAutoPolicy({ triggerPercent: 25 });
        expect(strategy.setThreshold).toHaveBeenCalledWith(25);
        controller.setAutoPolicy({ triggerPercent: NaN });
        expect(strategy.setThreshold).toHaveBeenLastCalledWith(10);
    });

    test('setAutoPolicy：enableAutoUpgrade 直接生效', () => {
        const { controller } = makeController();
        expect(controller.isAutoUpgradeEnabled()).toBe(false);
        controller.setAutoPolicy({ enableAutoUpgrade: true });
        expect(controller.isAutoUpgradeEnabled()).toBe(true);
        controller.setAutoPolicy({ enableAutoUpgrade: false });
        expect(controller.isAutoUpgradeEnabled()).toBe(false);
    });
});
