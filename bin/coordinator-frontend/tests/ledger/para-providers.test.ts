import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { resolveParaModalState } from '@/lib/paraModalState';

const ROOT = resolve(__dirname, '../..');
const requireFromRoot = createRequire(resolve(ROOT, 'package.json'));

function parseSemver(version: string): [number, number, number] {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) throw new Error(`Unsupported semver version: ${version}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function cmpSemver(a: [number, number, number], b: [number, number, number]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function satisfiesSimpleRange(version: string, range: string): boolean {
  const v = parseSemver(version);
  return range.split('||').some((branch) => {
    const tokens = branch.trim().split(/\s+/).filter(Boolean);
    return tokens.every((token) => {
      if (token.startsWith('>=')) return cmpSemver(v, parseSemver(token.slice(2))) >= 0;
      if (token.startsWith('<')) return cmpSemver(v, parseSemver(token.slice(1))) < 0;
      if (token.startsWith('^')) {
        const base = parseSemver(token.slice(1));
        const upper: [number, number, number] = base[0] > 0 ? [base[0] + 1, 0, 0] : [0, base[1] + 1, 0];
        return cmpSemver(v, base) >= 0 && cmpSemver(v, upper) < 0;
      }
      return cmpSemver(v, parseSemver(token)) === 0;
    });
  });
}

function inspectProvidersAst(filePath: string) {
  const text = readFileSync(filePath, 'utf8');
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let hasStylesImport = false;
  let hasDynamicParaImport = false;
  let waitForReadyExpr: string | null = null;
  let hasDisableEmbeddedModalTrue = false;

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (node.moduleSpecifier.text === '@getpara/react-sdk-lite/styles.css') {
        hasStylesImport = true;
      }
    }
    if (
      ts.isCallExpression(node)
      && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments.length === 1
      && ts.isStringLiteral(node.arguments[0])
      && node.arguments[0].text === '@getpara/react-sdk-lite'
    ) {
      hasDynamicParaImport = true;
    }
    if (ts.isJsxOpeningElement(node) && ts.isIdentifier(node.tagName) && node.tagName.text === 'ParaProvider') {
      for (const attr of node.attributes.properties) {
        if (!ts.isJsxAttribute(attr) || !ts.isIdentifier(attr.name)) continue;
        if (attr.name.text === 'waitForReady' && attr.initializer && ts.isJsxExpression(attr.initializer)) {
          waitForReadyExpr = attr.initializer.expression?.getText(sf) ?? null;
        }
        if (
          attr.name.text === 'config'
          && attr.initializer
          && ts.isJsxExpression(attr.initializer)
          && attr.initializer.expression
          && ts.isObjectLiteralExpression(attr.initializer.expression)
        ) {
          for (const prop of attr.initializer.expression.properties) {
            if (
              ts.isPropertyAssignment(prop)
              && ts.isIdentifier(prop.name)
              && prop.name.text === 'disableEmbeddedModal'
              && prop.initializer.kind === ts.SyntaxKind.TrueKeyword
            ) {
              hasDisableEmbeddedModalTrue = true;
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { hasStylesImport, hasDynamicParaImport, waitForReadyExpr, hasDisableEmbeddedModalTrue };
}

describe('Para 3.32 provider and lockfile contract', () => {
  it('imports @getpara/react-sdk-lite/styles.css with modal utility classes', () => {
    const ast = inspectProvidersAst(resolve(ROOT, 'src/components/Providers.tsx'));
    expect(ast.hasStylesImport).toBe(true);
    const cssPath = requireFromRoot.resolve('@getpara/react-sdk-lite/styles.css');
    const css = readFileSync(cssPath, 'utf8');
    expect(css).toContain('.para\\:fixed');
    expect(css).toContain('--para-color-background');
  });

  it('never blocks the app on waitForReady and disables the duplicate embedded modal', () => {
    const ast = inspectProvidersAst(resolve(ROOT, 'src/components/Providers.tsx'));
    expect(ast.waitForReadyExpr).toBe('false');
    expect(ast.hasDisableEmbeddedModalTrue).toBe(true);
    expect(ast.hasDynamicParaImport).toBe(false);
  });

  it('handles pending, error, and ready states without latching or unmounting the modal', () => {
    expect(resolveParaModalState({ paraModalOpen: false, isReady: false, error: null })).toEqual({ action: 'idle' });
    expect(resolveParaModalState({ paraModalOpen: true, isReady: false, error: null })).toEqual({ action: 'pending' });
    expect(resolveParaModalState({ paraModalOpen: true, isReady: false, error: new Error('bad key') })).toEqual({
      action: 'error',
      message: 'bad key',
    });
    expect(resolveParaModalState({ paraModalOpen: true, isReady: false, error: new Error('') })).toEqual({
      action: 'error',
      message: 'initialization failed',
    });
    // Once ready, keep ParaModal mounted even when closed so Para's exit/reset runs.
    expect(resolveParaModalState({ paraModalOpen: false, isReady: true, error: null })).toEqual({ action: 'render' });
    expect(resolveParaModalState({ paraModalOpen: true, isReady: true, error: null })).toEqual({ action: 'render' });
  });

  it('keeps single aligned OpenTelemetry packages satisfying peer ranges and drops unused packages', () => {
    const lock = JSON.parse(readFileSync(resolve(ROOT, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, { version?: string; peerDependencies?: Record<string, string> }>;
    };
    const keys = Object.keys(lock.packages);
    const otelApiKeys = keys.filter((k) => /(?:^|\/)node_modules\/@opentelemetry\/api$/.test(k));
    const otelCoreKeys = keys.filter((k) => /(?:^|\/)node_modules\/@opentelemetry\/core$/.test(k));
    const otelResourceKeys = keys.filter((k) => /(?:^|\/)node_modules\/@opentelemetry\/resources$/.test(k));

    expect(otelApiKeys).toEqual(['node_modules/@opentelemetry/api']);
    expect(otelCoreKeys).toHaveLength(1);
    expect(otelResourceKeys).toHaveLength(1);

    const apiVersion = lock.packages[otelApiKeys[0]]?.version;
    expect(apiVersion).toBeDefined();
    expect(satisfiesSimpleRange(apiVersion!, '>=1.9.0 <1.10.0')).toBe(true);

    const peerMismatches: string[] = [];
    for (const [pkgKey, meta] of Object.entries(lock.packages)) {
      if (!pkgKey.includes('@opentelemetry/')) continue;
      const range = meta.peerDependencies?.['@opentelemetry/api'];
      if (range && !satisfiesSimpleRange(apiVersion!, range)) {
        peerMismatches.push(`${pkgKey}@${meta.version} requires @opentelemetry/api ${range}`);
      }
    }
    expect(peerMismatches).toEqual([]);

    expect(keys.filter((k) => /(?:^|\/)node_modules\/@farcaster\/miniapp-sdk$/.test(k))).toEqual([]);
    expect(keys.filter((k) => /(?:^|\/)node_modules\/@miden-sdk\/para-react$/.test(k))).toEqual([]);
  });
});
