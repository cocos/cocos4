import { CameraFOVAxis } from '../../cocos/render-scene/scene/camera';
import { MeshRenderer } from '../../cocos/3d/framework/mesh-renderer';
import { createMesh } from '../../cocos/3d/misc/create-mesh';
import { ReflectionProbeType } from '../../cocos/3d/reflection-probe/reflection-probe-enum';
import { ReflectionProbeManager } from '../../cocos/3d/reflection-probe/reflection-probe-manager';
import { director } from '../../cocos/game/director';
import { API, ShaderStageFlagBit } from '../../cocos/gfx/base/define';
import { NeuralPlanarMirror } from '../../cocos/gi/light-probe/neural-planar-mirror';
import { Camera } from '../../cocos/misc/camera-component';
import { box } from '../../cocos/primitive';
import { localDescriptorSetLayout, UBOLocal, UBOLocalBatched, UBOWorldBound } from '../../cocos/rendering/define';
import { Node, Scene } from '../../cocos/scene-graph';

class TestMirror extends NeuralPlanarMirror {
    public prepareFrame (): void {
        super.lateUpdate();
    }
}

test('CCLocal keeps fragment visibility at the shared local slot', () => {
    expect(UBOWorldBound.BINDING).toBe(UBOLocal.BINDING);
    expect(UBOLocalBatched.BINDING).toBe(UBOLocal.BINDING);
    expect(localDescriptorSetLayout.bindings[UBOLocal.BINDING]).toBe(UBOLocal.DESCRIPTOR);
    expect(localDescriptorSetLayout.bindings[UBOLocal.BINDING].stageFlags & ShaderStageFlagBit.FRAGMENT).toBe(ShaderStageFlagBit.FRAGMENT);
});

test.each([API.WEBGL2, API.WEBGPU])('planar mirror allocates on opt-in, targets its receiver and restores it on disable (API %i)', (gfxAPI) => {
    const scene = new Scene('Planar mirror');
    director.runSceneImmediate(scene);

    const cameraNode = new Node('Camera');
    scene.addChild(cameraNode);
    cameraNode.setPosition(0, 3, 5);
    const camera = cameraNode.addComponent(Camera);
    camera.camera.resize(1920, 1080);
    camera.fovAxis = CameraFOVAxis.HORIZONTAL;
    camera.fov = 60;
    camera.camera.update(true);

    const mesh = createMesh(box());
    const makeReceiver = (name: string): MeshRenderer => {
        const node = new Node(name);
        scene.addChild(node);
        const renderer = node.addComponent(MeshRenderer);
        renderer.mesh = mesh;
        return renderer;
    };
    const receiver = makeReceiver('Mirror surface');
    const control = makeReceiver('Other planar receiver');
    control.bakeSettings.reflectionProbe = ReflectionProbeType.PLANAR_REFLECTION;

    const mirror = receiver.node.addComponent(TestMirror);
    mirror.sourceCamera = camera;
    mirror.receiver = receiver;
    const manager = ReflectionProbeManager.probeManager;
    const probeCount = manager.getProbes().length;
    const api = jest.spyOn(director.root!.device, 'gfxAPI', 'get').mockReturnValue(gfxAPI);

    try {
        expect(mirror.enableReflection).toBe(false);
        mirror.prepareFrame();
        expect(mirror.reflectionTexture).toBeNull();
        expect(manager.getProbes()).toHaveLength(probeCount);

        mirror.enableReflection = true;
        mirror.prepareFrame();
        const texture = mirror.reflectionTexture;
        expect(texture).not.toBeNull();
        expect([texture!.width, texture!.height]).toEqual([720, 405]);
        expect(manager.getProbes()).toHaveLength(probeCount + 1);
        expect(receiver.bakeSettings.reflectionProbe).toBe(ReflectionProbeType.PLANAR_REFLECTION);
        expect(receiver.bakeSettings.bakeToReflectionProbe).toBe(false);
        expect(manager.getUsedReflectionProbe(receiver.model!, true)?.realtimePlanarTexture).toBe(texture);
        const reflection = manager.getUsedReflectionProbe(receiver.model!, true)!.camera;
        const checkProjection = (): void => {
            reflection.update(true);
            expect(reflection.fovAxis).toBe(camera.camera.fovAxis);
            expect(reflection.matProj.m00).toBeCloseTo(camera.camera.matProj.m00, 5);
            expect(reflection.matProj.m05).toBeCloseTo(camera.camera.matProj.m05, 5);
        };
        checkProjection();
        manager.selectPlanarReflectionProbe(control.model!);
        expect(manager.getUsedReflectionProbe(control.model!, true)).toBeNull();

        camera.fovAxis = CameraFOVAxis.VERTICAL;
        camera.fov = 60;
        camera.camera.update(true);
        mirror.prepareFrame();
        checkProjection();
        expect(mirror.reflectionTexture).toBe(texture);
        camera.camera.resize(600, 400);
        mirror.prepareFrame();
        expect([texture!.width, texture!.height]).toEqual([300, 200]);

        mirror.enableReflection = false;
        mirror.prepareFrame();
        expect(mirror.reflectionTexture).toBeNull();
        expect(manager.getProbes()).toHaveLength(probeCount);
        expect(receiver.bakeSettings.reflectionProbe).toBe(ReflectionProbeType.NONE);
        expect(receiver.bakeSettings.bakeToReflectionProbe).toBe(true);
        expect(receiver.bakeSettings.probePlanarmap).toBeNull();
        expect(manager.getUsedReflectionProbe(receiver.model!, true)).toBeNull();

        api.mockReturnValue(API.WEBGL);
        mirror.enableReflection = true;
        mirror.prepareFrame();
        expect(mirror.enableReflection).toBe(false);
        expect(mirror.reflectionTexture).toBeNull();
        expect(manager.getProbes()).toHaveLength(probeCount);
        expect(receiver.bakeSettings.reflectionProbe).toBe(ReflectionProbeType.NONE);

        api.mockReturnValue(gfxAPI);
        mirror.enableReflection = true;
        mirror.prepareFrame();
        expect(mirror.reflectionTexture).not.toBe(texture);
        mirror.enabled = false;
        expect(mirror.reflectionTexture).toBeNull();
        expect(manager.getProbes()).toHaveLength(probeCount);
    } finally {
        api.mockRestore();
        mirror.enabled = false;
        director.runSceneImmediate(new Scene('Cleanup'));
        mesh.destroy();
    }
});
