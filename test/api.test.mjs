/**
 * @fileoverview ライブラリ（npmパッケージの公開 API）を、利用者と同じパッケージ名の import で検証する。
 * 実行境界: Node（node:test）。dist/api.cjs を同じプロセスで呼び出す。ブラウザーの共有状態に依存するテストは順に実行する。
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { closeBrowser, convert, convertFile, mergeFiles } from '@metrosoft/markdown-easy-converter';
import { browserPath, needsBrowser, onePixelPng, readZip, runOk, withDirectory, writeFiles } from './helpers.mjs';

/** 変換のたびにブラウザーを起動しないための共通オプション。最後に closeBrowser で閉じる。 */
const browser = { browserPath, rendering: { browserTimeout: 30 }, keepBrowserOpen: true };

describe('library API', () => {
  after(() => closeBrowser(), { timeout: 60_000 });

  test('exports the same functions to require and import', () => {
    const required = createRequire(import.meta.url)('@metrosoft/markdown-easy-converter');
    assert.deepEqual(Object.keys(required).sort(), ['closeBrowser', 'convert', 'convertFile', 'mergeFiles']);
    assert.equal(required.convert, convert);
  });

  test('converts strings to every format without a file', needsBrowser, async () => withDirectory(async (directory) => {
    await writeFiles(directory, { 'a.png': onePixelPng });
    const source = '# Title\n\n![A](a.png)\n';
    const html = await convert(source, { ...browser, format: 'html', baseDir: directory, html: { embedImages: true } });
    assert.equal(typeof html.data, 'string');
    assert.match(html.data, /<title>Title<\/title>/);
    assert.match(html.data, /data:image\/png;base64,/);
    assert.deepEqual(html.warnings, []);
    const pdf = await convert(source, { ...browser, format: 'pdf', baseDir: directory });
    assert.ok(pdf.data instanceof Uint8Array);
    assert.equal(Buffer.from(pdf.data).toString('latin1', 0, 5), '%PDF-');
    for (const [format, part] of [['docx', 'word/document.xml'], ['xlsx', 'xl/workbook.xml'], ['epub', 'mimetype']]) {
      const { data } = await convert(source, { ...browser, format, baseDir: directory });
      assert.ok(readZip(Buffer.from(data)).has(part), format);
    }
  }));

  test('returns the same HTML as the CLI', needsBrowser, async () => withDirectory(async (directory) => {
    const source = '---\nauthor: A\n---\n# T\n\n| a | b |\n|---|---|\n| 1 | $x^2$ |\n\n```mermaid\nflowchart LR\n A-->B\n```\n';
    const cli = await runOk(['-', '--format', 'html', '--base-dir', directory, '--html-outline', '--no-config'], { input: source, cwd: directory });
    const { data } = await convert(source, { ...browser, format: 'html', baseDir: directory, html: { showOutlineSidebar: true } });
    assert.equal(data, cli.stdout);
  }));

  test('rewrites the source syntax without a browser', async () => {
    const options = { browserPath: path.resolve('missing-browser') };
    assert.match((await convert('# A\n', { ...options, format: 'textile' })).data, /^h1\. A/);
    assert.match((await convert('h1. A\n', { ...options, format: 'md', rendering: { renderFormat: 'textile' } })).data, /^# A/);
  });

  test('applies settings and front matter, and treats undefined as omitted', needsBrowser, async () => withDirectory(async (directory) => {
    await writeFiles(directory, { 'a.css': '.from-css-option { color: red }' });
    const { data } = await convert('# A\n\nsecret\n', {
      ...browser, format: 'html', title: 'Named', workspaceRoot: undefined,
      rendering: { ...browser.rendering, css: path.join(directory, 'a.css'), language: 'ja', mermaidTheme: undefined },
      pdf: { header: undefined, textReplacements: [{ pattern: 'secret', replacement: 'public' }] }
    });
    assert.match(data, /<title>Named<\/title>/);
    assert.match(data, /lang="ja"/);
    assert.match(data, /from-css-option/);
    assert.match(data, /public/);
    assert.doesNotMatch(data, /secret/);
  }));

  test('returns warnings instead of printing them', needsBrowser, async (t) => {
    const printed = t.mock.method(console, 'warn', () => undefined);
    const { warnings } = await convert('![A](missing.png)\n', { ...browser, format: 'pdf' });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /missing\.png/);
    assert.equal(printed.mock.callCount(), 0);
  });

  test('writes files, follows links, and protects existing output', needsBrowser, async () => withDirectory(async (directory) => {
    await writeFiles(directory, { 'a.md': '# A\n\n[B](b.md)\n', 'b.md': '# B\n' });
    const input = path.join(directory, 'a.md');
    assert.deepEqual(await convertFile(input, { ...browser, format: 'html' }), { outputs: [path.join(directory, 'a.html')], warnings: [] });
    await assert.rejects(convertFile(input, { ...browser, format: 'html' }), /Output already exists/);
    const output = path.join(directory, 'out', 'a.html');
    const linked = await convertFile(input, { ...browser, format: 'html', output, force: true, html: { convertLinkedMarkdown: true } });
    assert.deepEqual(linked.outputs, [output, path.join(directory, 'out', 'b.html')]);
    assert.equal(await readFile(input, 'utf8'), '# A\n\n[B](b.md)\n');
  }));

  test('merges files in order, using repeated inputs once', needsBrowser, async () => withDirectory(async (directory) => {
    await writeFiles(directory, { 'a.md': '# Alpha\n', 'b.md': '# Beta\n\n![X](missing.png)\n' });
    const [a, b] = ['a.md', 'b.md'].map((name) => path.join(directory, name));
    const output = path.join(directory, 'book.docx');
    const result = await mergeFiles([b, a, b], { ...browser, format: 'docx', output });
    assert.deepEqual(result.outputs, [output]);
    // 1件目は入力の読み込み、2件目は結合後のDOCX生成の警告（CLIと同じ）。入力に結び付く警告だけにパスが付く。
    assert.equal(result.warnings.length, 2);
    assert.ok(result.warnings[0].startsWith(`${b}: `));
    assert.ok(!result.warnings[1].startsWith(b));
    const document = readZip(await readFile(output)).get('word/document.xml').toString('utf8');
    assert.equal(document.split('Beta').length, 2);
    assert.ok(document.indexOf('Beta') < document.indexOf('Alpha'));
  }));

  /** docxDrawioShapes が3つの関数すべてで効き、省略時は画像のままになること。 */
  test('docxDrawioShapes writes draw.io diagrams as Word shapes', needsBrowser, async () => withDirectory(async (directory) => {
    const cells = '<mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="a" value="A" vertex="1" parent="1"><mxGeometry width="80" height="40" as="geometry"/></mxCell>';
    const content = `<mxfile><diagram><mxGraphModel><root>${cells}</root></mxGraphModel></diagram></mxfile>`
      .replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
    await writeFiles(directory, {
      'a.md': '![A](a.drawio.svg)\n',
      'a.drawio.svg': `<svg xmlns="http://www.w3.org/2000/svg" width="80" height="40" content="${content}"><rect width="80" height="40"/></svg>`
    });
    const input = path.join(directory, 'a.md');
    const [file, merged] = ['file.docx', 'merged.docx'].map((name) => path.join(directory, name));
    const options = { ...browser, format: 'docx', docxDrawioShapes: true };
    const { data } = await convert('![A](a.drawio.svg)\n', { ...options, baseDir: directory });
    const plain = await convert('![A](a.drawio.svg)\n', { ...browser, format: 'docx', baseDir: directory });
    await convertFile(input, { ...options, output: file });
    await mergeFiles([input], { ...options, output: merged });
    const canvases = (bytes) => readZip(Buffer.from(bytes)).get('word/document.xml').toString('utf8').split('<wpc:wpc>').length - 1;
    assert.deepEqual([data, await readFile(file), await readFile(merged), plain.data].map(canvases), [1, 1, 1, 0]);
  }));

  test('handles concurrent calls, a failure among them, and closeBrowser', needsBrowser, async () => {
    const results = await Promise.allSettled([
      convert('one', { ...browser, format: 'html' }),
      convertFile('missing-input.md', { ...browser, format: 'html' }),
      convert('three', { ...browser, format: 'html', keepBrowserOpen: false }),
      convert('four', { ...browser, format: 'html' }),
      closeBrowser(),
      convert('six', { ...browser, format: 'html' })
    ]);
    assert.deepEqual(results.map((result) => result.status),
      ['fulfilled', 'rejected', 'fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);
    assert.match(results[1].reason.message, /ENOENT/);
    for (const [index, word] of [[0, 'one'], [2, 'three'], [3, 'four'], [5, 'six']]) assert.match(results[index].value.data, new RegExp(word));
  });

  test('rejects with the reason of the signal, and later calls still work', needsBrowser, async () => {
    const reason = new Error('stopped by the caller');
    await assert.rejects(convert('a', { ...browser, format: 'pdf', signal: AbortSignal.abort(reason) }), reason);
    const controller = new AbortController();
    const running = convert('# A\n\n'.repeat(3000), { ...browser, format: 'pdf', signal: controller.signal });
    setTimeout(() => controller.abort(reason), 300);
    await assert.rejects(running, reason);
    assert.match((await convert('after', { ...browser, format: 'html' })).data, /after/);
  });

  test('settles when aborted at any point, even while a page is being opened', { ...needsBrowser, timeout: 120_000 }, async () => {
    // ページの作成中にコンテキストを閉じると newPage が終わらない競合があり、以後の変換もすべて止まる。中断の時点をずらして確かめる。
    for (let index = 0; index < 12; index += 1) {
      await convert('warm', { ...browser, format: 'html' });
      const controller = new AbortController();
      const running = convert('a', { ...browser, format: 'html', signal: controller.signal });
      setTimeout(() => controller.abort(), 30 + index * 3);
      // 理由を省略した中断の DOMException は、文言が読み取り専用。中断より先に変換が終わる場合もある。
      await running.catch((error) => assert.equal(error, controller.signal.reason));
    }
    assert.match((await convert('after', { ...browser, format: 'html' })).data, /after/);
  });

  test('opening a page fails when the context is closed, even if newPage never settles', { timeout: 10_000 }, async () => {
    // 作成中にコンテキストを閉じたときの Playwright の競合を模擬する。図の描画と本文の変換は、どちらもこの関数でページを開く。
    const { openPage } = createRequire(import.meta.url)('../dist/mve-convert.cjs');
    const context = Object.assign(new EventEmitter(), { newPage: () => new Promise(() => undefined) });
    const opening = openPage(context);
    context.emit('close');
    await assert.rejects(opening, /closed while a page was being opened/);
    context.newPage = async () => 'page';
    context.removeAllListeners();
    assert.equal(await openPage(context), 'page');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(context.listenerCount('close'), 0);
  });

  test('converts diagrams after a conversion with a diagram is aborted', { ...needsBrowser, timeout: 120_000 }, async () => {
    // ページと描画結果は使い回されるため、毎回ブラウザーを閉じ、図も変える。
    for (let index = 0; index < 3; index += 1) {
      const diagram = (name) => `\`\`\`mermaid\nflowchart LR\n  ${name}${index}-->B\n\`\`\`\n`;
      await closeBrowser();
      await convert('warm', { ...browser, format: 'html' });
      const controller = new AbortController();
      const running = convert(diagram('A'), { ...browser, format: 'html', signal: controller.signal });
      setTimeout(() => controller.abort(), 150 + index * 50);
      await running.catch((error) => assert.equal(error, controller.signal.reason));
      assert.match((await convert(diagram('C'), { ...browser, format: 'html' })).data, /data-mermaid-status="ready"/);
    }
  });

  test('keeps the call order, and reports an abort or a failure without waiting for later calls', needsBrowser, async () => withDirectory(async (directory) => {
    await writeFiles(directory, { 'a.css': 'p { color: red }' });
    const order = [];
    /** 完了した順を記録する。 */
    const track = (name, promise) => promise.then(() => order.push(name), () => order.push(name + ' failed'));
    const controller = new AbortController();
    const calls = [
      track('css', convert('a', { ...browser, format: 'pdf', rendering: { ...browser.rendering, css: path.join(directory, 'a.css') } })),
      track('missing', convertFile(path.join(directory, 'missing.md'), { ...browser, format: 'html' })),
      track('last', convert('b', { ...browser, format: 'pdf' })),
      track('queued', convert('c', { ...browser, format: 'pdf', signal: controller.signal })),
      track('aborted', convert('d', { ...browser, format: 'pdf', signal: AbortSignal.abort() }))
    ];
    controller.abort();
    await Promise.all(calls);
    // 中断済みの2件は同時に失敗するため、互いの順序は問わない。
    assert.deepEqual([...order.slice(0, 2).sort().reverse(), ...order.slice(2)], ['queued failed', 'aborted failed', 'css', 'missing failed', 'last']);
  }));

  test('reports a wrong browserPath without internal names', async () => {
    await closeBrowser();
    const options = { format: 'pdf', browserPath: path.resolve('missing-browser') };
    await assert.rejects(convert('a', options), /^Error: Failed to launch/);
    await withDirectory(async (directory) => {
      await writeFiles(directory, { 'a.md': '# A' });
      await assert.rejects(mergeFiles([path.join(directory, 'a.md')], { ...options, output: path.join(directory, 'a.pdf') }), /^Error: Failed to launch/);
    });
  });

  test('returns bytes that own their memory', needsBrowser, async () => {
    const { data } = await convert('a', { ...browser, format: 'xlsx' });
    assert.equal(data.buffer.byteLength, data.byteLength);
  });

  test('rejects invalid options before converting', async () => {
    const cases = [
      [convert(1, { format: 'html' }), /Invalid source/],
      [convert('a', { format: 'md' }), /already Markdown/],
      [convert('a', { format: 'textile', rendering: { renderFormat: 'textile' } }), /already Textile/],
      [convert('a'), /options must be an object/],
      [convert('a', {}), /options\.format is required/],
      [convert('a', { format: 'rtf' }), /Invalid options\.format/],
      [convert('a', { format: 'html', output: 'a.html' }), /Unknown options key: output/],
      [convert('a', { format: 'html', title: ' ' }), /Invalid options\.title/],
      [convert('a', { format: 'html', baseDir: '' }), /Invalid options\.baseDir/],
      [convert('a', { format: 'html', signal: {} }), /Invalid options\.signal/],
      [convert('a', { format: 'pdf', pdf: { size: 'A4' } }), /Unknown pdf key: size/],
      [convert('a', { format: 'pdf', rendering: { theme: 'dark' } }), /Unknown rendering key: theme/],
      [convert('a', { format: 'pdf', xlsxDrawioShapes: true }), /xlsxDrawioShapes/],
      [convert('a', { format: 'xlsx', docxDrawioShapes: true }), /docxDrawioShapes/],
      [mergeFiles(['a.md'], { format: 'pdf', output: 'a.pdf', docxDrawioShapes: true }), /docxDrawioShapes/],
      [convert('a', { format: 'html', html: { convertLinkedMarkdown: true } }), /use convertFile/],
      [convertFile('', { format: 'html' }), /Invalid input/],
      [convertFile('a.md', { format: 'html', force: 'no' }), /Invalid options\.force/],
      [mergeFiles([], { format: 'pdf', output: 'a.pdf' }), /Invalid inputs/],
      [mergeFiles(['a.md'], { format: 'html', output: 'a.html' }), /Invalid options\.format/],
      [mergeFiles(['a.md'], { format: 'pdf' }), /options\.output is required/]
    ];
    for (const [promise, message] of cases) await assert.rejects(promise, { name: 'TypeError', message });
    assert.ok(!existsSync('a.html'));
  });

  test('ignores mve-convert.json, prints nothing, and lets the process exit', needsBrowser, async () => withDirectory(async (directory) => {
    await writeFiles(directory, {
      'mve-convert.json': '{"unknown":true}',
      'use.mjs': `import { closeBrowser, convert } from ${JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, '../dist/api.cjs')).href)};
const options = { format: 'html', browserPath: process.argv[2], rendering: { browserTimeout: 30 } };
const { data } = await convert('# A', options);
if (!data.includes('</html>')) process.exitCode = 3;
// 変換を待たずに呼んだ closeBrowser も、その変換の後に閉じる。
const last = convert('# B', { ...options, keepBrowserOpen: true });
await closeBrowser();
await last;\n`
    });
    // ブラウザーが残ると、プロセスが終わらず待ち時間の上限で失敗する。
    const { stdout, stderr } = await promisify(execFile)(process.execPath, ['use.mjs', browserPath], { cwd: directory, timeout: 60_000 });
    assert.equal(stdout + stderr, '');
  }));
});
