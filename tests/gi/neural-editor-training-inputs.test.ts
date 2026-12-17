import { MeshRenderer } from '../../cocos/3d/framework/mesh-renderer';
import { createMesh } from '../../cocos/3d/misc/create-mesh';
import type { Material } from '../../cocos/asset/assets/material';
import { Vec4 } from '../../cocos/core';
import { director } from '../../cocos/game/director';
import { CullMode } from '../../cocos/gfx';
import { getEditorTrainingInputRevision } from '../../cocos/gi/light-probe/neural-scene';
import { box } from '../../cocos/primitive';
import { Node, Scene } from '../../cocos/scene-graph';
import { MobilityMode } from '../../cocos/scene-graph/node-enum';

test('editor retraining detects the relevant static world transforms and effective material without reading triangles', () => {
    const scene = new Scene('Editor training geometry');
    director.runSceneImmediate(scene);
    const group = new Node('Wall parent');
    const wall = new Node('Wall');
    const camera = new Node('Camera');
    scene.addChild(group);
    scene.addChild(camera);
    group.addChild(wall);
    const mesh = createMesh(box());
    try {
        wall.mobility = MobilityMode.Static;
        const renderer = wall.addComponent(MeshRenderer);
        renderer.mesh = mesh;
        renderer.bakeSettings.bakeToLightProbe = true;
        let red = 0.6;
        const handles = new Map([['albedo', 1], ['albedoScaleAndCutoff', 2], ['pbrParams', 3]]);
        const targets = [{ blend: false }];
        const material = {
            effectAsset: { name: 'builtin-standard' },
            passes: [{
                blendState: { targets },
                rasterizerState: { cullMode: CullMode.BACK },
                defines: {},
                getHandle: (property: string): number => handles.get(property) ?? 0,
                getUniform: (handle: number, out: Vec4): Vec4 => {
                    if (handle === 3) return out.set(1, 0.5, 0, 0);
                    return handle === 1 ? out.set(red, 0.6, 0.6, 1) : out.set(1, 1, 1, 1);
                },
            }],
        } as unknown as Material;
        const getMaterial = jest.spyOn(renderer, 'getRenderMaterial').mockReturnValue(material);
        const readAttribute = jest.spyOn(mesh, 'readAttribute');
        const readIndices = jest.spyOn(mesh, 'readIndices');

        const before = getEditorTrainingInputRevision(scene);
        camera.setPosition(2, 0, 1);
        expect(getEditorTrainingInputRevision(scene)).toBe(before);
        group.setPosition(0, 0, 1);
        expect(getEditorTrainingInputRevision(scene)).not.toBe(before);
        group.setPosition(0, 0, 0);
        expect(getEditorTrainingInputRevision(scene)).toBe(before);
        group.setRotationFromEuler(0, 30, 0);
        expect(getEditorTrainingInputRevision(scene)).not.toBe(before);
        group.setRotationFromEuler(0, 0, 0);
        group.setScale(2, 1, 0.5);
        expect(getEditorTrainingInputRevision(scene)).not.toBe(before);
        group.setScale(1, 1, 1);
        group.active = false;
        const hidden = getEditorTrainingInputRevision(scene);
        expect(hidden).not.toBe(before);
        group.active = true;
        renderer.enabled = false;
        expect(getEditorTrainingInputRevision(scene)).toBe(hidden);
        renderer.enabled = true;
        expect(getEditorTrainingInputRevision(scene)).toBe(before);

        getMaterial.mockReturnValue(Object.create(material) as Material);
        expect(getEditorTrainingInputRevision(scene)).toBe(before);
        const replacement = Object.assign(Object.create(material), {
            passes: [{ ...material.passes[0], rasterizerState: { cullMode: CullMode.NONE } }],
        }) as Material;
        getMaterial.mockReturnValue(replacement);
        expect(getEditorTrainingInputRevision(scene)).not.toBe(before);
        getMaterial.mockReturnValue(material);

        red = 0.4;
        expect(getEditorTrainingInputRevision(scene)).not.toBe(before);
        const afterColor = getEditorTrainingInputRevision(scene);
        targets[0].blend = true;
        const unsupported = getEditorTrainingInputRevision(scene);
        expect(unsupported).not.toBe(afterColor);
        wall.setPosition(0, 0, 2);
        expect(getEditorTrainingInputRevision(scene)).toBe(unsupported);

        targets[0].blend = false;
        wall.mobility = MobilityMode.Movable;
        expect(getEditorTrainingInputRevision(scene)).toBe(unsupported);
        wall.mobility = MobilityMode.Static;
        expect(getEditorTrainingInputRevision(scene)).not.toBe(unsupported);
        wall.removeFromParent();
        expect(getEditorTrainingInputRevision(scene)).toBe(unsupported);

        expect(readAttribute).not.toHaveBeenCalled();
        expect(readIndices).not.toHaveBeenCalled();
        wall.destroy();
    } finally {
        director.runSceneImmediate(new Scene('Cleanup'));
        mesh.destroy();
    }
});
