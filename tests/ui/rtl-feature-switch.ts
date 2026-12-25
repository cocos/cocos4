// Switches the engine over, while it runs, from the modules of the rtl-text feature to the files a build puts in
// their place when the feature is left out (`text-*-empty.ts`, `text-layout-rtl-empty.ts`, `rich-text-rtl-empty.ts`,
// `text-direction-empty.ts`, `cc.config.json`), and back again.
// The file is to be imported before anything that loads the engine: each module of the feature is handed to the
// engine behind a proxy, as the engine is loaded, that looks a name up in whichever of the two is current whenever
// it is asked for.

type Feature = 'on' | 'off';
type ModuleName = 'characters' | 'bidi' | 'direction' | 'joining' | 'layout' | 'richText';
type Module = Record<string, unknown>;

let mockFeature: Feature = 'on';
const mockReal: Record<ModuleName, Module> = {
    characters: jest.requireActual<Module>('../../cocos/2d/utils/text-characters'),
    bidi: jest.requireActual<Module>('../../cocos/2d/utils/text-bidi'),
    direction: jest.requireActual<Module>('../../cocos/2d/utils/text-direction'),
    joining: jest.requireActual<Module>('../../cocos/2d/utils/text-joining'),
    layout: jest.requireActual<Module>('../../cocos/2d/assembler/label/text-layout-rtl'),
    richText: jest.requireActual<Module>('../../cocos/2d/components/rich-text-rtl'),
};
const mockEmpty: Record<ModuleName, Module> = {
    characters: jest.requireActual<Module>('../../cocos/2d/utils/text-characters-empty'),
    bidi: jest.requireActual<Module>('../../cocos/2d/utils/text-bidi-empty'),
    direction: jest.requireActual<Module>('../../cocos/2d/utils/text-direction-empty'),
    joining: jest.requireActual<Module>('../../cocos/2d/utils/text-joining-empty'),
    layout: jest.requireActual<Module>('../../cocos/2d/assembler/label/text-layout-rtl-empty'),
    richText: jest.requireActual<Module>('../../cocos/2d/components/rich-text-rtl-empty'),
};
jest.mock('../../cocos/2d/utils/text-characters', (): object => new Proxy({}, {
    get: (_target, key: string): unknown => (mockFeature === 'on' ? mockReal.characters : mockEmpty.characters)[key],
}));
jest.mock('../../cocos/2d/utils/text-bidi', (): object => new Proxy({}, {
    get: (_target, key: string): unknown => (mockFeature === 'on' ? mockReal.bidi : mockEmpty.bidi)[key],
}));
jest.mock('../../cocos/2d/utils/text-direction', (): object => new Proxy({}, {
    get: (_target, key: string): unknown => (mockFeature === 'on' ? mockReal.direction : mockEmpty.direction)[key],
}));
jest.mock('../../cocos/2d/utils/text-joining', (): object => new Proxy({}, {
    get: (_target, key: string): unknown => (mockFeature === 'on' ? mockReal.joining : mockEmpty.joining)[key],
}));
jest.mock('../../cocos/2d/assembler/label/text-layout-rtl', (): object => new Proxy({}, {
    get: (_target, key: string): unknown => (mockFeature === 'on' ? mockReal.layout : mockEmpty.layout)[key],
}));

jest.mock('../../cocos/2d/components/rich-text-rtl', (): object => new Proxy({}, {
    get: (_target, key: string): unknown => (mockFeature === 'on' ? mockReal.richText : mockEmpty.richText)[key],
}));

// What comes of laying out with the feature off, and what comes of it with the feature on, as [off, on]
export function offAndOn<T> (layOut: () => T): [T, T] {
    mockFeature = 'off';
    let off: T;
    try {
        off = layOut();
    } finally {
        mockFeature = 'on';
    }

    return [off, layOut()];
}