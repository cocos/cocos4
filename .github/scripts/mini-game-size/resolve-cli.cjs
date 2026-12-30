'use strict';

const fs = require('node:fs');

const manifestUrl = 'https://download.cocos.org/CocosSDK/latest-win.json';
const maxBytes = 16 * 1024;

// Accept the publisher's numeric core and optional prerelease. Numeric identifiers have no leading zeroes.
function validVersion (version) {
    if (typeof version !== 'string' || version.length > 256) return false;
    const match = /^(\d+\.\d+\.\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(version);
    return !!match && match[1].split('.').every(n => Number.isSafeInteger(Number(n)) && !/^0\d/.test(n))
        && !match[2]?.split('.').some(n => /^0\d+$/.test(n));
}

function releaseInfo (url) {
    const match = /^https:\/\/download\.cocos\.org\/CocosSDK\/cocos-cli-win-(\d{12})-([^/]+)\.zip$/.exec(url);
    return match && validVersion(match[2]) ? { build: match[1], version: match[2] } : { build: '', version: '' };
}

function manualPin (url, sha256) {
    if (!url || !sha256) return { reason: 'partial-pin' };
    const invalid = { reason: 'invalid-pin' };
    if (!/^[\da-f]{64}$/i.test(sha256) || /[\r\n]/.test(url)) return invalid;
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) return invalid;
        return { url: parsed.href, sha256: sha256.toLowerCase(), source: 'manual', ...releaseInfo(parsed.href) };
    } catch {
        return invalid;
    }
}

async function resolveCli ({ url, sha256 } = {}, fetchImpl = fetch) {
    // An incomplete pin must never silently select a different release.
    if (url || sha256) return manualPin(url, sha256);
    const invalid = { reason: 'invalid-manifest' };
    const unavailable = { reason: 'manifest-unavailable' };
    try {
        const response = await fetchImpl(manifestUrl, { redirect: 'error', signal: AbortSignal.timeout(15000) });
        if (response.status !== 200 || !response.body) return unavailable;
        let size = 0;
        const chunks = [];
        for await (const chunk of response.body) {
            size += chunk.length;
            if (size > maxBytes) return invalid;
            chunks.push(chunk);
        }
        const item = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const release = typeof item?.url === 'string' ? releaseInfo(item.url) : null;
        if (item?.schemaVersion !== 1 || item.releaseType !== 'nodejs'
            || item.platform !== 'win32' || item.arch !== 'x64'
            || !release?.version || release.version !== item.version
            || typeof item.sha256 !== 'string' || !/^[\da-f]{64}$/.test(item.sha256)) return invalid;
        return { url: item.url, sha256: item.sha256, source: 'manifest', ...release };
    } catch (error) {
        return error instanceof SyntaxError ? invalid : unavailable;
    }
}

if (require.main === module) {
    resolveCli({ url: process.env.CLI_URL, sha256: process.env.CLI_SHA256 }).then(result => {
        if (result.reason) console.log('::warning::Mini-game CLI selection failed (' + result.reason + ')');
        for (const [key, value] of Object.entries(result)) {
            fs.appendFileSync(process.env.GITHUB_OUTPUT, key + '=' + value + '\n');
        }
    });
}

module.exports = { resolveCli, validVersion };
