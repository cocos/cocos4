#!/usr/bin/env node
/**
 * Guards the engine sources against patterns whose semantics change under the
 * engine build, which forces babel's `loose` mode (@cocos/ccbuild, build-engine):
 *
 *   super.<prop>            -> <Base>.prototype.<prop>   (getter runs on the prototype)
 *   super.<prop> = v        -> this.<prop> = v           (recurses into an overridden setter)
 *   [...iterable]           -> [].concat(iterable)       (only real arrays are spread)
 *   f(...iterable)          -> f.apply(_, iterable)      (only array-like objects are expanded)
 *   const [a] = iterable    -> a = iterable[0]           (index access, not iteration)
 *
 * The `super` rule covers field initializers as well as method bodies: a class
 * field such as `copied = super.value` compiles to `<Base>.prototype.value`.
 *
 * Type classification is based on the resolved declarations rather than on type
 * names: an `Array` subclass is a real array (spreading it is safe), while a
 * `Uint8Array` subclass is not, whatever its name. See
 * docs/contribution/babel-loose.md for the convention and the fixes.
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
const IGNORE_COMMENT = 'babel-loose-ignore-next-line';

const RULES = {
    'super-accessor': 'do not read/write an inherited accessor via `super` in a loose build; use Reflect.get/set with an explicit receiver',
    'array-spread': 'do not spread a non-array into an array literal (`[].concat(x)` only spreads real arrays); use Array.from(x)',
    'call-spread': 'do not spread a non-array-like value into a call (`apply` drops it); convert it with Array.from(x) first',
    'array-destructure': 'do not array-destructure a non-array iterable (index access / rest slice does not iterate); use Array.from(x) first',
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

/**
 * @param {{ engineRoot?: string }} [options]
 * @returns {{ errors: object[], warnings: object[] }}
 */
function analyze (options = {}) {
    const engineRoot = options.engineRoot || ENGINE_ROOT;
    const engineRootNorm = engineRoot.replace(/\\/g, '/').toLowerCase();
    const inEngine = (sf) => sf.fileName.replace(/\\/g, '/').toLowerCase().startsWith(engineRootNorm);

    const files = collectFiles(engineRoot, []);
    const program = ts.createProgram(files, {
        target: ts.ScriptTarget.ES2020,
        module: ts.ModuleKind.ESNext,
        experimentalDecorators: true,
        moduleResolution: ts.ModuleResolutionKind.NodeJs,
        skipLibCheck: true,
        noEmit: true,
        ...options.compilerOptions,
    });
    const checker = program.getTypeChecker();

    const diagnostics = [];
    const report = (severity) => (sourceFile, node, rule, message, suggestion) => {
        const line = lineOf(node);
        const text = sourceFile.text;
        const lines = text.split(/\r?\n/);
        // Walk up through the comment block above the node so that a suppression note can live
        // next to (or above) other line comments such as eslint-disable-next-line.
        let suppressed = false;
        // A decorator may span several lines; collect the lines it occupies so the note can sit
        // above `@deco(...)` whatever its formatting.
        const decoratorLines = new Set();
        let member = node.parent;
        while (member && !ts.isClassElement(member) && !ts.isClassLike(member)) member = member.parent;
        if (member && ts.canHaveDecorators && ts.canHaveDecorators(member)) {
            for (const dec of ts.getDecorators(member) || []) {
                const start = dec.getSourceFile().getLineAndCharacterOfPosition(dec.getStart()).line + 1;
                const end = dec.getSourceFile().getLineAndCharacterOfPosition(dec.getEnd()).line + 1;
                for (let l = start; l <= end; l++) decoratorLines.add(l);
            }
        }
        for (let i = line - 2; i >= 0; i--) {
            const l = lines[i] || '';
            const lineNo = i + 1;
            if (!/^\s*\/\//.test(l) && !decoratorLines.has(lineNo)) break;
            if (l.includes(IGNORE_COMMENT)) { suppressed = true; break; }
        }
        if (suppressed) return;
        diagnostics.push({
            file: rel(sourceFile),
            line,
            rule,
            severity,
            message,
            suggestion,
            text: lines[line - 1].trim().slice(0, 120),
        });
    };
    const addDiagnostic = report('error');
    const addWarning = report('warning');

    // ------------------------------------------------------------ super.<prop> use
    const SUPER = ts.SyntaxKind.SuperKeyword;
    // `super.value` and `super['value']` are equivalent; a computed `super[key]` cannot be
    // resolved statically and is intentionally skipped.
    const superAccess = (n) => {
        if (ts.isPropertyAccessExpression(n) && n.expression.kind === SUPER) {
            return { name: n.name.getText(), symbolNode: n.name };
        }
        if (ts.isElementAccessExpression(n) && n.expression.kind === SUPER && ts.isStringLiteralLike(n.argumentExpression)) {
            return { name: n.argumentExpression.text, symbolNode: n.argumentExpression };
        }
        return null;
    };
    const hasModifier = (node, kind) => !!(node.modifiers
        && node.modifiers.some((m) => m.kind === kind));
    const hasStaticModifier = (node) => hasModifier(node, ts.SyntaxKind.StaticKeyword);
    // TS 4.9 `accessor x = 1` is a PropertyDeclaration with an `accessor` modifier; tsc emits a
    // real getter/setter for it, so it has to be treated like a get/set declaration. A
    // `declare`/`abstract` accessor has no runtime implementation of its own, so it is skipped.
    const isAutoAccessor = (decl) => ts.isPropertyDeclaration(decl)
        && hasModifier(decl, ts.SyntaxKind.AccessorKeyword);
    const isAccessorDecl = (decl) => ts.isGetAccessorDeclaration(decl)
        || ts.isSetAccessorDeclaration(decl)
        || (isAutoAccessor(decl)
            && !hasModifier(decl, ts.SyntaxKind.DeclareKeyword)
            && !hasModifier(decl, ts.SyntaxKind.AbstractKeyword));
    // Hints must reference a value that exists at runtime. An interface, or an anonymous class
    // expression, has no runtime binding of its own; prefer the expression used in `extends`.
    const enclosingClass = (start) => {
        let p = start.parent;
        while (p && !ts.isClassLike(p)) p = p.parent;
        return p || null;
    };
    const extendsExpressionText = (classNode) => {
        if (!classNode) return null;
        for (const clause of classNode.heritageClauses || []) {
            if (clause.token === ts.SyntaxKind.ExtendsKeyword && clause.types[0]) {
                return clause.types[0].expression.getText();
            }
        }
        return null;
    };
    // The engine runs `@cocos/rollup-plugin-typescript` (tsc) before babel, so `!`, `as`, type
    // assertions and (usually) redundant parentheses are already gone when babel sees the code.
    // Treat them as transparent when deciding whether a call is a `super` call.
    const unwrapExpression = (expr) => {
        let e = expr;
        while (e && (ts.isParenthesizedExpression(e)
            || ts.isNonNullExpression(e)
            || ts.isAsExpression(e)
            || ts.isTypeAssertionExpression(e)
            || (typeof ts.isSatisfiesExpression === 'function' && ts.isSatisfiesExpression(e)))) {
            e = e.expression;
        }
        return e;
    };

    function useRole (n) {
        const p = n.parent;
        if (!p) return 'read';
        if (ts.isAssignmentExpression(p) && p.left === n) return p.operatorToken.kind === ts.SyntaxKind.EqualsToken ? 'write' : 'readwrite';
        if (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) return 'readwrite';
        if (ts.isCallExpression(p) && p.expression === n) return 'call';
        return 'read';
    }

    // Resolve the property symbol instead of walking the class hierarchy by hand: the symbol
    // already points at the base declaration (through mixins and interfaces too), and tells us
    // whether it is an accessor and whether it is static.
    for (const sf of program.getSourceFiles()) {
        if (!inEngine(sf)) continue;
        (function visit (node) {
            const access = superAccess(node);
            if (access) {
                const name = access.name;
                const role = useRole(node);
                const accessText = node.getText();
                const sym = checker.getSymbolAtLocation(access.symbolNode);
                if (!sym) {
                    // An `any`-typed base (e.g. a native binding) is unchecked by design, like
                    // the other rules; only warn when the base itself could be resolved.
                    const baseType = (() => {
                        try { return checker.getTypeAtLocation(node.expression); } catch (e) { return null; }
                    })();
                    const baseIsAny = !baseType
                        || (baseType.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0;
                    if (!baseIsAny) {
                        addWarning(sf, node, 'super-accessor',
                            `\`${accessText}\` could not be resolved; if the base declares an accessor, verify it manually.`,
                            '');
                    }
                } else {
                    const declarations = sym.declarations || [];
                    const accessor = declarations.find(isAccessorDecl);
                    if (accessor) {
                        const isStatic = hasStaticModifier(accessor);
                        const ownerDecl = accessor.parent;
                        const ownerIsClass = !!ownerDecl && ts.isClassLike(ownerDecl);
                        // A class declaration is only proof of a runtime accessor when the
                        // accessor itself has an implementation. `.d.ts` declarations and
                        // `declare class` only promise the shape; the runtime base may use a data
                        // property. An abstract class can still contain a concrete getter/setter,
                        // so class abstractness alone is not a reason to downgrade.
                        const ownerHasImplementation = ownerIsClass
                            && !ownerDecl.getSourceFile().isDeclarationFile
                            && !hasModifier(ownerDecl, ts.SyntaxKind.DeclareKeyword)
                            && (isAutoAccessor(accessor) || !!accessor.body);
                        const owner = ownerDecl && ownerDecl.name
                            ? ownerDecl.name.getText()
                            : (ownerIsClass ? 'the base class' : 'the base type');
                        // Never suggest `IValue.prototype` / `the base class.prototype`: use the
                        // expression after `extends`, which is a runtime value.
                        const baseExpr = extendsExpressionText(enclosingClass(node));
                        const receiverBase = baseExpr
                            || (ownerHasImplementation && ownerDecl && ownerDecl.name ? owner : null);
                        const receiverExprText = receiverBase
                            ? (/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(receiverBase) ? receiverBase : `(${receiverBase})`)
                            : null;
                        const receiver = receiverExprText
                            ? (isStatic ? receiverExprText : `${receiverExprText}.prototype`)
                            : null;
                        const receiverText = receiver || 'the base prototype';
                        const kind = isStatic ? 'static accessor' : 'accessor';
                        let message;
                        let suggestion;
                        if (role === 'read' || role === 'call') {
                            message = `\`${accessText}\` ${role === 'call' ? 'reads and calls' : 'reads'} the ${kind} of ${owner}.`
                                + ` The base getter would run with \`${receiverText}\` as \`this\` and may return undefined.`;
                            suggestion = receiver
                                ? `use Reflect.get(${receiver}, '${name}', this)${role === 'call' ? ' and call the result with this' : ''}`
                                : '';
                        } else if (role === 'write') {
                            message = `\`${accessText}\` writes the ${kind} of ${owner}.`
                                + ` It compiles to \`this.${name} = ...\`${isStatic ? ' (with the class as `this`)' : ''},`
                                + ' which re-enters this override or bypasses the base setter.';
                            suggestion = receiver ? `use Reflect.set(${receiver}, '${name}', value, this)` : '';
                        } else {
                            message = `\`${accessText}\` reads and writes the ${kind} of ${owner}.`
                                + ' It compiles to receiver-less property access, so the base getter/setter runs with the wrong `this`.';
                            suggestion = receiver
                                ? `use Reflect.get(${receiver}, '${name}', this) and Reflect.set(${receiver}, '${name}', value, this)`
                                : '';
                        }
                        if (ownerHasImplementation) {
                            addDiagnostic(sf, node, 'super-accessor', message, suggestion);
                        } else {
                            // A declaration without an implementation does not prove the runtime
                            // accessor exists; keep it as a warning, like an interface signature.
                            const action = role === 'write' ? 'writing' : role === 'readwrite' ? 'reading or writing' : 'reading';
                            const ownerKind = ownerIsClass ? 'a declaration without a runtime implementation' : 'a type, not a runtime class';
                            addWarning(sf, node, 'super-accessor',
                                `\`${accessText}\` resolves to an accessor declared in ${owner}, which is ${ownerKind}. The runtime base may implement it as a data property; if it really is a getter/setter, ${action} it through \`super\` is unsafe. Verify manually.`,
                                suggestion);
                        }
                    } else if (declarations.some((d) => ts.isPropertySignature(d))) {
                        // A mixin base exposed only through an interface gives us a property
                        // signature: it may be implemented as a getter at runtime, so it cannot be
                        // checked statically. Warn instead of silently ignoring it.
                        addWarning(sf, node, 'super-accessor',
                            `\`${accessText}\` resolves to an interface property signature; the checker cannot tell whether the runtime base implements it as an accessor. If it does, reading it through \`super\` is unsafe. Verify manually.`,
                            '');
                    }
                }
            }
            ts.forEachChild(node, visit);
        })(sf);
    }

    // -------------------------------------------------- spread & array destructuring
    const typeOf = (node) => { try { return checker.getTypeAtLocation(node); } catch (e) { return null; } };
    // A generic parameter is not `any`: `T extends string` has all the hazards of `string`.
    // Resolve its base constraint (recursively) before classifying; an unconstrained parameter
    // stays a TypeParameter and is skipped by isAnyLike.
    const resolveType = (t) => {
        let cur = t;
        const seen = new Set();
        while (cur && (cur.flags & ts.TypeFlags.TypeParameter) && !seen.has(cur)) {
            seen.add(cur);
            let constraint = null;
            try {
                constraint = checker.getBaseConstraintOfType(cur);
            } catch (e) {
                constraint = null;
            }
            if (!constraint) break;
            cur = constraint;
        }
        return cur;
    };
    const isAnyLike = (t) => !t || (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.TypeParameter)) !== 0;
    const baseTypesOf = (t) => {
        if (!t || !t.symbol) return [];
        try { return checker.getBaseTypes(t) || []; } catch (e) { return []; }
    };
    const isDefaultLibSymbol = (sym) => (sym.declarations || [])
        .some((d) => program.isSourceFileDefaultLibrary(d.getSourceFile()));
    const matchesHierarchy = (t, predicate, seen = new Set()) => {
        if (!t || seen.has(t)) return false;
        seen.add(t);
        if (predicate(t)) return true;
        return baseTypesOf(t).some((base) => matchesHierarchy(base, predicate, seen));
    };
    const isArrayType = (t) => {
        if (!t) return false;
        if (checker.isArrayType(t) || checker.isTupleType(t)) return true;
        if (t.isUnion && t.isUnion()) {
            return t.types.every((x) => isArrayType(x) || (x.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)) !== 0);
        }
        // A branded array (`number[] & { __brand }`) is still a real array at runtime.
        if (t.isIntersection && t.isIntersection()) {
            return t.types.some((x) => isArrayType(x));
        }
        // `checker.isArrayType()` is only true for `Array` itself; an `Array` subclass is still
        // a real array at runtime and `[].concat()` spreads it correctly.
        return matchesHierarchy(t, (x) => checker.isArrayType(x) || checker.isTupleType(x));
    };
    const hasLength = (t) => !!t && !!checker.getPropertyOfType(t, 'length');

    // Only report iterables whose type is *definitely* a non-array at compile time (Set, Map,
    // iterators, generators, string, typed arrays). A generic `Iterable<T>` is deliberately NOT
    // reported: it may well be backed by an array at runtime (`stashes()` returns
    // `Object.entries()`), and for this rule a false negative is preferable to a false positive.
    //
    // The check resolves the declaration (and its bases) against the TypeScript default library
    // instead of matching the type name. Matching the name treated every `class FooArray extends
    // Array` as a typed array, and missed typed-array subclasses whose name does not end in
    // `Array`.
    const KNOWN_NON_ARRAY_ITERABLES = new Set([
        'Set', 'ReadonlySet', 'Map', 'ReadonlyMap', 'WeakSet', 'WeakMap',
        'Iterator', 'IterableIterator', 'Generator',
        'AsyncIterator', 'AsyncIterableIterator',
        'ArrayIterator', 'MapIterator', 'SetIterator', 'StringIterator',
        'String',
        // Typed arrays. Their subclasses resolve to one of these through their base chain.
        'Int8Array', 'Uint8Array', 'Uint8ClampedArray',
        'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array',
        'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array',
    ]);
    const isPrimitiveString = (t) => {
        if (!t) return false;
        if (t.isUnion && t.isUnion()) return t.types.some((x) => isPrimitiveString(x));
        // A branded string (`string & { __brand }`) is still a primitive string at runtime.
        if (t.isIntersection && t.isIntersection()) return t.types.some((x) => isPrimitiveString(x));
        return (t.flags & ts.TypeFlags.StringLike) !== 0;
    };
    function isKnownNonArrayIterable (t) {
        if (!t) return false;
        if (t.isUnion && t.isUnion()) return t.types.some((x) => isKnownNonArrayIterable(x));
        if (t.isIntersection && t.isIntersection()) return t.types.some((x) => isKnownNonArrayIterable(x));
        if (isPrimitiveString(t)) return true;
        return matchesHierarchy(t, (x) => {
            const sym = x.symbol;
            return !!sym && KNOWN_NON_ARRAY_ITERABLES.has(sym.name) && isDefaultLibSymbol(sym);
        });
    }
    const typeText = (node) => {
        const t = typeOf(node);
        return t ? checker.typeToString(t, node, ts.TypeFormatFlags.NoTruncation) : '?';
    };
    // `const [a, ...rest] = x` compiles the rest to a slice, not to iteration. A slice of a
    // typed array/string returns the same type, so the rest is not the array its TS type says.
    const patternHasRest = (pattern) => {
        if (ts.isArrayBindingPattern(pattern)) return pattern.elements.some((e) => ts.isBindingElement(e) && !!e.dotDotDotToken);
        if (ts.isArrayLiteralExpression(pattern)) return pattern.elements.some((e) => ts.isSpreadElement(e));
        return false;
    };

    for (const sf of program.getSourceFiles()) {
        if (!inEngine(sf)) continue;
        (function visit (node) {
            if (ts.isSpreadElement(node)) {
                const t = resolveType(typeOf(node.expression));
                const parent = node.parent;
                if (ts.isArrayLiteralExpression(parent)) {
                    if (!isAnyLike(t) && !isArrayType(t) && isKnownNonArrayIterable(t)) {
                        addDiagnostic(sf, node, 'array-spread',
                            `\`[...${node.expression.getText().slice(0, 50)}]\` is compiled to \`[].concat(...)\`, which keeps a ${typeText(node.expression)} as a single element.`,
                            'use Array.from(...)');
                    }
                } else if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) {
                    // A `super(...)` / `super.f(...)` call always prepends `this`
                    // (`[this].concat(x)`), so even a sole spread must be a real array. A `new`
                    // expression is different: Babel emits `_construct(Ctor, x)`, which accepts
                    // array-like arguments, so `new super.Factory(...u8)` must not be treated as a
                    // super call.
                    const isSuperCall = ts.isCallExpression(parent) && (() => {
                        const callee = unwrapExpression(parent.expression);
                        if (callee.kind === ts.SyntaxKind.SuperKeyword) return true;
                        return (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee))
                            && callee.expression.kind === ts.SyntaxKind.SuperKeyword;
                    })();
                    // Babel only emits `f.apply(_, x)` for a normal call whose spread is the
                    // *only* argument; everywhere else it builds a real array (`[a].concat(x)`),
                    // which spreads only real arrays.
                    const isSoleArgument = parent.arguments.length === 1 && parent.arguments[0] === node;
                    if (isSuperCall || !isSoleArgument) {
                        if (!isAnyLike(t) && !isArrayType(t) && isKnownNonArrayIterable(t)) {
                            addDiagnostic(sf, node, 'call-spread',
                                isSuperCall
                                    ? `\`${parent.expression.getText()}(...${node.expression.getText().slice(0, 40)})\` is compiled to \`[this].concat(...)\`; only real arrays (or \`arguments\`) are spread, so a ${typeText(node.expression)} is passed as a single argument.`
                                    : `\`f(..., ${node.expression.getText().slice(0, 40)})\` has other arguments, so Babel builds \`[a].concat(x)\` / \`x.concat(...)\`; only real arrays are spread, and a ${typeText(node.expression)} is passed as a single argument (or has no \`concat\`).`,
                                'use Array.from(...) first');
                        }
                    } else if (!isAnyLike(t) && !isArrayType(t) && isKnownNonArrayIterable(t)
                        && (!hasLength(t) || isPrimitiveString(t))) {
                        // `apply` needs an object with a `length`; a primitive string has `length`
                        // but CreateListFromArrayLike rejects it with a TypeError.
                        addDiagnostic(sf, node, 'call-spread',
                            `\`f(...${node.expression.getText().slice(0, 50)})\` is compiled to \`f.apply(_, ...)\`, which drops a ${typeText(node.expression)}${isPrimitiveString(t) ? ' (a primitive string is not a valid `apply` argument)' : ' (no length)'}.`,
                            'use Array.from(...) first');
                    }
                }
            }
            if (ts.isVariableDeclaration(node) && ts.isArrayBindingPattern(node.name) && node.initializer) {
                const t = resolveType(typeOf(node.initializer));
                const hasRest = patternHasRest(node.name);
                if (!isAnyLike(t) && !isArrayType(t) && isKnownNonArrayIterable(t) && (hasRest || !hasLength(t))) {
                    addDiagnostic(sf, node, 'array-destructure',
                        hasRest
                            ? `array rest destructuring of ${typeText(node.initializer)} is compiled to \`.slice(...)\`; the rest is still a ${typeText(node.initializer)}, not an array.`
                            : `array destructuring of ${typeText(node.initializer)} is compiled to index access and yields undefined.`,
                        'use Array.from(...) first');
                }
            }
            if (ts.isBinaryExpression(node)
                && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
                && ts.isArrayLiteralExpression(node.left)) {
                const t = resolveType(typeOf(node.right));
                const hasRest = patternHasRest(node.left);
                if (!isAnyLike(t) && !isArrayType(t) && isKnownNonArrayIterable(t) && (hasRest || !hasLength(t))) {
                    addDiagnostic(sf, node, 'array-destructure',
                        hasRest
                            ? `array rest destructuring of ${typeText(node.right)} is compiled to \`.slice(...)\`; the rest is still a ${typeText(node.right)}, not an array.`
                            : `array destructuring of ${typeText(node.right)} is compiled to index access and yields undefined.`,
                        'use Array.from(...) first');
                }
            }
            ts.forEachChild(node, visit);
        })(sf);
    }

    const errors = diagnostics.filter((d) => d.severity !== 'warning');
    const warnings = diagnostics.filter((d) => d.severity === 'warning');
    const sortKey = (d) => `${d.file}:${String(d.line).padStart(6, '0')}`;
    errors.sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
    warnings.sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
    return { errors, warnings };
}

function main () {
    const verbose = process.argv.includes('--verbose');
    const { errors, warnings } = analyze();

    for (const d of [...errors, ...warnings]) {
        const tag = d.severity === 'warning' ? 'warning' : 'error';
        console.log(`${d.file}:${d.line}  ${tag}  [${d.rule}]`);
        console.log(`    ${d.message}`);
        if (d.suggestion) console.log(`    hint: ${d.suggestion}`);
        if (verbose) console.log(`    code: ${d.text}`);
        if (d.rule in RULES && verbose) console.log(`    rule: ${RULES[d.rule]}`);
    }

    if (errors.length > 0) {
        console.error(`\ncheck-babel-loose: ${errors.length} error(s), ${warnings.length} warning(s).`);
        console.error('The engine is built with babel `loose` mode; these patterns silently change semantics.');
        console.error('See docs/contribution/babel-loose.md.');
        process.exit(1);
    }

    console.log(`check-babel-loose: ok (${warnings.length} warning(s)).`);
}

if (require.main === module) {
    main();
}

module.exports = { analyze };
