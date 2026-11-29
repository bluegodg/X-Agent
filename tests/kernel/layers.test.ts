import { readFileSync, readdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '../..');
const kernel = resolve(root, 'src/kernel');
const flows = resolve(root, 'src/runtime/flows');
const files = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? files(resolve(directory, entry.name))
      : entry.name.endsWith('.ts')
        ? [resolve(directory, entry.name)]
        : [],
  );
function violations(file: string, content: string): string[] {
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true);
  const errors: string[] = [];
  const isKernel = relative(kernel, file).startsWith('..') === false;
  const area = relative(kernel, file).split(/[\\/]/)[0];
  const checkImport = (specifier: string) => {
    if (isKernel) {
      if (!specifier.startsWith('.')) errors.push(`external dependency ${specifier}`);
      else {
        const target = resolve(dirname(file), specifier);
        if (relative(kernel, target).startsWith('..')) errors.push(`dependency escapes kernel: ${specifier}`);
        const targetArea = relative(kernel, target).split(/[\\/]/)[0];
        if (area === 'tasks' && ['execution', 'memory'].includes(targetArea))
          errors.push(`T reaches into ${targetArea}`);
        if (area === 'execution' && ['tasks', 'memory'].includes(targetArea))
          errors.push(`D reaches into ${targetArea}`);
        if (area === 'memory' && ['tasks', 'execution'].includes(targetArea))
          errors.push(`Memory reaches into ${targetArea}`);
      }
    } else if (
      /(?:^|\/)(?:application|http)(?:\.js|\/)|(?:^|\/)storage\/store\.js|(?:^|\/)host\//.test(specifier)
    ) {
      errors.push(`flow imports old application or transport: ${specifier}`);
    }
  };
  const walk = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      checkImport(node.moduleSpecifier.text);
    if (ts.isCallExpression(node)) {
      if (
        node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require')
      ) {
        const argument = node.arguments[0];
        if (argument && ts.isStringLiteral(argument)) checkImport(argument.text);
        else if (isKernel) errors.push('dynamic dependency cannot be checked');
      }
      if (
        isKernel &&
        ts.isPropertyAccessExpression(node.expression) &&
        ['put', 'collection', 'repository', 'exec', 'prepare', 'queryRaw'].includes(node.expression.name.text)
      )
        errors.push(`untyped collection or database access: ${node.expression.name.text}`);
    }
    if (
      isKernel &&
      ts.isTypeReferenceNode(node) &&
      node.typeName.getText(source) === 'Repository' &&
      node.typeArguments?.some((argument) => argument.getText(source) === 'Entity')
    )
      errors.push('kernel repository must own a concrete domain type');
    ts.forEachChild(node, walk);
  };
  walk(source);
  return errors;
}

describe('new core dependency direction', () => {
  it('keeps kernel independent of Node, SDKs, HTTP, SQLite and old prototype code', () => {
    const found = files(kernel).flatMap((file) =>
      violations(file, readFileSync(file, 'utf8')).map((error) => `${relative(root, file)}: ${error}`),
    );
    expect(found).toEqual([]);
  });
  it('keeps runtime business flows away from old Application, Store and HTTP handlers', () => {
    expect(files(flows).flatMap((file) => violations(file, readFileSync(file, 'utf8')))).toEqual([]);
  });
  it('rejects type-only escapes, dynamic SDK imports and generic collection mutation', () => {
    const file = resolve(kernel, 'tasks/example.ts');
    expect(violations(file, "import type { DatabaseSync } from 'node:sqlite';")).toHaveLength(1);
    expect(violations(file, "const sdk = await import('@earendil-works/pi-coding-agent');")).toHaveLength(1);
    expect(violations(file, "store.put('tasks', id, task); store.repository('inputs');")).toHaveLength(2);
    expect(violations(file, "import { Application } from '../../application.js';")).toHaveLength(1);
    expect(
      violations(file, "import type { AssignmentExecution } from '../execution/index.js';"),
    ).toHaveLength(1);
    expect(
      violations(resolve(flows, 'example.ts'), "import { Store } from '../../storage/store.js';"),
    ).toHaveLength(1);
  });
});
