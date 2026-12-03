import { Layers } from '../../cocos/scene-graph/layers';
import { MultiCameraDrsGuard } from '../../cocos/thermal/core/multi-camera-drs-guard';
import type { DrsCameraLike } from '../../cocos/thermal/core/multi-camera-drs-guard';
import { warn } from '../../cocos/core/platform/debug';

const threeD = (renderWindowId: number, name = 'Main Camera', extra: Partial<DrsCameraLike> = {}): DrsCameraLike => ({
    scene: {},
    window: { renderWindowId },
    visibility: Layers.Enum.DEFAULT,
    node: { name },
    ...extra,
});

const uiCamera = (renderWindowId: number, name = 'UICamera'): DrsCameraLike => ({
    scene: {},
    window: { renderWindowId },
    visibility: Layers.Enum.UI_2D,
    node: { name },
});

const guardWarnings = (): string[] => (warn as unknown as jest.Mock).mock.calls
    .map((args: unknown[]) => String(args[0]))
    .filter((msg: string) => msg.includes('[Thermal] Window'));

describe('MultiCameraDrsGuard（只读多相机守卫）', () => {
    beforeEach(() => {
        (warn as unknown as jest.Mock).mockClear();
    });

    test('单台 3D 相机：允许降分辨率', () => {
        const guard = new MultiCameraDrsGuard(() => [threeD(1)]);

        const status = guard.check();
        expect(status.blocked).toBe(false);
        expect(status.windows).toEqual([]);
        expect(guard.allowsDownscale()).toBe(true);
    });

    test('同窗口两台 3D 相机：拦截，并给出窗口 id 与相机名', () => {
        const guard = new MultiCameraDrsGuard(() => [
            threeD(7, 'Main Camera'),
            threeD(7, 'Second Camera'),
        ]);

        const status = guard.check();
        expect(status.blocked).toBe(true);
        expect(status.windows).toHaveLength(1);
        expect(status.windows[0].renderWindowId).toBe(7);
        expect(status.windows[0].count).toBe(2);
        expect(status.windows[0].names).toEqual(['Main Camera', 'Second Camera']);
        expect(guard.allowsDownscale()).toBe(false);
    });

    test('不同窗口各一台：互不影响，允许降分辨率', () => {
        const guard = new MultiCameraDrsGuard(() => [threeD(1), threeD(2)]);

        expect(guard.check().blocked).toBe(false);
    });

    test('UI / Canvas 相机不计入完整管线相机（判据与管线一致）', () => {
        const guard = new MultiCameraDrsGuard(() => [threeD(1), uiCamera(1)]);

        expect(guard.check().blocked).toBe(false);
    });

    test('没有 scene / window 的相机被跳过', () => {
        const guard = new MultiCameraDrsGuard(() => [
            threeD(1),
            { visibility: Layers.Enum.DEFAULT, node: { name: 'NoWindow' } },
            { scene: {}, window: null, visibility: Layers.Enum.DEFAULT },
        ]);

        expect(guard.check().blocked).toBe(false);
    });

    test('cameraList 缺失 / 非数组 / 抛异常：静默降级为"单相机"，不崩', () => {
        expect(new MultiCameraDrsGuard(() => null).check().blocked).toBe(false);
        expect(new MultiCameraDrsGuard(() => undefined).check().blocked).toBe(false);
        expect(new MultiCameraDrsGuard(() => ({} as unknown as DrsCameraLike[])).check().blocked).toBe(false);
        expect(new MultiCameraDrsGuard(() => { throw new Error('no root'); }).check().blocked).toBe(false);
        expect(new MultiCameraDrsGuard(() => []).check().blocked).toBe(false);
    });

    test('告警只打一次（英文运行期文案）', () => {
        const guard = new MultiCameraDrsGuard(() => [threeD(1), threeD(1, 'Second Camera')]);
        const status = guard.check();

        expect(guard.warnBlockedOnce(status)).toBe(true);
        expect(guard.warnBlockedOnce(status)).toBe(false);
        expect(guard.warnBlockedOnce(guard.check())).toBe(false);

        const warnings = guardWarnings();
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain('full-pipeline (3D) cameras');
        expect(warnings[0]).toContain('The frame-rate lever is unaffected.');
    });

    test('未拦截时不告警', () => {
        const guard = new MultiCameraDrsGuard(() => [threeD(1)]);

        expect(guard.warnBlockedOnce(guard.check())).toBe(false);
        expect(guardWarnings()).toHaveLength(0);
    });
});
