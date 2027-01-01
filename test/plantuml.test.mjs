/**
 * @fileoverview PlantUMLの図の描画を、ライブラリの公開APIで検証する。図の種類、配色、無害化、図ごとの失敗、各出力形式、Marp、中断、
 * 時間切れ、描画部品の欠落を対象にする。
 * 実行境界: Node（node:test）。描画にはテスト用ブラウザーを使う。ブラウザーを共有するため、テストは順に実行する。
 * 時間を短くするため、HTMLの確認は1つの文書にまとめ、図ごとに切り出して確かめる。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, rename } from 'node:fs/promises';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';
import { closeBrowser, convert } from '@metrosoft/markdown-easy-converter';
import { browserPath, needsBrowser, readZip, withDirectory, writeFiles } from './helpers.mjs';

/** リポジトリのルート。 */
const root = fileURLToPath(new URL('..', import.meta.url));

/** 変換のたびにブラウザーを起動しないための共通オプション。最後に closeBrowser で閉じる。 */
const browser = { browserPath, rendering: { browserTimeout: 30 }, keepBrowserOpen: true };

/** コードブロックにする。 */
const fence = (source, language = 'plantuml') => `\`\`\`${language}\n${source}\n\`\`\`\n`;
/** `@startuml`で包む。 */
const uml = (body) => `@startuml\n${body}\n@enduml`;

/**
 * 図を1つの文書にまとめてHTMLへ変換し、図ごとのHTMLへ分ける。
 * @param {string[]} blocks - コードブロック。
 * @param {object} [rendering] - 描画の設定。
 * @returns {Promise<{diagrams: string[], warnings: string[]}>} 図の要素（開始タグから次の図の手前まで）と警告。
 */
async function renderHtml(blocks, rendering = {}) {
  const result = await convert(blocks.join('\n'), { ...browser, rendering: { ...browser.rendering, ...rendering }, format: 'html' });
  const diagrams = result.data.split('<div class="diagram-block ').slice(1);
  assert.equal(diagrams.length, blocks.length);
  return { diagrams, warnings: result.warnings };
}

describe('PlantUML', { ...needsBrowser, timeout: 180_000 }, () => {
  after(() => closeBrowser(), { timeout: 60_000 });

  test('draws each kind of diagram, with or without @startuml, next to Mermaid', async () => {
    const { diagrams, warnings } = await renderHtml([
      fence('利用者 -> API : ログイン'),
      fence(uml('class 注文\nclass 明細\n注文 *-- 明細'), 'puml'),
      fence('graph TD\n  A --> B', 'mermaid'),
      fence(uml('start\n:受付;\nfork\n:甲;\nfork again\n:乙;\nend fork\nstop'), 'PlantUML'),
      fence(uml('[*] --> 下書き\n下書き --> [*]')),
      fence('@startmindmap\n* 根\n** 枝\n@endmindmap'),
      fence(uml('class A\nnote right: <&heart> <:smile:>')),
    ]);
    assert.deepEqual(warnings, []);
    for (const [index, label] of [[0, 'ログイン'], [1, '明細'], [3, '受付'], [4, '下書き'], [5, '枝']]) {
      assert.match(diagrams[index], /^plantuml"[^>]*data-plantuml-status="ready"[^>]*><svg\b/, label);
      assert.ok(diagrams[index].includes(`>${label}<`), label);
    }
    assert.match(diagrams[2], /^mermaid"[^>]*data-mermaid-status="ready"/);
    // 1つのページに並ぶ図のIDが重なると、参照先が別の図になる。
    const ids = diagrams.flatMap((diagram) => [...diagram.matchAll(/ id="([^"]+)"/g)].map((match) => match[1]));
    assert.equal(new Set(ids).size, ids.length);
  });

  test('draws a diagram the same way whatever diagram comes before it', async () => {
    // エンジンは直前の図の種類を記憶し、`A -> B`だけの図をクラス図として描くことがある。
    const sequence = fence('Alice -> Bob : x');
    const { diagrams } = await renderHtml([sequence, fence('class A\nclass B'), sequence, fence('[*] --> S'), sequence]);
    const drawing = (html) => /<svg[\s\S]*<\/svg>/.exec(html)[0].replace(/cli-\d+-/g, '');
    assert.match(drawing(diagrams[0]), /stroke-dasharray/, 'the lifelines of a sequence diagram');
    assert.equal(drawing(diagrams[2]), drawing(diagrams[0]));
    assert.equal(drawing(diagrams[4]), drawing(diagrams[0]));
  });

  test('applies the diagram theme only when the source has no styling of its own', async () => {
    const plain = fence('A -> B : x');
    const own = fence(uml('skinparam participantBackgroundColor LightBlue\nA -> B : x'));
    const { diagrams } = await renderHtml([plain, own, fence(uml('class A #pink')), fence(uml('class A {\n#name: String\n}'))], { mermaidTheme: 'dark' });
    assert.match(diagrams[0], /<svg[^>]*style="background:#100f0f"/);
    assert.match(diagrams[1], /<svg[^>]*style="background:#ffffff"/);
    assert.match(diagrams[1], /#ADD8E6/i);
    assert.match(diagrams[2], /<svg[^>]*style="background:#ffffff"/, 'an inline color keeps the original text color');
    assert.match(diagrams[3], /<svg[^>]*style="background:#100f0f"/, 'the visibility mark # is not a color');
    // 要素ごとの色は書き方が図の種類で異なる。淡い色に明るい文字が重なると読めないため、元の配色で描く。
    const pale = /<svg[^>]*style="background:#ffffff"/;
    const colored = await renderHtml([
      fence('A -> B : <back:yellow>x</back>'),
      fence('@startgantt\n[a] lasts 3 days\n[a] is colored in Yellow\n@endgantt'),
      fence('@startmindmap\n*[#Orange] x\n@endmindmap'),
      fence('@startsalt\n{\n  [OK]\n}\n@endsalt'),
      fence('A -> B : <color:black>x</color>'),
      fence('class A #text:black'),
      fence('A -[#navy]> B'),
      fence('A -> B : <latex>x</latex>'),
      fence('A -> B : <:smile:>\nnote right #yellow : x'),
      fence('database D #LightBlue\nnote right: <:smile:>'),
      fence('A -> B : fix #123'),
      fence('class A\nnote right: <:smile:>'),
      fence('class A [[https://example.com]]\nA : [[https://example.com x]]'),
    ], { mermaidTheme: 'dark' });
    colored.diagrams.forEach((diagram, index) => (index < 10 ? assert.match : assert.doesNotMatch)(diagram, pale, `diagram ${index + 1}`));
    // エンジンは黒い背景を出力から省く。白い背景にすると、白い文字と線が消える。
    const black = await renderHtml([
      fence('skinparam backgroundColor black\nskinparam defaultFontColor white\nA -> B : x'),
      fence('<style>\nroot {\n  BackgroundColor #000\n  FontColor white\n}\n</style>\nA -> B : x'),
      fence('!$BGCOLOR = "black"\n!theme cyborg\nA -> B : x'),
      fence('skinparam participantBackgroundColor black\nA -> B : x'),
    ]);
    black.diagrams.forEach((diagram, index) => assert.match(diagram, index < 3 ? /<svg[^>]*style="background:#000000"/ : pale, `black ${index + 1}`));
    const light = await renderHtml([plain], { previewFontFamily: '"Yu Gothic UI", sans-serif' });
    assert.match(light.diagrams[0], /<svg[^>]*style="background:#ffffff"/);
    assert.match(light.diagrams[0], /font-family="Yu Gothic UI, ?sans-serif"/);
  });

  test('replaces only the failed diagram with an error that hides the source', async () => {
    const { diagrams, warnings } = await renderHtml([
      fence(uml('class A {\n}\nSecretMarker ->-> <<')),
      fence('class A\nSecretMarker ->-> <<'),
      fence(uml('!include <C4/C4_Context>')),
      fence(uml('!include SecretMarker.puml')),
      fence(`${uml('A -> B')}\n${uml('C -> D')}`),
      fence('@startditaa\n+-+\n@endditaa'),
      fence('@startgit\n* main\n@endgit'),
      fence(uml('nwdiag {\n  network SecretMarker {\n    a;\n  }\n}')),
      fence(uml('!theme sunlust\nA -> B')),
      fence(uml('')),
      fence("' only a comment\n/' and\nanother '/"),
      fence('@startjson\n{"SecretMarker":\n@endjson'),
      fence(`A -> B : ${'x'.repeat(50_001)}`),
      fence('graph TD\n  A -->', 'mermaid'),
      fence('A -> B : after'),
    ]);
    const reasons = [
      'PlantUML diagram could not be rendered (line 4).',
      'PlantUML diagram could not be rendered (line 2).',
      'PlantUML !include is not supported (line 2).',
      'PlantUML !include is not supported (line 2).',
      'A PlantUML code block can contain only one diagram. Use one code block per diagram.',
      'PlantUML @startditaa is not supported.',
      'PlantUML @startgit is not supported.',
      'This PlantUML diagram type is not supported.',
      'PlantUML diagram could not be rendered (line 2).',
      'PlantUML source is empty.',
      'PlantUML source is empty.',
      'PlantUML data is not valid.',
      'PlantUML source exceeds the 50000 character limit.',
    ];
    reasons.forEach((reason, index) => {
      assert.ok(diagrams[index].includes(`<pre class="plantuml-error-message" role="alert">Could not render the PlantUML diagram\n${reason}</pre>`), reason);
      assert.doesNotMatch(diagrams[index].replace(/data-plantuml-source="[^"]*"/, ''), /SecretMarker/);
    });
    // 種類の違う図は並行して描くため、警告の順序は決まらない。
    assert.deepEqual([...warnings].sort(), [
      ...reasons.map((reason, index) => `PlantUML diagram ${index + 1} could not be rendered (${reason}); an error message was embedded instead.`),
      'Mermaid diagram 1 could not be rendered (Mermaid diagram could not be rendered.); an error message was embedded instead.',
    ].sort());
    assert.match(diagrams[14], /data-plantuml-status="ready"/);
  });

  test('does not mistake the text of a valid diagram for an error, an ID, or another diagram', async () => {
    const { diagrams, warnings } = await renderHtml([
      fence('A -> B : <color:#33FF02>ok</color>'),
      fence(uml('note as N\n@startuml is a keyword\nend note')),
      fence('A -> B : id="x1" and url(#x1)'),
    ]);
    assert.deepEqual(warnings, []);
    assert.match(diagrams[0], />ok</);
    assert.match(diagrams[1], />@startuml is a keyword</);
    assert.match(diagrams[2], />id="x1" and url\(#x1\)</);
  });

  test('keeps converting when raw HTML has a broken diagram attribute', async () => {
    const result = await convert('<div class="diagram-block plantuml" data-plantuml-source="%"></div>\n\nafter', { ...browser, format: 'html' });
    assert.match(result.data, /data-plantuml-status="error"[\s\S]*after/);
  });

  test('leaves no script, external resource, or unsafe link in the SVG', async () => {
    const { diagrams, warnings } = await renderHtml([fence(uml('class A [[javascript:alert(1)]]\nclass B [[https://example.com/ok]]\n'
      + 'note right of A : <img:http://example.com/a.png> <script>alert(1)</script>'))]);
    const svg = /<svg[\s\S]*<\/svg>/.exec(diagrams[0])[0];
    assert.doesNotMatch(svg, /<script|<style|<foreignObject|\son\w+=|(?:href|src)="(?:javascript:|http:)/i);
    assert.doesNotMatch(svg, /href=""|\sclass=|\sdata-/);
    assert.match(svg, /href="https:\/\/example\.com\/ok"/);
    assert.doesNotMatch(svg, /xlink:/, 'the output formats rewrite only href');
    assert.deepEqual(warnings, ['PlantUML diagram 1 contains an image (<img:...>), which is not supported.']);
  });

  test('draws the diagram in every format and in Marp slides', async () => {
    const source = `# T\n\n${fence('A -> B : hello')}`;
    for (const [format, picture] of [['docx', /^word\/media\//], ['xlsx', /^xl\/media\//]]) {
      const result = await convert(source, { ...browser, format });
      assert.deepEqual(result.warnings, [], format);
      const parts = readZip(Buffer.from(result.data));
      assert.ok([...parts.keys()].some((name) => picture.test(name)), format);
      assert.ok([...parts].some(([name, part]) => name.endsWith('.xml') && part.toString('utf8').includes('PlantUML diagram')), `${format}: alternative text`);
    }
    const epub = readZip(Buffer.from((await convert(source, { ...browser, format: 'epub' })).data));
    assert.ok([...epub].some(([name, part]) => name.endsWith('.xhtml') && /<svg[\s\S]*>hello</.test(part.toString('utf8'))));
    const marp = await convert(`---\nmarp: true\n---\n\n${fence('A -> B')}\n---\n\n${fence('A -> B')}\n${fence('class {{{', 'puml')}`, { ...browser, format: 'pdf' });
    assert.deepEqual(marp.warnings, ['PlantUML diagram 2 on slide 2 could not be rendered (PlantUML diagram could not be rendered (line 1).); an error message was embedded instead.']);
  });

  test('stops a diagram that never finishes when the conversion is aborted, and draws the next one', async () => {
    const controller = new AbortController();
    // 辺の密な図は配置の計算に数十秒かかる。計算中はページが応答しないため、ページごと閉じられることを確かめる。
    const dense = Array.from({ length: 720 }, (_, i) => `A${Math.floor(i / 12)} --> A${(Math.floor(i / 12) * 7 + (i % 12) * 13) % 60}`).join('\n');
    const running = convert(fence(`class A0\n${dense}`), { ...browser, format: 'html', signal: controller.signal });
    setTimeout(() => controller.abort(), 3_000);
    const started = Date.now();
    await assert.rejects(running, (error) => error === controller.signal.reason);
    assert.ok(Date.now() - started < 20_000, 'the busy page was closed');
    assert.match((await renderHtml([fence('A -> B : next')])).diagrams[0], /data-plantuml-status="ready"/);
  });

  test('ends with exit code 1 when a drawing component is missing, even with diagrams waiting', async () => {
    await withDirectory(async (directory) => {
      await cp(path.join(root, 'dist'), path.join(directory, 'dist'), { recursive: true });
      for (const name of ['package.json', 'browsers.json']) await cp(path.join(root, name), path.join(directory, name));
      await writeFiles(directory, { 'a.md': `${fence('A -> B')}\n${fence('C -> D')}\n${fence('E -> F')}\n${fence('graph TD\n  A --> B', 'mermaid')}` });
      // 待っていた図が、後片付けの後にブラウザーを起動し直すと、プロセスが終わらなくなる。
      for (const [name, message] of [['plantuml-engine.js', /PlantUML renderer could not be initialized/], ['pele-render-worker.js', /Pele renderer could not be initialized/]]) {
        const file = path.join(directory, 'dist', name);
        await rename(file, `${file}.bak`);
        const result = spawnSync(process.execPath, ['dist/mve-convert.cjs', 'a.md', '-o', 'a.html', '--browser', browserPath],
          { cwd: directory, encoding: 'utf8', timeout: 60_000 });
        await rename(`${file}.bak`, file);
        assert.equal(result.status, 1, `${name}: ${result.stderr}`);
        assert.match(result.stderr, message);
      }
    });
  });
});

test('PlantUML: gives up on a diagram after the time limit and draws the next one on a new page', async () => {
  await withDirectory(async (directory) => {
    const file = path.join(directory, 'plantuml-runtime.mjs');
    await esbuild.build({ entryPoints: [path.join(root, 'src/runtime/plantUml.ts')], outfile: file, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent' });
    const { renderPlantUml, closePlantUmlRenderer } = await import(pathToFileURL(file).href);
    // 実物の図では3分かかるため、ページだけを偽物にする。1つ目のページは描画が終わらず、2つ目は終わる。
    const contexts = [];
    /** 偽のコンテキストを作る。evaluateの1回目はエンジンの有無の確認、2回目が描画である。 */
    const newContext = async () => {
      const first = contexts.length === 0;
      const state = { closed: false };
      contexts.push(state);
      let calls = 0;
      const page = {
        isClosed: () => state.closed, setContent: async () => {}, addScriptTag: async () => {},
        evaluate: () => (calls++ === 0 ? Promise.resolve(true) : first ? new Promise(() => {}) : Promise.resolve({ svg: '<svg/>' })),
      };
      return { route: async () => {}, once() {}, off() {}, newPage: async () => page, close: async () => { state.closed = true; } };
    };
    const options = { theme: 'default', fontFamily: '', idPrefix: 'x', enginePath: file, acquireBrowser: async () => ({ newContext }), timeoutMs: 50 };
    await assert.rejects(renderPlantUml('A -> B', options), { name: 'PlantUmlDiagramError', message: 'PlantUML rendering timed out after 50ms.' });
    assert.equal(contexts[0].closed, true, 'the stuck page is closed');
    assert.equal(await renderPlantUml('A -> B', options), '<svg/>');
    await closePlantUmlRenderer();
    assert.deepEqual(contexts, [{ closed: true }, { closed: true }]);
  });
});
