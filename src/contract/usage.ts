/**
 * "Which fields does my code actually read?", answered from the code itself.
 *
 * A lockfile entry's `consumedPaths` makes CI fail only on changes to fields
 * the project uses. Writing that list by hand is tedious and goes stale. But
 * code that reads an API through the generated types (readback-types.ts)
 * already tells the TypeScript compiler exactly which properties it touches.
 *
 * So we ask the compiler. For every property access in the project's files
 * (`data.current.temperature_2m`, `slides.map((s) => s.title)`,
 * `const { title } = video`, `video["title"]`), it resolves which declaration
 * the property comes from. When that declaration is inside the generated
 * types file, we walk up the generated type from that property to its
 * interface, which gives both the API (the interface name maps to a lockfile
 * key) and the JSON path ($.slideshow.slides[*].title).
 *
 * Only the deepest access is recorded: `data.current.temperature_2m` yields
 * $.current.temperature_2m, not also $.current. When an object is read and
 * then used whole (passed to a function, stored, spread), its path is
 * recorded as is, which marks the whole subtree as used: when the scanner
 * can't be sure, it errs towards "this matters".
 *
 * TypeScript is loaded only when this runs (it is a development dependency
 * of any project that has generated types to scan).
 */
import type * as TS from "typescript";

const SIMPLE_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;

export interface UsageResult {
  /** Lockfile key -> JSON paths the code reads, sorted. */
  byKey: Map<string, string[]>;
  /** Source files that were scanned. */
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

/**
 * Scan `files` (TypeScript sources) for reads of the types in `typesFile`.
 * `typeToKey` maps each generated type name (e.g. "OpenMeteoForecast") to its
 * lockfile key ("open-meteo-forecast").
 */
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

  /** From a property declared in the generated types, walk up to its interface. */
  const pathOf = (decl: TS.Declaration): { key: string; path: string } | null => {
    if (!ts.isPropertySignature(decl) || decl.getSourceFile() !== typesSource) return null;
    const segments: string[] = [];
    let node: TS.Node = decl;
    for (;;) {
      if (ts.isPropertySignature(node)) {
        const name = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : null;
        // A name the path syntax can't express: count the parent object as used instead.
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

  /** Is this access immediately read further (data.current.x), so only the deeper read counts? */
  const readFurther = (node: TS.Expression): boolean => {
    let child: TS.Node = node;
    let p: TS.Node = node.parent;
    while (ts.isParenthesizedExpression(p) || ts.isNonNullExpression(p)) {
      child = p;
      p = p.parent;
    }
    // A further read through a generated property (data.current -> .temperature_2m),
    // or an array method whose callback reads the elements (slides.map(s => s.title)),
    // is the deeper read. Anything else (`.length`, `.toString()`) uses this value.
    if (ts.isPropertyAccessExpression(p) && p.expression === child) {
      const sym = checker.getSymbolAtLocation(p.name);
      if (sym?.declarations?.some((d) => d.getSourceFile() === typesSource)) return true;
      return ARRAY_ITERATION.has(p.name.text) && isArrayLike(node);
    }
    // slides[0]: deeper only if that element is itself read further (slides[0].title).
    if (ts.isElementAccessExpression(p) && p.expression === child) {
      return ts.isStringLiteralLike(p.argumentExpression) || readFurther(p);
    }
    // const { a, b } = data.current: the binding elements record the deeper reads,
    // unless a `...rest` keeps the remainder of the object.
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
      // { author: { name } }: the inner pattern records the deeper read (unless it keeps a ...rest).
      const nested = ts.isObjectBindingPattern(node.name) && !node.name.elements.some((e) => e.dotDotDotToken);
      const nameNode = nested ? node.propertyName : (node.propertyName ?? node.name);
      const name = nameNode && (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode)) ? nameNode.text : null;
      if (name && !nested) {
        const parentType = checker.getNonNullableType(checker.getTypeAtLocation(node.parent));
        recordSymbol(parentType.getProperty(name));
      }
    } else if (ts.isShorthandPropertyAssignment(node) && ts.isObjectLiteralExpression(node.parent) && ts.isBinaryExpression(node.parent.parent)) {
      // ({ title } = video): destructuring assignment.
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

  // A path already covered by a shorter one adds nothing ($.a covers $.a.b).
  const byKey = new Map<string, string[]>();
  for (const [key, set] of found) {
    const paths = [...set].sort();
    byKey.set(key, paths.filter((p) => !paths.some((q) => q !== p && (p.startsWith(`${q}.`) || p.startsWith(`${q}[`)))));
  }
  return { byKey, files: scanned };
}

const ARRAY_ITERATION = new Set(["map", "forEach", "filter", "find", "findLast", "some", "every", "flatMap", "reduce", "at"]);
