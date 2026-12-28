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
 * Type classification is based on resolved declarations. Arrays with the default
 * iterator spread correctly, while typed arrays cannot be expanded by `concat`. See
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
    'super-call': 'call `super` methods directly and specialize their types at the call or destination',
    'array-spread': 'array spread uses `concat` in a loose build; use Array.from(x) to preserve iteration',
    'call-spread': 'call and constructor spread use array-like access or `concat`; use Array.from(x) to preserve iteration',
    'array-destructure': 'array destructuring uses index access and `slice`; use Array.from(x) to preserve iteration',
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
    const propertyName = (node) => {
        const computed = ts.isComputedPropertyName(node);
        if (computed) node = node.expression;
        if ((!computed && ts.isIdentifier(node)) || ts.isStringLiteralLike(node)) return node.text;
        if (ts.isNumericLiteral(node)) return String(Number(node.text));
        return null;
    };
    const superAccess = (n) => {
        if (ts.isPropertyAccessExpression(n) && n.expression.kind === SUPER) {
            return { name: n.name.text, symbolNode: n.name };
        }
        if (ts.isElementAccessExpression(n) && n.expression.kind === SUPER) {
            const key = n.argumentExpression;
            if (ts.isStringLiteralLike(key) || ts.isNumericLiteral(key)) {
                return { name: propertyName(key), symbolNode: key };
            }
        }
        return null;
    };
    const hasModifier = (node, kind) => !!(node.modifiers
        && node.modifiers.some((m) => m.kind === kind));
    const hasStaticModifier = (node) => hasModifier(node, ts.SyntaxKind.StaticKeyword);
    const isAutoAccessor = (decl) => ts.isPropertyDeclaration(decl)
        && hasModifier(decl, ts.SyntaxKind.AccessorKeyword);
    const isAccessorDecl = (decl) => ts.isGetAccessorDeclaration(decl)
        || ts.isSetAccessorDeclaration(decl)
        || isAutoAccessor(decl);
    const hasAccessorImplementation = (decl) => ts.isClassLike(decl.parent)
        && !decl.getSourceFile().isDeclarationFile
        && !(decl.flags & ts.NodeFlags.Ambient)
        && !hasModifier(decl, ts.SyntaxKind.AbstractKeyword)
        && (isAutoAccessor(decl) || !!decl.body);
    const enclosingClassMember = (node) => {
        for (let p = node.parent; p; p = p.parent) {
            if (p.parent && ts.isClassLike(p.parent)) return ts.isClassElement(p) ? p : null;
            if (ts.isFunctionLike(p) && !ts.isArrowFunction(p)) break;
        }
        return null;
    };
    const skipParentheses = (node) => {
        while (ts.isParenthesizedExpression(node)) node = node.expression;
        return node;
    };
    // ccbuild sets skipBuiltinTransformers. Babel sees these wrappers and its loose class
    // transform can lose the super receiver or emit a stray type argument.
    const isTypeWrapper = (node) => ts.isNonNullExpression(node)
        || ts.isAsExpression(node)
        || ts.isTypeAssertionExpression(node)
        || ts.isSatisfiesExpression(node)
        || ts.isExpressionWithTypeArguments(node);
    const unwrapExpression = (node) => {
        node = skipParentheses(node);
        while (isTypeWrapper(node)) node = skipParentheses(node.expression);
        return node;
    };
    const isSuperCallee = (node) => node.kind === SUPER
        || ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && node.expression.kind === SUPER);
    const superSymbol = (node, access) => checker.getSymbolAtLocation(access.symbolNode)
        || checker.getPropertyOfType(checker.getTypeAtLocation(node.expression), access.name);

    function reflectSuggestion (node, classMember, isStatic, name, role) {
        const heritage = classMember?.parent.heritageClauses?.find((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword);
        const base = heritage?.types[0]?.expression;
        const method = role === 'write' ? 'Reflect.set' : role === 'readwrite' ? 'Reflect.get and Reflect.set' : 'Reflect.get';
        // Re-evaluating an extends expression may create a different class or repeat side effects.
        const reference = base && skipParentheses(base);
        const binding = reference && ts.isIdentifier(reference) && checker.getSymbolAtLocation(reference);
        if (!binding || checker.resolveName(reference.text, node, ts.SymbolFlags.Value, false) !== binding) {
            return `capture the base class once and use ${method} with the original receiver`;
        }
        const receiver = isStatic ? reference.getText() : `${reference.getText()}.prototype`;
        const key = JSON.stringify(name);
        const get = `Reflect.get(${receiver}, ${key}, this)`;
        const set = `Reflect.set(${receiver}, ${key}, value, this)`;
        if (role === 'write') return `use ${set}`;
        if (role === 'readwrite') return `use ${get} and ${set}`;
        return `use ${get}${role === 'call' ? ' and call the result with this' : ''}`;
    }

    function useRole (n) {
        while (n.parent && (ts.isParenthesizedExpression(n.parent) || isTypeWrapper(n.parent))) n = n.parent;
        const p = n.parent;
        if (!p) return 'read';
        if (ts.isAssignmentExpression(p) && p.left === n) return p.operatorToken.kind === ts.SyntaxKind.EqualsToken ? 'write' : 'readwrite';
        if ((ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p))
            && (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken)) return 'readwrite';
        if (ts.isCallExpression(p) && p.expression === n) return 'call';
        return 'read';
    }

    // Resolve the property symbol instead of walking the class hierarchy by hand: the symbol
    // already points at the base declaration (through mixins and interfaces too), and tells us
    // whether it is an accessor and whether it is static.
    for (const sf of program.getSourceFiles()) {
        if (!inEngine(sf)) continue;
        (function visit (node) {
            if (ts.isCallExpression(node)) {
                const callee = skipParentheses(node.expression);
                if (isTypeWrapper(callee)) {
                    const unwrapped = unwrapExpression(callee);
                    if (isSuperCallee(unwrapped)) {
                        const member = superAccess(unwrapped);
                        const symbol = member && superSymbol(unwrapped, member);
                        // The accessor diagnostic supplies the Reflect fix for this call as well.
                        if (!symbol?.declarations?.some((decl) => isAccessorDecl(decl) && hasAccessorImplementation(decl))) {
                            addDiagnostic(sf, node, 'super-call',
                                'A TypeScript wrapper around the super callee can lose the receiver or leave invalid JavaScript in the loose build.',
                                'call the super method directly and apply any type assertion to its result');
                        }
                    }
                }
            } else if (ts.isExpressionWithTypeArguments(node) && isSuperCallee(unwrapExpression(node)) && useRole(node) !== 'call') {
                addDiagnostic(sf, node, 'super-call',
                    'A super member used as a value can retain its instantiation type arguments in the loose JavaScript.',
                    'read the super member directly and annotate the variable or destination with the specialized type');
            }
            const access = superAccess(node);
            if (access) {
                const name = access.name;
                const role = useRole(node);
                const accessText = node.getText();
                const classMember = enclosingClassMember(node);
                const isStatic = !!classMember && (hasStaticModifier(classMember) || ts.isClassStaticBlockDeclaration(classMember));
                const isWrite = role === 'write' || role === 'readwrite';
                const localSetter = isWrite && classMember?.parent.members.find((decl) =>
                    (ts.isSetAccessorDeclaration(decl) || isAutoAccessor(decl)) && hasAccessorImplementation(decl)
                    && hasStaticModifier(decl) === isStatic && propertyName(decl.name) === name);
                const sym = superSymbol(node, access);
                if (localSetter) {
                    addDiagnostic(sf, node, 'super-accessor',
                        `Writing through \`${accessText}\` writes to \`this\` in a loose build and invokes the same-named setter in this class${localSetter === classMember ? ' recursively' : ''}.`,
                        reflectSuggestion(node, classMember, isStatic, name, role));
                } else if (!sym) {
                    // An `any`-typed base (e.g. a native binding) is unchecked by design, like
                    // the other rules; only warn when the base itself could be resolved.
                    const baseType = checker.getTypeAtLocation(node.expression);
                    const baseIsAny = !baseType
                        || (baseType.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) !== 0;
                    if (!baseIsAny) {
                        addWarning(sf, node, 'super-accessor',
                            `\`${accessText}\` could not be resolved; if the base declares an accessor, verify it manually.`,
                            '');
                    }
                } else {
                    const declarations = sym.declarations || [];
                    const accessors = declarations.filter(isAccessorDecl);
                    const accessor = accessors.find(hasAccessorImplementation) || accessors[0];
                    if (accessor) {
                        const ownerDecl = accessor.parent;
                        const ownerIsClass = ts.isClassLike(ownerDecl);
                        const owner = ownerDecl && ownerDecl.name
                            ? ownerDecl.name.getText()
                            : (ownerIsClass ? 'the base class' : 'the base type');
                        const kind = isStatic ? 'static accessor' : 'accessor';
                        const suggestion = reflectSuggestion(node, classMember, isStatic, name, role);
                        let message;
                        if (role === 'read' || role === 'call') {
                            message = `\`${accessText}\` ${role === 'call' ? 'reads and calls' : 'reads'} the ${kind} of ${owner}.`
                                + ` The base getter would run with ${isStatic ? 'the base class' : 'the base prototype'} as \`this\`.`;
                        } else if (role === 'write') {
                            message = `\`${accessText}\` writes the ${kind} of ${owner}.`
                                + ' The loose build writes to `this` and can bypass the base setter.';
                        } else {
                            message = `\`${accessText}\` reads and writes the ${kind} of ${owner}.`
                                + ' The loose build reads from the base and writes to `this`.';
                        }
                        if (hasAccessorImplementation(accessor)) {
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
                            `\`${accessText}\` resolves to an interface property signature; verify whether the runtime base implements it as an accessor.`,
                            '');
                    }
                }
            }
            ts.forEachChild(node, visit);
        })(sf);
    }

    // -------------------------------------------------- spread & array destructuring
    const typeOf = (node) => node && checker.getTypeAtLocation(node);
    const isAnyLike = (t) => !t || (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.TypeParameter)) !== 0;
    const isDefaultLib = (decl) => program.isSourceFileDefaultLibrary(decl.getSourceFile());
    const hasLength = (t) => !!checker.getPropertyOfType(t, 'length');

    function resolveType (t) {
        const seen = new Set();
        while (t && (t.flags & ts.TypeFlags.TypeParameter) && !seen.has(t)) {
            seen.add(t);
            const constraint = checker.getBaseConstraintOfType(t);
            if (!constraint) break;
            t = constraint;
        }
        return t;
    }

    function typeAlternatives (t) {
        t = resolveType(t);
        if (isAnyLike(t)) return [];
        return t.isUnion() ? t.types.flatMap(typeAlternatives) : [t];
    }

    function matchesHierarchy (t, predicate, seen = new Set()) {
        t = resolveType(t);
        if (isAnyLike(t) || seen.has(t)) return false;
        seen.add(t);
        if (predicate(t)) return true;
        if (t.isIntersection()) return t.types.some((part) => matchesHierarchy(part, predicate, seen));
        // Generic class/interface instances carry the ClassOrInterface flags on their target.
        const target = t.target || t;
        return !!(target.objectFlags & ts.ObjectFlags.ClassOrInterface)
            && checker.getBaseTypes(t).some((base) => matchesHierarchy(base, predicate, seen));
    }

    const isArrayType = (t) => matchesHierarchy(t, (part) => checker.isArrayType(part) || checker.isTupleType(part));
    const isPrimitiveString = (t) => matchesHierarchy(t, (part) => !!(part.flags & ts.TypeFlags.StringLike));
    const isClassType = (t) => t.symbol?.valueDeclaration && ts.isClassLike(t.symbol.valueDeclaration);

    // An unconstrained Iterable may be backed by an array. Recognize known non-array types
    // through their declarations, and examine local constructions when the type is structural.
    const KNOWN_NON_ARRAY_ITERABLES = new Set([
        'Set', 'ReadonlySet', 'Map', 'ReadonlyMap', 'WeakSet', 'WeakMap',
        'Iterator', 'IterableIterator', 'Generator',
        'AsyncIterator', 'AsyncIterableIterator',
        'ArrayIterator', 'MapIterator', 'SetIterator', 'StringIterator',
        'String',
        'Int8Array', 'Uint8Array', 'Uint8ClampedArray',
        'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array',
        'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array',
    ]);
    const isKnownNonArrayIterable = (t) => isPrimitiveString(t) || matchesHierarchy(t, (part) =>
        !!part.symbol && KNOWN_NON_ARRAY_ITERABLES.has(part.symbol.name) && part.symbol.declarations?.some(isDefaultLib));

    const globalSymbol = checker.resolveName('Symbol', undefined, ts.SymbolFlags.Value, false);
    const symbolConstructor = globalSymbol?.valueDeclaration && checker.getTypeOfSymbolAtLocation(globalSymbol, globalSymbol.valueDeclaration);
    const wellKnownKeys = new Map(['iterator', 'isConcatSpreadable', 'species'].map((name) => {
        const symbol = symbolConstructor && checker.getPropertyOfType(symbolConstructor, name);
        const type = symbol?.valueDeclaration && checker.getTypeOfSymbolAtLocation(symbol, symbol.valueDeclaration);
        return [name, type?.escapedName];
    }));
    const wellKnownProperty = (t, name) => checker.getPropertiesOfType(t).find((prop) => prop.escapedName === wellKnownKeys.get(name));

    const customMember = (decl) => !isDefaultLib(decl) && !(decl.flags & ts.NodeFlags.Ambient)
        && ((ts.isMethodDeclaration(decl) && !!decl.body) || (ts.isGetAccessorDeclaration(decl) && !!decl.body)
            || (ts.isPropertyDeclaration(decl) && !!decl.initializer) || ts.isPropertyAssignment(decl));
    const hasCustomIterator = (t) => wellKnownProperty(t, 'iterator')?.declarations?.some(customMember);

    function memberValue (decl) {
        if (ts.isPropertyDeclaration(decl) || ts.isPropertyAssignment(decl)) return decl.initializer;
        if (ts.isGetAccessorDeclaration(decl) && decl.body?.statements.length === 1
            && ts.isReturnStatement(decl.body.statements[0])) return decl.body.statements[0].expression;
        return undefined;
    }

    const concatWritesByScope = new WeakMap();

    function prototypeConcatWrites (scope) {
        const cached = concatWritesByScope.get(scope);
        if (cached) return cached;
        const writes = new Map();
        concatWritesByScope.set(scope, writes);
        const concatKey = wellKnownKeys.get('isConcatSpreadable');
        if (!concatKey) return writes;
        for (const statement of scope.statements) {
            if (!ts.isExpressionStatement(statement)) continue;
            const assignment = unwrapExpression(statement.expression);
            if (!ts.isBinaryExpression(assignment) || assignment.operatorToken.kind !== ts.SyntaxKind.EqualsToken) continue;
            const target = unwrapExpression(assignment.left);
            if (!ts.isElementAccessExpression(target) || typeOf(target.argumentExpression)?.escapedName !== concatKey) continue;
            const prototype = unwrapExpression(target.expression);
            if (!ts.isPropertyAccessExpression(prototype) || prototype.name.text !== 'prototype') continue;
            const symbol = typeOf(prototype.expression)?.symbol;
            if (!symbol) continue;
            const assignments = writes.get(symbol) || [];
            assignments.push({ end: statement.end, disabled: unwrapExpression(assignment.right).kind === ts.SyntaxKind.FalseKeyword });
            writes.set(symbol, assignments);
        }
        return writes;
    }

    function visibleConcatWrite (symbol, use) {
        // Only consider direct statements in enclosing blocks. For a class imported from
        // another module, its declaring module's top-level statements run before normal use.
        for (let scope = use.parent; scope; scope = scope.parent) {
            if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
            const write = prototypeConcatWrites(scope).get(symbol)?.findLast((entry) => entry.end <= use.pos);
            if (write) return write;
        }
        const owner = symbol.valueDeclaration?.getSourceFile();
        if (owner && owner !== use.getSourceFile() && !owner.isDeclarationFile) {
            return prototypeConcatWrites(owner).get(symbol)?.at(-1);
        }
        return undefined;
    }

    function optsOutOfConcat (t, use) {
        const declared = wellKnownProperty(t, 'isConcatSpreadable')?.declarations?.map(memberValue).find(Boolean);
        if (declared) return unwrapExpression(declared).kind === ts.SyntaxKind.FalseKeyword;
        let write;
        matchesHierarchy(t, (part) => {
            write = part.symbol && visibleConcatWrite(part.symbol, use);
            return !!write;
        });
        return write?.disabled === true;
    }

    function usesSubclassSlice (t) {
        if (checker.getPropertyOfType(t, 'slice')?.declarations?.some(customMember)) return true;
        if (t.isIntersection()) return t.types.some((part) => usesSubclassSlice(resolveType(part)));
        if (!isClassType(t) || !isArrayType(t)) return false;
        // The default Array species getter returns the derived constructor. A subclass can
        // opt back in to ordinary arrays by explicitly returning the built-in Array.
        const constructorType = checker.getTypeOfSymbolAtLocation(t.symbol, t.symbol.valueDeclaration);
        const species = wellKnownProperty(constructorType, 'species');
        const value = species?.declarations?.map(memberValue).find(Boolean);
        if (!value) return true;
        const expression = unwrapExpression(value);
        return !ts.isIdentifier(expression) || !checker.getSymbolAtLocation(expression)?.declarations?.some(isDefaultLib)
            || expression.text !== 'Array';
    }

    function isConstructedNonArrayIterable (expression, seen = new Set()) {
        if (!expression || seen.has(expression)) return false;
        seen.add(expression);
        expression = unwrapExpression(expression);
        if (ts.isIdentifier(expression)) {
            const declaration = checker.getSymbolAtLocation(expression)?.valueDeclaration;
            return declaration && ts.isVariableDeclaration(declaration) && !!(declaration.parent.flags & ts.NodeFlags.Const)
                && isConstructedNonArrayIterable(declaration.initializer, seen);
        }
        if (!ts.isNewExpression(expression)) return false;
        const t = typeOf(expression);
        if (isArrayType(t) || !isClassType(t) || !wellKnownProperty(t, 'iterator')) return false;
        const declaration = t.symbol.valueDeclaration;
        // An ambient or inherited constructor may return a different object. An explicit
        // constructor in a local class can also replace the instance by returning a value.
        return !(declaration.flags & ts.NodeFlags.Ambient)
            && !declaration.heritageClauses?.some((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword)
            && !declaration.members.some((member) => ts.isConstructorDeclaration(member)
                && member.body && ts.forEachChild(member.body, returnsValue));
    }

    function returnsValue (node) {
        if (ts.isReturnStatement(node)) return !!node.expression;
        if (ts.isFunctionLike(node) || ts.isClassLike(node)) return false;
        return ts.forEachChild(node, returnsValue);
    }

    function spreadRisk (t, expression, concat) {
        if (isArrayType(t)) {
            if (hasCustomIterator(t)) return 'the build skips the custom array iterator';
            if (concat && optsOutOfConcat(t, expression)) return 'the array opts out of concat spreading';
            return null;
        }
        if (!isKnownNonArrayIterable(t) && !isConstructedNonArrayIterable(expression)) return null;
        if (concat) return 'concat cannot expand the iterable into elements';
        if (isPrimitiveString(t)) return 'a primitive string is invalid as an array-like argument list';
        if (!hasLength(t)) return 'the iterable has no length for array-like expansion';
        return null;
    }

    function destructureRisk (t, hasRest, expression) {
        if (isArrayType(t)) {
            if (hasCustomIterator(t)) return 'the build skips the custom array iterator';
            if (hasRest && usesSubclassSlice(t)) return 'the array uses a custom slice or Array species';
            return null;
        }
        if (!isKnownNonArrayIterable(t) && !isConstructedNonArrayIterable(expression)) return null;
        if (hasRest) return 'slice can return a non-array or throw instead of collecting the remaining elements';
        if (!hasLength(t)) return 'index access skips iteration and can yield undefined';
        return null;
    }

    const getPropertyType = (t, key, location) => {
        const member = checker.getPropertyOfType(t, key);
        return member && checker.getTypeOfSymbolAtLocation(member, location);
    };
    const returnTypes = (t) => t ? checker.getSignaturesOfType(t, ts.SignatureKind.Call).map((signature) => signature.getReturnType()) : [];

    function iterationTypes (t, location) {
        const indexed = checker.getIndexTypeOfType(t, ts.IndexKind.Number);
        if (indexed) return [indexed];
        const method = wellKnownProperty(t, 'iterator');
        if (!method) return [];
        const iterators = returnTypes(checker.getTypeOfSymbolAtLocation(method, location));
        return iterators.flatMap((iterator) => returnTypes(getPropertyType(iterator, 'next', location)))
            .flatMap(typeAlternatives)
            .filter((result) => {
                const done = getPropertyType(result, 'done', location);
                return !(done?.flags & ts.TypeFlags.BooleanLiteral) || done.intrinsicName !== 'true';
            })
            .flatMap((result) => typeAlternatives(getPropertyType(result, 'value', location)));
    }

    // For bindings, TypeScript already gives the pattern its input type. Assignment patterns
    // have the type of their targets instead, so follow the enclosing pattern to the source.
    // null means an ordinary expression, while [] means an assignment with no known input type.
    function assignmentInputs (node) {
        const parent = node.parent;
        if (!parent) return null;
        if (ts.isParenthesizedExpression(parent)) return assignmentInputs(parent);
        if (ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
            const enclosing = assignmentInputs(parent);
            const rhs = typeAlternatives(typeOf(parent.right));
            if (!enclosing?.length) return rhs;
            const defined = enclosing.filter((t) => !(t.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Void)));
            return defined.length === enclosing.length ? defined : [...defined, ...rhs];
        }
        if (ts.isForOfStatement(parent) && parent.initializer === node) {
            return typeAlternatives(typeOf(parent.expression)).flatMap((t) => iterationTypes(t, node)).flatMap(typeAlternatives);
        }
        if (ts.isArrayLiteralExpression(parent)) {
            const index = String(parent.elements.indexOf(node));
            return assignmentInputs(parent)?.flatMap((t) => {
                const element = getPropertyType(t, index, node);
                return element ? typeAlternatives(element) : iterationTypes(t, node).flatMap(typeAlternatives);
            }) ?? null;
        }
        if (ts.isPropertyAssignment(parent) && parent.initializer === node) {
            const key = propertyName(parent.name);
            return assignmentInputs(parent.parent)?.flatMap((t) => key === null ? []
                : typeAlternatives(getPropertyType(t, key, node) || checker.getIndexTypeOfType(t, ts.IndexKind.String))) ?? null;
        }
        return null;
    }

    function checkDestructure (sf, node, inputs, expression) {
        const hasRest = node.elements.some((element) =>
            ts.isSpreadElement(element) || (ts.isBindingElement(element) && !!element.dotDotDotToken));
        for (const t of inputs) {
            const risk = destructureRisk(t, hasRest, expression);
            if (!risk) continue;
            const action = hasRest ? 'Array rest destructuring' : 'Array destructuring';
            addDiagnostic(sf, node, 'array-destructure',
                action + ' of ' + checker.typeToString(t) + ' is unsafe in a loose build: ' + risk + '.',
                'use Array.from(...) on the input before destructuring');
            return;
        }
    }

    for (const sf of program.getSourceFiles()) {
        if (!inEngine(sf)) continue;
        (function visit (node) {
            if (ts.isSpreadElement(node)) {
                const parent = node.parent;
                const inArray = ts.isArrayLiteralExpression(parent) && assignmentInputs(parent) === null;
                const inCall = ts.isCallExpression(parent) || ts.isNewExpression(parent);
                const callee = inCall && skipParentheses(parent.expression);
                const wrappedSuper = ts.isCallExpression(parent) && isTypeWrapper(callee) && isSuperCallee(unwrapExpression(callee));
                if (inArray || (inCall && !wrappedSuper)) {
                    const isSuperCall = ts.isCallExpression(parent) && isSuperCallee(callee);
                    const concat = inArray || isSuperCall || parent.arguments.length > 1;
                    const inputs = typeAlternatives(typeOf(node.expression));
                    for (const t of inputs) {
                        const risk = spreadRisk(t, node.expression, concat);
                        if (!risk) continue;
                        const operation = concat ? 'concat' : ts.isNewExpression(parent) ? 'the constructor helper' : 'apply';
                        addDiagnostic(sf, node, inArray ? 'array-spread' : 'call-spread',
                            'Spreading ' + checker.typeToString(t) + ' via ' + operation + ' is unsafe: ' + risk + '.',
                            'use Array.from(...) before spreading');
                        break;
                    }
                }
            } else if (ts.isArrayBindingPattern(node)) {
                checkDestructure(sf, node, typeAlternatives(typeOf(node)), node.parent.initializer);
            } else if (ts.isArrayLiteralExpression(node)) {
                const inputs = assignmentInputs(node);
                if (inputs) {
                    const parent = node.parent;
                    const source = ts.isBinaryExpression(parent) && parent.left === node ? parent.right : undefined;
                    checkDestructure(sf, node, inputs, source);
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
