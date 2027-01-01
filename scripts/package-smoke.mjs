/**
 * @fileoverview 公開予定の tarball を npm の通常ライフサイクルで作成し、隔離したプロジェクトで実行する。
 * ソースツリーではなくインストール済みの CLI から HTML / PDF / Marp と記法変換（別ファイルの dist/syntax-conversion.cjs を
 * 実行時に読み込む）、ファイルへの影響を確認する。
 * CI の時間を短くするため、ブラウザーを使う変換は2回（HTML、PDF と Marp の PDF の一括変換）にまとめ、ビルドは npm pack の
 * prepack の1回だけにする（CI ではこの後に `npm run test:run`でテストを実行し、ビルドを繰り返さない）。
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { findTestBrowser } from '../test/browser.mjs';

/** サブプロセスの出力と終了状態を待つ。 */
const execute = promisify(execFile);
/** `npm run test:package` が起動した npm 本体を使い、OS 固有の shim を避ける。 */
const npmCli = process.env.npm_execpath;
/** リポジトリの絶対パス。 */
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
/**
 * 実測約 12.4 MB（PlantUML エンジンを含む）に余裕を持たせた圧縮サイズ上限。
 * woff / ttf の重複フォント (build.mjs の stripLegacyFontFormats) が再び混入すると約 8 MB 増え、ここで検出する。
 */
const maxTarballBytes = 13 * 1024 * 1024;
/** 実測約 33.0 MB に対する展開サイズ上限（約 33.6 MB）。余裕は約 0.5 MB しかなく、依存を増やすときは上限か同梱物を見直す。 */
const maxUnpackedBytes = 32 * 1024 * 1024;

if (!npmCli) throw new Error('Run this script with npm run test:package.');

/**
 * npm の pack / install を実行する。失敗時は stdout / stderr をそのまま例外へ残す。
 * @param args - npm CLI の引数。
 * @param options - 作業ディレクトリと一時キャッシュの指定。
 * @returns stdout の文字列。
 */
async function runNpm(args, options) {
  const result = await execute(process.execPath, [npmCli, ...args], {
    cwd: options.cwd,
    env: { ...process.env, npm_config_cache: options.cache },
    timeout: 300_000,
    maxBuffer: 20 * 1024 * 1024,
  });
  return result.stdout;
}

/**
 * インストール済み CLI を Node から起動する。引数に任意の入力文字列を連結しない。
 * @param cli - tarball から導入した CLI の実パス。
 * @param args - CLI 引数。
 * @returns stdout の文字列。
 */
async function runCli(cli, args) {
  const result = await execute(process.execPath, [cli, ...args], {
    timeout: 120_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  return result.stdout;
}

/**
 * npm の --json 応答が単一 tarball のメタデータであることを検証する。
 * @param output - npm pack の JSON 応答。
 * @returns tarball のメタデータ。
 */
function parsePack(output) {
  // prepack が stdout にビルド完了行を出すため、最後の JSON 配列だけを読む。
  const start = output.lastIndexOf('\n[');
  const entries = JSON.parse(start < 0 ? output : output.slice(start + 1));
  assert.ok(Array.isArray(entries) && entries.length === 1, 'npm pack must return one package');
  return entries[0];
}

/**
 * 想定した配布ファイルとサイズを検査し、ソースやテストが漏れないことを確認する。
 * @param pack - npm pack が返すファイル一覧とサイズ。
 * @param metadata - リポジトリの package.json。
 */
function inspectPack(pack, metadata) {
  assert.equal(pack.name, metadata.name);
  assert.equal(pack.version, metadata.version);
  const files = new Set(pack.files.map((file) => file.path));
  for (const required of [
    'package.json', 'README.md', 'LICENSE.md', 'browsers.json',
    'dist/mve-convert.cjs', 'dist/api.cjs', 'dist/api.d.cts', 'dist/print-assets.css', 'dist/pele-render-worker.js', 'dist/plantuml-engine.js',
    'dist/markdown-fallback.js', 'dist/output-replacements.js', 'dist/docx-extract.js', 'dist/syntax-conversion.cjs',
    'dist/third-party-licenses/README.md',
    ...['viz-js', 'graphviz', 'expat', 'open-iconic', 'twemoji-graphics', 'apache-2.0'].map((name) => `dist/third-party-licenses/plantuml-core-components/${name}.txt`),
  ]) assert.ok(files.has(required), `missing package file: ${required}`);
  assert.ok([...files].some((file) => file.includes('/playwright-core@') && /LICENSE/i.test(file)),
    'Playwright license text is missing');
  assert.ok(![...files].some((file) => file.includes('/chromium-bidi@')),
    'the unsupported BiDi backend entered the distributed bundle');
  for (const file of files) {
    assert.ok(!/^(?:test|scripts|src|examples)\//.test(file) && !/\.(?:ts|map)$/.test(file),
      `source or test file leaked into tarball: ${file}`);
  }
  assert.ok(pack.size <= maxTarballBytes,
    `compressed tarball ${pack.size} exceeds ${maxTarballBytes} bytes`);
  assert.ok(pack.unpackedSize <= maxUnpackedBytes,
    `unpacked package ${pack.unpackedSize} exceeds ${maxUnpackedBytes} bytes`);
}

/**
 * 生成した一時領域だけを削除する。計算したパスが OS の temp 直下であることを確認する。
 * @param directory - mkdtemp が返した一時ディレクトリ。
 */
async function removeTemporaryDirectory(directory) {
  const relative = path.relative(path.resolve(tmpdir()), path.resolve(directory));
  assert.ok(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative), 'refusing to remove a path outside the temp directory');
  await rm(directory, { recursive: true, force: true });
}

/**
 * 消費者側へインストールされた実ファイルの合計バイト数を測る。
 * @param directory - 配布パッケージのディレクトリ。
 * @returns シンボリックリンクをたどらないファイルサイズ合計。
 */
async function installedFileBytes(directory) {
  let bytes = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) bytes += await installedFileBytes(file);
    else if (entry.isFile()) bytes += (await stat(file)).size;
  }
  return bytes;
}

/** tarball 生成、独立インストール、変換、後始末を順に実行する。 */
async function main() {
  const browser = findTestBrowser();
  assert.ok(browser && existsSync(browser), 'A Chromium/Edge/Chrome executable is required for package smoke tests');
  const metadata = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const temporary = await mkdtemp(path.join(tmpdir(), 'mve-package-smoke-'));
  const cache = path.join(temporary, 'npm-cache');
  try {
    // 実際の tarball のファイル一覧と容量を点検する。--dry-run での事前確認は、同じ prepack（ビルド）をもう1回走らせるだけで
    // 点検できる内容が同じため行わない（CI の時間を短くするため）。
    const packed = parsePack(await runNpm(['pack', '--json', '--pack-destination', temporary], { cwd: root, cache }));
    inspectPack(packed, metadata);

    const project = path.join(temporary, 'consumer');
    await mkdir(project);
    await writeFile(path.join(project, 'package.json'), '{"name":"mve-package-consumer","private":true}\n');
    const tarball = path.join(temporary, packed.filename);
    await runNpm(['install', '--ignore-scripts', '--no-audit', '--no-fund', tarball], { cwd: project, cache });
    const installed = path.join(project, 'node_modules', '@metrosoft', 'markdown-easy-converter');
    const installedMetadata = JSON.parse(await readFile(path.join(installed, 'package.json'), 'utf8'));
    assert.equal(installedMetadata.version, metadata.version);
    const shim = path.join(project, 'node_modules', '.bin',
      process.platform === 'win32' ? 'mve-convert.cmd' : 'mve-convert');
    assert.ok(existsSync(shim), 'npm did not install the mve-convert bin shim');
    assert.equal((await runNpm(['exec', '--offline', '--', 'mve-convert', '--version'],
      { cwd: project, cache })).trim(), metadata.version,
    'the installed mve-convert command did not start');
    assert.ok(!existsSync(path.join(project, 'node_modules', 'esbuild')),
      'a development dependency was installed in the consumer project');
    assert.ok(!existsSync(path.join(project, 'node_modules', 'playwright-core')),
      'playwright-core should be bundled rather than installed separately');
    // 導入先にはこのパッケージだけがある（依存を1つも導入しない）。下の変換は、消費者側の node_modules に頼らずに動くことの確認を兼ねる。
    assert.deepEqual((await readdir(path.join(project, 'node_modules'))).filter((name) => !name.startsWith('.')), ['@metrosoft'],
      'the consumer project must not install any runtime dependency');
    // 配布 CSS が woff2 だけを埋め込み、出力 HTML の容量を倍増させる woff / ttf を含まないことを直接確かめる。
    const printAssets = await readFile(path.join(installed, 'dist', 'print-assets.css'), 'utf8');
    assert.ok(printAssets.includes('data:font/woff2;'), 'print-assets.css embeds no woff2 fonts');
    assert.ok(!/data:font\/(?:woff|ttf);/.test(printAssets), 'print-assets.css still embeds legacy woff/ttf fonts');
    const cli = path.join(installed, installedMetadata.bin['mve-convert']);
    assert.equal((await runCli(cli, ['--version'])).trim(), metadata.version);
    assert.match(await runCli(cli, ['--help']), /mve-convert INPUT\.md/);

    const source = path.join(project, 'document.md');
    const child = path.join(project, 'child.md');
    const image = path.join(project, 'image.svg');
    const original = '# Package smoke\n\n![Image](image.svg)\n\n[Child](child.md)\n';
    await writeFile(source, original);
    await writeFile(child, '# Linked page\n');
    await writeFile(image, '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>');
    const output = path.join(project, 'generated', 'document.html');
    // CI では最初に起動するブラウザーになり、初回の起動は既定の待ち時間（5秒）を超えることがあるため、30秒待つ。
    await runCli(cli, [source, '--format', 'html', '--output', output, '--browser', browser, '--browser-timeout', '30',
      '--html-linked', '--html-embed-images', '--html-outline']);
    const html = await readFile(output, 'utf8');
    assert.match(html, /Package smoke/);
    assert.match(html, /data:image\/svg\+xml;base64,/);
    assert.match(html, /mve-html-outline/);
    assert.match(html, /child\.html/);
    assert.match(await readFile(path.join(project, 'generated', 'child.html'), 'utf8'), /Linked page/);
    assert.equal(await readFile(source, 'utf8'), original, 'the input Markdown was modified');
    // 既存の出力の保護は、ブラウザーを起動する前に止まる。
    await assert.rejects(runCli(cli, [source, '--format', 'html', '--output', output, '--browser', browser]),
      (error) => /Output already exists/.test(error.stderr));

    // PDF（通常の文書と Marp）を1回の一括変換で作る。導入先の node_modules にはこのパッケージしかない（依存を導入しないことを
    // 上で確かめている）ため、ここで成功すれば、消費者側の node_modules に頼らずにバンドルだけで動くことも確かめられる。
    const marp = path.join(project, 'slides.md');
    await writeFile(marp, '---\nmarp: true\n---\n\n# Slide\n');
    const pdfDirectory = path.join(project, 'generated', 'pdf');
    await runCli(cli, [source, marp, '--format', 'pdf', '--out-dir', pdfDirectory, '--browser', browser, '--browser-timeout', '30']);
    for (const name of ['document.pdf', 'slides.pdf']) {
      assert.equal((await readFile(path.join(pdfDirectory, name))).toString('ascii', 0, 5), '%PDF-', name);
    }

    // 記法変換は、CLI本体とは別の配布ファイル（dist/syntax-conversion.cjs）を実行時に読み込む。導入先でそのファイルが
    // 見つかり、消費者側の node_modules に頼らずに変換前後の描画を比べられることを確かめる（ブラウザーは使わない）。
    const textile = path.join(project, 'generated', 'document.textile');
    await runCli(cli, [source, '--format', 'textile', '--output', textile, '--no-config']);
    assert.match(await readFile(textile, 'utf8'), /^h1\. Package smoke/);

    // ライブラリとして、導入先からパッケージ名で import / require でき、型定義だけで型検査が通ることを確かめる。
    // 型検査は @types/node のない導入先を想定し、型定義の誤りを見逃さないよう skipLibCheck を使わない。
    await writeFile(path.join(project, 'use.mjs'), `import { createRequire } from 'node:module';
import { convert } from '@metrosoft/markdown-easy-converter';
const required = createRequire(import.meta.url)('@metrosoft/markdown-easy-converter');
if (required.convert !== convert) throw new Error('import and require differ');
const { data } = await convert('# Library', { format: 'pdf', browserPath: process.argv[2], rendering: { browserTimeout: 30 } });
process.stdout.write(Buffer.from(data).toString('latin1', 0, 5));
`);
    assert.equal(await runCli(path.join(project, 'use.mjs'), [browser]), '%PDF-');
    await writeFile(path.join(project, 'use.mts'), `import { convert, convertFile, mergeFiles, closeBrowser } from '@metrosoft/markdown-easy-converter';
const text: string = (await convert('a', { format: 'html', html: { embedImages: true } })).data;
const bytes_ = (await convert('a', { format: 'pdf', pdf: { format: 'A5', margins: { top: 5 } } })).data;
const bytes: Uint8Array = bytes_;
new Response(bytes_).body; new Blob([bytes_]);
const files: string[] = (await convertFile('a.md', { format: 'docx', output: 'a.docx', force: true })).outputs;
await mergeFiles(['a.md'], { format: 'epub', output: 'a.epub' });
await closeBrowser();
// @ts-expect-error 結合は PDF・DOCX・EPUB だけに対応する。
await mergeFiles(['a.md'], { format: 'html', output: 'a.html' });
export { text, bytes, files };
`);
    await execute(process.execPath, [path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit', '--strict',
      '--module', 'NodeNext', '--target', 'ES2022', '--types', '', 'use.mts'], { cwd: project, timeout: 120_000 })
      .catch((error) => { throw new Error(`type check of the library failed:\n${error.stdout}${error.stderr}`); });

    console.log(JSON.stringify({
      package: `${metadata.name}@${metadata.version}`,
      node: process.version,
      platform: process.platform,
      browser,
      files: packed.files.length,
      tarballBytes: packed.size,
      unpackedBytes: packed.unpackedSize,
      installedBytes: await installedFileBytes(installed),
      largestFiles: [...packed.files].sort((left, right) => right.size - left.size)
        .slice(0, 3).map((file) => ({ path: file.path, bytes: file.size })),
      runtimeDependencies: Object.keys(installedMetadata.dependencies ?? {}),
      installedCli: 'linked HTML with an embedded image and outline, output protection, PDF and Marp PDF without runtime dependencies, Markdown to Textile, version, bin shim, library import / require / types',
    }, null, 2));
  } finally {
    await removeTemporaryDirectory(temporary);
  }
}

await main();
