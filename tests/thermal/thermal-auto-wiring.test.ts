import { thermal } from '../../cocos/thermal';
import '../../cocos/thermal/auto';

describe('thermal auto wiring', () => {
    test('auto 入口导入后已注册，enable 产出 ThermalAutoController', () => {
        thermal.disable();
        try {
            thermal.enable();
            expect((thermal as any)._controller?.constructor?.name).toBe('ThermalAutoController');
        } finally {
            thermal.disable();
        }
    });
});
