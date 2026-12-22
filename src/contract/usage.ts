import type * as TS from "typescript";

const SIMPLE_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;

export interface UsageResult {
  byKey: Map<string, string[]>;
  files: string[];
}

export class UsageScanError extends Error {}

async function loadTypeScript(): Promise<typeof TS> {
  try {
    const mod = (await import("typescript")) as unknown as { default?: typeof TS } & typeof TS;
    return mod.default ?? mod;
  } catch {
    throw new UsageScanError('Scanning needs the TypeScript compiler. Install it in your project: npm install --save-dev typescript');
  }
}

export async function scanUsage(files: string[], typesFile: string, typeToKey: Map<string, string>): Promise<UsageResult> {
  const ts = await loadTypeScript();
  const program = ts.createProgram({
    rootNames: [...files, typesFile],
    options: {
      noEmit: true,
      strict: true,
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      allowImportingTsExtensions: true,
      skipLibCheck: true,
      types: [],
    },
  });
  const checker = program.getTypeChecker();
  const typesSource = program.getSourceFile(typesFile);
  if (!typesSource) throw new UsageScanError(`Could not read the types file ${typesFile}`);
  const isTypesFile = (sf: TS.SourceFile) => sf.fileName === typesSource.fileName;

  const found = new Map<string, Set<string>>();
  const record = (key: string, path: string) => {
    let set = found.get(key);
    if (!set) found.set(key, (set = new Set()));
    set.add(path);
  };

  const pathOf = (decl: TS.Declaration): { key: string; path: string } | null => {
    if (!ts.isPropertySignature(decl) || decl.getSourceFile() !== typesSource) return null;
    const segments: string[] = [];
    let node: TS.Node = decl;
    for (;;) {
      if (ts.isPropertySignature(node)) {
        const name = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : null;
        // Path syntax can't express this name, so count the parent as used.
        if (name === null || !SIMPLE_NAME.test(name) || name === "__proto__" || name === "constructor" || name === "prototype") segments.length = 0;
        else segments.unshift(`.${name}`);
      } else if (ts.isArrayTypeNode(node)) {
        segments.unshift("[*]");
      } else if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
        const key = typeToKey.get(node.name.text);
        return key ? { key, path: `$${segments.join("")}` } : null;
      } else if (ts.isSourceFile(node)) {
        return null;
      }
      node = node.parent;
    }
  };

  const recordSymbol = (symbol: TS.Symbol | undefined) => {
    for (const decl of symbol?.declarations ?? []) {
      const hit = pathOf(decl);
      if (hit) record(hit.key, hit.path);
    }
  };

  const readFurther = (node: TS.Expression): boolean => {
    let child: TS.Node = node;
    let p: TS.Node = node.parent;
    while (ts.isParenthesizedExpression(p) || ts.isNonNullExpression(p)) {
      child = p;
      p = p.parent;
    }
    if (ts.isPropertyAccessExpression(p) && p.expression === child) {
      const sym = checker.getSymbolAtLocation(p.name);
      if (sym?.declarations?.some((d) => d.getSourceFile() === typesSource)) return true;
      return ARRAY_ITERATION.has(p.name.text) && isArrayLike(node);
    }
    if (ts.isElementAccessExpression(p) && p.expression === child) {
      return ts.isStringLiteralLike(p.argumentExpression) || readFurther(p);
    }
    if (ts.isVariableDeclaration(p) && p.initializer === child && ts.isObjectBindingPattern(p.name)) {
      return !p.name.elements.some((e) => e.dotDotDotToken);
    }
    return false;
  };
  const isArrayLike = (node: TS.Expression) => checker.isArrayType(checker.getNonNullableType(checker.getTypeAtLocation(node)));

  const visit = (node: TS.Node): void => {
    if (ts.isPropertyAccessExpression(node)) {
      if (!readFurther(node)) recordSymbol(checker.getSymbolAtLocation(node.name));
    } else if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
      if (!readFurther(node)) {
        const objType = checker.getNonNullableType(checker.getTypeAtLocation(node.expression));
        recordSymbol(objType.getProperty(node.argumentExpression.text));
      }
    } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const nested = ts.isObjectBindingPattern(node.name) && !node.name.elements.some((e) => e.dotDotDotToken);
      const nameNode = nested ? node.propertyName : (node.propertyName ?? node.name);
      const name = nameNode && (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode)) ? nameNode.text : null;
      if (name && !nested) {
        const parentType = checker.getNonNullableType(checker.getTypeAtLocation(node.parent));
        recordSymbol(parentType.getProperty(name));
      }
    } else if (ts.isShorthandPropertyAssignment(node) && ts.isObjectLiteralExpression(node.parent) && ts.isBinaryExpression(node.parent.parent)) {
      recordSymbol(checker.getShorthandAssignmentValueSymbol(node));
    }
    ts.forEachChild(node, visit);
  };

  const scanned: string[] = [];
  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile || isTypesFile(sf) || sf.fileName.includes("/node_modules/")) continue;
    scanned.push(sf.fileName);
    visit(sf);
  }

  const byKey = new Map<string, string[]>();
  for (const [key, set] of found) {
    const paths = [...set].sort();
    byKey.set(key, paths.filter((p) => !paths.some((q) => q !== p && (p.startsWith(`${q}.`) || p.startsWith(`${q}[`)))));
  }
  return { byKey, files: scanned };
}

const ARRAY_ITERATION = new Set(["map", "forEach", "filter", "find", "findLast", "some", "every", "flatMap", "reduce", "at"]);
