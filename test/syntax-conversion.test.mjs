/**
 * @fileoverview md と textile の相互変換（検証付き）のテスト。
 * 拡張機能の変換テストを node:test へ移したもの。テスト名と期待値は拡張機能と同じ。
 * src/ を esbuild で束ねて読み込む（dist/ は使わない）。
 * サンプル文書は拡張機能のリポジトリから読む。見つからない環境では、それを使うテストを飛ばす。
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

/** リポジトリのルート。 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/**
 * 拡張機能のリポジトリのルート。見つからなければ undefined。
 * 探す順: 環境変数 MVE_EDITOR_DIR、1つ上（拡張機能の cli/ にある場合）。
 */
const editorRoot = [process.env.MVE_EDITOR_DIR, path.join(root, '..')]
  .find((directory) => directory && existsSync(path.join(directory, 'sample', 'textile', 'core.textile')));
/** サンプル文書を読むテストに付ける指定。拡張機能のリポジトリがなければ飛ばす。 */
const needsSamples = editorRoot
  ? {}
  : { skip: 'sample documents not found (set MVE_EDITOR_DIR)' };

/**
 * 検証するモジュールの関数。{@link before}で束ねて読み込む。
 * @type {{
 *   convertPreservingPreview: Function, convertDocumentSyntax: Function, renderMarkdownUnsafeBlocks: Function,
 *   comparePreviewBlocks: Function, lineNumberAtOffset: Function, normalizePreviewHtml: Function,
 *   htmlToMarkdown: Function, htmlToTextile: Function, parseHtml: Function, textContent: Function,
 * }}
 */
let api;
/** 束ねたモジュールを置く一時フォルダ。{@link after}で削除する。 */
let bundleDirectory;

/**
 * src/のTypeScriptを1つのESMへ束ねて読み込む。描画器が使うCommonJSの依存（KaTeXなど）を読めるよう、束ねた先頭で
 * `require`を作る。data URLでは`import.meta.url`から`require`を作れないため、一時フォルダのファイルとして読み込む。
 */
before(async () => {
  const result = await esbuild.build({
    stdin: {
      contents: [
        "export { convertPreservingPreview } from './src/renderer/markdown/conversionWithFallback';",
        "export { convertDocumentSyntax } from './src/shared/formatConversion';",
        "export { renderMarkdownUnsafeBlocks } from './src/renderer/markdown/markdownRendererCore';",
        "export { comparePreviewBlocks, lineNumberAtOffset, normalizePreviewHtml } from './src/renderer/markdown/previewEquivalence';",
        "export { htmlToMarkdown, htmlToTextile, parseHtml, textContent } from './src/shared/embeddedHtml';",
      ].join('\n'),
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    write: false,
    logLevel: 'silent',
    banner: { js: "import { createRequire as __mveCreateRequire } from 'node:module'; const require = __mveCreateRequire(import.meta.url);" },
  });
  bundleDirectory = await mkdtemp(path.join(os.tmpdir(), 'mve-syntax-conversion-'));
  const file = path.join(bundleDirectory, 'syntax-conversion.mjs');
  await writeFile(file, result.outputFiles[0].text);
  api = await import(pathToFileURL(file).href);
});

/** 束ねたモジュールの一時フォルダを削除する。 */
after(async () => {
  if (bundleDirectory) await rm(bundleDirectory, { recursive: true, force: true });
});

/**
 * 変換タブ（CLIの`--format md|textile`）と同じ指定で描画する。脚注を含むTextile文書も描画単位ごとに描画する。
 * @param {string} text - 描画する文書。
 * @param {'markdown' | 'mixed' | 'textile'} format - 描画形式。
 * @returns {Promise<Array<{ html: string }>>} サニタイズ前の描画ブロック。
 */
const render = async (text, format) =>
  api.renderMarkdownUnsafeBlocks(text, { remoteImagesEnabled: true, language: 'ja', renderFormat: format, splitTextileBlocks: true });

/**
 * 既定の指定で同期的に描画する（比較器のテスト用）。
 * @param {string} source - 本文。
 * @param {'markdown' | 'mixed' | 'textile'} format - 描画形式。
 * @returns {Array<{ html: string }>} 描画ブロック。
 */
const renderSync = (source, format) => api.renderMarkdownUnsafeBlocks(source, { remoteImagesEnabled: true, language: 'ja', renderFormat: format });

/**
 * 拡張機能のリポジトリからサンプル文書を読む。needsSamples を付けたテストからだけ呼ぶ。
 * @param {string} file - 拡張機能のリポジトリのルートからの相対パス。
 * @returns {Promise<string>} 文書。
 */
const readFixture = (file) => readFile(path.join(/** @type {string} */ (editorRoot), file), 'utf8');

/**
 * 文書を拡張子の記法から反対の記法へ変換する。
 * @param {string} file - 拡張機能のリポジトリのルートからの相対パス。
 * @returns {Promise<{ text: string, equal: boolean, cancelled: boolean, firstDifferenceOffset?: number, reportedOffsets: number[] }>} 変換結果。
 */
async function convertFile(file) {
  const source = await readFixture(file);
  return file.endsWith('.textile')
    ? api.convertPreservingPreview(source, 'textile', 'textile', 'markdown', 'mixed', render)
    : api.convertPreservingPreview(source, 'markdown', 'mixed', 'textile', 'textile', render);
}

/**
 * 文書を順変換し、その結果を逆変換する。
 * @param {string} source - 原文。
 * @param {'markdown' | 'textile'} from - 原文の記法。
 * @returns {Promise<{ forward: object, back: object }>} 順変換と逆変換の結果。
 */
async function roundTrip(source, from) {
  const to = from === 'markdown' ? 'textile' : 'markdown';
  const fromFormat = from === 'markdown' ? 'mixed' : 'textile';
  const toFormat = to === 'markdown' ? 'mixed' : 'textile';
  const forward = await api.convertPreservingPreview(source, from, fromFormat, to, toFormat, render);
  const back = await api.convertPreservingPreview(forward.text, to, toFormat, from, fromFormat, render);
  return { forward, back };
}

/**
 * 文書の中のHTMLのタグとコメントの数を数える（変換が原文にないHTMLを書き出していないことの確認に使う）。
 * @param {string} text - 文書。
 * @returns {number} タグとコメントの数。
 */
function countHtmlTags(text) {
  return (text.match(/<\/?[A-Za-z][\w-]*[\s>/]|<!--/g) ?? []).length;
}

describe('convertPreservingPreview', () => {
  // 03-images.md と 06-specification-template.md は下の 'reports the workspace-rooted link ...' で検証する。
  for (const file of [
    'CHANGELOG.md',
    'sample/02-extended-syntax.md',
    'sample/04-tables.md',
    'sample/05-code-mermaid.md',
    'sample/08-diagnostics.md',
    'sample/09-large-document.md',
    'sample/README.md',
    'sample/textile/mixed.md',
    'sample/textile/edge-cases.textile',
  ]) {
    test(`converts ${file} with an unchanged preview`, needsSamples, async () => {
      const result = await convertFile(file);
      assert.equal(result.equal, true);
      assert.notEqual(result.text, await readFixture(file));
    });
  }

  /**
   * CLIのTextileの描画では、ワークスペース基準のリンクの見た目が変換で変わる。その行だけが違いとして返ることを確かめる。
   */
  for (const [file, line] of [
    ['sample/03-images.md', 5],
    ['sample/06-specification-template.md', 118],
  ]) {
    test(`reports the workspace-rooted link on line ${line} of ${file} as the only difference under the CLI renderer`, needsSamples, async () => {
      const source = await readFixture(file);
      const result = await convertFile(file);
      assert.equal(result.cancelled, false);
      assert.equal(result.equal, false);
      assert.equal(api.lineNumberAtOffset(source, result.firstDifferenceOffset), line);
      assert.match(source.split(/\r?\n/)[line - 1], /"MVE workspace-root link"\)/);
      assert.ok(countHtmlTags(result.text) <= countHtmlTags(source));
      // その行を除けば、往復とも見た目が変わらない。
      const lines = source.split('\n');
      const without = [...lines.slice(0, line - 1), ...lines.slice(line)].join('\n');
      assert.doesNotMatch(without, /MVE workspace-root link/);
      const { forward, back } = await roundTrip(without, 'markdown');
      assert.equal(forward.equal, true);
      assert.notEqual(forward.text, without);
      assert.equal(back.equal, true);
    });
  }

  test('writes blocks that Textile cannot draw as syntax with the same meaning, never as HTML', async () => {
    const source = '# Title\n\nText **bold**.\n\n```mermaid\ngraph TD\n  A --> B\n```\n\n- [ ] task\n';
    const result = await api.convertPreservingPreview(source, 'markdown', 'mixed', 'textile', 'textile', render);
    assert.equal(result.equal, true);
    assert.equal(result.text, 'h1. Title\n\nText *bold*.\n\nbc(mermaid). graph TD\n  A --> B\n\n* [ ] task\n');
    assert.doesNotMatch(result.text, /<[a-z]/i);
  });

  test('keeps raw HTML that spans several Markdown blocks as the original HTML', async () => {
    // 原文の生HTMLは原文のHTMLのまま（Textileでは空行で分かれないよう`notextile..`に入れて）残す。HTMLへの変換ではない。
    const source = '# T\n\n<details>\n<summary>S</summary>\n\nInside paragraph.\n\n</details>\n\nAfter.\n';
    const { forward, back } = await roundTrip(source, 'markdown');
    assert.equal(forward.equal, true);
    assert.equal(forward.text, 'h1. T\n\nnotextile.. <details>\n<summary>S</summary>\n\nInside paragraph.\n\n</details>\n\np. After.\n');
    assert.equal(back.equal, true);
    assert.equal(back.text, source);
  });

  test('converts a Textile document with footnotes, definition lists, and tables without stopping', needsSamples, async () => {
    // 脚注を含むTextile文書も、描画単位ごとに描画して比べる。この文書は、Markdownに同じ意味の記法がない表の行のstyleと、
    // Markdownのプレビューが記法を解釈しない脚注の本文（リンク）を含むため、変換を適用して違いの位置を返す。
    const source = await readFixture('sample/textile/core.textile');
    const result = await convertFile('sample/textile/core.textile');
    assert.equal(result.cancelled, false);
    assert.notEqual(result.text, source);
    assert.match(result.text, /^# Textile preview coverage/);
    assert.ok(result.text.includes('[^1]: [Dr. Katz](https://example.com/quote)'));
    assert.equal(result.equal, false);
    assert.notEqual(result.firstDifferenceOffset, undefined);
  });

  for (const [name, source, from] of [
    ['a nested quote', '> outer\n>\n> > inner\n', 'markdown'],
    ['a code block inside a list item', '1. item\n\n   ```js\n   let a = 1;\n   ```\n2. next\n', 'markdown'],
    ['Markdown inside raw HTML across blank lines', '<div class="card">\n\n### Title\n\n</div>\n', 'markdown'],
    ['a footnote body with a link', 'text[1]\n\nfn1. "link":https://example.com/\n', 'textile'],
  ]) {
    test(`applies the conversion of ${name} and reports where the preview may change`, async () => {
      // 変換先に同じ意味の記法がない構造は、HTMLを使わずに最も近い書き方で変換を適用し（止めない）、違いの位置を返す。
      const to = from === 'markdown' ? 'textile' : 'markdown';
      const result = await api.convertPreservingPreview(source, from, from === 'markdown' ? 'mixed' : 'textile', to, to === 'markdown' ? 'mixed' : 'textile', render);
      assert.equal(result.cancelled, false, name);
      assert.equal(result.equal, false, name);
      assert.notEqual(result.firstDifferenceOffset, undefined, name);
      assert.notEqual(result.text, source, name);
      assert.ok((result.text.match(/<[a-z]/gi) ?? []).length <= (source.match(/<[a-z]/gi) ?? []).length, name);
    });
  }
});

describe('convertPreservingPreview data safety (fifth review findings)', () => {
  test('keeps remote image URLs when the conversion renders with remote images enabled', async () => {
    // 変換は、リモート画像を無効にした設定でも、変換用の描画では有効にして画像のURLを保つ。
    const source = '> ![r](https://example.com/a.png)\n';
    const result = await api.convertPreservingPreview(source, 'markdown', 'mixed', 'textile', 'textile', render);
    assert.equal(result.equal, true);
    assert.ok(result.text.includes('https://example.com/a.png'));
    assert.ok(!result.text.includes('blocked-image'));
  });

  test('writes Markdown code blocks as Textile code blocks with the same meaning', async () => {
    // 見出し帯（言語名とコピーボタン）の有無は表示上の違いだけなので、HTMLではなく`bc.`で書く。
    const result = await api.convertPreservingPreview('```js\nx\n```\n', 'markdown', 'mixed', 'textile', 'textile', render);
    assert.equal(result.equal, true);
    assert.equal(result.text, 'bc(js). x\n');
  });

  for (const file of [
    'sample/textile/core.textile',
    'sample/12-performance-stress.md',
    'sample/marp/test-fixtures/pptx-export.md',
  ]) {
    test(`bounds the number of renders for ${file}`, needsSamples, async () => {
      // 描画は、文書全体の比較（最大で照合の上限回）と、候補が複数ある単位ごとの比較（単位の前後で2回ずつ）に限られる。
      let renders = 0;
      /**
       * 描画回数を数える描画関数。
       * @param {string} text - 描画する文書。
       * @param {'markdown' | 'mixed' | 'textile'} format - 描画形式。
       * @returns {Promise<Array<{ html: string }>>} 描画ブロック。
       */
      const counting = async (text, format) => {
        renders += 1;
        return render(text, format);
      };
      const source = await readFixture(file);
      const blocks = renderSync(source, file.endsWith('.textile') ? 'textile' : 'mixed').length;
      const result = file.endsWith('.textile')
        ? await api.convertPreservingPreview(source, 'textile', 'textile', 'markdown', 'mixed', counting)
        : await api.convertPreservingPreview(source, 'markdown', 'mixed', 'textile', 'textile', counting);
      assert.equal(result.cancelled, false);
      assert.ok(renders <= Math.max(blocks, 25) * 3 + 70, `renders: ${renders}, blocks: ${blocks}`);
    });
  }

  test('stops only when the caller cancels and reports the cancellation', async () => {
    let renders = 0;
    /**
     * 描画回数を数える描画関数。
     * @param {string} text - 描画する文書。
     * @param {'markdown' | 'mixed' | 'textile'} format - 描画形式。
     * @returns {Promise<Array<{ html: string }>>} 描画ブロック。
     */
    const counting = async (text, format) => {
      renders += 1;
      return render(text, format);
    };
    const source = '# A\n\ntext\n';
    const result = await api.convertPreservingPreview(source, 'markdown', 'mixed', 'textile', 'textile', counting, () => true);
    assert.equal(result.cancelled, true);
    assert.equal(result.text, source);
    assert.deepEqual(result.reportedOffsets, []);
    // 中止しても、変換前の描画（比較の基準）は1回だけ行う。
    assert.equal(renders, 1);
  });
});

describe('convertPreservingPreview with remote images disabled (sixth review findings)', () => {
  test('lets the caller detect a preview change under the user setting when remote images are disabled', async () => {
    // 変換用の描画はリモート画像を有効にして行う。リモート画像を無効にした設定で変換前後を描画して比べると、
    // その比較が違いを検出できることを確かめる（拡張機能はこの比較を利用者の設定で追加で行う）。
    const source = '!{width:50px}http://example.com/a.png!\n';
    const result = await api.convertPreservingPreview(source, 'textile', 'textile', 'markdown', 'mixed', render);
    /**
     * リモート画像を無効にした設定で描画する。
     * @param {string} text - 描画する文書。
     * @param {'textile' | 'mixed'} format - 描画形式。
     * @returns {Array<{ html: string }>} 描画ブロック。
     */
    const renderDisabled = (text, format) => api.renderMarkdownUnsafeBlocks(text, { remoteImagesEnabled: false, language: 'ja', renderFormat: format });
    const underUserSetting = api.comparePreviewBlocks(renderDisabled(source, 'textile'), renderDisabled(result.text, 'mixed'));
    assert.equal(result.equal && underUserSetting.equal, false);
  });
});

describe('round trip without recording the original (reverse conversion rules)', () => {
  // 03-images.md と 06-specification-template.md は 'reports the workspace-rooted link ...' で検証する。
  for (const file of [
    'sample/02-extended-syntax.md',
    'sample/05-code-mermaid.md',
    'sample/08-diagnostics.md',
    'sample/10-image-scroll-stress.md',
    'sample/14-svg-drawio-click.md',
    'sample/mermaid/66-marp-mermaid-gallery.md',
    'sample/textile/mixed.md',
    'sample/textile/edge-cases.textile',
  ]) {
    test(`restores ${file} to its own syntax with the same preview`, needsSamples, async () => {
      const source = await readFixture(file);
      const { forward, back } = await roundTrip(source, file.endsWith('.textile') ? 'textile' : 'markdown');
      assert.equal(forward.equal, true);
      assert.equal(back.equal, true);
      // 順変換も逆変換も、原文にもともとあったHTML以上のHTMLを書き出さない。
      assert.ok(countHtmlTags(forward.text) <= countHtmlTags(source));
      assert.ok(countHtmlTags(back.text) <= countHtmlTags(source));
    });
  }

  /**
   * 引用の中のリストはTextileで表せない（textile-jsは引用の中にリストを描かない）。HTMLへは変換せず、変換は止めずに適用し、
   * プレビューが変わる行を通知する。逆変換では順変換の規則を逆にたどって原文へ戻ること。
   */
  test('converts a list inside a quote without HTML, reports the line, and restores it', async () => {
    const source = '# T\n\n> 引用です。\n>\n> - 引用内のリスト\n> - 2項目目\n\n本文\n';
    const { forward, back } = await roundTrip(source, 'markdown');
    assert.equal(forward.cancelled, false);
    assert.equal(forward.equal, false);
    assert.notEqual(forward.firstDifferenceOffset, undefined);
    assert.doesNotMatch(forward.text, /<[a-z]/i);
    assert.equal(back.text, source);
  });

  /**
   * 同梱サンプル（利用者が書き換えることがある）のうち、Textileで表せない構造（引用の中のリストなど）を含むものも、
   * 変換を止めず、原文にないHTMLを書き出さないこと。
   */
  for (const file of ['sample/01-commonmark-gfm.md']) {
    test(`converts ${file} without stopping or adding HTML`, needsSamples, async () => {
      const source = await readFixture(file);
      const { forward, back } = await roundTrip(source, 'markdown');
      assert.equal(forward.cancelled, false);
      assert.equal(back.cancelled, false);
      assert.notEqual(forward.text, source);
      assert.ok(countHtmlTags(forward.text) <= countHtmlTags(source));
      assert.ok(countHtmlTags(back.text) <= countHtmlTags(source));
    });
  }

  for (const [name, source] of [
    ['Mermaid', '# T\n\n```mermaid\ngraph TD\n  A-->B\n```\n'],
    ['code fence with language', '```js\nlet a = 1;\n```\n'],
    ['task list', '- [ ] todo\n- [x] done\n'],
    ['display math', '$$\nx^2\n$$\n'],
    ['inline math', 'inline $x^2$ here\n'],
    ['table of contents', '[TOC]\n\n# A\n'],
    ['page break', 'a\n\n<!-- pagebreak -->\n\nb\n'],
    // Textileの脚注は番号だけを受け付けるため、番号のIDが標準の書き方になる（`[^note]`は往復で`[^1]`になる）。
    ['footnote', 'ref[^1]\n\n[^1]: note text\n'],
    ['highlight and insert', 'これは ==mark== と ++ins++ です。\n'],
    ['autolink', 'see <https://example.com/a?b=1>\n'],
    ['hard line break', 'line one\\\nline two\n'],
    ['heading with explicit id', '# 見出し {#custom-id}\n\nbody\n'],
    ['callout', '> [!NOTE]\n> body\n'],
    ['front matter', '---\ntitle: 文書\n---\n\n# 見出し\n'],
    ['comment', 'a\n\n[//]: # "メモ"\n\nb\n'],
    ['emphasis between Japanese characters', '日本語の**太字**と`code`です。\n'],
    ['raw HTML table', '<table><tr><td><img src="a.png" width="120" alt="a"></td></tr></table>\n'],
  ]) {
    test(`restores the standard Markdown ${name} exactly`, async () => {
      const { forward, back } = await roundTrip(source, 'markdown');
      assert.equal(forward.equal, true, name);
      assert.equal(back.equal, true, name);
      assert.equal(back.text, source, name);
    });
  }

  test('writes a hard line break as a trailing backslash, not two trailing spaces, when converting Textile back to Markdown', async () => {
    // 行末の空白2つは見えず、末尾空白の削除で消えて改行が失われるため、元の文書が空白2つでも`\`で書く。
    const { forward, back } = await roundTrip('line one  \nline two\n', 'markdown');
    assert.equal(forward.equal, true);
    assert.equal(back.equal, true);
    assert.equal(back.text, 'line one\\\nline two\n');
    assert.doesNotMatch(back.text, / {2}\r?\n/);
  });

  for (const [name, source, expected] of [
    ['a plain paragraph', 'line one\nline two\n', 'line one\\\nline two\n'],
    ['CRLF', 'line one\r\nline two\r\n', 'line one\\\r\nline two\r\n'],
    ['a quote', 'bq. 引用の1行目\n引用の2行目\n', '> 引用の1行目\\\n> 引用の2行目\n'],
    // Textileの行末の空白は意味を持たないが、Markdownでは空白2つが強制改行の印になるため、削って`\`だけにする。
    ['trailing spaces in the Textile source', 'line one  \nline two\n', 'line one\\\nline two\n'],
    // 逆変換は生HTMLだけの行に印を付けず行末の空白2つを削るため、改行が消えて描画比較で退けられ、通常の変換の`\`が選ばれる。
    ['trailing spaces after a raw HTML line', '<span>x</span>  \ny\n', '<span>x</span>\\\ny\n'],
  ]) {
    test(`converts a Textile line break in ${name} to a trailing backslash, never two trailing spaces`, async () => {
      // 逆変換の候補を先に試す経路で、素のTextileを変換する。
      const result = await api.convertPreservingPreview(source, 'textile', 'textile', 'markdown', 'mixed', render);
      assert.equal(result.equal, true);
      assert.equal(result.text, expected);
      assert.doesNotMatch(result.text, / {2}\r?\n/);
    });
  }

  test('keeps a Textile line ending with a backslash and a space as a literal backslash followed by a line break', async () => {
    // 空白を削ると`foo\\`（エスケープ済みの`\`）になり改行が消えるため、逆変換モードでも空白を残して`\`を付ける。
    const restored = api.convertDocumentSyntax('foo\\ \nbar\n', 'textile', 'markdown', { restore: true }).text;
    assert.equal(restored, 'foo\\ \\\nbar\n');
    const result = await api.convertPreservingPreview('foo\\ \nbar\n', 'textile', 'textile', 'markdown', 'mixed', render);
    assert.equal(result.equal, true);
    assert.doesNotMatch(result.text, / {2}\r?\n/);
  });

  for (const [name, source] of [
    ['alignment', 'p>. right aligned\n'],
    ['definition list', '- term := definition\n'],
    ['table with a spanning cell', '|\\2. span|\n|a|b|\n'],
    ['code with a language', 'bc(ruby). puts 1\n'],
    ['footnote', 'text[1]\n\nfn1. note\n'],
    ['code block with a blank line', 'bc(js).. let a = 1;\n\nlet b = 2;\n\np. after\n'],
    ['language attribute', 'p[zh]. 直角\n'],
    ['quotes and dashes', 'He said "hello" -- and left...\n'],
    ['class link', '"(my-class)Styled":https://example.com/\n'],
    ['comment', 'a\n\n###. note\n\nb\n'],
    ['abbreviation', 'ABC(Desc) x\n'],
    ['citation and span', '??cite?? and %(mark)hl% and %(c)x%\n'],
    ['bracketed phrases', '日本語の[*太字*]と[@code@]です。\n'],
    ['preformatted text with a blank line', 'pre.. a\n\nb\n\np. after\n'],
  ]) {
    test(`restores the standard Textile ${name} exactly`, async () => {
      const { forward, back } = await roundTrip(source, 'textile');
      assert.equal(forward.equal, true, name);
      assert.equal(back.equal, true, name);
      assert.equal(back.text, source, name);
    });
  }

  test('keeps HTML comments as they are and does not keep resolved reference definitions', async () => {
    // HTMLコメントはどちらの記法でも表示されないコメントなので、そのまま残り、往復で元に戻る。
    const comment = 'a\n\n<!-- note -->\n\nb\n';
    const commentTrip = await roundTrip(comment, 'markdown');
    assert.ok(commentTrip.forward.text.includes('<!-- note -->'));
    assert.ok(!commentTrip.forward.text.includes('mve-hidden'));
    assert.equal(commentTrip.back.text, comment);
    // 参照リンクの定義は、本文のリンクがインラインの記法へ変換されて意味が保たれるため、原文として残さない。
    const reference = 'see [x][r]\n\n[r]: https://example.com/\n';
    const referenceTrip = await roundTrip(reference, 'markdown');
    assert.equal(referenceTrip.forward.equal, true);
    assert.ok(!referenceTrip.forward.text.includes('mve-hidden'));
    assert.equal(referenceTrip.back.text, 'see [x](https://example.com/)\n');
  });

  test('compares which footnote each reference points to', () => {
    // 参照と脚注の対応を入れ替えた文書は、番号の書き方を除いても意味が違うので「違う」と判定する。
    const markdown = 'A[^x] B[^y]\n\n[^x]: X\n[^y]: Y\n';
    const swapped = 'A[2] B[1]\n\nfn1. X\n\nfn2. Y\n';
    const same = 'A[1] B[2]\n\nfn1. X\n\nfn2. Y\n';
    assert.equal(api.comparePreviewBlocks(renderSync(markdown, 'mixed'), renderSync(swapped, 'textile')).equal, false);
    assert.equal(api.comparePreviewBlocks(renderSync(markdown, 'mixed'), renderSync(same, 'textile')).equal, true);
  });

  test('keeps CRLF line endings in rules that restore tables and lists', async () => {
    const source = '| A | B |\r\n| --- | --- |\r\n| 1 | 2 |\r\n\r\n- [ ] task\r\n- [x] done\r\n';
    const { forward, back } = await roundTrip(source, 'markdown');
    assert.doesNotMatch(forward.text.replace(/\r\n/g, ''), /\n/);
    assert.doesNotMatch(back.text.replace(/\r\n/g, ''), /\n/);
  });
});

describe('front matter', () => {
  test('compares only the content after the front matter so that content changes are still reported', async () => {
    // front matterは変換先で表示されないコメントにするため、比較から除く。本文が同じなら一致、違えば行を返す。
    const source = '---\nmarp: true\n---\n\n# Slide\n\ntext\n';
    const forward = await api.convertPreservingPreview(source, 'markdown', 'mixed', 'textile', 'textile', render);
    assert.equal(forward.equal, true);
    const back = await api.convertPreservingPreview(forward.text, 'textile', 'textile', 'markdown', 'mixed', render);
    assert.equal(back.equal, true);
    assert.equal(back.text, source);
  });

  test('converts a paragraph that has both a footnote and a reference link to Textile syntax', async () => {
    // 脚注参照と参照リンクが同じ段落にあっても、HTMLではなく同じ意味のTextileの記法にする。
    const source = 'A[^a] see [x][r].\n\n[^a]: note\n\n[r]: https://example.com/\n';
    const result = await api.convertPreservingPreview(source, 'markdown', 'mixed', 'textile', 'textile', render);
    assert.equal(result.equal, true);
    assert.doesNotMatch(result.text, /<[a-z]/i);
    assert.ok(result.text.includes('A[1] see "x":https://example.com/.'));
    assert.ok(result.text.includes('fn1. note'));
  });

  test('keeps front matter as a Textile comment and restores it when converting back', async () => {
    const source = '---\nmarp: true\ntheme: gaia\n---\n\n# Slide\n\ntext\n';
    const forward = await api.convertPreservingPreview(source, 'markdown', 'mixed', 'textile', 'textile', render);
    assert.ok(forward.text.startsWith('###. ---\nmarp: true\ntheme: gaia\n---\n'));
    assert.ok(forward.text.includes('h1. Slide'));
    // front matterはTextileのプレビューに表示されない。
    assert.ok(!renderSync(forward.text, 'textile').map((block) => block.html).join('').replace(/<!--[\s\S]*?-->/g, '').includes('marp'));
    const back = await api.convertPreservingPreview(forward.text, 'textile', 'textile', 'markdown', 'mixed', render);
    assert.equal(back.text, source);
  });

  /**
   * CRLFのfront matterも、LFと同じ結果になる（CRLFを改行2つと数えない）。
   */
  test('treats CRLF front matter like LF when deciding whether it contains a blank line', async () => {
    for (const [source, expected] of [
      ['---\r\ntitle: x\r\n---\r\n# T\r\n', '###. ---\r\ntitle: x\r\n---\r\n\r\nh1. T\r\n'],
      ['---\r\na: 1\r\n\r\nb: 2\r\n---\r\n\r\n# T\r\n', '###.. ---\r\na: 1\r\n\r\nb: 2\r\n---\r\n\r\np. \r\n\r\nh1. T\r\n'],
    ]) {
      const lf = source.replace(/\r\n/g, '\n');
      const lfResult = await api.convertPreservingPreview(lf, 'markdown', 'mixed', 'textile', 'textile', render);
      const result = await api.convertPreservingPreview(source, 'markdown', 'mixed', 'textile', 'textile', render);
      assert.equal(result.text, expected, JSON.stringify(source));
      assert.equal(result.text, lfResult.text.replace(/\n/g, '\r\n'), JSON.stringify(source));
    }
  });
});

/**
 * CLIだけの規則: 返す位置が、front matterを含む変換前の文書での位置になる。
 */
describe('CLI-only source offsets', () => {
  test('returns the first difference and the reported lines as offsets in the whole source, after the front matter, including the lines of the front matter itself', async () => {
    const source = '---\ntitle: x\n---\n\n# T\n\n> a\n> > nested\n';
    const result = await api.convertPreservingPreview(source, 'markdown', 'mixed', 'textile', 'textile', render);
    assert.equal(result.equal, false);
    assert.equal(api.lineNumberAtOffset(source, result.firstDifferenceOffset), 7);
    assert.deepEqual(result.reportedOffsets.map((offset) => api.lineNumberAtOffset(source, offset)), [1, 2, 3, 7, 8]);
    const textile = '###. ---\ntitle: x\n---\n\nh1. T\n\nbq. a\n\ntext\n\n|\\2. span|\n|a|b|\n';
    const back = await api.convertPreservingPreview(textile, 'textile', 'textile', 'markdown', 'mixed', render);
    for (const offset of back.reportedOffsets) assert.ok(api.lineNumberAtOffset(textile, offset) > 3, `${offset}`);
  });

  test('reports no lines for a document that converts with the same meaning', async () => {
    const result = await api.convertPreservingPreview('# T\n\nText **bold**.\n', 'markdown', 'mixed', 'textile', 'textile', render);
    assert.equal(result.equal, true);
    assert.deepEqual(result.reportedOffsets, []);
  });
});

describe('parseHtml', () => {
  test('decodes character references in text and attributes and keeps comments out of the text', () => {
    const nodes = api.parseHtml('<p title="a &amp; b">x &lt; y<!-- c --></p>');
    const paragraph = nodes[0];
    assert.notEqual(typeof paragraph, 'string');
    assert.equal(paragraph.attrs.title, 'a & b');
    assert.equal(api.textContent(nodes), 'x < y');
  });
});

describe('htmlToMarkdown', () => {
  test('restores blocks from the information that the preview HTML keeps', () => {
    assert.equal(api.htmlToMarkdown('<div class="diagram-block mermaid" data-mermaid-source="graph%20TD%0A%20%20A--%3EB"></div>', '\n'),
      '```mermaid\ngraph TD\n  A-->B\n```');
    assert.equal(api.htmlToMarkdown('<div class="diagram-block plantuml" data-language="puml" data-plantuml-source="A%20-%3E%20B"></div>', '\n'), '```puml\nA -> B\n```');
    assert.equal(api.htmlToMarkdown('<span class="math-node math-block" data-math-source="x%5E2"><span>rendered</span></span>', '\n'),
      '$$\nx^2\n$$');
    assert.equal(api.htmlToMarkdown('<ul><li><input disabled="" type="checkbox"> a</li><li><input checked="" disabled="" type="checkbox"> b</li></ul>', '\n'),
      '- [ ] a\n- [x] b');
    assert.equal(api.htmlToMarkdown('<div class="page-break" aria-label=""></div>', '\n'), '<!-- pagebreak -->');
  });

  test('uses CRLF when the document does', () => {
    // 強制改行は行末の空白2つではなく、見えて消えにくい行末のバックスラッシュで書く。
    assert.equal(api.htmlToMarkdown('<p>a<br>b</p>', '\r\n'), 'a\\\r\nb');
    assert.equal(api.htmlToMarkdown('<h2>a<br>b</h2>', '\r\n'), 'a\\\r\nb\r\n---');
    // 段落末尾の<br>は書けないため、文字として表示される`\`を末尾に残さない。
    assert.equal(api.htmlToMarkdown('<p>a<br></p>', '\n'), 'a');
  });

  test('escapes only characters that would become syntax', () => {
    assert.equal(api.htmlToMarkdown('<p>snake_case a * b [note]</p>', '\n'), 'snake_case a \\* b [note]');
    assert.equal(api.htmlToMarkdown('<p><a href="https://e.com/">[x]</a></p>', '\n'), '[\\[x\\]](https://e.com/)');
  });

  test('returns undefined for HTML that it cannot express', () => {
    assert.equal(api.htmlToMarkdown('<details><summary>s</summary>x</details>', '\n'), undefined);
  });
});

describe('htmlToTextile', () => {
  test('restores Textile block attributes and omits signatures and automatic ids by default', () => {
    assert.equal(api.htmlToTextile('<p style="text-align:right">r</p>', '\n'), 'p>. r');
    assert.equal(api.htmlToTextile('<p>plain</p>', '\n'), 'plain');
    assert.equal(api.htmlToTextile('<p>plain</p>', '\n', true), 'p. plain');
    assert.equal(api.htmlToTextile('<h2 id="auto">T</h2>', '\n'), 'h2. T');
    assert.equal(api.htmlToTextile('<h2 id="auto">T</h2>', '\n', true), 'h2(#auto). T');
    assert.equal(api.htmlToTextile('<dl>\n\t<dt>term</dt>\n\t<dd>definition</dd>\n</dl>', '\n'), '- term := definition');
  });

  test('restores image links and class links', () => {
    assert.equal(api.htmlToTextile('<p><a href="https://e.com/"><img src="a.svg" alt="A"></a></p>', '\n'), '!a.svg(A)!:https://e.com/');
    assert.equal(api.htmlToTextile('<p><a class="c" href="https://e.com/">S</a></p>', '\n'), '"(c)S":https://e.com/');
  });
});

describe('comparePreviewBlocks', () => {
  test('treats renderer-internal differences between Textile and Markdown as equal', () => {
    // 見出し・強調・リンク・表・コードで、記法は違っても見た目が同じもの。
    assert.equal(api.comparePreviewBlocks(
      renderSync('h1. Title\n\np. *bold* and "link":https://e.com/\n\n|_. A |_. B |\n|1|2|\n\nbc(ruby). puts 1\n', 'textile'),
      renderSync('# Title\n\n**bold** and [link](https://e.com/)\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n<pre><code class="ruby">puts 1</code></pre>\n', 'mixed')
    ).equal, true);
  });

  test('treats the code block header bar (language name and copy button) as presentation, not meaning', () => {
    // 比較は変換の誤りを見つけるためのもの。構文の意味が同じコードブロックは、見出し帯の有無を違いとしない。
    assert.equal(api.comparePreviewBlocks(renderSync('bc(ruby). puts 1\n', 'textile'), renderSync('```ruby\nputs 1\n```\n', 'mixed')).equal, true);
    // 言語・本文の違いは意味の違いとして検出する。
    assert.equal(api.comparePreviewBlocks(renderSync('bc(ruby). puts 1\n', 'textile'), renderSync('```js\nputs 1\n```\n', 'mixed')).equal, false);
    assert.equal(api.comparePreviewBlocks(renderSync('bc(ruby). puts 1\n', 'textile'), renderSync('```ruby\nputs 2\n```\n', 'mixed')).equal, false);
  });

  test('treats an image tooltip that repeats the alternative text as presentation', () => {
    assert.equal(api.comparePreviewBlocks(renderSync('!a.png(alt)!', 'textile'), renderSync('![alt](a.png)', 'mixed')).equal, true);
  });

  test('detects visible differences', () => {
    // 文字の違い
    assert.equal(api.comparePreviewBlocks(renderSync('a "quote"', 'mixed'), renderSync('a “quote”', 'mixed')).equal, false);
    // コードの字下げの違い
    assert.equal(api.comparePreviewBlocks(renderSync('```\n  a\n```\n', 'mixed'), renderSync('```\na\n```\n', 'mixed')).equal, false);
    // コードの言語（構文強調の色）の違い
    assert.equal(api.comparePreviewBlocks(renderSync('```ruby\na\n```\n', 'mixed'), renderSync('```js\na\n```\n', 'mixed')).equal, false);
    // リンク先の違い
    assert.equal(api.comparePreviewBlocks(renderSync('[a](https://a/)', 'mixed'), renderSync('[a](https://b/)', 'mixed')).equal, false);
    // 要素の種類の違い（見出しと段落）
    assert.equal(api.comparePreviewBlocks(renderSync('# a', 'mixed'), renderSync('a', 'mixed')).equal, false);
    // <pre>と<pre><code>の違い
    assert.equal(api.comparePreviewBlocks(renderSync('pre. a\n', 'textile'), renderSync('bc. a\n', 'textile')).equal, false);
  });

  test('detects differences in visible attributes and inline spacing (third review findings)', () => {
    for (const [left, leftFormat, right, rightFormat] of [
      // 画像の寄せ方（data-mve-image-align・align）
      ['!>a.png!', 'textile', '![](a.png)', 'mixed'],
      ['!=a.png!', 'textile', '![](a.png)', 'mixed'],
      // 画像の代替文字列（画像のtitle＝ツールチップは表示上の装飾として比べない。別のテストで確かめる）
      ['![tip](a.png)', 'mixed', '![x](a.png)', 'mixed'],
      // 番号付きリストの開始番号
      ['3. a', 'mixed', '1. a', 'mixed'],
      // 段落・見出しの配置（style）
      ['p>. x', 'textile', 'p. x', 'textile'],
      ['h1>. T', 'textile', 'h1. T', 'textile'],
      // セル結合（colspan）
      ['|\\2. a|\n|b|c|', 'textile', '|a|\n|b|c|', 'textile'],
      // 表の属性
      ['<table border="1"><tr><td>a</td></tr></table>', 'mixed', '<table><tr><td>a</td></tr></table>', 'mixed'],
      // 強調タグの属性
      ['<em style="color:red">a</em>', 'mixed', '*a*', 'mixed'],
      // リンクのtitle
      ['[a](u "tip")', 'mixed', '[a](u)', 'mixed'],
      // インライン要素の間の空白の有無
      ['**a** *b*', 'mixed', '**a***b*', 'mixed'],
      // インラインコード内の空白
      ['`a  b`', 'mixed', '`a b`', 'mixed'],
      // クラス付きリンク
      ['"(cls). a":https://e/', 'textile', '"a":https://e/', 'textile'],
    ]) {
      assert.equal(api.comparePreviewBlocks(renderSync(left, leftFormat), renderSync(right, rightFormat)).equal, false, `${left} vs ${right}`);
    }
  });

  test('ignores line-ending and character-reference differences that browsers display identically', () => {
    assert.equal(api.normalizePreviewHtml('<pre><code>a\r\nb</code></pre>'), api.normalizePreviewHtml('<pre><code>a\nb</code></pre>'));
    assert.equal(api.normalizePreviewHtml('<p>A &#124; B</p>'), api.normalizePreviewHtml('<p>A | B</p>'));
    // 描画器によって本文の`>`を文字参照で書くかどうかが違う（表示は同じ）。
    assert.equal(api.normalizePreviewHtml('<p>A --&gt; B</p>'), api.normalizePreviewHtml('<p>A --> B</p>'));
    assert.notEqual(api.normalizePreviewHtml('<p>A &lt; B</p>'), api.normalizePreviewHtml('<p>A &gt; B</p>'));
  });

  test('reports the source offset of the first differing block', () => {
    const source = '# Same\n\nSame text.\n\nDifferent text.\n';
    const comparison = api.comparePreviewBlocks(renderSync(source, 'mixed'), renderSync('# Same\n\nSame text.\n\nChanged text.\n', 'mixed'));
    assert.equal(comparison.equal, false);
    assert.equal(api.lineNumberAtOffset(source, comparison.firstDifferenceOffset ?? -1), 5);
  });
});

describe('lineNumberAtOffset', () => {
  test('counts CRLF, CR, and LF as one line break each and clamps out-of-range offsets', () => {
    assert.equal(api.lineNumberAtOffset('a\r\nb\rc\nd', 0), 1);
    assert.equal(api.lineNumberAtOffset('a\r\nb\rc\nd', 3), 2);
    assert.equal(api.lineNumberAtOffset('a\r\nb\rc\nd', 7), 4);
    assert.equal(api.lineNumberAtOffset('a\nb', 99), 2);
    assert.equal(api.lineNumberAtOffset('a\nb', -5), 1);
  });
});

describe('comparePreviewBlocks whitespace handling (sixth review findings)', () => {
  test('keeps non-breaking spaces, which are visible, distinct from collapsible whitespace', () => {
    assert.equal(api.comparePreviewBlocks(renderSync('a\u00a0\u00a0\u00a0b', 'mixed'), renderSync('a b', 'mixed')).equal, false);
    assert.equal(api.comparePreviewBlocks(renderSync('<p>\u00a0</p>\n\nx', 'mixed'), renderSync('x', 'mixed')).equal, false);
  });
});

describe('comparePreviewBlocks meaning equivalences (conversion without HTML)', () => {
  // 変換はHTMLへ変換せず、変換先に描画の記法がない要素を同じ意味の記法（言語名付きのコード・原文の文字・コメント）へ写す。
  // 比較はそれらを同じ意味として扱い、内容（文字・図や数式のソース・リンク先）が違う場合は違うと判定することを確かめる。
  for (const [name, left, leftFormat, right, rightFormat] of [
    ['task list', '- [ ] todo\n- [x] done\n', 'mixed', '* [ ] todo\n* [x] done\n', 'textile'],
    ['task list with an uppercase mark', '- [X] done\n', 'mixed', '* [x] done\n', 'textile'],
    ['mermaid diagram', '```mermaid\ngraph TD\n  A-->B\n```\n', 'mixed', 'bc(mermaid). graph TD\n  A-->B\n', 'textile'],
    ['plantuml diagram', '```plantuml\nA -> B\n```\n', 'mixed', 'bc(plantuml). A -> B\n', 'textile'],
    ['puml diagram', '```puml\nA -> B\n```\n', 'mixed', 'bc(puml). A -> B\n', 'textile'],
    ['inline math', 'in $x^2$ ok\n', 'mixed', 'in ==$x&#94;2$== ok\n', 'textile'],
    ['display math', '$$\nx^2 + y^2\n$$\n', 'mixed', 'bc(math). x^2 + y^2\n', 'textile'],
    ['table of contents', '[TOC]\n\n# H\n', 'mixed', '[TOC]\n\nh1. H\n', 'textile'],
    ['page break', 'a\n\n<!-- pagebreak -->\n\nb\n', 'mixed', 'a\n\n<!-- pagebreak -->\n\nb\n', 'textile'],
    ['highlight', 'hi ==mark== there\n', 'mixed', 'hi %(mark)mark% there\n', 'textile'],
    ['callout', '> [!NOTE]\\\n> body\n', 'mixed', 'bq. [!NOTE]\nbody\n', 'textile'],
    ['abbreviation', 'ABC(Desc) x\n', 'textile', 'ABC(Desc) x\n', 'mixed'],
    ['definition list', '- term := def\n', 'textile', '- term := def\n', 'mixed'],
    ['image title', '![x](a.png "tip")\n', 'mixed', '!a.png(x)!\n', 'textile'],
    ['heading id', '# 見出し {#custom-id}\n', 'mixed', 'h1(#custom-id). 見出し\n', 'textile'],
    ['loose list', '- a\n\n- b\n', 'mixed', '* a\n* b\n', 'textile'],
    ['second paragraph in a list item', '- a\n\n  second\n- b\n', 'mixed', '* a\nsecond\n* b\n', 'textile'],
  ]) {
    test(`treats ${name} as the same meaning`, () => {
      assert.equal(api.comparePreviewBlocks(renderSync(left, leftFormat), renderSync(right, rightFormat)).equal, true, name);
    });
  }

  for (const [name, left, leftFormat, right, rightFormat] of [
    ['task mark', '- [ ] todo\n', 'mixed', '* [x] todo\n', 'textile'],
    ['mermaid source', '```mermaid\ngraph TD\n  A-->B\n```\n', 'mixed', 'bc(mermaid). graph TD\n  A-->C\n', 'textile'],
    ['plantuml source', '```plantuml\nA -> B\n```\n', 'mixed', 'bc(plantuml). A -> C\n', 'textile'],
    ['math source', 'in $x^2$ ok\n', 'mixed', 'in ==$x&#94;3$== ok\n', 'textile'],
    ['callout type', '> [!NOTE]\\\n> body\n', 'mixed', 'bq. [!TIP]\nbody\n', 'textile'],
    ['abbreviation text', 'ABC(Desc) x\n', 'textile', 'ABC(Other) x\n', 'mixed'],
    ['image alternative text', '![x](a.png "tip")\n', 'mixed', '!a.png(y)!\n', 'textile'],
    ['heading text', '# 見出し {#custom-id}\n', 'mixed', 'h1(#custom-id). 別の見出し\n', 'textile'],
  ]) {
    test(`still detects a different ${name}`, () => {
      assert.equal(api.comparePreviewBlocks(renderSync(left, leftFormat), renderSync(right, rightFormat)).equal, false, name);
    });
  }
});
