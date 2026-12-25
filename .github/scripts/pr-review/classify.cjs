'use strict';

// Path heuristics determine reading order, not whether a file is safe to skip.
const CORE = '核心实现';
const CONFIG = '接口与配置';
const STUB = '替代实现';
const TEST = '测试与示例';
const ASSET = '文档与资源';
const GENERATED = '快照与生成文件';
const categories = [CORE, CONFIG, STUB, TEST, ASSET, GENERATED];

function category (path) {
    if (/(?:^|\/)(?:__snapshots__|__generated__|generated|native\/cocos\/bindings\/auto)\//i.test(path)
        || /(?:\.snap|\.min\.js|\.generated\.\w+)$/i.test(path)
        || /(?:^|\/)(?:[^/]*lock\.(?:json|yaml)|yarn\.lock)$/i.test(path)) return GENERATED;
    if (/(?:^|\/)(?:tests?|__tests__|examples?|demos?|samples?)\/|\.(?:spec|test)\./i.test(path)) return TEST;
    if (/-empty\.[cm]?[jt]s$/.test(path)) return STUB;
    if (/^(?:\.github|scripts|build|tools|exports|@types|editor\/(?:engine-features|i18n)|native\/tools)\//.test(path)
        || /(?:\.d\.ts|\.json|\.ya?ml|\.cmake|CMakeLists\.txt|\.i)$/.test(path)) return CONFIG;
    if (/^docs?\/|\.(?:md|txt|meta|svg|png|jpg|webp|ttf|woff2?)$/i.test(path)) return ASSET;
    return CORE;
}

// Link to matching changed files only. Questions are prompts, never claims about test coverage.
function questions (files, link) {
    const ordered = [...files].sort((a, b) => b.changes - a.changes);
    const results = [];
    function ask (text, main, ...related) {
        const first = ordered.find(f => main.test(f.filename));
        if (!first || results.length === 3) return;
        const refs = [first, ...related.map(pattern => ordered.find(f => pattern.test(f.filename)))].filter(Boolean);
        results.push(text + ' ' + refs.map(link).join(' → '));
    }
    const config = files.find(f => f.filename === 'cc.config.json');
    const flag = /^[+-].*context\.buildTimeConstants\.([A-Z][A-Z0-9_]{0,47})\b/m.exec(config?.patch)?.[1];
    if (flag) {
        ask('关闭 ' + flag + ' 时，编辑器默认值、模块替换和构建断言是否一致？',
            /^cc\.config\.json$/, /^editor\/engine-features\//, /^tests\/scripts\/.*build.*\.test\./);
    }
    ask('排版、换行和字符顺序是否兼容旧项目？', /^cocos\/2d\/.*\/(?:text-processing|text-utils|rich-text|label)\.ts$/,
        /^tests\/ui\/(?:text|label|rich-text).*\.test\./);
    ask('脚本和原生管线的渲染目标、尺寸和释放时机是否一致？', /^cocos\/rendering\/.*pipeline.*\.ts$/,
        /^native\/cocos\/renderer\/pipeline\/.*Pipeline\.cpp$/, /^tests\/rendering\/.*\.test\./);
    ask('WebGL 和 WebGL2 的资源绑定及状态恢复是否一致？', /^cocos\/gfx\/webgl\//, /^cocos\/gfx\/webgl2\//,
        /^tests\/rendering\/.*webgl.*\.test\./);
    ask('公开接口和序列化默认值是否兼容旧项目？', /^(?:exports|@types|cocos\/serialization)\/|\/(?:framework|spec)\//);
    if (!flag) ask('旧项目的依赖、功能裁剪或包体会变化吗？', /^(?:cc\.config\.json|package\.json|native\/external-config\.json|editor\/engine-features\/)/);
    ask('原生平台的行为与脚本接口是否一致？', /^native\/cocos\/|^cocos\/.*\.jsb\./);
    ask('工作流是否限制令牌权限，并隔离来自 fork 的输入？', /^\.github\/workflows\//);
    if (!results.length && ordered.length) {
        const first = ordered.find(f => category(f.filename) === CORE) || ordered.find(f => category(f.filename) !== GENERATED) || ordered[0];
        results.push('改动是否覆盖原有使用方式和边界情况？ ' + link(first));
    }
    return results;
}

module.exports = { categories, category, questions, GENERATED };
