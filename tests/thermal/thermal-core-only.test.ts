import { director, DirectorEvent } from '../../cocos/game/director';
import { game } from '../../cocos/game';
import { Layers } from '../../cocos/scene-graph/layers';
import { Thermal, registerThermalAutoProvider } from '../../cocos/thermal';
import type { DrsCameraLike } from '../../cocos/thermal/core/multi-camera-drs-guard';

const cam = (renderWindowId: number, name: string): DrsCameraLike => ({
    scene: {},
    window: { renderWindowId },
    visibility: Layers.Enum.DEFAULT,
    node: { name },
});

const pipelineScale = (): number => (director as any).root?.pipeline?.shadingScale ?? 1;

describe('Thermal core-only（thermal-auto 被裁剪）', () => {
    beforeEach(() => {
        // 本文件只 import core（不 import cocos/thermal/auto），provider 天然为 null；
        // 显式再置一次，避免测试执行顺序带来的偶发。
        registerThermalAutoProvider(null);
    });

    test('setTier 真的写引擎字段：帧率与分辨率', () => {
        const facade = new Thermal();
        facade.enable({ warmupSeconds: 0 });
        try {
            // 默认两轴阶梯：0=(60,1.0) 1=(30,1.0) 2=(30,0.85) 3=(30,0.7)
            expect(facade.setTier(1)).toBe(true);
            director.emit(DirectorEvent.AFTER_UPDATE);
            expect(game.frameRate).toBe(30);
            expect(facade.getTier()).toBe(1);

            expect(facade.setTier(2)).toBe(true);
            director.emit(DirectorEvent.AFTER_UPDATE);
            expect(pipelineScale()).toBeCloseTo(0.85, 5);
            expect(facade.getTier()).toBe(2);
        } finally {
            facade.disable();
        }
    });

    test('stepDown / stepUp 可用：返回 true 且档位推进', () => {
        const facade = new Thermal();
        facade.enable({ warmupSeconds: 0 });
        try {
            expect(facade.getTier()).toBe(0);
            expect(facade.stepDown()).toBe(true);
            expect(facade.getTier()).toBe(1);
            expect(game.frameRate).toBe(30);

            expect(facade.stepDown()).toBe(true);
            expect(facade.getTier()).toBe(2);
            expect(pipelineScale()).toBeCloseTo(0.85, 5);

            expect(facade.stepUp()).toBe(true);
            expect(facade.getTier()).toBe(1);
            expect(pipelineScale()).toBeCloseTo(1.0, 5);

            expect(facade.stepUp()).toBe(true);
            expect(facade.getTier()).toBe(0);
            expect(game.frameRate).toBe(60);
        } finally {
            facade.disable();
        }
    });

    test('多相机守卫：多相机时拒绝降分辨率，单相机恢复', () => {
        const facade = new Thermal();
        const root = (director as any).root;
        const originalCameras = root._cameraList;
        facade.enable({ warmupSeconds: 0 });
        try {
            expect(facade.stepDown()).toBe(true);   // index 1: 30 / 1.0
            expect(facade.getTier()).toBe(1);

            // 同窗口两台 3D 相机：只改分辨率的档被守卫拦下
            root._cameraList = [cam(1, 'A'), cam(1, 'B')];
            expect(facade.stepDown()).toBe(false);
            expect(facade.getTier()).toBe(1);
            expect(pipelineScale()).toBeCloseTo(1.0, 5);

            // 相机移除：降档能力恢复
            root._cameraList = [cam(1, 'A')];
            expect(facade.stepDown()).toBe(true);   // index 2: 30 / 0.85
            expect(pipelineScale()).toBeCloseTo(0.85, 5);

            // 降档中新增第二台相机：BEFORE_RENDER 当帧抬回 1.0
            root._cameraList = [cam(1, 'A'), cam(1, 'B')];
            director.emit(DirectorEvent.BEFORE_RENDER);
            expect(pipelineScale()).toBeCloseTo(1.0, 5);

            // 再次移除：恢复到被拦那一刻的 0.85
            root._cameraList = [cam(1, 'A')];
            director.emit(DirectorEvent.BEFORE_RENDER);
            expect(pipelineScale()).toBeCloseTo(0.85, 5);
        } finally {
            root._cameraList = originalCameras;
            facade.disable();
        }
    });

    test('setAutoMode 仍不可用：模式保持 unset，但手动档位不再被锁', () => {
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
