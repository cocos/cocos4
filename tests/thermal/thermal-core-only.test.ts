import { Thermal, registerThermalAutoProvider } from '../../cocos/thermal';

describe('Thermal core-only（thermal-auto 被裁剪）', () => {
    test('setAutoMode 明确不可用：模式保持 unset，手动 API 不被锁', () => {
        // 本文件只 import core（不 import cocos/thermal/auto），provider 天然为 null；
        // 显式再置一次，避免测试执行顺序带来的偶发。
        registerThermalAutoProvider(null);
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });
        const facade = new Thermal();
        try {
            facade.enable({ warmupSeconds: 0 });
            facade.setAutoMode(true);

            // core-only 没有自动状态机：不能谎报 auto，也不能因此锁死手动 API。
            expect(facade.getMode()).toBe('unset');
            expect(facade.isAutoMode()).toBe(false);
            expect(facade.setTier(0)).toBe(true);
            expect(warn).toHaveBeenCalledWith(expect.stringContaining('thermal-auto is not enabled'));
        } finally {
            facade.disable();
            warn.mockRestore();
        }
    });
});
