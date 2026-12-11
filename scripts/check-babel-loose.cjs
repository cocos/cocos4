#!/usr/bin/env node
/**
 * Guards the engine sources against patterns whose semantics change under the
 * engine build, which forces babel's `loose` mode (@cocos/ccbuild, build-engine):
 *
 *   super.<prop>            -> <Base>.prototype.<prop>   (getter runs on the prototype)
 *   super.<prop> = v        -> this.<prop> = v           (recurses into an overridden setter)
 *   [...iterable]           -> [].concat(iterable)       (only real arrays are spread)
 *   f(...iterable)          -> f.apply(_, iterable)      (only array-likes are expanded)
 *   const [a] = iterable    -> a = iterable[0]           (index access, not iteration)
 *
 * See docs/contribution/babel-loose.md for the convention and the fixes.
 *
 * Usage:
 *   node ./scripts/check-babel-loose.cjs
 *   node ./scripts/check-babel-loose.cjs --verbose
 *
 * Inline suppression (with a reason, please):
 *   // babel-loose-ignore-next-line: <reason>
 *   [...someNonArray]
 *
 * Exits with 1 when errors are found, 0 otherwise.
 */
'use strict';

const ts = require('typescript');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ENGINE_ROOT = path.join(ROOT, 'cocos');
const ENGINE_ROOT_NORM = ENGINE_ROOT.replace(/\\/g, '/').toLowerCase();
const inEngine = (sf) => sf.fileName.replace(/\\/g, '/').toLowerCase().startsWith(ENGINE_ROOT_NORM);
const VERBOSE = process.argv.includes('--verbose');
const IGNORE_COMMENT = 'babel-loose-ignore-next-line';

const RULES = {
    'super-accessor': 'do not read/write an inherited accessor via `super` in a loose build; use Reflect.get/set with an explicit receiver',
    'array-spread': 'do not spread a non-array into an array literal (`[].concat(x)` only spreads real arrays); use Array.from(x)',
    'call-spread': 'do not spread a non-array-like value into a call (`apply` drops it); convert it with Array.from(x) first',
    'array-destructure': 'do not array-destructure a non-array iterable (compiles to index access); convert it with Array.from(x) first',
};

const rel = (sf) => path.relative(ROOT, sf.fileName).replace(/\\/g, '/');
const lineOf = (node) => node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1;

function collectFiles (dir, out) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) collectFiles(p, out);
        else if (ent.isFile() && p.endsWith('.ts') && !p.endsWith('.d.ts')) out.push(p);
    }
    return out;
}

const files = collectFiles(ENGINE_ROOT, []);
const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ES2020,
    module: ts.ModuleKind.ESNext,
    experimentalDecorators: true,
    moduleResolution: ts.ModuleResolutionKind.NodeJs,
    skipLibCheck: true,
    noEmit: true,
});
const checker = program.getTypeChecker();

const diagnostics = [];
const addDiagnostic = (sourceFile, node, rule, message, suggestion) => {
    const line = lineOf(node);
    const text = sourceFile.text;
    const lines = text.split(/\r?\n/);
    // Walk up through the comment block above the node so that a suppression note can live
    // next to (or above) other line comments such as eslint-disable-next-line.
    let suppressed = false;
    for (let i = line - 2; i >= 0 && i >= line - 5; i--) {
        const l = lines[i] || '';
        if (!/^\s*\/\//.test(l)) break;
        if (l.includes(IGNORE_COMMENT)) { suppressed = true; break; }
    }
    if (suppressed) return;
    diagnostics.push({
        file: rel(sourceFile),
        line,
        rule,
        message,
        suggestion,
        text: lines[line - 1].trim().slice(0, 120),
    });
};

// ------------------------------------------------------------------ class model
const classes = new Map(); // ClassDeclaration -> info
for (const sf of program.getSourceFiles()) {
    if (!inEngine(sf)) continue;
    (function visit (node) {
        if (ts.isClassDeclaration(node) && node.name) {
            const info = {
                decl: node, name: node.name.text, sf,
                getters: new Set(), setters: new Set(), methods: new Set(), fields: new Set(),
                bases: [], unresolvedBase: null,
            };
            for (const m of node.members) {
                if (!m.name) continue;
                const n = m.name.getText();
                if (ts.isGetAccessorDeclaration(m)) info.getters.add(n);
                else if (ts.isSetAccessorDeclaration(m)) info.setters.add(n);
                else if (ts.isMethodDeclaration(m)) info.methods.add(n);
                else if (ts.isPropertyDeclaration(m)) info.fields.add(n);
            }
            classes.set(node, info);
        }
        ts.forEachChild(node, visit);
    })(sf);
}

function classDeclOfSymbol (sym) {
    if (!sym) return null;
    if (sym.flags & ts.SymbolFlags.Alias) {
        try { sym = checker.getAliasedSymbol(sym); } catch (e) { return null; }
    }
    return (sym.declarations || []).find((d) => ts.isClassDeclaration(d)) || null;
}

for (const info of classes.values()) {
    for (const clause of info.decl.heritageClauses || []) {
        if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
        const t = clause.types[0];
        if (!t) continue;
        let type;
        try { type = checker.getTypeAtLocation(t.expression); } catch (e) { continue; }
        const baseDecl = classDeclOfSymbol(type.symbol) || classDeclOfSymbol(type.aliasSymbol);
        if (baseDecl && classes.has(baseDecl)) info.bases.push(classes.get(baseDecl));
        else info.unresolvedBase = t.expression.getText();
    }
}

function* ancestors (info) {
    const seen = new Set();
    const queue = [...info.bases];
    while (queue.length) {
        const cur = queue.shift();
        if (seen.has(cur)) continue;
        seen.add(cur);
        yield cur;
        queue.push(...cur.bases);
    }
}

function findInherited (info, name) {
    for (const anc of ancestors(info)) {
        if (anc.getters.has(name) || anc.setters.has(name)) {
            return { kind: 'accessor', getter: anc.getters.has(name), setter: anc.setters.has(name), anc };
        }
        if (anc.methods.has(name)) return { kind: 'method', anc };
        if (anc.fields.has(name)) return { kind: 'field', anc };
    }
    return null;
}

// ------------------------------------------------------------ super.<prop> use
const SUPER = ts.SyntaxKind.SuperKeyword;
const isSuperProp = (n) => ts.isPropertyAccessExpression(n) && n.expression.kind === SUPER;

function useRole (n) {
    const p = n.parent;
    if (!p) return 'read';
    if (ts.isAssignmentExpression(p) && p.left === n) return p.operatorToken.kind === ts.SyntaxKind.EqualsToken ? 'write' : 'readwrite';
    if (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) return 'readwrite';
    if (ts.isCallExpression(p) && p.expression === n) return 'call';
    return 'read';
}

for (const info of classes.values()) {
    for (const m of info.decl.members) {
        if (!m.body) continue;
        (function visit (node) {
            if (node !== m.body && ts.isClassDeclaration(node)) return;
            if (isSuperProp(node) && useRole(node) !== 'call') {
                const name = node.name.getText();
                const role = useRole(node);
                const target = findInherited(info, name);
                const owner = `${info.name}.${m.name ? m.name.getText() : '<constructor>'}`;
                if (target && target.kind === 'accessor') {
                    addDiagnostic(info.sf, node, 'super-accessor',
                        `\`super.${name}\` ${role === 'read' ? 'reads' : 'writes'} the accessor of ${target.anc.name}.` +
                        `${role === 'read' ? ' The base getter would run with the prototype as `this` and return undefined.' : ' It compiles to `this.${name} = ...` and recurses into this override.'}`,
                        `use Reflect.${role === 'read' ? 'get' : 'set'}(${target.anc.name}.prototype, '${name}', ${role === 'read' ? 'this' : 'value, this'})`);
                } else if (!target && info.unresolvedBase) {
                    // Base class could not be resolved (mixin factories etc.); report as a warning.
                    diagnostics.push({
                        file: rel(info.sf),
                        line: lineOf(node),
                        rule: 'super-accessor',
                        severity: 'warning',
                        message: `\`super.${name}\` used in ${owner}, but the base class (${info.unresolvedBase}) could not be resolved; verify manually.`,
                        suggestion: '',
                        text: info.sf.text.split(/\r?\n/)[lineOf(node) - 1].trim().slice(0, 120),
                    });
                }
            }
            ts.forEachChild(node, visit);
        })(m.body);
    }
}

// -------------------------------------------------- spread & array destructuring
const typeOf = (node) => { try { return checker.getTypeAtLocation(node); } catch (e) { return null; } };
const isAnyLike = (t) => !t || (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.TypeParameter)) !== 0;
const isArrayType = (t) => {
    if (!t) return false;
    if (checker.isArrayType(t) || checker.isTupleType(t)) return true;
    if (!t.isUnion || !t.isUnion()) return false;
    return t.types.every((x) => isArrayType(x) || (x.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) !== 0);
};
const hasLength = (t) => !!t && !!checker.getPropertyOfType(t, 'length');

// Only report iterables whose type is *definitely* a non-array at compile time (Set, Map,
// iterators, generators, string, typed arrays). A generic `Iterable<T>` is deliberately NOT
// reported: it may well be backed by an array at runtime (`stashes()` returns
// `Object.entries()`), and for this rule a false negative is preferable to a false positive.
const KNOWN_NON_ARRAY_ITERABLES = new Set([
    'Set', 'Map', 'WeakSet', 'WeakMap',
    'Iterator', 'IterableIterator', 'Generator',
    'AsyncIterator', 'AsyncIterableIterator',
    'ArrayIterator', 'MapIterator', 'SetIterator', 'StringIterator',
]);
function isKnownNonArrayIterable (t, node) {
    if (!t) return false;
    if (t.isUnion && t.isUnion()) return t.types.some((x) => isKnownNonArrayIterable(x, node));
    const name = t.symbol ? t.symbol.name : undefined;
    if (name && KNOWN_NON_ARRAY_ITERABLES.has(name)) return true;
    const text = checker.typeToString(t, node);
    if (text === 'string' || text === 'String') return true;
    // Typed arrays: Uint8Array, Float64Array, ...
    if (name && /Array$/.test(name) && name !== 'Array' && name !== 'ReadonlyArray') return true;
    return false;
}
const typeText = (node) => {
    const t = typeOf(node);
    return t ? checker.typeToString(t, node, ts.TypeFormatFlags.NoTruncation) : '?';
};

for (const sf of program.getSourceFiles()) {
    if (!inEngine(sf)) continue;
    (function visit (node) {
        if (ts.isSpreadElement(node)) {
            const t = typeOf(node.expression);
            if (!isAnyLike(t) && !isArrayType(t) && isKnownNonArrayIterable(t, node.expression)) {
                const inArray = ts.isArrayLiteralExpression(node.parent);
                const inCall = ts.isCallExpression(node.parent) || ts.isNewExpression(node.parent);
                if (inArray) {
                    addDiagnostic(sf, node, 'array-spread',
                        `\`[...${node.expression.getText().slice(0, 50)}]\` is compiled to \`[].concat(...)\`, which keeps a ${typeText(node.expression)} as a single element.`,
                        'use Array.from(...)');
                } else if (inCall && !hasLength(t)) {
                    addDiagnostic(sf, node, 'call-spread',
                        `\`f(...${node.expression.getText().slice(0, 50)})\` is compiled to \`f.apply(_, ...)\`, which drops a ${typeText(node.expression)} (no length).`,
                        'use Array.from(...) first');
                }
            }
        }
        if (ts.isVariableDeclaration(node) && ts.isArrayBindingPattern(node.name) && node.initializer) {
            const t = typeOf(node.initializer);
            if (!isAnyLike(t) && !isArrayType(t) && isKnownNonArrayIterable(t, node.initializer) && !hasLength(t)) {
                addDiagnostic(sf, node, 'array-destructure',
                    `array destructuring of ${typeText(node.initializer)} is compiled to index access and yields undefined.`,
                    'use Array.from(...) first');
            }
        }
        if (ts.isBinaryExpression(node)
            && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
            && ts.isArrayLiteralExpression(node.left)) {
            const t = typeOf(node.right);
            if (!isAnyLike(t) && !isArrayType(t) && isKnownNonArrayIterable(t, node.right) && !hasLength(t)) {
                addDiagnostic(sf, node, 'array-destructure',
                    `array destructuring of ${typeText(node.right)} is compiled to index access and yields undefined.`,
                    'use Array.from(...) first');
            }
        }
        ts.forEachChild(node, visit);
    })(sf);
}

// ------------------------------------------------------------------- reporting
const errors = diagnostics.filter((d) => d.severity !== 'warning');
const warnings = diagnostics.filter((d) => d.severity === 'warning');
const sortKey = (d) => `${d.file}:${String(d.line).padStart(6, '0')}`;
errors.sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
warnings.sort((a, b) => sortKey(a).localeCompare(sortKey(b)));

for (const d of [...errors, ...warnings]) {
    const tag = d.severity === 'warning' ? 'warning' : 'error';
    console.log(`${d.file}:${d.line}  ${tag}  [${d.rule}]`);
    console.log(`    ${d.message}`);
    if (d.suggestion) console.log(`    hint: ${d.suggestion}`);
    if (VERBOSE) console.log(`    code: ${d.text}`);
    if (d.rule in RULES && VERBOSE) console.log(`    rule: ${RULES[d.rule]}`);
}

if (errors.length > 0) {
    console.error(`\ncheck-babel-loose: ${errors.length} error(s), ${warnings.length} warning(s).`);
    console.error('The engine is built with babel `loose` mode; these patterns silently change semantics.');
    console.error('See docs/contribution/babel-loose.md.');
    process.exit(1);
}

console.log(`check-babel-loose: ok (${warnings.length} warning(s)).`);
