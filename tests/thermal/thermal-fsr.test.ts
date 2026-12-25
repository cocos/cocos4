import { DynamicResolutionFsrBinding } from '../../cocos/thermal/core/fsr-binding';
import { ThermalController } from '../../cocos/thermal/core/thermal-controller';
import { director } from '../../cocos/game/director';
import { Camera } from '../../cocos/misc/camera-component';
import { Layers } from '../../cocos/scene-graph/layers';

describe('DynamicResolutionFsrBinding', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('apply < 1 enables FSR, apply 1 restores the original settings', () => {
        const settings: any = { fsr: { enabled: false, material: null, sharpness: 0.8 } };
        const comp = { getPipelineSettings: () => settings };
        const camera: any = {
            node: { getComponent: () => comp, addComponent: () => comp },
            camera: { pipelineSettings: settings },
        };
        jest.spyOn(director, 'getScene').mockReturnValue({ getComponentInChildren: () => camera } as any);

        const material: any = { name: 'fsr' };
        const fsr = new DynamicResolutionFsrBinding(material, 0.7);

        fsr.apply(0.85);
        expect(settings.fsr.enabled).toBe(true);
        expect(settings.fsr.material).toBe(material);
        expect(settings.fsr.sharpness).toBe(0.7);

        fsr.apply(1.0);
        expect(settings.fsr.enabled).toBe(false);
        expect(settings.fsr.material).toBe(null);
        expect(settings.fsr.sharpness).toBe(0.8);
    });

    test('setEnabled(false) restores and blocks apply; re-enable works', () => {
        const settings: any = { fsr: { enabled: false, material: null, sharpness: 0.8 } };
        const comp = { getPipelineSettings: () => settings };
        const camera: any = {
            node: { getComponent: () => comp, addComponent: () => comp },
            camera: { pipelineSettings: settings },
        };
        jest.spyOn(director, 'getScene').mockReturnValue({ getComponentInChildren: () => camera } as any);

        const material: any = { name: 'fsr' };
        const fsr = new DynamicResolutionFsrBinding(material, 0.7);

        fsr.apply(0.85);
        expect(fsr.isEnabled()).toBe(true);
        expect(settings.fsr.enabled).toBe(true);

        fsr.setEnabled(false);
        expect(fsr.isEnabled()).toBe(false);
        expect(settings.fsr.enabled).toBe(false);
        expect(settings.fsr.material).toBe(null);

        fsr.apply(0.7); // disabled: no-op
        expect(settings.fsr.enabled).toBe(false);

        fsr.setEnabled(true);
        fsr.apply(0.7);
        expect(settings.fsr.enabled).toBe(true);
        expect(settings.fsr.material).toBe(material);
    });

    test('no scene is safe', () => {
        jest.spyOn(director, 'getScene').mockReturnValue(null);
        const fsr = new DynamicResolutionFsrBinding(null, 0.8);
        expect(() => fsr.apply(0.85)).not.toThrow();
        expect(() => fsr.restore()).not.toThrow();
    });

    test('只要 scale < 1 就启用 FSR（不再有 0.85 阈值门控）', () => {
        const settings: any = { fsr: { enabled: false, material: null, sharpness: 0.8 } };
        const comp = { getPipelineSettings: () => settings };
        const camera: any = {
            node: { getComponent: () => comp, addComponent: () => comp },
            camera: { pipelineSettings: settings },
        };
        jest.spyOn(director, 'getScene').mockReturnValue({ getComponentInChildren: () => camera } as any);

        const material: any = { name: 'fsr' };
        const fsr = new DynamicResolutionFsrBinding(material, 0.8);

        fsr.apply(0.95);
        expect(settings.fsr.enabled).toBe(true);
        expect(settings.fsr.material).toBe(material);

        fsr.apply(1.0);
        expect(settings.fsr.enabled).toBe(false);
    });

    test('a missing BuiltinPipelineSettings is retried instead of permanently downgraded', () => {        const settings: any = { fsr: { enabled: false, material: null, sharpness: 0.8 } };
        const comp = { getPipelineSettings: () => settings };
        let attempts = 0;
        const node: any = {
            getComponent: () => null,
            addComponent: () => {
                attempts += 1;
                if (attempts === 1) {
                    throw new Error('not ready yet');
                }
                return comp;
            },
        };
        const camera: any = { node, camera: { pipelineSettings: null } };
        jest.spyOn(director, 'getScene').mockReturnValue({ getComponentInChildren: () => camera } as any);
        jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });

        const material: any = { name: 'fsr' };
        const fsr = new DynamicResolutionFsrBinding(material, 0.8);

        let now = 0;
        const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => now);

        fsr.apply(0.85);
        expect(settings.fsr.enabled).toBe(false); // first attempt failed
        expect(fsr.isEnabled()).toBe(true);       // but it is not a permanent downgrade

        // 从未解析成功时按 RESOLVE_RETRY_MS 节流；跳过 1s 后才会再次尝试解析。
        now += 1001;
        fsr.apply(0.85);
        expect(settings.fsr.enabled).toBe(true);
        expect(settings.fsr.material).toBe(material);
        nowSpy.mockRestore();
    });

    test('E06：解析失败按 1s 节流重试，不是每帧遍历场景', () => {
        let now = 0;
        const nowSpy = jest.spyOn(performance, 'now').mockImplementation(() => now);
        const sceneSpy = jest.spyOn(director, 'getScene').mockReturnValue(null);
        const fsr = new DynamicResolutionFsrBinding({ name: 'fsr' } as any, 0.8);
        try {
            fsr.apply(0.7);
            fsr.apply(0.7);
            expect(sceneSpy).toHaveBeenCalledTimes(1);

            now += 1001;
            fsr.apply(0.7);
            expect(sceneSpy).toHaveBeenCalledTimes(2);
        } finally {
            nowSpy.mockRestore();
        }
    });

    test('E06：换场景后重新解析相机，FSR 不再写到旧相机上', () => {
        const settingsA: any = { fsr: { enabled: false, material: null, sharpness: 0.8 } };
        const compA = { getPipelineSettings: () => settingsA };
        const camA: any = {
            node: { isValid: true, getComponent: () => compA, addComponent: () => compA },
            camera: { pipelineSettings: settingsA },
        };
        const settingsB: any = { fsr: { enabled: false, material: null, sharpness: 0.8 } };
        const compB = { getPipelineSettings: () => settingsB };
        const camB: any = {
            node: { isValid: true, getComponent: () => compB, addComponent: () => compB },
            camera: { pipelineSettings: settingsB },
        };
        const sceneA: any = { getComponentInChildren: () => camA };
        const sceneB: any = { getComponentInChildren: () => camB };
        const sceneSpy = jest.spyOn(director, 'getScene').mockReturnValue(sceneA);

        const material: any = { name: 'fsr' };
        const fsr = new DynamicResolutionFsrBinding(material, 0.8);

        fsr.apply(0.7);
        expect(settingsA.fsr.enabled).toBe(true);

        // 切场景：旧相机销毁，活动场景变成 B
        camA.node.isValid = false;
        sceneSpy.mockReturnValue(sceneB);
        fsr.apply(0.7);

        expect(settingsB.fsr.enabled).toBe(true);
        expect(settingsB.fsr.material).toBe(material);
    });

    test('prefers the perspective camera over an orthographic UI camera', () => {
        const settings: any = { fsr: { enabled: false, material: null, sharpness: 0.8 } };
        const comp = { getPipelineSettings: () => settings };
        const uiCam: any = {
            projection: Camera.ProjectionType.ORTHO,
            node: { getComponent: () => null, addComponent: () => null },
            camera: { pipelineSettings: null },
        };
        const mainCam: any = {
            projection: Camera.ProjectionType.PERSPECTIVE,
            node: { getComponent: () => comp, addComponent: () => comp },
            camera: { pipelineSettings: settings },
        };
        jest.spyOn(director, 'getScene').mockReturnValue({
            getComponentsInChildren: () => [uiCam, mainCam],
            getComponentInChildren: () => uiCam,
        } as any);

        const material: any = { name: 'fsr' };
        const fsr = new DynamicResolutionFsrBinding(material, 0.8);
        fsr.apply(0.85);

        expect(settings.fsr.enabled).toBe(true);
        expect(uiCam.camera.pipelineSettings).toBeNull();
    });

    test('picks an orthographic main camera (DEFAULT visibility) over a perspective non-3D camera', () => {
        const settings: any = { fsr: { enabled: false, material: null, sharpness: 0.8 } };
        const comp = { getPipelineSettings: () => settings };
        // 2.5D / 斜 45° 游戏：主相机是正交的，但它含 DEFAULT 位 —— 管线照样会缩它，FSR 就该挂它
        const orthoMainCam: any = {
            projection: Camera.ProjectionType.ORTHO,
            visibility: Layers.Enum.DEFAULT,
            node: { getComponent: () => comp, addComponent: () => comp },
            camera: { pipelineSettings: settings },
        };
        // 透视但不含 DEFAULT（例如只画 UI 的透视相机）—— 管线不会缩它，FSR 挂上去等于失效
        const perspectiveUiCam: any = {
            projection: Camera.ProjectionType.PERSPECTIVE,
            visibility: Layers.Enum.UI_2D,
            node: { getComponent: () => null, addComponent: () => null },
            camera: { pipelineSettings: null },
        };
        jest.spyOn(director, 'getScene').mockReturnValue({
            // UI 相机排在前面：只按"优先透视"挑会误选它
            getComponentsInChildren: () => [perspectiveUiCam, orthoMainCam],
            getComponentInChildren: () => perspectiveUiCam,
        } as any);

        const material: any = { name: 'fsr' };
        const fsr = new DynamicResolutionFsrBinding(material, 0.8);
        fsr.apply(0.85);

        expect(settings.fsr.enabled).toBe(true);
        expect(perspectiveUiCam.camera.pipelineSettings).toBeNull();
    });

    test('core 轮询 shadingScale：变化时 apply 一次，scale 不变不重复', () => {
        const pipeline = { shadingScale: 1 };
        const rootSpy = jest.spyOn(director, 'root', 'get').mockReturnValue({ pipeline } as any);
        const fsr = { apply: jest.fn() };
        const sampler = {
            start: () => { /* noop */ },
            stop: () => { /* noop */ },
            reset: () => { /* noop */ },
            getAverageFrameTimeMs: () => 20,
            getSampleCount: () => 100,
        };
        const strategy = {
            update: () => 'NONE',
            setThreshold: () => { /* noop */ },
            setRecoverThreshold: () => { /* noop */ },
            setRecoverWindowSeconds: () => { /* noop */ },
            setCooldownSeconds: () => { /* noop */ },
            reset: () => { /* noop */ },
        };
        const action = {
            stepDown: () => false,
            stepUp: () => false,
            restore: () => { /* noop */ },
            getCurrent: () => 60,
        };
        const controller = new ThermalController(
            { warmupSeconds: 0 }, sampler as any, strategy as any, action as any,
            undefined, () => 60, () => 0, undefined, fsr as any,
        );

        (controller as any)._onAfterUpdate();
        expect(fsr.apply).toHaveBeenCalledTimes(1);
        expect(fsr.apply).toHaveBeenLastCalledWith(1);

        pipeline.shadingScale = 0.5;
        (controller as any)._onAfterUpdate();
        expect(fsr.apply).toHaveBeenCalledTimes(2);
        expect(fsr.apply).toHaveBeenLastCalledWith(0.5);

        (controller as any)._onAfterUpdate();
        expect(fsr.apply).toHaveBeenCalledTimes(2);

        rootSpy.mockRestore();
    });

    test('E06（集成）：scale 不变但相机换了，帧末 poll 也会重新解析 FSR', () => {
        const settingsA: any = { fsr: { enabled: false, material: null, sharpness: 0.8 } };
        const compA = { getPipelineSettings: () => settingsA };
        const camA: any = {
            node: { isValid: true, getComponent: () => compA, addComponent: () => compA },
            camera: { pipelineSettings: settingsA },
        };
        const settingsB: any = { fsr: { enabled: false, material: null, sharpness: 0.8 } };
        const compB = { getPipelineSettings: () => settingsB };
        const camB: any = {
            node: { isValid: true, getComponent: () => compB, addComponent: () => compB },
            camera: { pipelineSettings: settingsB },
        };
        const sceneSpy = jest.spyOn(director, 'getScene');
        sceneSpy.mockReturnValue({ getComponentInChildren: () => camA } as any);
        const pipeline = { shadingScale: 0.7 };
        const rootSpy = jest.spyOn(director, 'root', 'get').mockReturnValue({ pipeline } as any);

        const material: any = { name: 'fsr' };
        const fsr = new DynamicResolutionFsrBinding(material, 0.8);
        const sampler = {
            start: () => { /* noop */ }, stop: () => { /* noop */ }, reset: () => { /* noop */ },
            getAverageFrameTimeMs: () => 20, getSampleCount: () => 100,
        };
        const strategy = {
            update: () => 'NONE', setThreshold: () => { /* noop */ },
            setCooldownSeconds: () => { /* noop */ }, reset: () => { /* noop */ },
        };
        const action = {
            stepDown: () => false, stepUp: () => false, restore: () => { /* noop */ }, getCurrent: () => 60,
        };
        const controller = new ThermalController(
            { warmupSeconds: 0 }, sampler as any, strategy as any, action as any,
            undefined, () => 60, () => 0, undefined, fsr,
        );

        (controller as any)._onAfterUpdate();
        expect(settingsA.fsr.enabled).toBe(true);

        // 换场景：旧相机销毁，新相机默认没有 FSR；shadingScale 仍是 0.7（数值没变）
        camA.node.isValid = false;
        sceneSpy.mockReturnValue({ getComponentInChildren: () => camB } as any);
        (controller as any)._onAfterUpdate();
        expect(settingsB.fsr.enabled).toBe(true);
        expect(settingsB.fsr.material).toBe(material);

        // 分辨率回到 1：新相机恢复成自己的原始设置
        pipeline.shadingScale = 1;
        (controller as any)._onAfterUpdate();
        expect(settingsB.fsr.enabled).toBe(false);

        rootSpy.mockRestore();
        controller.disable();
    });

    test('E06：没有 pipeline 时帧末 poll 不崩、不刷屏', () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => { /* silence */ });
        const fsr = new DynamicResolutionFsrBinding(null, 0.8);
        const sampler = {
            start: () => { /* noop */ }, stop: () => { /* noop */ }, reset: () => { /* noop */ },
            getAverageFrameTimeMs: () => 20, getSampleCount: () => 100,
        };
        const strategy = {
            update: () => 'NONE', setThreshold: () => { /* noop */ },
            setCooldownSeconds: () => { /* noop */ }, reset: () => { /* noop */ },
        };
        const action = {
            stepDown: () => false, stepUp: () => false, restore: () => { /* noop */ }, getCurrent: () => 60,
        };
        const controller = new ThermalController(
            { warmupSeconds: 0 }, sampler as any, strategy as any, action as any,
            undefined, () => 60, () => 0, undefined, fsr,
        );

        expect(() => {
            for (let i = 0; i < 5; i++) {
                (controller as any)._onAfterUpdate();
            }
        }).not.toThrow();
        expect(warn).not.toHaveBeenCalled();
        warn.mockRestore();
        controller.disable();
    });

    describe('camera enabled state', () => {
        interface FsrSettings {
            fsr: { enabled: boolean; material: unknown; sharpness: number };
        }

        const makeCamera = (enabled: boolean, projection: number) => {
            const settings: FsrSettings = { fsr: { enabled: false, material: null, sharpness: 0.8 } };
            const comp = { getPipelineSettings: () => settings };
            const camera = {
                enabledInHierarchy: enabled,
                visibility: Layers.Enum.DEFAULT,
                projection,
                node: { getComponent: () => comp, addComponent: () => comp },
                camera: { pipelineSettings: settings },
            };
            return { camera, settings };
        };

        const useScene = (cameras: unknown[]) => {
            const scene = { getComponentsInChildren: () => cameras };
            jest.spyOn(director, 'getScene').mockReturnValue(scene as unknown as ReturnType<typeof director.getScene>);
        };

        const material = { name: 'fsr' } as unknown as Parameters<typeof DynamicResolutionFsrBinding>[0];

        test('skips a disabled perspective camera in favour of an enabled orthographic one', () => {
            const disabled = makeCamera(false, Camera.ProjectionType.PERSPECTIVE);
            const enabled = makeCamera(true, Camera.ProjectionType.ORTHO);
            useScene([disabled.camera, enabled.camera]);

            const fsr = new DynamicResolutionFsrBinding(material, 0.8);
            fsr.apply(0.85);

            expect(disabled.settings.fsr.enabled).toBe(false);
            expect(enabled.settings.fsr.enabled).toBe(true);
        });

        test('restores the stale camera FSR settings before rebinding (so restore() still clears them)', () => {
            const first = makeCamera(true, Camera.ProjectionType.PERSPECTIVE);
            const second = makeCamera(false, Camera.ProjectionType.PERSPECTIVE);
            useScene([first.camera, second.camera]);

            const fsr = new DynamicResolutionFsrBinding(material, 0.8);
            fsr.apply(0.85);
            expect(first.settings.fsr.enabled).toBe(true);

            first.camera.enabledInHierarchy = false;
            second.camera.enabledInHierarchy = true;
            fsr.apply(0.85);
            fsr.restore();

            // The old camera was only disabled (still valid, same scene): the binding must write
            // back its original FSR settings before dropping the snapshot, otherwise the thermal
            // value stays forever and later restore() cannot clear it.
            expect(first.settings.fsr.enabled).toBe(false);
        });

        test('restores FSR when a disabled camera is dropped by apply(1)', () => {
            const camera = makeCamera(true, Camera.ProjectionType.PERSPECTIVE);
            useScene([camera.camera]);

            const fsr = new DynamicResolutionFsrBinding(material, 0.8);
            fsr.apply(0.85);
            expect(camera.settings.fsr.enabled).toBe(true);

            camera.camera.enabledInHierarchy = false;
            fsr.apply(1);

            expect(camera.settings.fsr.enabled).toBe(false);
        });

        test('restores FSR when a disabled camera is dropped by restore()', () => {
            const camera = makeCamera(true, Camera.ProjectionType.PERSPECTIVE);
            useScene([camera.camera]);

            const fsr = new DynamicResolutionFsrBinding(material, 0.8);
            fsr.apply(0.85);
            camera.camera.enabledInHierarchy = false;

            fsr.restore();

            expect(camera.settings.fsr.enabled).toBe(false);
        });

        test('does not write back to a destroyed camera node', () => {
            const camera = makeCamera(true, Camera.ProjectionType.PERSPECTIVE);
            useScene([camera.camera]);
            const fsr = new DynamicResolutionFsrBinding(material, 0.8);
            fsr.apply(0.85);

            (camera.camera.node as { isValid?: boolean }).isValid = false;
            expect(() => fsr.apply(1)).not.toThrow();
            // Destroyed: keep the thermal value (there is nowhere safe to restore it to).
            expect(camera.settings.fsr.enabled).toBe(true);
        });

        test('re-resolves when the cached camera is disabled at runtime', () => {
            const first = makeCamera(true, Camera.ProjectionType.PERSPECTIVE);
            const second = makeCamera(false, Camera.ProjectionType.PERSPECTIVE);
            useScene([first.camera, second.camera]);

            const fsr = new DynamicResolutionFsrBinding(material, 0.8);
            fsr.apply(0.85);
            expect(first.settings.fsr.enabled).toBe(true);

            first.camera.enabledInHierarchy = false;
            second.camera.enabledInHierarchy = true;
            fsr.apply(0.85);

            expect(second.settings.fsr.enabled).toBe(true);
        });
    });
});
