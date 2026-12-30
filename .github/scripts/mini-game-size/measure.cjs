'use strict';

const fs = require('node:fs');
const path = require('node:path');

const metadata = new Set([
    'cocos.compile.config.json', 'project.config.json', 'project.private.config.json',
    'mini.project.json', 'project.tt.json',
]);

function subpackageRoots (game) {
    const { subpackages, subPackages } = game;
    if (subpackages !== undefined && subPackages !== undefined) throw new Error('Ambiguous subpackage lists');
    const entries = subpackages === undefined ? subPackages : subpackages;
    if (entries === undefined) return [];
    if (!Array.isArray(entries)) throw new Error('Invalid subpackage list');

    const roots = [];
    for (const entry of entries) {
        if (typeof entry?.root !== 'string') throw new Error('Invalid subpackage root');
        const dir = entry.root.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
        if (dir.split('/').some(part => !part || part.startsWith('.')) || dir.includes(':')) {
            throw new Error('Invalid subpackage root');
        }
        // Match whole directories so "subpackages/main" never captures "subpackages/main-extra".
        const root = dir + '/';
        if (roots.some(other => root.startsWith(other) || other.startsWith(root))) {
            throw new Error('Overlapping subpackage roots');
        }
        roots.push(root);
    }
    return roots;
}

// Release bundles store the first two UUID digits followed by 15 base64-encoded bytes.
// The standalone import still uses the full UUID (cocos/core/utils/decode-uuid.ts).
function decodeUuid (id) {
    if (!/^[\da-f]{2}[\w+/]{20}$/i.test(id)) return id;
    const hex = id.slice(0, 2) + Buffer.from(id.slice(2), 'base64').toString('hex');
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function hasSceneImport (files, config, scene) {
    const index = config.scenes?.[scene];
    if (!Number.isInteger(index) || index < 0 || !Array.isArray(config.uuids)) return false;
    const uuid = config.uuids[index];
    if (typeof uuid !== 'string' || !uuid) return false;

    // Match Config._initPackage and PackManager.load. A declared pack takes priority
    // over a loose file, and a single-asset pack precedes shared packs.
    let packId;
    let first = index;
    for (const [pack, members] of Object.entries(config.packs ?? {})) {
        if (!Array.isArray(members)) return false;
        if (!members.includes(index) || (packId && members.length !== 1)) continue;
        packId = pack;
        first = members[0];
    }

    const id = packId ?? decodeUuid(uuid);
    const ext = config.extensionMap?.['.cconb']?.includes(first) ? '.bin' : '.json';
    // versions.import alternates UUID indices (or literal pack IDs) and hashes.
    const versions = config.versions?.import ?? [];
    let version = '';
    for (let i = 0; i < versions.length; i += 2) {
        const key = config.uuids[versions[i]] ?? versions[i];
        if (key === (packId ?? uuid)) version = '.' + versions[i + 1];
    }
    const dir = config.importBase || 'import';
    return files.get(`assets/main/${dir}/${id.slice(0, 2)}/${id}${version}${ext}`) > 0;
}

// Count local payload bytes before vendor compilation. The fixture embeds its engine.
function measure (buildDir, platform) {
    const root = path.resolve(buildDir);
    if (!fs.lstatSync(root).isDirectory()) throw new Error('Expected a real build directory');
    const files = new Map();
    function visit (prefix) {
        for (const entry of fs.readdirSync(path.join(root, prefix), { withFileTypes: true })) {
            const file = prefix + entry.name;
            if (entry.name.startsWith('.') || metadata.has(file) || file === 'remote') continue;
            if (entry.isDirectory()) visit(file + '/');
            else if (!entry.isFile()) throw new Error('Unexpected non-regular file in build');
            else if (!file.endsWith('.map')) files.set(file, fs.statSync(path.join(root, file)).size);
        }
    }
    visit('');
    for (const required of ['game.js', 'game.json', 'src/settings.json', 'cocos-js/cc.js', 'assets/main/config.json']) {
        if (!files.get(required)) throw new Error(`Missing or empty ${required}`);
    }

    const readJSON = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8').replace(/^\uFEFF/, ''));
    const settings = readJSON('src/settings.json');
    if (!platform || settings.engine?.platform !== platform) {
        throw new Error('Unexpected mini-game platform');
    }
    const scene = 'db://assets/scene-2d.scene';
    if (settings.launch?.launchScene !== scene
        || !Array.isArray(settings.assets?.remoteBundles) || settings.assets.remoteBundles.length
        || !hasSceneImport(files, readJSON('assets/main/config.json'), scene)) {
        throw new Error('Expected the local empty 2D scene and main bundle');
    }
    const game = readJSON('game.json');
    if (!game || typeof game !== 'object' || Array.isArray(game)) throw new Error('Invalid game.json');
    const roots = subpackageRoots(game);
    const pending = new Set(roots);
    let mainBytes = 0;
    let engineBytes = 0;
    let totalBytes = 0;
    for (const [file, bytes] of files) {
        totalBytes += bytes;
        if (file.startsWith('cocos-js/')) engineBytes += bytes;
        const subpackage = roots.find(dir => file.startsWith(dir));
        if (!subpackage) mainBytes += bytes;
        else if (bytes) pending.delete(subpackage);
    }
    if (pending.size) throw new Error('Missing or empty subpackage');
    return { mainBytes, engineBytes, totalBytes };
}

module.exports = { measure };
