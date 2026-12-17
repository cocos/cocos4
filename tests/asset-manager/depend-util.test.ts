import dependUtil from "../../cocos/asset/asset-manager/depend-util";
import { getDepends } from '../../cocos/asset/asset-manager/utilities';
import { AudioClip } from '../../cocos/audio';
import { js } from "../../cocos/core";

describe('dependUtils', () => {

    test('parse texture deps', function () {
        const depend = dependUtil.parse('AAA', { __type__: 'cc.ImageAsset', content: '0'}); 
        expect(depend.nativeDep.uuid).toBe('AAA');
        expect(depend.nativeDep.ext).toBe('.png');
        expect(depend.deps.length).toBe(0);
    });

    test('parse audio deps', function () {
        const depend = dependUtil.parse('BBB', {
            "__type__": js.getClassId(AudioClip),
            "_native": ".mp3",
            "loadMode": 0
        }); 
        expect(depend.nativeDep.uuid).toBe('BBB');
        expect(depend.nativeDep.ext).toBe('.mp3');
        expect(depend.deps.length).toBe(0);
    });

    test('audio load mode follows the native request without changing cached dependencies', () => {
        const uuid = 'explicit-audio-mode';
        const data = { __type__: js.getClassId(AudioClip), _native: '.mp3' };
        const original = dependUtil.parse(uuid, data).nativeDep.audioLoadMode;
        const depends = [];
        getDepends(uuid, data, {}, depends, null, AudioClip.AudioType.WEB_AUDIO);
        expect(depends[0].audioLoadMode).toBe(AudioClip.AudioType.WEB_AUDIO);
        expect(dependUtil.getNativeDep(uuid).audioLoadMode).toBe(original);
    });

    test('parse asset', function () {
        const depend = dependUtil.parse('ccc', {
            "__type__": "TestSprite",
            "rawTexture": null,
            "texture": {
                "__uuid__": "748321"
            },
            "rotated": false,
            "trim": false,
            "trimThreshold": 1,
            "trimLeft": 0,
            "trimTop": 0,
            "width": 0,
            "height": 0,
            "x": 0,
            "y": 0
        }); 
        expect(depend.nativeDep).toBeUndefined();
        expect(depend.deps.length).toBe(1);
        expect(depend.deps[0]).toBe("748321");
    });
});
