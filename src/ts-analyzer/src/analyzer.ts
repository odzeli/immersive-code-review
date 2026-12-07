/*
 * Decision rationale: Per-line ClusterChanges facts for TypeScript/Angular
 *
 * What: For each changed line of each changed .ts file (old and new side) computes the container (innermost
 *   type or method), the enclosing method, definitions whose span intersects the line, and uses on the line that
 *   resolve (via the type checker) to definitions in files of the changeset (set D).
 *
 * Why: The C# side follows the paper through Roslyn; Angular code needs the same facts so one clustering core
 *   (in the .NET tool) partitions both languages. The output contract mirrors ClusterChanges.Model.LineFacts.
 *
 * Decision: One ts.Program per nearest tsconfig.json with only the changed files as roots; imports pull in the
 *   rest. Bare package imports fall back to the user's repository node_modules, because worktrees have none.
 *   Keys are "<new-side path>#<declaration path>" (old paths mapped through renames), so they are stable across
 *   versions without a signature fallback. TS mapping of the paper's kinds: classes/interfaces/enums/type aliases
 *   = types; class properties, interface property signatures, enum members and constructor parameter properties
 *   = fields; methods, method signatures, constructors, accessors, functions = methods; variables = fields
 *   (module level) or locals. Methods/accessors/top-level functions and function-valued properties are the
 *   "method (or property)" containers for SameEnclosingMethod.
 *   Object-literal keys count as uses of the contextual type's property (like FindReferences does).
 *
 * Consequences:
 *   - Definition spans include directly attached comments/JSDoc; whitespace-only lines are flagged (blank) so
 *     the core attaches them to the neighbouring region. Lines are also flagged trivia (no code token) and import
 *     (import / export-from declaration); the core uses these only to mark weak relations.
 *   - Angular templates (.html) and decorator metadata strings are not analyzed.
 *   - Without node_modules, expressions typed by external packages stay unresolved and only lose relations.
 *   - Uses TypeScript 6.x: TypeScript 7 (native) has no JS Compiler API.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

export interface FileRequest {
  oldPath: string | null;
  newPath: string | null;
  oldLines: number[];
  newLines: number[];
}

export interface AnalysisRequest {
  oldRoot: string;
  newRoot: string;
  repoRoot: string;
  files: FileRequest[];
  changedOldPaths: string[];
  changedNewPaths: string[];
}

export interface LineFacts {
  line: number;
  container: string | null;
  containerKind: 'method' | 'type' | 'file';
  enclosingMethod: string | null;
  defs: string[];
  uses: string[];
  blank: boolean;
  trivia: boolean;
  import: boolean;
}

export interface FileFacts {
  oldPath: string | null;
  newPath: string | null;
  old: LineFacts[];
  new: LineFacts[];
}

export interface AnalysisResult {
  files: FileFacts[];
  diagnostics: string[];
}

const caseInsensitive = !ts.sys.useCaseSensitiveFileNames;
const normKey = (p: string) => (caseInsensitive ? p.toLowerCase() : p);

export function analyze(request: AnalysisRequest): AnalysisResult {
  const diagnostics: string[] = [];
  const renames = new Map<string, string>();
  for (const f of request.files) {
    if (f.oldPath && f.newPath) {
      renames.set(normKey(f.oldPath), f.newPath);
    }
  }

  const oldSide = new Side(request.oldRoot, request.changedOldPaths, request.repoRoot, (rel) => renames.get(normKey(rel)) ?? rel, diagnostics);
  const newSide = new Side(request.newRoot, request.changedNewPaths, request.repoRoot, (rel) => rel, diagnostics);

  const files = request.files.map((f) => ({
    oldPath: f.oldPath,
    newPath: f.newPath,
    old: f.oldPath ? oldSide.facts(f.oldPath, f.oldLines) : [],
    new: f.newPath ? newSide.facts(f.newPath, f.newLines) : [],
  }));
  return { files, diagnostics };
}

interface Span {
  start: number;
  end: number;
}

interface ContainerInfo extends Span {
  key: string;
  kind: 'method' | 'type';
}

interface DefInfo extends Span {
  key: string;
}

interface FileIndex {
  keyByDecl: Map<ts.Node, string>;
  defs: DefInfo[];
  containers: ContainerInfo[];
}

class Side {
  private readonly changed: Set<string>;
  private readonly programByFile = new Map<string, ts.Program>();
  private readonly indexes = new WeakMap<ts.SourceFile, FileIndex>();

  constructor(
    private readonly root: string,
    changedPaths: string[],
    private readonly repoRoot: string,
    private readonly canonicalPath: (rel: string) => string,
    private readonly diagnostics: string[],
  ) {
    this.changed = new Set(changedPaths.map(normKey));
    const groups = new Map<string, string[]>();
    for (const rel of changedPaths) {
      const full = path.join(root, rel);
      if (!fs.existsSync(full)) {
        continue;
      }
      const config = findConfig(path.dirname(full), root) ?? '';
      const list = groups.get(config) ?? [];
      list.push(full);
      groups.set(config, list);
    }

    for (const [config, files] of groups) {
      const program = this.createProgram(config, files);
      for (const f of files) {
        this.programByFile.set(normKey(this.rel(f)), program);
      }
    }
  }

  facts(relPath: string, lines: number[]): LineFacts[] {
    const program = this.programByFile.get(normKey(relPath));
    if (!program || lines.length === 0) {
      return [];
    }
    const sf = program.getSourceFile(path.join(this.root, relPath));
    if (!sf) {
      this.diagnostics.push(`TS: ${relPath} is not part of its program.`);
      return [];
    }

    const checker = program.getTypeChecker();
    const index = this.index(sf, checker);
    const lineStarts = sf.getLineStarts();
    const wanted = [...new Set(lines)].filter((l) => l >= 1 && l <= lineStarts.length).sort((a, b) => a - b);
    if (wanted.length === 0) {
      return [];
    }

    const probes = new Map<number, Probe>(wanted.map((l) => [l, probeFor(sf, lineStarts, l)]));
    const uses = this.collectUses(sf, checker, probes, lineStarts);
    const tokens = codeTokenSpans(sf);
    const imports = importSpans(sf);

    return wanted.map((line) => {
      const probe = probes.get(line)!;
      const inside = index.containers.filter((c) => intersects(probe, c)).sort((a, b) => a.end - a.start - (b.end - b.start));
      const container = inside[0];
      const method = inside.find((c) => c.kind === 'method');
      const defs = [...new Set(index.defs.filter((d) => intersects(probe, d)).map((d) => d.key))];
      return {
        line,
        container: container?.key ?? null,
        containerKind: container?.kind ?? 'file',
        enclosingMethod: method?.key ?? null,
        defs,
        uses: [...(uses.get(line) ?? [])],
        blank: probe.point,
        trivia: probe.point || !tokens.some((t) => intersects(probe, t)),
        import: !probe.point && imports.some((s) => intersects(probe, s)),
      };
    });
  }

  private rel(fullPath: string): string {
    return path.relative(this.root, fullPath).replace(/\\/g, '/');
  }

  private createProgram(configPath: string, rootNames: string[]): ts.Program {
    let options: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      experimentalDecorators: true,
    };
    if (configPath) {
      const read = ts.readConfigFile(configPath, ts.sys.readFile);
      if (read.error) {
        this.diagnostics.push(`TS: cannot read ${this.rel(configPath)}: ${ts.flattenDiagnosticMessageText(read.error.messageText, ' ')}`);
      } else {
        const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(configPath), undefined, configPath);
        options = parsed.options;
      }
    }
    options = { ...options, noEmit: true, skipLibCheck: true, allowJs: false, ignoreDeprecations: '6.0', composite: false, incremental: false };

    const host = ts.createCompilerHost(options, true);
    const cache = ts.createModuleResolutionCache(host.getCurrentDirectory(), host.getCanonicalFileName, options);
    host.resolveModuleNameLiterals = (literals, containingFile, redirected, opts, _sf, _reused) =>
      literals.map((literal) => {
        const name = literal.text;
        let resolved = ts.resolveModuleName(name, containingFile, opts, host, cache, redirected).resolvedModule;
        if (!resolved && !name.startsWith('.') && this.repoRoot) {
          const mirrored = path.join(this.repoRoot, path.relative(this.root, containingFile));
          resolved = ts.resolveModuleName(name, mirrored, opts, ts.sys).resolvedModule;
        }
        return { resolvedModule: resolved };
      });

    return ts.createProgram({ rootNames, options, host });
  }

  private index(sf: ts.SourceFile, checker: ts.TypeChecker): FileIndex {
    const cached = this.indexes.get(sf);
    if (cached) {
      return cached;
    }

    const keyByDecl = new Map<ts.Node, string>();
    const defs: DefInfo[] = [];
    const containers: ContainerInfo[] = [];
    const index: FileIndex = { keyByDecl, defs, containers };
    this.indexes.set(sf, index);

    const filePath = this.canonicalPath(this.rel(sf.fileName));
    const seen = new Map<string, number>();
    const visit = (node: ts.Node) => {
      if (isDefinition(node)) {
        const base = declarationPath(node as ts.NamedDeclaration);
        if (base) {
          const n = seen.get(base) ?? 0;
          seen.set(base, n + 1);
          keyByDecl.set(node, `${filePath}#${base}${n > 0 ? `~${n}` : ''}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);

    for (const [decl] of keyByDecl) {
      const key = this.keyOfDeclaration(decl as ts.NamedDeclaration, checker);
      if (!key) {
        continue;
      }
      const span = definitionSpan(decl, sf);
      defs.push({ ...span, key });
      const kind = containerKind(decl);
      if (kind) {
        containers.push({ ...span, key, kind });
      }
    }

    return index;
  }

  /** Def key of a declaration: keyed through its symbol so merged declarations (get/set accessors) share one key. */
  private keyOfDeclaration(decl: ts.NamedDeclaration, checker: ts.TypeChecker): string | undefined {
    const symbol = (decl.name && checker.getSymbolAtLocation(decl.name)) || (decl as unknown as { symbol?: ts.Symbol }).symbol;
    return (symbol && this.keyOfSymbol(symbol, checker)) ?? this.index(decl.getSourceFile(), checker).keyByDecl.get(decl);
  }

  /** Def(u): the key of the symbol's definition when it lies in a changed file of this side, otherwise undefined (⊥). */
  keyOfSymbol(symbol: ts.Symbol, checker: ts.TypeChecker): string | undefined {
    const decl = symbol.declarations?.find((d) => isDefinition(d)) ?? symbol.valueDeclaration ?? symbol.declarations?.[0];
    if (!decl) {
      return undefined;
    }
    const sf = decl.getSourceFile();
    if (!this.changed.has(normKey(this.rel(sf.fileName)))) {
      return undefined;
    }
    return this.index(sf, checker).keyByDecl.get(decl);
  }

  private collectUses(sf: ts.SourceFile, checker: ts.TypeChecker, probes: Map<number, Probe>, lineStarts: readonly number[]): Map<number, Set<string>> {
    const result = new Map<number, Set<string>>();
    const lines = [...probes.keys()];
    const rangeStart = lineStarts[lines[0] - 1];
    const lastLine = lines[lines.length - 1];
    const rangeEnd = lastLine < lineStarts.length ? lineStarts[lastLine] : sf.end;

    const visit = (node: ts.Node) => {
      if (node.end < rangeStart || node.pos > rangeEnd) {
        return;
      }
      if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
        const start = node.getStart(sf);
        const line = sf.getLineAndCharacterOfPosition(start).line + 1;
        const probe = probes.get(line);
        if (probe && intersects(probe, { start, end: node.end })) {
          for (const symbol of useSymbols(node, checker)) {
            const key = this.keyOfSymbol(symbol, checker);
            if (key) {
              const set = result.get(line) ?? new Set<string>();
              set.add(key);
              result.set(line, set);
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return result;
  }
}

const tokenCache = new WeakMap<ts.SourceFile, Span[]>();

/** Spans of real code tokens (JSDoc and comments excluded): a line overlapping none of them is trivia. */
function codeTokenSpans(sf: ts.SourceFile): Span[] {
  const cached = tokenCache.get(sf);
  if (cached) {
    return cached;
  }
  const spans: Span[] = [];
  const visit = (node: ts.Node) => {
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) {
      return;
    }
    const children = node.getChildren(sf);
    if (children.length === 0) {
      const start = node.getStart(sf);
      if (node.kind !== ts.SyntaxKind.EndOfFileToken && node.end > start) {
        spans.push({ start, end: node.end });
      }
      return;
    }
    children.forEach(visit);
  };
  visit(sf);
  tokenCache.set(sf, spans);
  return spans;
}

/** import declarations, `import x = require()` and re-exports (`export … from`). */
function importSpans(sf: ts.SourceFile): Span[] {
  return sf.statements
    .filter((s) => ts.isImportDeclaration(s) || ts.isImportEqualsDeclaration(s) || (ts.isExportDeclaration(s) && !!s.moduleSpecifier))
    .map((s) => ({ start: s.getStart(sf), end: s.end }));
}

function findConfig(startDir: string, root: string): string | undefined {
  const rootFull = path.resolve(root);
  let dir = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(dir, 'tsconfig.json');
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    if (normKey(dir) === normKey(rootFull)) {
      return undefined;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

function isFunctionInitializer(node: ts.Node): boolean {
  const init = (node as ts.PropertyDeclaration | ts.VariableDeclaration).initializer;
  return !!init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init));
}

function isTopLevelVariable(decl: ts.VariableDeclaration): boolean {
  const statement = decl.parent?.parent;
  return !!statement && ts.isVariableStatement(statement) && (ts.isSourceFile(statement.parent) || ts.isModuleBlock(statement.parent));
}

function isParameterProperty(node: ts.Node): boolean {
  return ts.isParameter(node) && ts.isConstructorDeclaration(node.parent) && ts.getModifiers(node)?.some((m) =>
    m.kind === ts.SyntaxKind.PublicKeyword || m.kind === ts.SyntaxKind.PrivateKeyword ||
    m.kind === ts.SyntaxKind.ProtectedKeyword || m.kind === ts.SyntaxKind.ReadonlyKeyword) === true;
}

/** Paper, III-B1 mapped to TypeScript: types, fields, methods (incl. constructors) and local variables. */
function isDefinition(node: ts.Node): boolean {
  switch (node.kind) {
    case ts.SyntaxKind.ClassDeclaration:
    case ts.SyntaxKind.ClassExpression:
    case ts.SyntaxKind.FunctionDeclaration:
      return !!(node as ts.ClassDeclaration | ts.FunctionDeclaration).name;
    case ts.SyntaxKind.InterfaceDeclaration:
    case ts.SyntaxKind.TypeAliasDeclaration:
    case ts.SyntaxKind.EnumDeclaration:
    case ts.SyntaxKind.EnumMember:
    case ts.SyntaxKind.PropertyDeclaration:
    case ts.SyntaxKind.PropertySignature:
    case ts.SyntaxKind.MethodDeclaration:
    case ts.SyntaxKind.MethodSignature:
    case ts.SyntaxKind.Constructor:
    case ts.SyntaxKind.GetAccessor:
    case ts.SyntaxKind.SetAccessor:
      return true;
    case ts.SyntaxKind.VariableDeclaration:
    case ts.SyntaxKind.BindingElement:
      return ts.isIdentifier((node as ts.VariableDeclaration | ts.BindingElement).name);
    case ts.SyntaxKind.Parameter:
      return isParameterProperty(node);
    default:
      return false;
  }
}

function containerKind(node: ts.Node): 'method' | 'type' | undefined {
  switch (node.kind) {
    case ts.SyntaxKind.ClassDeclaration:
    case ts.SyntaxKind.ClassExpression:
    case ts.SyntaxKind.InterfaceDeclaration:
    case ts.SyntaxKind.TypeAliasDeclaration:
    case ts.SyntaxKind.EnumDeclaration:
      return 'type';
    case ts.SyntaxKind.MethodDeclaration:
    case ts.SyntaxKind.MethodSignature:
    case ts.SyntaxKind.Constructor:
    case ts.SyntaxKind.GetAccessor:
    case ts.SyntaxKind.SetAccessor:
      return 'method';
    case ts.SyntaxKind.FunctionDeclaration:
      return ts.isSourceFile(node.parent) || ts.isModuleBlock(node.parent) ? 'method' : undefined;
    case ts.SyntaxKind.PropertyDeclaration:
      return isFunctionInitializer(node) ? 'method' : undefined;
    case ts.SyntaxKind.VariableDeclaration:
      return isTopLevelVariable(node as ts.VariableDeclaration) && isFunctionInitializer(node) ? 'method' : undefined;
    default:
      return undefined;
  }
}

/** Whole declaration, extended up to directly attached comments / JSDoc; single-declaration variable statements include the keyword/modifiers. */
function definitionSpan(node: ts.Node, sf: ts.SourceFile): Span {
  let target = node;
  if (ts.isVariableDeclaration(node) && ts.isVariableDeclarationList(node.parent) && node.parent.declarations.length === 1 &&
      ts.isVariableStatement(node.parent.parent)) {
    target = node.parent.parent;
  }
  const start = target.getStart(sf);
  if (ts.isBindingElement(target) || ts.isVariableDeclaration(target)) {
    return { start, end: target.end };
  }
  const comments = ts.getLeadingCommentRanges(sf.text, target.pos);
  return { start: comments && comments.length > 0 ? Math.min(comments[0].pos, start) : start, end: target.end };
}

function nameText(node: ts.Node): string | undefined {
  if (ts.isConstructorDeclaration(node)) {
    return 'constructor';
  }
  const name = (node as ts.NamedDeclaration).name;
  if (!name) {
    return undefined;
  }
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  if (ts.isComputedPropertyName(name)) {
    return `[${name.expression.getText()}]`;
  }
  return undefined;
}

function isStatic(node: ts.Node): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword) ?? false);
}

/** Dotted path of named scopes from the file down to the declaration, e.g. "OrderService.place.total". */
function declarationPath(decl: ts.NamedDeclaration): string | undefined {
  const segments: string[] = [];
  let node: ts.Node | undefined = decl;
  while (node && !ts.isSourceFile(node)) {
    if (isDefinition(node) || ts.isModuleDeclaration(node)) {
      const name = nameText(node);
      if (name === undefined) {
        if (node === decl) {
          return undefined;
        }
      } else {
        const prefix = ts.isGetAccessor(node) ? 'get ' : ts.isSetAccessor(node) ? 'set ' : '';
        segments.unshift((isStatic(node) ? 'static ' : '') + prefix + name);
      }
    }
    node = node.parent;
  }
  return segments.join('.');
}

function isDeclarationName(id: ts.Node): boolean {
  const parent = id.parent as ts.NamedDeclaration;
  if (!parent || parent.name !== id) {
    return false;
  }
  return ts.isClassDeclaration(parent) || ts.isClassExpression(parent) || ts.isInterfaceDeclaration(parent) ||
    ts.isTypeAliasDeclaration(parent) || ts.isEnumDeclaration(parent) || ts.isEnumMember(parent) ||
    ts.isFunctionDeclaration(parent) || ts.isFunctionExpression(parent) || ts.isMethodDeclaration(parent) ||
    ts.isMethodSignature(parent) || ts.isPropertyDeclaration(parent) || ts.isPropertySignature(parent) ||
    ts.isGetAccessor(parent) || ts.isSetAccessor(parent) || ts.isVariableDeclaration(parent) ||
    ts.isParameter(parent) || ts.isBindingElement(parent) || ts.isTypeParameterDeclaration(parent) ||
    ts.isModuleDeclaration(parent) || ts.isNamespaceImport(parent) || ts.isImportEqualsDeclaration(parent);
}

function resolveAlias(symbol: ts.Symbol | undefined, checker: ts.TypeChecker): ts.Symbol | undefined {
  if (symbol && symbol.flags & ts.SymbolFlags.Alias) {
    try {
      return checker.getAliasedSymbol(symbol);
    } catch {
      return undefined;
    }
  }
  return symbol;
}

function contextualProperty(assignment: ts.ObjectLiteralElementLike, checker: ts.TypeChecker): ts.Symbol | undefined {
  const name = nameText(assignment);
  const type = ts.isObjectLiteralExpression(assignment.parent) ? checker.getContextualType(assignment.parent) : undefined;
  return name && type ? type.getProperty(name) : undefined;
}

/** Symbols referenced by an identifier occurrence (FindReferences-like). */
function useSymbols(id: ts.Identifier | ts.PrivateIdentifier, checker: ts.TypeChecker): ts.Symbol[] {
  const parent = id.parent;
  const found: (ts.Symbol | undefined)[] = [];
  if ((ts.isImportSpecifier(parent) || ts.isImportClause(parent)) && (parent.name === id || (ts.isImportSpecifier(parent) && parent.propertyName === id))) {
    found.push(resolveAlias(checker.getSymbolAtLocation(parent.name!), checker));
  } else if (ts.isExportSpecifier(parent)) {
    found.push(resolveAlias(checker.getExportSpecifierLocalTargetSymbol(parent), checker));
  } else if (ts.isShorthandPropertyAssignment(parent) && parent.name === id) {
    found.push(checker.getShorthandAssignmentValueSymbol(parent), contextualProperty(parent, checker));
  } else if (ts.isPropertyAssignment(parent) && parent.name === id) {
    found.push(contextualProperty(parent, checker));
  } else if (!isDeclarationName(id)) {
    found.push(resolveAlias(checker.getSymbolAtLocation(id), checker));
  }
  return found.filter((s): s is ts.Symbol => !!s);
}

interface Probe {
  start: number;
  end: number;
  point: boolean;
}

function probeFor(sf: ts.SourceFile, lineStarts: readonly number[], line: number): Probe {
  const lineStart = lineStarts[line - 1];
  let end = line < lineStarts.length ? lineStarts[line] : sf.text.length;
  let start = lineStart;
  while (start < end && /\s/.test(sf.text[start])) {
    start++;
  }
  while (end > start && /\s/.test(sf.text[end - 1])) {
    end--;
  }
  return start === end ? { start: lineStart, end: lineStart, point: true } : { start, end, point: false };
}

/** Same rule as the C# LineProbe: overlap for content lines, strict containment for blank lines. */
function intersects(probe: Probe, span: Span): boolean {
  return probe.point ? span.start < probe.start && probe.start < span.end : span.start < probe.end && probe.start < span.end;
}
