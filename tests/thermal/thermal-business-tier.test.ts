import { director, DirectorEvent } from '../../cocos/game/director';
import { Layers } from '../../cocos/scene-graph/layers';
import { Thermal, registerThermalAutoProvider } from '../../cocos/thermal';
import type { DrsCameraLike } from '../../cocos/thermal/core/multi-camera-drs-guard';

const cam = (renderWindowId: number, name: string): DrsCameraLike => ({
    scene: {},
    window: { renderWindowId },
    visibility: Layers.Enum.DEFAULT,
    node: { name },
});

/** 帧末：控制器在这里统一应用 setTier 的目标档。 */
const fire = (): void => {
    director.emit(DirectorEvent.AFTER_UPDATE);
};

const pipelineScale = (): number => (director as any).root?.pipeline?.shadingScale ?? 1;

const setPipelineScale = (value: number): void => {
    (director as any).root.pipeline.shadingScale = value;
};

describe('Thermal 业务档位（只有 onApply）：setTier 也要推进索引并触发回调', () => {
    beforeEach(() => {
        // 本文件只测 core 的手动档位语义，不加载 thermal-auto。
        registerThermalAutoProvider(null);
    });

    test('纯 onApply 档位：setTier(1) 推进索引，onTierChange 与 onApply 各触发一次', () => {
        const facade = new Thermal();
        const tierChanges: number[] = [];
        const applied: string[] = [];
        try {
            facade.onTierChange((index) => tierChanges.push(index));
            facade.enable({ warmupSeconds: 0, minScale: 0.3 });
            facade.setDowngradeLadder(
                [{ onApply: () => applied.push('tier1') }],
                { base: { frameRate: 60, scale: 1.0, onApply: () => applied.push('base') } },
            );
            // 装表本身会通知一次 base（reason = restore），清掉后再看 setTier 的效果。
            expect(applied).toEqual(['base']);
            expect(tierChanges).toEqual([0]);
            applied.length = 0;
            tierChanges.length = 0;

            expect(facade.setTier(1)).toBe(true);
            fire();

            expect(facade.getTier()).toBe(1);
            expect(tierChanges).toEqual([1]);
            expect(applied).toEqual(['tier1']);
        } finally {
            facade.disable();
        }
    });

    test('两个杠杆都 setEnabled(false)（fields.length === 0）时，业务档位仍推进并触发回调', () => {
        const facade = new Thermal();
        const tierChanges: number[] = [];
        const applied: string[] = [];
        try {
            facade.enable({ warmupSeconds: 0, minScale: 0.3 });
            facade.setDowngradeLadder(
                [{ onApply: () => applied.push('tier1') }],
                { base: { frameRate: 60, scale: 1.0, onApply: () => applied.push('base') } },
            );
            facade.onTierChange((index) => tierChanges.push(index));
            facade.setScaleEnabled(false);
            facade.setFrameRateEnabled(false);
            applied.length = 0;
            tierChanges.length = 0;

            expect(facade.setTier(1)).toBe(true);
            fire();

            expect(facade.getTier()).toBe(1);
            expect(tierChanges).toEqual([1]);
            expect(applied).toEqual(['tier1']);
        } finally {
            facade.disable();
        }
    });

    test('回归：多相机守卫挡住 scale 时，只改 scale 的档位不推进', () => {
        const facade = new Thermal();
        const applied: string[] = [];
        const root = (director as any).root;
        const originalCameras = root._cameraList;
        try {
            facade.enable({ warmupSeconds: 0 });
            facade.setDowngradeLadder(
                [{ scale: 0.7, onApply: () => applied.push('tier1') }],
                { base: { frameRate: 60, scale: 1.0 } },
            );
            applied.length = 0;
            const scaleBefore = pipelineScale();

            // 同窗口两台 3D 相机：只改分辨率的档必须被守卫拦下，索引原地不动。
            root._cameraList = [cam(1, 'A'), cam(1, 'B')];
            expect(facade.setTier(1)).toBe(true);
            fire();

            expect(facade.getTier()).toBe(0);
            expect(applied).toEqual([]);
            expect(pipelineScale()).toBeCloseTo(scaleBefore, 5);
        } finally {
            root._cameraList = originalCameras;
            facade.disable();
        }
    });

    test('回归：setTier(当前档) 在杠杆被外部改走后重放 onApply（幂等语义）', () => {
        const facade = new Thermal();
        const applied: string[] = [];
        try {
            facade.enable({ warmupSeconds: 0 });
            facade.setDowngradeLadder(
                [{ scale: 0.7, onApply: () => applied.push('tier1') }],
                { base: { frameRate: 60, scale: 0.85, onApply: () => applied.push('base') } },
            );
            // 装表后回到 base 0.85，并通知一次；清掉计数，只看"当前档重放"。
            expect(pipelineScale()).toBeCloseTo(0.85, 5);
            applied.length = 0;

            setPipelineScale(1.0);           // 外部（DRS / 手写 shadingScale）把画质改走
            expect(facade.getTier()).toBe(0); // 索引仍归阶梯所有
            expect(facade.setTier(0)).toBe(true);
            fire();

            expect(facade.getTier()).toBe(0);
            expect(pipelineScale()).toBeCloseTo(0.85, 5);
            expect(applied).toEqual(['base']); // 同一档被重新应用一次（幂等）
        } finally {
            facade.disable();
        }
    });
});
