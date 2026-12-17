/*
 Copyright (c) 2013-2016 Chukong Technologies Inc.
 Copyright (c) 2017-2023 Xiamen Yaji Software Co., Ltd.

 http://www.cocos.com

 Permission is hereby granted, free of charge, to any person obtaining a copy
 of this software and associated documentation files (the "Software"), to deal
 in the Software without restriction, including without limitation the rights to
 use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
 of the Software, and to permit persons to whom the Software is furnished to do so,
 subject to the following conditions:

 The above copyright notice and this permission notice shall be included in
 all copies or substantial portions of the Software.

 THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 THE SOFTWARE.
*/

import { JSB, SUDV2, WECHAT } from 'internal:constants';
import { AudioPlayer } from 'pal/audio';
import { AudioClip, AudioMeta } from './audio-clip';
import downloader from '../asset/asset-manager/downloader';
import factory from '../asset/asset-manager/factory';
import parser from '../asset/asset-manager/parser';
import { Game, game } from '../game';

export function loadAudioPlayer (
    url: string,
    options: Record<string, any>,
    onComplete: (err: Error | null, data?: AudioMeta | null) => void,
): void {
    AudioPlayer.load(url, {
        audioLoadMode: options.audioLoadMode,
    }).then((player) => {
        const audioMeta: AudioMeta = {
            player,
            url,
            duration: player.duration,
            type: player.type,
        };
        onComplete(null, audioMeta);
    }).catch((err: Error) => {
        onComplete(err);
    });
}

// Reuse the M4A file cache for native AAC and for mini-game Web Audio decoding.
// An adapter with its own AAC downloader replaces this registration during startup.
function downloadCachedAac (
    url: string,
    options: Record<string, any>,
    onComplete: (err: Error | null, file?: string) => void,
): void {
    const downloadFile = downloader.handlers['.m4a'];
    if (downloadFile === loadAudioPlayer || (!JSB && options.audioLoadMode !== AudioClip.AudioType.WEB_AUDIO)) {
        onComplete(null, url);
    } else {
        downloadFile(url, options, onComplete);
    }
}

function createAudioClip (
    id: string,
    data: AudioMeta,
    options: Record<string, any>,
    onComplete: ((err: Error | null, data?: AudioClip | null) => void),
): void {
    const out = new AudioClip();
    out._nativeUrl = id;
    out._nativeAsset = data;
    out.duration = data.duration;
    onComplete(null, out);
}

const audioHandlers = {
    '.mp3': loadAudioPlayer,
    '.ogg': loadAudioPlayer,
    '.wav': loadAudioPlayer,
    '.m4a': loadAudioPlayer,
    '.aac': loadAudioPlayer,
};
downloader.register({
    ...audioHandlers,
    '.aac': JSB || WECHAT || SUDV2 ? downloadCachedAac : loadAudioPlayer,
});

if (WECHAT || SUDV2) {
    // These adapters download a local path and install their parsers after importing cc.
    game.once(Game.EVENT_PRE_BASE_INIT, () => parser.register(audioHandlers));
}

if (JSB) {
    parser.register('.aac', loadAudioPlayer);
}

factory.register({
    // Audio
    '.mp3': createAudioClip,
    '.ogg': createAudioClip,
    '.wav': createAudioClip,
    '.m4a': createAudioClip,
    '.aac': createAudioClip,
});
