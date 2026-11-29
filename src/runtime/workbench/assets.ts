import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const workbenchBrandImages = ['x-agent-mascot.png', 'x-agent-icon.png', 'x-agent-working.gif'] as const;

export const workbenchHtml = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="light">
    <title>X-Agent · 工作台</title>
    <link rel="icon" type="image/png" href="/assets/x-agent-icon.png">
    <link rel="stylesheet" href="/app.css">
  </head>
  <body>
    <div id="root"></div>
    <noscript>请启用 JavaScript 以使用 X-Agent 工作台。</noscript>
    <script type="module" src="/app.js"></script>
  </body>
</html>`;

export async function bundleWorkbench(): Promise<Buffer> {
  const { build } = await import('esbuild');
  const iconNotices = await readFile(new URL('../../../AGENT-ICON-NOTICES.txt', import.meta.url), 'utf8');
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('./main.tsx', import.meta.url))],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['chrome105', 'firefox115', 'safari16'],
    minify: true,
    jsx: 'automatic',
    legalComments: 'inline',
    banner: { js: `/*!\n${iconNotices}\n*/` },
    define: { 'process.env.NODE_ENV': '"production"' },
    write: false,
  });
  return Buffer.from(outputFiles[0].contents);
}

let developmentBundle: Promise<Buffer> | undefined;

/** Source runs build once on demand. Compiled Hosts read the packaged files. */
export async function readWorkbenchAsset(file: 'app.js' | 'app.css' | (typeof workbenchBrandImages)[number]): Promise<Buffer> {
  if (!import.meta.url.endsWith('.ts')) return readFile(new URL(`./browser/${file}`, import.meta.url));
  if (file === 'app.css') {
    const stylesheets = ['styles.css', 'task-chat.css', 'worker-transcript.css'];
    const styles = await Promise.all(stylesheets.map(name => readFile(new URL(name, import.meta.url), 'utf8')));
    return Buffer.from(styles.join('\n'));
  }
  if (file !== 'app.js') return readFile(new URL(`./brand/${file}`, import.meta.url));
  developmentBundle ??= bundleWorkbench().catch((error: unknown) => {
    developmentBundle = undefined;
    throw error;
  });
  return developmentBundle;
}
