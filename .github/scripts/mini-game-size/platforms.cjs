'use strict';

const platforms = {
    wechat: { platform: 'wechatgame', type: 'WECHAT', name: 'WeChat' },
    douyin: { platform: 'bytedance-mini-game', type: 'BYTEDANCE', name: 'Douyin' },
    taobao: { platform: 'taobao-mini-game', type: 'TAOBAO_MINIGAME', name: 'Taobao' },
};

function selectPlatform (value = '') {
    const key = value === '' ? 'wechat' : value;
    if (typeof key !== 'string' || !Object.hasOwn(platforms, key)) {
        throw new Error('MINIGAME_PLATFORM must be wechat, douyin or taobao');
    }
    return platforms[key];
}

module.exports = { selectPlatform };
