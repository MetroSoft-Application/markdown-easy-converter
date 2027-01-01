/**
 * @fileoverview MarkdownからHTML/PDF/DOCX/EPUBを出力するCLIのエントリポイント。
 * 引数と設定ファイルを検証し、HTML (src/html.ts) / PDF (src/pdf.ts) / DOCX (src/docx/render.ts) / XLSX (src/xlsx/render.ts) / EPUB (src/epub.ts) の出力処理を呼び出して、
 * ブラウザー資源を解放する。
 */
import path from 'node:path';
import { promises as fs, watch as watchDirectory } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import type { BrowserContext, Page } from 'playwright-core';
import { ensureHtmlExtension, prepareHtmlExport, stripUtf8Bom, writePreparedHtml } from './html';
import { acquirePdfBrowser, closePdfBrowser, embedLocalImages, PdfBrowserUnavailableError, renderPdf, template } from './pdf';
import { renderDocx } from './docx/render';
import { renderEpub } from './epub';
import { renderXlsx } from './xlsx/render';
import type { PdfDocumentInfo } from './pdfInfo';
import { closePeleRenderer, MermaidDiagramError, renderPeleMermaid } from './runtime/peleMermaid';
import { closePlantUmlRenderer, PlantUmlDiagramError, renderPlantUml } from './runtime/plantUml';
import { openPage } from './runtime/openPage';
import { MAX_IMAGE_COUNT, MAX_MERMAID_IMAGE_BYTES, resolveMermaidImageSources } from './runtime/mermaidImages';
import { namespaceMermaidSvg } from './shared/mermaidSvg';
import { decodeLocalResourceSource } from './shared/resourceCheck';
import { DEFAULT_HTML_EXPORT_OPTIONS, DEFAULT_PDF_OPTIONS, PDF_PAPER_FORMATS, isTextReplacementPatternValid, normalizeHtmlExportSettings, normalizePdfOptions, type HtmlExportOptions, type PdfOptions } from './shared/protocol';
import { DEFAULT_FONT_FAMILY_STACK } from './shared/fontFamily';
import { hasMarpFrontMatterCandidate, isMarpMarkdown } from './shared/marpFrontMatter';
import { chooseDocumentTitle, expandHeaderFooterPlaceholders, extractDocumentMetadata, formatLocalDate, FRONT_MATTER_SETTINGS_KEY, normalizeTitle, resolveRenderFormat, type DocumentMetadata, type FrontMatterMode } from './documentMetadata';
import { convertDocumentSyntax, type DocumentSyntax } from './shared/formatConversion';
// 記法変換の検証に使う描画器（marked・textile-js・KaTeXを含む）は、別の配布ファイル（dist/syntax-conversion.cjs）へ分け、
// `--format md|textile`のときだけconvertSyntaxFileで読み込む。CLI本体へ取り込むと、HTML・PDF・DOCXを含むすべての起動で
// 本体の読み込みと構文解析が重くなる。ここでは型だけを参照する。
import type { MarkdownRenderFormat } from './renderer/markdown/markdownRendererCore';
import type * as SyntaxConversionRuntime from './renderer/markdown/syntaxConversionRuntime';
import { commonDirectory, expandInputPatterns, outputPathInDirectory } from './inputPatterns';
import { isPathInsideRoot, type LocalImagePolicy } from './localFiles';
import { renderMarpMarkdown } from './renderer/marp/marpRenderer';
import { createMarpPdfExportContent } from './renderer/marp/marpPdfExport';
import { prepareExportHtml } from './shared/exportHtml';
import { printContentCss } from './shared/printContentCss';
import { getMessages, SUPPORTED_LANGUAGES, type SupportedLanguage } from './shared/messages';
import { collectMergedDocumentLinks, mergeRenderedDocuments, resolveMergedLinks, type MergedDocumentInput } from './merge';

/**
 * バンドルを直接読み込むテストが自動検出の失敗を組み立てられるよう再公開する。
 * npmパッケージの公開 API は src/api.ts だけで、このファイルの export は互換性を保証しない。
 */
export { PdfBrowserUnavailableError };
/** PDF本文の圧縮によりヘッダーの文字列を生成物から検証できないため、テスト用にテンプレート生成を再公開する。 */
export { template as headerFooterTemplate };
/**
 * 文書の結合規則（ID の改名・リンク・目次）をブラウザーで、文書間リンクの解決を Node で直接検証できるよう、テスト用に再公開する。
 * 公開 API として互換性を保証しない。
 */
export { mergeRenderedDocuments, resolveMergedLinks };
/** 応答しないページ作成を模擬して検証できるよう、テスト用に再公開する。 */
export { openPage };
/** 公開 API（src/api.ts）が、YAMLなどの依存を二重に取り込まずに使うための再公開。 */
export { normalizeTitle };

/**
 * ファイル入力型CLIが受け付ける出力形式。拡張子もこの値（`.html`・`.pdf`・`.docx`・`.xlsx`・`.epub`・`.md`・`.textile`）になる。
 * `md`と`textile`は原文の記法を書き換える。ブラウザーは起動せず、変換前後を比べる描画は同じプロセス内で行う。
 */
export type OutputFormat = 'html' | 'pdf' | 'docx' | 'xlsx' | 'epub' | 'md' | 'textile';

/**
 * 原文の記法を書き換える出力形式かを判定する。
 * @param format - 出力形式。
 * @returns `md`または`textile`ならtrue。
 */
function isSyntaxFormat(format: OutputFormat): format is 'md' | 'textile' {
    return format === 'md' || format === 'textile';
}

/** `--config`がないときに、カレントディレクトリから親へ向かって探す設定ファイル名。 */
export const DEFAULT_CONFIG_FILE_NAME = 'mve-convert.json';
/** HTML/PDF/DOCX出力で使用できる見出しテーマ。 */
type Theme = 'dark' | 'light';
/** 変換処理が受け取る正規化済みのCLI引数。 */
export interface Arguments {
    /** 変換する文書の絶対パス。標準入力では`--base-dir`内の仮想パスで、実ファイルは存在しない。 */
    input: string;
    /** コマンドラインの入力指定。ワイルドカードは変換前に展開する。未指定時は`input`だけを変換する。 */
    inputPatterns?: readonly string[];
    /** 標準入力から本文を読むときにtrue。 */
    stdin?: boolean;
    /** ファイルへ書かず標準出力へ出力するときにtrue。`emit`があれば、標準出力の代わりに`emit`へ渡す。 */
    stdout?: boolean;
    /** `stdout`のときの出力の受け取り先。ライブラリ（src/api.ts）が結果をメモリで受け取るために使う。省略時は標準出力。 */
    emit?: (data: string | Buffer) => Promise<void>;
    /** 複数入力の出力先ディレクトリ。入力同士の相対位置を保つ。 */
    outDir?: string;
    /** `--title`で明示された主文書のタイトル。front matterより優先する。 */
    title?: string;
    /** 警告が1件でもあれば、出力後に終了コード1で終える。 */
    strict?: boolean;
    /** 結果を標準出力へJSONで出力する。 */
    json?: boolean;
    /** 設定時は、ワークスペースルートの外のローカルファイルを読み込まない。 */
    restrictLocalFiles?: boolean;
    /** ブラウザー起動の待機時間（ミリ秒）。省略時は5秒。 */
    browserTimeoutMs?: number;
    /** PDF生成全体の待機時間（ミリ秒）。省略時は60秒。 */
    renderTimeoutMs?: number;
    /** 利用者のCSSファイルの絶対パス。指定順に連結する。 */
    cssPaths?: readonly string[];
    /** 読み込み済みの利用者のCSS。 */
    customCss?: string;
    /** YAML front matterの扱い。省略時は`auto`。 */
    frontMatter?: FrontMatterMode;
    /** 警告の通知先。省略時は標準エラーへ出力する。 */
    onWarning?: (message: string) => void;
    /** trueのときは変換後もブラウザーを閉じず、複数入力で再利用する。呼び出し側が閉じる責任を持つ。 */
    keepResources?: boolean;
    output?: string;
    format: OutputFormat;
    /** 生成文言と描画用HTMLの言語。CLI起動時は引数、JSON設定、enの順に決める。 */
    language: SupportedLanguage;
    browserPath?: string;
    workspaceRoot?: string;
    theme: Theme;
    mermaidTheme: 'auto' | 'default' | 'dark' | 'neutral';
    linked: boolean;
    embedImages: boolean;
    outline: boolean;
    force?: boolean;
    markdown?: string;
    pdfOptions?: PdfOptions;
    /**
     * 設定ファイルの`pdf`の検証済み・正規化前の値。front matterの`mve-convert.pdf`と項目単位で重ねるために保持する。
     * 正規化後の`pdfOptions`から重ねると、設定ファイルで省略した項目と既定値を区別できないため。
     */
    pdfConfig?: Record<string, unknown>;
    htmlOptions?: HtmlExportOptions;
    fontFamily?: string;
    mermaidFontSize?: number;
    remoteImagesEnabled?: boolean;
    renderFormat?: 'markdown' | 'mixed' | 'textile';
    configPath?: string;
    /** `--no-config`の指定。trueなら設定ファイルを自動検出しない。 */
    noConfig?: boolean;
    /** `--watch`の指定。trueなら初回の変換後も入力の変更を監視し、変わった入力だけを変換し直す。 */
    watch?: boolean;
    /**
     * `--merge`の指定。trueなら全入力を入力の順に1つのPDF/DOCX/EPUB（`output`、または標準出力）へまとめる。
     * 形式はPDF・DOCX・EPUBだけで、出力先は`-o`で必ず指定する（`parseArguments`で検証済み）。
     */
    merge?: boolean;
    /**
     * `--xlsx-drawio-shapes`の指定。trueなら、XLSXでdraw.ioの図を埋め込んだSVG画像を編集できるExcelの図形にする。
     * XLSX専用（`parseArguments`で検証済み）。省略・falseなら画像として置く（従来の出力）。
     */
    xlsxDrawioShapes?: boolean;
    /**
     * `--docx-drawio-shapes`の指定。trueなら、DOCXでdraw.ioの図を埋め込んだSVG画像を編集できるWordの図形にする。
     * DOCX専用（`--merge`でも使える。`parseArguments`で検証済み）。省略・falseなら画像として置く（従来の出力）。
     */
    docxDrawioShapes?: boolean;
    signal?: AbortSignal;
}

/** CLIバンドル用に複製したレンダラーと印刷素材を格納するディレクトリ。 */
const assetDir = __dirname;
/** 受け付けるコマンドラインオプションと対応させるヘルプ文。 */
const usage = `Usage: mve-convert INPUT.md --format html|pdf|docx|xlsx|epub|md|textile [-o OUTPUT]
       mve-convert INPUT.md "docs/**/*.md" --format html|pdf|docx|xlsx|epub|md|textile --out-dir DIR
       mve-convert - --format html|pdf|docx|xlsx|epub|md|textile [-o OUTPUT] < INPUT.md
       mve-convert INPUT.md "docs/**/*.md" --merge --format pdf|docx|epub -o OUTPUT
  INPUT                   File, wildcard pattern (*, ?, **), or - for stdin
  --format FORMAT         html, pdf, docx, xlsx (Excel grid sheet), epub, or md / textile to rewrite the syntax;
                          optional when -o ends in .html, .htm, .pdf, .docx, .xlsx, .epub, .md, .markdown, or .textile
  -o, --output PATH       Output file (default: INPUT with the format's extension); - for stdout
  --watch                 Convert again whenever an input file changes (Ctrl+C to stop)
  --merge                 Combine all inputs, in order, into one PDF, DOCX, or EPUB (-o)
  --out-dir PATH          Output directory for one or more inputs
  --base-dir PATH         Base directory for relative links when reading stdin
  --title TEXT            Document title (single input or --merge)
  --css PATH              Additional CSS file; can be repeated
  --strict                Exit with code 1 when any warning is reported
  --json                  Write the result to stdout as JSON
  --restrict-local-files  Do not read local files outside the workspace root
  --front-matter MODE     auto removes YAML front matter, render keeps it (default: auto)
  --browser-timeout SEC   Browser startup timeout (default: 5)
  --render-timeout SEC    PDF/DOCX/XLSX generation timeout (default: 60)
  --config PATH           JSON export settings (default: nearest ${DEFAULT_CONFIG_FILE_NAME})
  --no-config             Do not look for ${DEFAULT_CONFIG_FILE_NAME}
  --force                 Overwrite existing output files
  --html-embed-images     Embed local images in HTML
  --workspace-root PATH   Workspace root for root-relative Markdown links
  --browser PATH          Chromium/Edge/Chrome executable for rendering
  --language CODE         Generated labels and HTML lang (default: en)
                          ja, en, zh-cn, ko, fr, de, es; does not translate text
  --theme light|dark      Heading color theme (default: dark)
  --mermaid-theme NAME    auto, default, dark, neutral (default: auto)
  --html-outline          Add the HTML outline sidebar
  --html-linked           Recursively export linked Markdown (HTML)
  --html-no-embed-images  Keep relative image paths (HTML)
  --docx-drawio-shapes    Write draw.io SVG images as editable Word shapes (DOCX)
  --xlsx-drawio-shapes    Write draw.io SVG images as editable Excel shapes (XLSX)
  -h, --help              Show usage
  --version               Show package version
`;

/** タイムアウトとして受け付ける最大秒数。誤って桁の大きい値を与えてCIが長時間止まることを防ぐ。 */
const MAX_TIMEOUT_SECONDS = 3600;

/**
 * タイムアウトの秒数を検証してミリ秒へ変換する。
 * @param name - エラーに表示する設定名。
 * @param value - 数値または数値文字列の秒数。
 * @returns ミリ秒。
 * @throws 0以下、上限超過、または数値でない場合。先頭の`Invalid`により終了コード2になる。
 */
function parseTimeoutSeconds(name: string, value: unknown): number {
    const seconds = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN;
    // 1ミリ秒未満は丸めると0になり、Playwrightでは「タイムアウトなし」を意味してしまうため拒否する。
    if (!Number.isFinite(seconds) || seconds < 0.001 || seconds > MAX_TIMEOUT_SECONDS) {
        throw new Error(`Invalid ${name}: expected seconds between 0.001 and ${MAX_TIMEOUT_SECONDS}.`);
    }
    return Math.round(seconds * 1000);
}

/**
 * CLI引数を正規化済みの変換要求へ解析する。
 * @param argv - 実行ファイル名より後ろの引数。パスは解析処理内で解決する。
 * @returns 変換要求。ヘルプ表示が指定された場合はundefined。
 * @throws オプション、値、必須入力パスが無効な場合にErrorを送出する。
 */
export function parseArguments(argv: readonly string[]): Arguments | undefined {
    if (argv.includes('-h') || argv.includes('--help')) return undefined;
    const inputs: string[] = [];
    let stdin = false;
    let output: string | undefined;
    let outDir: string | undefined;
    let baseDir: string | undefined;
    let title: string | undefined;
    let strict = false;
    let json = false;
    let restrictLocalFiles = false;
    let browserTimeoutMs: number | undefined;
    let renderTimeoutMs: number | undefined;
    let frontMatter: FrontMatterMode | undefined;
    const cssPaths: string[] = [];
    let format: OutputFormat | undefined;
    let language: SupportedLanguage = 'en';
    let browserPath: string | undefined;
    let workspaceRoot: string | undefined;
    let theme: Theme = 'dark';
    // auto は VS Code 拡張との設定互換のための値で、CLI の描画では default と同じに扱う。
    let mermaidTheme: Arguments['mermaidTheme'] = 'auto';
    let linked = false;
    let embedImages = false;
    let outline = false;
    let force = false;
    let configPath: string | undefined;
    let noConfig = false;
    let watch = false;
    let merge = false;
    let xlsxDrawioShapes = false;
    let docxDrawioShapes = false;
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '--no-config') { noConfig = true; continue; }
        if (arg === '--watch') { watch = true; continue; }
        if (arg === '--merge') { merge = true; continue; }
        if (arg === '--xlsx-drawio-shapes') { xlsxDrawioShapes = true; continue; }
        if (arg === '--docx-drawio-shapes') { docxDrawioShapes = true; continue; }
        if (arg === '--html-linked') { linked = true; continue; }
        if (arg === '--html-embed-images') { embedImages = true; continue; }
        if (arg === '--html-no-embed-images') { embedImages = false; continue; }
        if (arg === '--html-outline') { outline = true; continue; }
        if (arg === '--force') { force = true; continue; }
        if (arg === '--strict') { strict = true; continue; }
        if (arg === '--json') { json = true; continue; }
        if (arg === '--restrict-local-files') { restrictLocalFiles = true; continue; }
        if (arg === '-') { stdin = true; continue; }
        if (!arg.startsWith('-')) {
            inputs.push(arg);
            continue;
        }
        const value = argv[++index];
        if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
        switch (arg) {
            case '-o':
            case '--output':
                output = value;
                break;
            case '--out-dir':
                outDir = path.resolve(value);
                break;
            case '--base-dir':
                baseDir = path.resolve(value);
                break;
            case '--title':
                title = normalizeTitle(value);
                if (title === undefined) throw new Error('Invalid title: the value is empty.');
                break;
            case '--css':
                cssPaths.push(path.resolve(value));
                break;
            case '--front-matter':
                if (value !== 'auto' && value !== 'render') throw new Error('Invalid front matter mode: ' + value);
                frontMatter = value;
                break;
            case '--browser-timeout':
                browserTimeoutMs = parseTimeoutSeconds('browser timeout', value);
                break;
            case '--render-timeout':
                renderTimeoutMs = parseTimeoutSeconds('render timeout', value);
                break;
            case '--format':
                if (value !== 'html' && value !== 'pdf' && value !== 'docx' && value !== 'xlsx' && value !== 'epub' && value !== 'md' && value !== 'textile') {
                    throw new Error('Invalid format: ' + value);
                }
                format = value;
                break;
            case '--config':
                configPath = path.resolve(value);
                break;
            case '--language':
                if (!(SUPPORTED_LANGUAGES as readonly string[]).includes(value)) throw new Error('Invalid language: ' + value);
                language = value as SupportedLanguage;
                break;
            case '--browser':
                browserPath = value;
                break;
            case '--workspace-root':
                workspaceRoot = value;
                break;
            case '--theme':
                if (value !== 'dark' && value !== 'light') throw new Error('Invalid theme: ' + value);
                theme = value;
                break;
            case '--mermaid-theme':
                if (value !== 'auto' && value !== 'default' && value !== 'dark' && value !== 'neutral') throw new Error('Invalid Mermaid theme: ' + value);
                mermaidTheme = value;
                break;
            default:
                throw new Error('Unknown argument: ' + arg);
        }
    }
    if (!stdin && !inputs.length) throw new Error('Input Markdown path is required.');
    if (stdin && inputs.length) throw new Error('Only one input is supported when reading standard input.');
    if (!format && output) {
        // 拡張子で判定できない出力先は、従来どおり--formatの指定漏れとして扱う。
        const extension = path.extname(output).toLowerCase();
        if (extension === '.html' || extension === '.htm') format = 'html';
        else if (extension === '.pdf') format = 'pdf';
        else if (extension === '.docx') format = 'docx';
        else if (extension === '.xlsx') format = 'xlsx';
        else if (extension === '.epub') format = 'epub';
        else if (extension === '.md' || extension === '.markdown') format = 'md';
        else if (extension === '.textile') format = 'textile';
    }
    if (!format) throw new Error('--format html|pdf|docx|xlsx|epub|md|textile is required.');
    if (format !== 'html' && (linked || outline || argv.includes('--html-embed-images') || argv.includes('--html-no-embed-images'))) {
        throw new Error('--html-embed-images, --html-no-embed-images, --html-linked, and --html-outline are HTML-only options.');
    }
    if (format !== 'xlsx' && xlsxDrawioShapes) throw new Error('Invalid --xlsx-drawio-shapes: it supports --format xlsx only.');
    if (format !== 'docx' && docxDrawioShapes) throw new Error('Invalid --docx-drawio-shapes: it supports --format docx only.');
    if (output && outDir) throw new Error('Invalid output: --output and --out-dir cannot be combined.');
    if (stdin && outDir) throw new Error('Invalid output: --out-dir cannot be combined with standard input.');
    if (baseDir && !stdin) throw new Error('Invalid --base-dir: it applies only when reading standard input.');
    // 入力がファイルでも`-o -`なら標準出力へ書く。標準入力は既定の出力先がないため標準出力へ書く。
    const stdout = output === '-' || (stdin && !output);
    if (stdout && json) throw new Error('Invalid output: --json cannot be combined with standard output.');
    if (configPath && noConfig) throw new Error('Invalid configuration: --config and --no-config cannot be combined.');
    // 監視は実ファイルの変更を待つため、標準入出力では成り立たない。--jsonは結果を1度だけ出す形式のため組み合わせない。
    if (watch && (stdin || stdout)) throw new Error('Invalid --watch: it cannot be combined with standard input or output.');
    if (watch && json) throw new Error('Invalid --watch: it cannot be combined with --json.');
    // 結合は1冊の文書になる形式だけが対象。出力は1ファイルのため、入力から既定の出力先を決めず-oで明示させる。
    if (merge && format !== 'pdf' && format !== 'docx' && format !== 'epub') throw new Error('Invalid --merge: it supports --format pdf, docx, and epub only.');
    if (merge && stdin) throw new Error('Invalid --merge: it cannot be combined with standard input.');
    if (merge && !output) throw new Error('Invalid --merge: name the merged file with -o (or -o - for standard output).');
    const virtualInput = path.join(baseDir ?? process.cwd(), 'stdin.md');
    return {
        input: stdin ? virtualInput : path.resolve(inputs[0]),
        inputPatterns: stdin ? undefined : inputs, stdin, stdout, outDir, title, strict, json,
        restrictLocalFiles, browserTimeoutMs, renderTimeoutMs, cssPaths, frontMatter,
        output: output && output !== '-' ? path.resolve(output) : undefined, format,
        language, browserPath, workspaceRoot, theme, mermaidTheme, linked, embedImages, outline, force, configPath,
        noConfig, watch, merge, xlsxDrawioShapes, docxDrawioShapes
    };
}

/**
 * JSON設定の誤記を出力前に検出する。数値の範囲補正は既存の正規化へ委ねる。
 * @param name - エラーに表示する設定オブジェクト名。
 * @param value - 検証対象のJSON値。
 * @param fields - 許可するキーとその値の検証関数。
 * @returns 型とキーが検証済みの設定オブジェクト。
 */
export function validateFields(
    name: string, value: unknown, fields: Record<string, (item: unknown) => boolean>
): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} must be an object.`);
    const object = value as Record<string, unknown>;
    for (const [key, item] of Object.entries(object)) {
        if (!Object.hasOwn(fields, key)) throw new Error(`Unknown ${name} key: ${key}`);
        if (!fields[key](item)) throw new Error(`Invalid ${name}.${key}.`);
    }
    return object;
}

/**
 * PDFとHTMLのJSON設定を、既存の正規化で値が黙って消える前に検証する。
 * @param pdf - PDF設定候補。
 * @param html - HTML設定候補。
 */
function validateExportConfig(pdf: unknown, html: unknown): void {
    const string = (item: unknown): boolean => typeof item === 'string';
    const boolean = (item: unknown): boolean => typeof item === 'boolean';
    const numeric = (item: unknown): boolean =>
        (typeof item === 'number' || typeof item === 'string') && item !== '' && Number.isFinite(Number(item));
    /** ヘッダー・フッターの文字揃えとして有効な値かを判定する。 */
    const align = (item: unknown): boolean => item === 'left' || item === 'center' || item === 'right';
    if (pdf !== undefined) {
        validateFields('pdf', pdf, {
            format: (item) => string(item) && (PDF_PAPER_FORMATS as readonly unknown[]).includes(item),
            orientation: (item) => item === 'portrait' || item === 'landscape',
            margins: (item) => {
                validateFields('pdf.margins', item,
                    { top: numeric, right: numeric, bottom: numeric, left: numeric }); return true;
            },
            header: string, footer: string,
            textReplacements: (item) => Array.isArray(item) && item.every((rule) => {
                const value = validateFields('pdf.textReplacements[]', rule,
                    { pattern: string, replacement: string });
                return string(value.pattern) && isTextReplacementPatternValid(value.pattern as string)
                    && string(value.replacement);
            }),
            fontFamily: string, bodyFontSize: numeric,
            headingFontSizes: (item) => {
                validateFields('pdf.headingFontSizes', item,
                    { h1: numeric, h2: numeric, h3: numeric, h4: numeric, h5: numeric, h6: numeric }); return true;
            },
            codeFontSize: numeric, lineHeight: numeric, paragraphSpacing: numeric,
            headerAlign: align, footerAlign: align,
            headerFooterFontSize: numeric, headerFooterPadding: numeric,
            saveWithoutDialog: boolean
        });
    }
    if (html !== undefined) validateFields('html', html, {
        embedImages: boolean, convertLinkedMarkdown: boolean,
        showOutlineSidebar: boolean, saveWithoutDialog: boolean
    });
}

/**
 * `--config`がないときに使う設定ファイルを、開始ディレクトリから親へ向かって探す。
 * 入力ごとではなくカレントディレクトリを基準にするのは、設定が実行全体（全入力）に1つだけ適用されるため。
 * @param start - 探索を始めるディレクトリ（カレントディレクトリ）。
 * @returns 最も近い`mve-convert.json`の絶対パス。ルートまで見つからなければundefined。
 * @throws 読み取り権限がないなど、ENOENT・ENOTDIR以外で存在を確認できない場合はエラーを伝播する（黙って既定値で変換しない）。
 */
async function findConfigFile(start: string): Promise<string | undefined> {
    for (let directory = path.resolve(start); ; directory = path.dirname(directory)) {
        const candidate = path.join(directory, DEFAULT_CONFIG_FILE_NAME);
        try {
            // 同名のディレクトリは設定ファイルではないため読み飛ばし、さらに親を探す。
            if ((await fs.stat(candidate)).isFile()) return candidate;
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
        }
        if (path.dirname(directory) === directory) return undefined;
    }
}

/**
 * Resolve JSON settings before touching any output file.
 * `--config`がなく`--no-config`もなければ、カレントディレクトリから親へ向かって`mve-convert.json`を探して使う。
 * JSON.parseはBOMを構文エラーとして扱うため、メモ帳などがBOM付きで保存した設定も読めるよう先に除去する。
 */
async function loadConfig(parsed: Arguments, argv: readonly string[]): Promise<Arguments> {
    if (parsed.configPath || parsed.noConfig) return readConfig(parsed, argv);
    const found = await findConfigFile(process.cwd());
    if (!found) return parsed;
    try {
        return await readConfig({ ...parsed, configPath: found }, argv);
    } catch (error) {
        // 利用者が指定していない設定ファイルの誤りは、どのファイルかを示さないと原因が分からないため場所を添える。
        // 文言の先頭は変えず、終了コードの判定（exitCodeFor）を保つ。
        if (error instanceof Error) error.message += ` (in ${found}; pass --no-config to ignore it)`;
        throw error;
    }
}

/**
 * `args.configPath`の設定ファイルを読み、引数へ反映する。コマンドラインの指定が設定ファイルより優先する。
 * @param args - 解析済みの引数。`configPath`がなければそのまま返す。
 * @param argv - 指定の有無を判定する元の引数。
 * @returns 設定を反映した変換要求。
 * @throws 設定ファイルを読めない、JSONが壊れている、未知のキーや無効な値がある場合。
 */
async function readConfig(args: Arguments, argv: readonly string[]): Promise<Arguments> {
    const configPath = args.configPath;
    if (!configPath) return args;
    const base = path.dirname(configPath);
    let raw: unknown;
    try {
        raw = JSON.parse(stripUtf8Bom(await fs.readFile(configPath, 'utf8')));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code) throw error;
        throw new Error(`Invalid JSON configuration: ${error instanceof Error ? error.message : String(error)}`);
    }
    return applyConfig(args, raw, base, argv);
}

/**
 * 設定ファイルと同じ形の値を検証し、引数へ反映する。設定ファイルと、ライブラリ（src/api.ts）のオプションで共用する。
 * @param args - 既定値またはコマンドラインの値を持つ変換要求。
 * @param raw - 検証前の設定値。
 * @param base - 設定内の相対パスの基準にするディレクトリ。
 * @param argv - 設定より優先するオプションの有無を判定するコマンドライン。ライブラリでは空。
 * @returns 設定を反映した変換要求。
 * @throws 未知のキーや無効な値がある場合。
 */
export function applyConfig(args: Arguments, raw: unknown, base: string, argv: readonly string[]): Arguments {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Configuration must be a JSON object.');
    const config = raw as Record<string, unknown>;
    for (const key of Object.keys(config)) {
        if (!['rendering', 'pdf', 'html', 'browserPath', 'workspaceRoot'].includes(key)) throw new Error(`Unknown configuration key: ${key}`);
    }
    const rendering = (config.rendering ?? {}) as Record<string, unknown>;
    if (!rendering || typeof rendering !== 'object' || Array.isArray(rendering)) throw new Error('rendering must be an object.');
    for (const key of Object.keys(rendering)) {
        if (!['renderFormat', 'editorTheme', 'previewFontFamily', 'remoteImagesEnabled', 'mermaidTheme', 'mermaidFontSize', 'language',
            'frontMatter', 'restrictLocalFiles', 'css', 'browserTimeout', 'renderTimeout'].includes(key)) {
            throw new Error(`Unknown rendering key: ${key}`);
        }
    }
    const format = rendering.renderFormat;
    if (format !== undefined && !['auto', 'markdown', 'mixed', 'textile'].includes(String(format))) throw new Error('Invalid renderFormat.');
    const theme = rendering.editorTheme;
    if (theme !== undefined && theme !== 'dark' && theme !== 'light') throw new Error('Invalid editorTheme.');
    const mermaid = rendering.mermaidTheme;
    if (mermaid !== undefined && !['auto', 'default', 'dark', 'neutral'].includes(String(mermaid))) throw new Error('Invalid mermaidTheme.');
    const fontSize = rendering.mermaidFontSize;
    if (fontSize !== undefined && (typeof fontSize !== 'number' || fontSize < 8 || fontSize > 48)) throw new Error('Invalid mermaidFontSize.');
    if (rendering.previewFontFamily !== undefined && typeof rendering.previewFontFamily !== 'string') throw new Error('Invalid previewFontFamily.');
    const remote = rendering.remoteImagesEnabled;
    if (remote !== undefined && typeof remote !== 'boolean') throw new Error('Invalid remoteImagesEnabled.');
    const language = rendering.language;
    if (language !== undefined && !(SUPPORTED_LANGUAGES as readonly unknown[]).includes(language)) throw new Error('Invalid language.');
    const frontMatter = rendering.frontMatter;
    if (frontMatter !== undefined && frontMatter !== 'auto' && frontMatter !== 'render') throw new Error('Invalid frontMatter.');
    const restrict = rendering.restrictLocalFiles;
    if (restrict !== undefined && typeof restrict !== 'boolean') throw new Error('Invalid restrictLocalFiles.');
    const css = rendering.css;
    if (css !== undefined && typeof css !== 'string' && !(Array.isArray(css) && css.every((item) => typeof item === 'string'))) {
        throw new Error('Invalid css.');
    }
    const browserTimeout = rendering.browserTimeout === undefined ? undefined : parseTimeoutSeconds('browserTimeout', rendering.browserTimeout);
    const renderTimeout = rendering.renderTimeout === undefined ? undefined : parseTimeoutSeconds('renderTimeout', rendering.renderTimeout);
    const pdf = config.pdf;
    const html = config.html;
    if (pdf !== undefined && (!pdf || typeof pdf !== 'object' || Array.isArray(pdf))) throw new Error('pdf must be an object.');
    if (html !== undefined && (!html || typeof html !== 'object' || Array.isArray(html))) throw new Error('html must be an object.');
    validateExportConfig(pdf, html);
    if (config.browserPath !== undefined && typeof config.browserPath !== 'string') throw new Error('browserPath must be a string.');
    if (config.workspaceRoot !== undefined && typeof config.workspaceRoot !== 'string') throw new Error('workspaceRoot must be a string.');
    return {
        ...args,
        frontMatter: args.frontMatter ?? frontMatter as FrontMatterMode | undefined,
        restrictLocalFiles: args.restrictLocalFiles || restrict === true,
        browserTimeoutMs: args.browserTimeoutMs ?? browserTimeout,
        renderTimeoutMs: args.renderTimeoutMs ?? renderTimeout,
        // --cssは設定ファイルのcssを追加ではなく置換する。他のオプションと同じ優先順位にするため。
        cssPaths: args.cssPaths?.length ? args.cssPaths
            : css === undefined ? args.cssPaths : [css].flat().map((item) => path.resolve(base, item as string)),
        language: argv.includes('--language') ? args.language : (language as SupportedLanguage | undefined) ?? args.language,
        theme: argv.includes('--theme') ? args.theme : (theme as Theme | undefined) ?? args.theme,
        mermaidTheme: argv.includes('--mermaid-theme') ? args.mermaidTheme :
            (mermaid as Arguments['mermaidTheme'] | undefined) ?? args.mermaidTheme,
        mermaidFontSize: fontSize as number | undefined,
        remoteImagesEnabled: remote as boolean | undefined,
        renderFormat: format === 'auto' ? undefined : format as Arguments['renderFormat'],
        fontFamily: rendering.previewFontFamily as string | undefined,
        browserPath: argv.includes('--browser') ? args.browserPath : config.browserPath ? path.resolve(base, config.browserPath) : args.browserPath,
        workspaceRoot: argv.includes('--workspace-root') ? args.workspaceRoot : config.workspaceRoot ? path.resolve(base, config.workspaceRoot) : args.workspaceRoot,
        pdfOptions: pdf ? normalizePdfOptions(pdf) : undefined,
        pdfConfig: pdf ? pdf as Record<string, unknown> : undefined,
        htmlOptions: html ? normalizeHtmlExportSettings(html) : undefined,
        linked: argv.includes('--html-linked') ? true : html ? Boolean((html as Record<string, unknown>).convertLinkedMarkdown) : args.linked,
        // 画像フラグはJSONより優先し、両方指定された場合は引数解析で最後に読んだ値を使う。
        embedImages: argv.includes('--html-no-embed-images') || argv.includes('--html-embed-images')
            ? args.embedImages : html ? Boolean((html as Record<string, unknown>).embedImages) : args.embedImages,
        outline: argv.includes('--html-outline') ? true : html ? Boolean((html as Record<string, unknown>).showOutlineSidebar) : args.outline
    };
}

/**
 * front matterの`mve-convert`（文書ごとの出力設定）を検証し、設定ファイルの`pdf`へ項目単位で重ねる。
 * 優先順位は front matter > 設定ファイル > 既定値。`margins`と`headingFontSizes`は中の項目ごとに重ね、
 * `textReplacements`などの配列は front matter の値で置き換える。
 * 文書の誤記で黙って既定値に戻らないよう、設定ファイルと同じ検証（未知のキー・型・用紙サイズ）を行う。
 * @param args - 設定ファイルの`pdf`（正規化前・正規化後）を持つ変換要求。
 * @param exportSettings - front matterの`mve-convert`の値。キーがなければundefined。
 * @returns この文書に使うPDF設定。重ねる値がなければ`args.pdfOptions`をそのまま返す（従来どおり）。
 * @throws 値が無効な場合。先頭の`Invalid`により単一入力では設定ファイルの誤りと同じ終了コード2になり、
 *   一括変換ではこの入力だけを失敗として他の入力を続ける（終了コード1）。
 */
function resolveDocumentPdfOptions(args: Arguments, exportSettings: unknown): PdfOptions | undefined {
    if (exportSettings === undefined) return args.pdfOptions;
    let override: Record<string, unknown> | undefined;
    try {
        const settings = validateFields(FRONT_MATTER_SETTINGS_KEY, exportSettings, { pdf: () => true });
        if (settings.pdf !== undefined) {
            if (!settings.pdf || typeof settings.pdf !== 'object' || Array.isArray(settings.pdf)) throw new Error('pdf must be an object.');
            validateExportConfig(settings.pdf, undefined);
            override = settings.pdf as Record<string, unknown>;
        }
    } catch (error) {
        throw new Error(`Invalid front matter ${FRONT_MATTER_SETTINGS_KEY}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!override) return args.pdfOptions;
    const base = args.pdfConfig ?? {};
    const merged: Record<string, unknown> = { ...base, ...override };
    for (const key of ['margins', 'headingFontSizes']) {
        if (base[key] && override[key]) merged[key] = { ...base[key] as object, ...override[key] as object };
    }
    return normalizePdfOptions(merged);
}

/** Mermaid図の画像参照では、ワークスペース内に存在する実ファイルだけを読み込む。 */
async function readDiagramLocalImage(
    source: string, sourceFile: string, workspaceRoot: string
): Promise<Uint8Array | undefined> {
    const clean = decodeLocalResourceSource(source);
    if (!clean || (/^[a-z][a-z0-9+.-]*:/i.test(clean) && !/^file:/i.test(clean))) return undefined;
    try {
        const name = /^file:/i.test(clean)
            ? fileURLToPath(clean)
            : path.resolve(path.dirname(sourceFile), clean);
        if (!await isPathInsideRoot(workspaceRoot, name)) return undefined;
        const target = await fs.realpath(name);
        const stat = await fs.stat(target);
        if (!stat.isFile() || stat.size > MAX_MERMAID_IMAGE_BYTES) return undefined;
        return await fs.readFile(target);
    } catch {
        return undefined;
    }
}

/**
 * Mermaid図の画像を解決し、読み込めなかった画像を警告する。図自体は画像なしで描画を続ける。
 * 欠落、形式不正、サイズ超過、リモートの取得失敗をまとめて検出できるよう、解決結果と突き合わせて判定する。
 * @param sources - 図が参照する画像。
 * @param signal - 中断の通知。
 * @param sourceFile - 相対参照の基準となる文書。
 * @param args - ワークスペースルートと警告の通知先を持つ変換要求。
 * @returns 参照からdata URIへの対応表。
 */
async function resolveDiagramImages(
    sources: string[], signal: AbortSignal | undefined, sourceFile: string, args: Arguments
): Promise<Record<string, string>> {
    const resolved = await resolveMermaidImageSources(
        sources,
        (image) => readDiagramLocalImage(image, sourceFile, args.workspaceRoot ?? path.dirname(sourceFile)),
        signal
    );
    [...new Set(sources)].forEach((source, index) => {
        // 埋め込み済みのdata URIは解決の対象外であり、長い文字列を警告へ出さない。
        if (resolved[source] || /^data:/i.test(source)) return;
        const reason = index >= MAX_IMAGE_COUNT
            ? `was skipped because a diagram can load at most ${MAX_IMAGE_COUNT} images.`
            : 'could not be loaded.';
        (args.onWarning ?? console.warn)(`Mermaid image ${JSON.stringify(source)} ${reason}`);
    });
    return resolved;
}

/** 文書の中で図として描画するコードブロックの種類。 */
type DiagramKind = 'mermaid' | 'plantuml';

/** 警告に使う図の種類の名前。 */
const DIAGRAM_NAMES: Readonly<Record<DiagramKind, string>> = { mermaid: 'Mermaid', plantuml: 'PlantUML' };

/**
 * 描画できなかった図の代わりに出力へ埋め込む情報。
 * reasonは`MermaidDiagramError`・`PlantUmlDiagramError`のmessageで、ソース本文や依存関係の詳細を含まない安全な文言に限る。
 */
interface DiagramFailure {
    reason: string;
}

/**
 * 図を1つ描画する。構文エラーなど図そのものの失敗は、警告を出して失敗の情報を返し、文書の出力を続けさせる。
 * キャンセル、ブラウザーやWorkerの障害は文書全体を出力できないため、例外を伝播して中断する。
 * @param kind - 図の種類。
 * @param source - 図のソース。
 * @param place - 警告に示す図の位置（`2`、`1 on slide 2`など）。番号は図の種類ごとに数える。
 * @param idPrefix - SVG内のIDに付ける接頭辞。1つの出力の中で一意にする。
 * @param sourceFile - 図の画像の相対参照の基準となる文書。
 * @param args - 配色、フォント、ブラウザー、警告の通知先を持つ変換要求。
 * @returns SVG、または失敗の情報。
 */
async function renderDiagram(
    kind: DiagramKind, source: string, place: string, idPrefix: string, sourceFile: string, args: Arguments
): Promise<string | DiagramFailure> {
    const theme = args.mermaidTheme === 'auto' ? 'default' : args.mermaidTheme;
    const acquireBrowser = () => acquirePdfBrowser(args.language, args.browserPath, args.browserTimeoutMs);
    try {
        if (kind === 'plantuml') {
            // エンジンは画像を取り込めず、代わりの文字を描く。Mermaidの画像と同じく、欠けたことを警告する。
            if (/<img:/i.test(source)) {
                (args.onWarning ?? console.warn)(`PlantUML diagram ${place} contains an image (<img:...>), which is not supported.`);
            }
            return await renderPlantUml(source, {
                theme, fontFamily: args.fontFamily ?? '', idPrefix, enginePath: path.join(assetDir, 'plantuml-engine.js'),
                acquireBrowser, signal: args.signal
            });
        }
        const { svg } = await renderPeleMermaid(source, theme, path.join(assetDir, 'pele-render-worker.js'), acquireBrowser, args.signal, {
            fontFamily: args.fontFamily ?? '',
            fontSize: args.mermaidFontSize,
            resourceScope: sourceFile,
            resolveImages: (sources, signal) => resolveDiagramImages(sources, signal, sourceFile, args)
        });
        return namespaceMermaidSvg(svg, idPrefix);
    } catch (error) {
        if (!(error instanceof MermaidDiagramError) && !(error instanceof PlantUmlDiagramError)) throw error;
        (args.onWarning ?? console.warn)(`${DIAGRAM_NAMES[kind]} diagram ${place} could not be rendered (${error.message}); an error message was embedded instead.`);
        return { reason: error.message };
    }
}

/**
 * 図の種類ごとの番号（1から）を、文書に現れる順に付ける。
 * @param kinds - 文書に現れる順の図の種類。
 * @returns 各図の番号。
 */
function numberDiagrams(kinds: readonly DiagramKind[]): number[] {
    const counts: Record<DiagramKind, number> = { mermaid: 0, plantuml: 0 };
    return kinds.map((kind) => counts[kind] += 1);
}

/**
 * 描画できなかった図の代わりに表示する、図の種類ごとの見出し。
 * @param args - 表示言語を持つ変換要求。
 * @returns ローカライズ済みの見出し。
 */
function diagramErrorMessages(args: Arguments): Record<DiagramKind, string> {
    const { mermaidError, plantUmlError } = getMessages(args.language).renderer;
    return { mermaid: mermaidError, plantuml: plantUmlError };
}

/**
 * DOMPurifyを含む既存のブラウザーレンダラーを実行してから、図（Mermaid・PlantUML）を描画する。
 * ブラウザー起動を繰り返さないようPageを再利用する。`markdown`はfront matterを除去済みの本文を渡す。
 * 構文エラーなどで失敗した図は、`data-<種類>-status="error"`と`pre.<種類>-error-message`の
 * エラー表示（ローカライズ済みの見出しと失敗理由）へ置き換えて出力を続け、stderrへ警告する。
 * キャンセルや描画ページを用意できないブラウザー・Workerの障害は例外として呼び出し側へ伝播する。
 * @param diagramNamespace - 図のSVG内のIDに付ける接頭辞。`<接頭辞>-<図の番号>`で一意にする。
 *   `--merge`では複数の文書の図が1つのページに並ぶため、文書ごとに異なる値を渡す。省略時は従来どおり`cli`。
 */
async function renderMarkdownFile(
    page: Page, markdown: string, sourceFile: string, args: Arguments, diagramNamespace = 'cli'
): Promise<string> {
    const renderFormat = resolveRenderFormat(sourceFile, args.renderFormat);
    const html = await page.evaluate(({ source, format, language, remoteImagesEnabled }) => {
        const renderer = (globalThis as unknown as {
            mveMarkdownFallback?: {
                renderMarkdown: (input: string, options: {
                    remoteImagesEnabled: boolean; renderFormat: string; language: string
                }) => string;
            }
        }).mveMarkdownFallback;
        if (!renderer) throw new Error('Markdown fallback renderer was not loaded.');
        return renderer.renderMarkdown(source, {
            remoteImagesEnabled, renderFormat: format, language
        });
    }, {
        source: markdown, format: renderFormat, language: args.language,
        remoteImagesEnabled: args.remoteImagesEnabled ?? true
    });

    const diagrams = await page.evaluate((markup) => {
        const root = document.createElement('div');
        root.innerHTML = markup;
        return [...root.querySelectorAll<HTMLElement>('[data-mermaid-source],[data-plantuml-source]')].map((node) => {
            const kind: DiagramKind = node.dataset.mermaidSource === undefined ? 'plantuml' : 'mermaid';
            const encoded = node.dataset[`${kind}Source`] ?? '';
            // 生HTMLに書かれた属性は、エンコードが壊れていることがある。文書全体を失敗させず、そのままの文字列を図として扱う。
            try {
                return { kind, source: decodeURIComponent(encoded) };
            } catch {
                return { kind, source: encoded };
            }
        });
    }, html);
    if (!diagrams.length) return prepareExportHtml(html);

    const numbers = numberDiagrams(diagrams.map((diagram) => diagram.kind));
    const rendered = await Promise.all(diagrams.map(({ kind, source }, index) =>
        renderDiagram(kind, source, String(numbers[index]), `${diagramNamespace}-${index}`, sourceFile, args)));
    return prepareExportHtml(await page.evaluate(({ markup, svgs, kinds, errorMessages }) => {
        const root = document.createElement('div');
        root.innerHTML = markup;
        const nodes = root.querySelectorAll<HTMLElement>('[data-mermaid-source],[data-plantuml-source]');
        nodes.forEach((node, index) => {
            const svg = svgs[index];
            const kind = kinds[index];
            if (typeof svg !== 'string') {
                // プレビューのエラー表示とclass・roleを揃え、文言はHTMLとして解釈させずtextContentで入れる。
                const message = document.createElement('pre');
                message.className = `${kind}-error-message`;
                message.setAttribute('role', 'alert');
                message.textContent = `${errorMessages[kind]}\n${svg.reason}`;
                node.replaceChildren(message);
                node.setAttribute(`data-${kind}-status`, 'error');
                return;
            }
            node.innerHTML = svg;
            node.setAttribute(`data-${kind}-status`, 'ready');
        });
        return root.innerHTML;
    }, { markup: html, svgs: rendered, kinds: diagrams.map((diagram) => diagram.kind), errorMessages: diagramErrorMessages(args) }));
}

/**
 * Marpスライド内で図を描画できなかったときのエラー表示用CSS。
 * エディターのMarpプレビュー（MarpPreview.tsx）が使う配色・余白と一致させ、プレビューとPDFの見た目を揃える。
 * @param kind - 図の種類。
 * @returns その種類のエラー表示に付けるCSS。
 */
function marpDiagramErrorCss(kind: DiagramKind): string {
    return `.mve-marp-slide .mve-marp-${kind}-error{display:block;color:#b42318}`
        + `.mve-marp-slide .mve-marp-${kind}-error-message{margin:.4em 0;white-space:pre-wrap}`;
}

/**
 * Marp YAMLのルート設定だけを有効として認識する。
 * @param yaml - 文書先頭のYAML front matter本文。
 * @returns 有効なYAMLオブジェクトでmarpが真偽値trueの場合にtrue。
 */
function parseMarpFrontMatter(yaml: string): boolean {
    const parsed = parseYaml(yaml);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        && parsed.marp === true;
}

/**
 * MarpのスライドをMarp Coreで描き、PDFのページ単位へ包む。
 * 構文エラーなどで失敗した図は、エディターのMarpプレビューと同じく元のコードブロックと
 * エラー文言（ローカライズ済みの見出しと失敗理由）を並べた表示へ置き換えて出力を続け、stderrへ警告する。
 * キャンセルや描画ページを用意できないブラウザー・Workerの障害は例外として伝播する。
 */
async function renderMarpPdf(
    page: Page, markdown: string, sourceFile: string, args: Arguments
): Promise<{ html: string; css: string }> {
    const rendered = renderMarpMarkdown(markdown, '');
    const slides: string[] = [];
    const failedKinds = new Set<DiagramKind>();
    for (let index = 0; index < rendered.slides.length; index += 1) {
        const slide = rendered.slides[index];
        const blocks = await page.evaluate((markup) => {
            const root = document.createElement('div');
            root.innerHTML = markup;
            return [...root.querySelectorAll('pre')].flatMap((pre, position) => {
                const code = pre.querySelector('code');
                const language = code && [...code.classList]
                    .map((name) => /^(?:language|lang)-(mermaid|plantuml|puml)$/i.exec(name)?.[1].toLowerCase()).find(Boolean);
                if (!code || !language) return [];
                const kind: DiagramKind = language === 'mermaid' ? 'mermaid' : 'plantuml';
                return [{ position, kind, source: code.textContent ?? '' }];
            });
        }, slide);
        const numbers = numberDiagrams(blocks.map((block) => block.kind));
        const svgs = await Promise.all(blocks.map((block, blockIndex) => renderDiagram(
            block.kind, block.source, `${numbers[blockIndex]} on slide ${index + 1}`, `cli-marp-${index}-${block.position}`, sourceFile, args)));
        svgs.forEach((svg, blockIndex) => {
            if (typeof svg !== 'string') failedKinds.add(blocks[blockIndex].kind);
        });
        slides.push(await page.evaluate(({ markup, positions, kinds, diagrams, errorMessages }) => {
            const root = document.createElement('div');
            root.innerHTML = markup;
            const pre = [...root.querySelectorAll('pre')];
            positions.forEach((position, blockIndex) => {
                const source = pre[position];
                const diagram = diagrams[blockIndex];
                const kind = kinds[blockIndex];
                const container = document.createElement('div');
                if (typeof diagram !== 'string') {
                    // エディターのMarpプレビューとclass・role・要素構成を揃え、文言はHTMLとして解釈させずtextContentで入れる。
                    container.className = `mve-marp-${kind} mve-marp-${kind}-error`;
                    container.setAttribute('role', 'group');
                    if (source) container.append(source.cloneNode(true));
                    const message = document.createElement('p');
                    message.className = `mve-marp-${kind}-error-message`;
                    message.setAttribute('role', 'alert');
                    message.textContent = `${errorMessages[kind]}\n${diagram.reason}`;
                    container.append(message);
                } else {
                    container.className = `mve-marp-${kind}`;
                    container.setAttribute('role', 'img');
                    container.innerHTML = diagram;
                }
                source?.replaceWith(container);
            });
            return root.innerHTML;
        }, {
            markup: slide,
            positions: blocks.map((block) => block.position),
            kinds: blocks.map((block) => block.kind),
            diagrams: svgs,
            errorMessages: diagramErrorMessages(args)
        }));
    }
    const content = createMarpPdfExportContent(slides, rendered.css);
    if (!content) throw new Error('Marp document contains no slides.');
    // エラー表示はエディターのMarpプレビューと同じ配色・余白にする。正常な図の既存出力を変えないよう、失敗時だけ追加する。
    const css = [content.css, ...[...failedKinds].map(marpDiagramErrorCss)].join('\n');
    return { html: content.html, css };
}

/**
 * 描画済み本文の最初のH1から、出力タイトルの候補を読み取る。
 * `getOutline`は記号を除去するため（`C++`が`C`になる）、原文ではなく描画結果の文字列を使う。
 * DOMParserの文書は画像の読み込みを始めないため、リモート画像への要求を増やさない。
 * KaTeXは同じ数式をMathMLとHTMLの両方で出力するため、MathML側を除いて文字の重複を防ぐ。
 * 巨大な文書で本文全体をブラウザーへ渡して再解析すると変換が目に見えて遅くなるため、H1の部分だけを切り出して渡す。
 * 本文はサニタイズ済みでコード内の`<`はエスケープされているため、切り出しで誤認する余地は小さい。
 * @param page - Markdownの描画に使用したブラウザーページ。
 * @param html - 描画済み本文。
 * @returns 最初のH1の文字列。H1がない場合はundefined。
 */
async function readFirstHeading(page: Page, html: string): Promise<string | undefined> {
    const fragment = /<h1\b[\s\S]*?<\/h1\s*>/i.exec(html)?.[0];
    if (!fragment) return undefined;
    return page.evaluate((markup) => {
        const heading = new DOMParser().parseFromString(markup, 'text/html').querySelector('h1');
        heading?.querySelectorAll('.katex-mathml').forEach((node) => node.remove());
        return heading?.textContent ?? undefined;
    }, fragment);
}

/**
 * front matterの作成者・説明・キーワードを、PDFの文書情報の値にする。複数の値はカンマ区切りにする。
 * @param metadata - front matterの解析結果。
 * @returns PDFの文書情報。値がない項目はundefined。
 */
function pdfInfoOf(metadata: Pick<DocumentMetadata, 'authors' | 'description' | 'keywords'>): PdfDocumentInfo {
    return { author: metadata.authors?.join(', '), subject: metadata.description, keywords: metadata.keywords?.join(', ') };
}

/**
 * 出力時だけ置換Workerを読み込み、本文・属性、PDF見出し、文書タイトルを同じ順で書き換える。
 * @param page - Markdownの描画にも使用したブラウザーページ。
 * @param html - 描画済み本文。
 * @param options - PDFとHTMLで共有する置換設定。
 * @param format - ページを持つ形式（PDF・DOCX・XLSX）の場合だけヘッダーとフッターを対象にする。
 * @param title - 置換前の文書タイトル。
 * @returns 置換済みの本文、設定、タイトル。置換ルールがなければ入力をそのまま返す。
 */
async function replaceOutput(
    page: Page, html: string, options: PdfOptions, format: OutputFormat, title: string
): Promise<{ html: string; options: PdfOptions; title: string }> {
    if (!options.textReplacements.some((rule) => rule.pattern.length > 0)) return { html, options, title };
    /** ヘッダーとフッターがある形式か（EPUBとHTMLにはページがない。XLSXは印刷時のヘッダー/フッターを持つ）。 */
    const paged = format === 'pdf' || format === 'docx' || format === 'xlsx';
    await page.addScriptTag({ path: path.join(assetDir, 'output-replacements.js') });
    const result = await page.evaluate(async ({ markup, rules, header, footer, title }) => {
        const replacement = (globalThis as unknown as {
            mveOutputReplacements?: {
                replaceOutputHtml: (html: string, rules: PdfOptions['textReplacements'],
                    header: string, footer: string, title: string
                ) => Promise<{ html: string; header: string; footer: string; title: string }>;
            }
        }).mveOutputReplacements;
        if (!replacement) throw new Error('Output replacement renderer was not loaded.');
        return replacement.replaceOutputHtml(markup, rules, header, footer, title);
    }, {
        markup: html, rules: options.textReplacements, title,
        header: paged ? options.header : '', footer: paged ? options.footer : ''
    });
    return {
        html: result.html, title: result.title, options: paged
            ? { ...options, header: result.header, footer: result.footer } : options
    };
}

/** エンジン内で共有するPeleページとブラウザーの終了を、次の要求開始より前に確定する。 */
let conversionTail: Promise<void> = Promise.resolve();

/**
 * 処理を呼び出し順に1つずつ実行する。呼び出した時点で順番が決まる。
 * @param task - 共有するブラウザーとPeleページを使う処理。
 * @returns `task`の結果。失敗しても、後に並ぶ処理は実行する。
 */
export function runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const result = conversionTail.then(task);
    conversionTail = result.then(() => undefined, () => undefined);
    return result;
}

/**
 * 未作成の出力でも、既存の親ディレクトリやリンク先の実パスから保存予定先を求める。
 * @param output - 検査する出力先。ファイルや末尾のディレクトリは未作成でもよい。
 * @returns シンボリックリンク・ジャンクションを解決した絶対パス。
 * @throws ENOENT以外のファイルシステムエラーは伝播し、リンク循環は書き込み前に拒否する。
 */
async function resolveOutputPath(output: string): Promise<string> {
    const absolute = path.resolve(output);
    try {
        return await fs.realpath(absolute);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        const parent = path.dirname(absolute);
        if (parent === absolute) throw error;
        return path.join(await resolveOutputPath(parent), path.basename(absolute));
    }
}

/**
 * 出力先の別名から原文を守り、複数文書が同じ出力ファイルへ書き込まれるのを防ぐ。
 * @param sources - 主文書とリンク先文書の実ファイルパス。
 * @param outputs - 書き込み予定の全出力パス。
 * @throws 出力先が原文と同じ実体である場合、または出力先同士が重複する場合。
 */
async function assertDistinctFiles(sources: readonly string[], outputs: readonly string[]): Promise<void> {
    /** Windowsの既存のパス比較規則を保ち、POSIXの大小文字を区別する。 */
    const normalized = (value: string): string => {
        const resolved = path.resolve(value);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    const sourcePaths = new Set(sources.map(normalized));
    // ファイルの同一性は dev と ino をBigIntで比べる。ReFSなどのファイルIDは2^53を超え、
    // 通常の数値では丸められて別のファイルが同じIDになり、上書き保護が誤って止まるため。
    // なお Windows の Node（libuv）が返す ino は64ビットの IndexNumber で、ReFS本来の128ビットIDの一部のため、
    // 一意性は完全には保証されない。誤判定は「書き込まない」側に倒れ、データを壊す方向には働かない。
    const sourceFiles = await Promise.all(sources.map(async (source) => ({
        stat: await fs.stat(source, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return undefined;
            throw error;
        }),
        realPath: await fs.realpath(source).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return undefined;
            throw error;
        })
    })));
    const outputPaths = new Set<string>();
    const outputFiles = new Set<string>();
    for (const output of outputs) {
        const outputPath = normalized(await resolveOutputPath(output));
        if (outputPaths.has(outputPath)) throw new Error(`Output paths must be distinct: ${output}`);
        outputPaths.add(outputPath);
        if (sourcePaths.has(normalized(output))) throw new Error(`Output must differ from input: ${output}`);
        const target = await fs.stat(output, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return undefined;
            throw error;
        });
        if (!target) continue;
        // --forceでも、既存のハードリンク・シンボリックリンク別名への二重書き込みは許可しない。
        const identity = `${target.dev}:${target.ino}`;
        if (outputFiles.has(identity)) throw new Error(`Output paths must be distinct: ${output}`);
        outputFiles.add(identity);
        const targetRealPath = outputPath;
        if (sourceFiles.some((source) => source.stat &&
            ((source.stat.dev === target.dev && source.stat.ino === target.ino)
                || (source.realPath && normalized(source.realPath) === targetRealPath)))) {
            throw new Error(`Output must differ from input: ${output}`);
        }
    }
}

/**
 * 複数パネルの出力要求を直列化し、先行要求の資源解放で後続要求を中断させない。
 * @param args - 検証済みの入力・出力・ブラウザー・描画オプション。
 * @returns この変換で書き込んだ絶対パス。
 * @throws 入力または出力パスが無効な場合、または描画に失敗した場合にErrorを送出する。
 */
export async function convert(args: Arguments): Promise<readonly string[]> {
    return runExclusive(() => convertExclusive(args));
}

/**
 * 変換要求の出力先を、拡張子の補完を含めて確定する。
 * @param args - 入力、明示された出力先、形式を持つ変換要求。
 * @returns 出力パス。未指定なら入力の拡張子を出力形式へ置き換えたパス。
 */
function plannedOutput(args: Pick<Arguments, 'input' | 'output' | 'format'>): string {
    const requestedOutput = args.output ?? args.input.replace(/\.[^.\\/]+$/, '') + '.' + args.format;
    return args.format === 'html' ? ensureHtmlExtension(requestedOutput) : requestedOutput;
}

/**
 * 標準出力へ書き込み、バッファへの受け渡しの完了を待つ。
 * 読み手が先に閉じた場合（`| head`のEPIPE）の失敗は書き込みのコールバックで受け取り、終了コード1として報告する。
 * @param data - 出力するHTML文字列、またはPDF・DOCXのバイト列。
 * @throws 書き込みに失敗した場合。
 */
async function writeStdout(data: string | Buffer): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        process.stdout.write(data, (error) => {
            if (error) reject(error);
            else resolve();
        });
    });
}

/**
 * 1件の原文を描画し、HTML/PDF/DOCX/XLSX/EPUBの保存と共有資源の解放を完了する。
 * DOCX・XLSX・EPUBはPDFと同じ本文と印刷CSSから作り、Marpのスライドは通常の文書として出力する（HTMLと同じ）。
 * @param args - 検証済みの変換要求。
 * @returns 書き込み済みの出力パス。標準出力へ書いた場合は空。
 */
export async function convertExclusive(args: Arguments): Promise<readonly string[]> {
    args.signal?.throwIfAborted();
    if (args.markdown === undefined) {
        const inputStat = await fs.stat(args.input);
        if (!inputStat.isFile()) throw new Error('Input must be a file.');
    }
    // 同じ記法への変換は既定の出力先が入力と同じになるため、出力先の検査より前に、理由が分かる文言で止める。
    const syntax = isSyntaxFormat(args.format) ? syntaxConversionFor(args) : undefined;
    const output = plannedOutput(args);
    // 標準出力では出力パスは相対リンクの基準に使うだけで、実ファイルへの衝突は起きない。
    if (!args.stdout) await assertDistinctFiles([args.input], [output]);
    if (!args.force && !args.stdout) {
        try {
            await fs.stat(output);
            throw new Error(`Output already exists: ${output}`);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
    }
    if (syntax) return convertSyntaxFile(args, syntax, output);
    let context: BrowserContext | undefined;
    /** 中断中のブラウザー評価を止め、finally で残りの資源を解放する。 */
    const abortContext = () => { void context?.close().catch(() => undefined); };
    const imagePolicy: LocalImagePolicy = {
        onWarning: args.onWarning,
        restrictRoot: args.restrictLocalFiles ? args.workspaceRoot ?? path.dirname(args.input) : undefined,
        networkDirectoryCache: new Map(),
        directoryListingCache: new Map()
    };
    try {
        const browser = await acquirePdfBrowser(args.language, args.browserPath, args.browserTimeoutMs);
        args.signal?.throwIfAborted();
        context = await browser.newContext({ javaScriptEnabled: true });
        args.signal?.addEventListener('abort', abortContext, { once: true });
        args.signal?.throwIfAborted();
        const page = await openPage(context);
        await page.addScriptTag({ path: path.join(assetDir, 'markdown-fallback.js') });
        const markdown = stripUtf8Bom(args.markdown ?? await fs.readFile(args.input, 'utf8'));
        const metadata = extractDocumentMetadata(markdown, resolveRenderFormat(args.input, args.renderFormat), args.frontMatter);
        // front matterの`mve-convert.pdf`で、この文書だけ用紙・余白などを上書きする。
        // 無効な値で描画（Mermaidなど時間のかかる処理）を始めないよう、描画より前に検証する。
        const replacementOptions = resolveDocumentPdfOptions(args, metadata.exportSettings) ?? DEFAULT_PDF_OPTIONS;
        const marp = args.format === 'pdf' && hasMarpFrontMatterCandidate(markdown)
            && isMarpMarkdown(markdown, parseMarpFrontMatter);
        // Marp CoreはスライドのディレクティブとしてFront matterを解釈するため、除去前の原文を渡す。
        const marpContent = marp ? await renderMarpPdf(page, markdown, args.input, args) : undefined;
        const renderedHtml = marpContent?.html ?? await renderMarkdownFile(page, metadata.body, args.input, args);
        const explicitTitle = args.title ?? metadata.frontMatterTitle;
        const title = chooseDocumentTitle(explicitTitle,
            explicitTitle === undefined ? await readFirstHeading(page, renderedHtml) : undefined, args.input);
        // 展開した値にも出力置換が適用されるよう、置換より前にプレースホルダーを埋める。
        const placeholders = { title, file: path.basename(args.input), date: formatLocalDate(new Date()) };
        const replaced = await replaceOutput(page, renderedHtml, {
            ...replacementOptions,
            header: expandHeaderFooterPlaceholders(replacementOptions.header, placeholders),
            footer: expandHeaderFooterPlaceholders(replacementOptions.footer, placeholders)
        }, args.format, title);
        const html = replaced.html;
        const fontFamily = args.fontFamily ?? DEFAULT_FONT_FAMILY_STACK;
        const css = (marpContent?.css ? marpContent.css + '\n' : '') + printContentCss(fontFamily) + '\n'
            + await fs.readFile(path.join(assetDir, 'print-assets.css'), 'utf8');
        if (args.format === 'docx' || args.format === 'xlsx') {
            // DOCX・XLSXは印刷CSSで組版した結果から書式を読むため、利用者のCSSも同じく適用する（色・揃え・表示/非表示に反映される）。
            const request = {
                html, css,
                title: replaced.title,
                documentPath: args.input,
                browserPath: args.browserPath,
                options: replaced.options,
                editorTheme: args.theme,
                language: args.language,
                signal: args.signal,
                customCss: args.customCss,
                imagePolicy,
                browserTimeoutMs: args.browserTimeoutMs,
                renderTimeoutMs: args.renderTimeoutMs,
                extractScriptPath: path.join(assetDir, 'docx-extract.js'),
                drawioShapes: (args.format === 'xlsx' ? args.xlsxDrawioShapes : args.docxDrawioShapes) === true
            };
            const result = args.format === 'docx'
                ? await renderDocx(request).then(({ docx, warnings }) => ({ bytes: docx, warnings }))
                : await renderXlsx(request).then(({ xlsx, warnings }) => ({ bytes: xlsx, warnings }));
            for (const warning of result.warnings) (args.onWarning ?? console.warn)(warning);
            args.signal?.throwIfAborted();
            if (args.stdout) {
                await (args.emit ?? writeStdout)(result.bytes);
                return [];
            }
            await fs.mkdir(path.dirname(output), { recursive: true });
            await fs.writeFile(output, result.bytes, { flag: args.force ? 'w' : 'wx', signal: args.signal });
            args.signal?.throwIfAborted();
            return [output];
        }
        if (args.format === 'epub') {
            const epub = await renderEpub({
                page, html, css,
                editorTheme: args.theme,
                customCss: args.customCss,
                title: replaced.title,
                language: args.language,
                authors: metadata.authors,
                description: metadata.description,
                keywords: metadata.keywords,
                documentPath: args.input,
                imagePolicy,
                onWarning: args.onWarning ?? console.warn,
                signal: args.signal,
                renderTimeoutMs: args.renderTimeoutMs
            });
            args.signal?.throwIfAborted();
            if (args.stdout) {
                await (args.emit ?? writeStdout)(epub);
                return [];
            }
            await fs.mkdir(path.dirname(output), { recursive: true });
            await fs.writeFile(output, epub, { flag: args.force ? 'w' : 'wx', signal: args.signal });
            args.signal?.throwIfAborted();
            return [output];
        }
        if (args.format === 'pdf') {
            const pdf = await renderPdf({
                html, css,
                info: pdfInfoOf(metadata),
                title: replaced.title,
                documentPath: args.input,
                browserPath: args.browserPath,
                options: replaced.options,
                editorTheme: args.theme,
                language: args.language,
                signal: args.signal,
                preferCssPageSize: marpContent !== undefined,
                customCss: args.customCss,
                imagePolicy,
                browserTimeoutMs: args.browserTimeoutMs,
                renderTimeoutMs: args.renderTimeoutMs
            });
            args.signal?.throwIfAborted();
            if (args.stdout) {
                await (args.emit ?? writeStdout)(pdf);
                return [];
            }
            await fs.mkdir(path.dirname(output), { recursive: true });
            await fs.writeFile(output, pdf, { flag: args.force ? 'w' : 'wx', signal: args.signal });
            args.signal?.throwIfAborted();
            return [output];
        }
        const request = {
            markdown: metadata.body, html, css,
            renderFormat: args.renderFormat,
            frontMatter: args.frontMatter,
            customCss: args.customCss,
            imagePolicy,
            emit: args.stdout ? args.emit ?? writeStdout : undefined,
            options: {
                ...(args.htmlOptions ?? DEFAULT_HTML_EXPORT_OPTIONS),
                embedImages: args.embedImages,
                convertLinkedMarkdown: args.linked,
                showOutlineSidebar: args.outline,
                saveWithoutDialog: false
            },
            documentPath: args.input,
            outputPath: output,
            overwrite: args.force === true,
            workspaceRoot: args.workspaceRoot ?? path.dirname(args.input),
            language: args.language,
            fontFamily,
            editorTheme: args.theme
        };
        // 文書収集、リンク書き換え、画像埋め込み、HTML書き出しは src/html.ts の出力処理へ任せる。
        const preparation = await prepareHtmlExport(request);
        if (!preparation) throw new Error('Output path was not selected.');
        if (!args.stdout) {
            await assertDistinctFiles(preparation.documents.map((document) => document.sourcePath),
                preparation.documents.map((document) => document.outputPath));
        }
        if (!args.force && !args.stdout) {
            for (const document of preparation.documents) {
                try {
                    await fs.stat(document.outputPath);
                    throw new Error(`Output already exists: ${document.outputPath}`);
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
                }
            }
        }
        const linked = await Promise.all(preparation.documents.slice(1).map(async (document) => {
            const rendered = await renderMarkdownFile(page, document.markdown, document.sourcePath, args);
            const output = await replaceOutput(page, rendered, replacementOptions, 'html', chooseDocumentTitle(
                document.frontMatterTitle,
                document.frontMatterTitle === undefined ? await readFirstHeading(page, rendered) : undefined,
                document.sourcePath));
            return { id: document.sourcePath, html: output.html, title: output.title };
        }));
        args.signal?.throwIfAborted();
        const result = await writePreparedHtml(request, preparation,
            [{ id: args.input, html, title: replaced.title }, ...linked], args.signal);
        args.signal?.throwIfAborted();
        return args.stdout ? [] : result.paths;
    } finally {
        args.signal?.removeEventListener('abort', abortContext);
        await context?.close().catch(() => undefined);
        if (!args.keepResources) await closeConversionResources();
    }
}

/** `--format md|textile`で書き換える記法の向き。 */
interface SyntaxConversion {
    /** 入力の記法。描画形式の判定（拡張子と`rendering.renderFormat`）に従う。 */
    from: DocumentSyntax;
    /** 出力の記法。 */
    to: DocumentSyntax;
    /** 変換前の文書を比較のために描画する形式。入力の描画形式の判定（`rendering.renderFormat`を含む）と同じ。 */
    fromFormat: MarkdownRenderFormat;
    /**
     * 変換後の文書を比較のために描画する形式。Textileは`textile`、Markdownは`mixed`
     * （出力した`.md`を`renderFormat: auto`で描画するときの形式）。
     */
    toFormat: MarkdownRenderFormat;
}

/**
 * 入力の記法と出力形式から、書き換えの向きを決める。
 * 入力の記法は描画と同じ判定を使う（`.textile`はTextile、それ以外と標準入力はMarkdown。`rendering.renderFormat`が優先）。
 * `mixed`はMarkdownとして扱う（Textileの記法も許すMarkdown文書のため）。
 * @param args - 入力パス、描画形式の指定、出力形式を持つ変換要求。
 * @returns 書き換えの向きと、変換前後を比べる描画形式。
 * @throws 入力がすでに出力の記法である場合。先頭の`Invalid`により単一入力では終了コード2になる。
 */
function syntaxConversionFor(args: Pick<Arguments, 'input' | 'renderFormat' | 'format'>): SyntaxConversion {
    const fromFormat = resolveRenderFormat(args.input, args.renderFormat);
    const from: DocumentSyntax = fromFormat === 'textile' ? 'textile' : 'markdown';
    const to: DocumentSyntax = args.format === 'textile' ? 'textile' : 'markdown';
    if (from === to) {
        const name = to === 'markdown' ? 'Markdown' : 'Textile';
        throw new Error(`Invalid input: ${args.input} is already ${name}; use --format ${to === 'markdown' ? 'textile' : 'md'} to convert it.`);
    }
    return { from, to, fromFormat, toFormat: to === 'textile' ? 'textile' : 'mixed' };
}

/**
 * 本文の複数の位置（UTF-16）を、1始まりの行番号へまとめて変換する。CRLF・CR・LFのいずれも1つの改行として数える
 * （previewEquivalenceのlineNumberAtOffsetと同じ数え方）。
 * 位置ごとに先頭から数え直すと、報告行の多い大きな文書で時間が行数×報告数に比例して増えるため、位置を昇順に並べて
 * 本文を1回だけ走査する。
 * @param text - 本文。
 * @param offsets - 位置。順不同。範囲外は本文の端に丸める。
 * @returns 位置ごとの行番号（昇順、重複を含み得る）。
 */
function lineNumbersAtOffsets(text: string, offsets: readonly number[]): number[] {
    const sorted = offsets.map((offset) => Math.max(0, Math.min(offset, text.length))).sort((a, b) => a - b);
    const lines: number[] = [];
    const newline = /\r\n|\r|\n/g;
    let line = 1;
    let match = newline.exec(text);
    for (const offset of sorted) {
        // 開始が位置より前の改行を数える。lineNumberAtOffsetは先頭から位置までの
        // 部分文字列の改行を数えるため、位置をまたぐCRLFはCRだけが含まれて1つと数えられる。同じ結果にするため、
        // 改行の開始が位置より前なら数える。
        while (match && match.index < offset) {
            line += 1;
            match = newline.exec(text);
        }
        lines.push(line);
    }
    return lines;
}

/**
 * 原文の記法をMarkdown⇔Textileで書き換えて保存する。ブラウザーは起動しない。
 * 拡張機能の変換タブと同じ検証付き変換（conversionWithFallback）を使う。ブロックごとに同じ意味の記法へ書き換え、
 * 変換前後をこのプロセス内の描画器（markdownRendererCore）で描画して比べ、違いが出たブロックは次の候補へ切り替える。
 * 変換器は改行コードと末尾改行の有無を保つ。BOMは入力にあった場合だけ出力にも付け、エディターでの文字コード判定を変えない。
 * 変換前後の描画が一致しない場合も変換を止めずに書き込む。警告には、変換器が「同じ意味の記法がない」と報告した変換を
 * 使った行と、描画の比較で最初に違いが出た行を合わせて示す（`--strict`では終了コード1）。
 * 描画器が例外を出した場合も変換は止めず、記法の変換だけで書き込み、確かめられなかったことと変換器の報告行を警告する。
 * @param args - 検証済みの変換要求。出力先の衝突と上書きの可否は呼び出し側で確認済み。
 * @param syntax - 書き換えの向きと比較する描画形式。
 * @param output - 出力先。標準出力へ書く場合は使わない。
 * @returns 書き込んだ出力パス。標準出力へ書いた場合は空。
 * @throws 中止された場合（`args.signal`）。入力の読み込み・出力の書き込みに失敗した場合はその例外。
 */
async function convertSyntaxFile(args: Arguments, syntax: SyntaxConversion, output: string): Promise<readonly string[]> {
    const raw = args.markdown ?? await fs.readFile(args.input, 'utf8');
    const bom = raw.charCodeAt(0) === 0xfeff ? String.fromCharCode(0xfeff) : '';
    const source = stripUtf8Bom(raw);
    const warn = args.onWarning ?? console.warn;
    // 描画器はこの経路でだけ読み込む（ファイル先頭の説明を参照）。2回目以降はrequireのキャッシュを使う。
    // パスを実行時に組み立てるため、esbuildはCLI本体へ取り込まず、実行時のrequireのまま残す。
    const runtimePath = path.join(assetDir, 'syntax-conversion.cjs');
    let runtime: typeof SyntaxConversionRuntime;
    try {
        runtime = require(runtimePath) as typeof SyntaxConversionRuntime;
    } catch (error) {
        // 配布物の欠落（パッケージの不完全なインストールなど）は、Nodeの長い読み込みエラーではなく、対処の分かる文で伝える。
        // 判定はこのファイル自体が見つからない場合に限る（メッセージに読み込み先のパスが含まれる）。それ以外の失敗はそのまま投げる。
        const failure = error as NodeJS.ErrnoException;
        if (failure.code === 'MODULE_NOT_FOUND' && failure.message.includes(runtimePath)) {
            throw new Error(`The syntax conversion module is missing (${runtimePath}). Reinstall mve-convert.`);
        }
        throw error;
    }
    const { convertPreservingPreview, renderMarkdownUnsafeBlocks, lineNumberAtOffset } = runtime;
    /** 警告する行番号（変換器の報告行と、描画の比較で最初に違いが出た行）。 */
    const lines = new Set<number>();
    let converted: string;
    let differs = false;
    try {
        const result = await convertPreservingPreview(
            source, syntax.from, syntax.fromFormat, syntax.to, syntax.toFormat,
            /**
             * 拡張機能の変換タブと同じ指定で描画する。リモート画像を無効にすると画像が代替表示に置き換わり、比較からURLが
             * 失われるため、常に有効にする（描画だけで、画像は読み込まない）。脚注を含むTextileも単位ごとに描画する。
             * 描画器は同期で動くため、描画のたびにイベントループへ処理を返し、Ctrl+C（中止）と`--watch`のイベントを受け付ける。
             * @param text - 描画する文書。
             * @param format - 描画形式。
             * @returns サニタイズ前の描画ブロック。
             */
            async (text: string, format: MarkdownRenderFormat) => {
                await new Promise<void>((resolve) => setImmediate(resolve));
                return renderMarkdownUnsafeBlocks(text, {
                    remoteImagesEnabled: true, language: args.language, renderFormat: format, splitTextileBlocks: true
                });
            },
            /**
             * 中止（Ctrl+Cなど）された場合に、描画の繰り返しを打ち切る。
             * @returns 中止された場合はtrue。
             */
            () => args.signal?.aborted ?? false
        );
        args.signal?.throwIfAborted();
        converted = result.text;
        for (const line of lineNumbersAtOffsets(source, result.reportedOffsets)) lines.add(line);
        if (!result.equal) {
            differs = true;
            if (result.firstDifferenceOffset !== undefined) lines.add(lineNumberAtOffset(source, result.firstDifferenceOffset));
        }
    } catch (error) {
        args.signal?.throwIfAborted();
        // 描画器が変換前の文書を描画できない場合（深い入れ子でのスタック超過など）も、拡張機能と同じく変換は止めず、
        // 記法の変換だけで書き込んで、描画で確かめられなかったことを警告する（`--strict`では終了コード1）。
        const plain = convertDocumentSyntax(source, syntax.from, syntax.to);
        converted = plain.text;
        for (const line of plain.unsupportedLines) lines.add(line);
        warn(`The conversion could not be checked by rendering (${formatCliError(error)}); it was written without the check.`);
    }
    if (lines.size) {
        const sorted = [...lines].sort((a, b) => a - b);
        // 行が多い文書でも警告が1行に収まるよう、先頭の20行だけを示す。
        const shown = sorted.slice(0, 20).join(', ') + (sorted.length > 20 ? `, and ${sorted.length - 20} more` : '');
        warn(`Line(s) ${shown} use syntax that has no exact equivalent and may render differently after conversion.`);
    } else if (differs) {
        warn('The converted document may render differently after conversion.');
    }
    const text = bom + converted;
    if (args.stdout) {
        await (args.emit ?? writeStdout)(text);
        return [];
    }
    await fs.mkdir(path.dirname(output), { recursive: true });
    await fs.writeFile(output, text, { encoding: 'utf8', flag: args.force ? 'w' : 'wx', signal: args.signal });
    args.signal?.throwIfAborted();
    return [output];
}

/**
 * `--merge`で、特定の入力文書の読み込み・検証・描画に失敗したことを表す。
 * 文言の先頭に入力のパスを付け、どの文書が原因かを示す。終了コードは元の例外（`cause`）で決める（`exitCodeFor`）。
 */
class MergeDocumentError extends Error {
    /**
     * @param input - 失敗した入力文書の絶対パス。
     * @param cause - 元の例外。
     */
    constructor(readonly input: string, cause: unknown) {
        super(`${input}: ${formatCliError(cause)}`, { cause });
        this.name = 'MergeDocumentError';
    }
}

/**
 * `--merge`の警告の通知先。
 * @param input - 警告の原因の入力文書。結合後の処理（PDF/DOCX生成・出力置換）の警告ではundefined。
 * @param message - 警告の文言。
 */
type MergeWarning = (input: string | undefined, message: string) => void;

/**
 * 全入力を入力の順に1つのPDF/DOCXへまとめて保存する。他の変換と同じく直列化して実行する（`convert`と同じ規則）。
 * @param args - 検証済みの変換要求。`output`（または`stdout`）が結合先。
 * @param inputs - 結合する入力の絶対パス（重複なし、結合する順）。
 * @param warn - 警告の通知先。
 * @returns 書き込んだ出力パス。標準出力へ書いた場合は空。
 */
function convertMerged(args: Arguments, inputs: readonly string[], warn: MergeWarning): Promise<readonly string[]> {
    return runExclusive(() => convertMergedExclusive(args, inputs, warn));
}

/**
 * 文書ごとに描画してから1つの本文へ結合し、PDF/DOCXとして保存する。
 * 文書ごとに行う処理: front matterの除去と検証、Markdown/Textileの描画（Mermaidの図は文書ごとの名前空間）、
 * 文書の場所を基準にしたローカル画像の埋め込み（`--restrict-local-files`の基準も文書ごと）、文書間リンクの解決。
 * 結合後に1回だけ行う処理: 目次の作り直し・改ページ（src/merge.ts）、タイトルの決定、出力置換、PDF/DOCXの生成。
 * ページ設定は先頭の文書のfront matter（`mve-convert.pdf`）を使い、2件目以降の設定は検証したうえで無視して警告する。
 * Marpのスライドは用紙の大きさが異なるため、DOCXと同じく通常の文書として結合して警告する。
 * 1件でも失敗したら何も書き込まない。
 * @param args - 検証済みの変換要求。
 * @param inputs - 結合する入力の絶対パス。
 * @param warn - 警告の通知先。
 * @returns 書き込んだ出力パス。標準出力へ書いた場合は空。
 * @throws 入力文書に起因する失敗は`MergeDocumentError`、出力先の衝突・PDF/DOCX生成の失敗は元の例外。
 */
export async function convertMergedExclusive(
    args: Arguments, inputs: readonly string[], warn: MergeWarning
): Promise<readonly string[]> {
    args.signal?.throwIfAborted();
    const output = args.output;
    if (!output && !args.stdout) throw new Error('Invalid --merge: name the merged file with -o (or -o - for standard output).');
    if (output && !args.stdout) {
        await assertDistinctFiles(inputs, [output]);
        if (!args.force) {
            try {
                await fs.stat(output);
                throw new Error(`Output already exists: ${output}`);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            }
        }
    }
    let context: BrowserContext | undefined;
    /** 中断中のブラウザー評価を止め、finally で残りの資源を解放する。 */
    const abortContext = () => { void context?.close().catch(() => undefined); };
    // 同じディレクトリの画像の確認を全文書で使い回す（1回の変換の間だけ有効なキャッシュ）。
    const networkDirectoryCache = new Map<string, Promise<boolean>>();
    const directoryListingCache = new Map<string, Promise<Set<string>>>();
    try {
        const browser = await acquirePdfBrowser(args.language, args.browserPath, args.browserTimeoutMs);
        args.signal?.throwIfAborted();
        context = await browser.newContext({ javaScriptEnabled: true });
        args.signal?.addEventListener('abort', abortContext, { once: true });
        args.signal?.throwIfAborted();
        const page = await openPage(context);
        await page.addScriptTag({ path: path.join(assetDir, 'markdown-fallback.js') });
        const documents: MergedDocumentInput[] = [];
        let pdfOptions: PdfOptions | undefined;
        let frontMatterTitle: string | undefined;
        /** 先頭の文書のfront matter。結合した出力の作成者・説明・キーワードに使う（タイトルと同じ規則）。 */
        let firstMetadata: DocumentMetadata | undefined;
        for (const [index, input] of inputs.entries()) {
            /** この文書の警告として通知する。 */
            const onWarning = (message: string): void => warn(input, message);
            try {
                const stat = await fs.stat(input);
                if (!stat.isFile()) throw new Error('Input must be a file.');
                const markdown = stripUtf8Bom(await fs.readFile(input, 'utf8'));
                const metadata = extractDocumentMetadata(markdown, resolveRenderFormat(input, args.renderFormat), args.frontMatter);
                // 無効な設定は2件目以降でも誤記として止める。有効でも、1つの出力に1つのページ設定しか使えないため無視する。
                const documentOptions = resolveDocumentPdfOptions(args, metadata.exportSettings);
                if (index === 0) {
                    pdfOptions = documentOptions;
                    frontMatterTitle = metadata.frontMatterTitle;
                    firstMetadata = metadata;
                } else if (documentOptions !== args.pdfOptions) {
                    onWarning('Front matter mve-convert.pdf settings were ignored; merged output uses the first document\'s page settings.');
                }
                if (hasMarpFrontMatterCandidate(markdown) && isMarpMarkdown(markdown, parseMarpFrontMatter)) {
                    onWarning('Marp slides were merged as a regular document.');
                }
                const rendered = await renderMarkdownFile(page, metadata.body, input, { ...args, input, onWarning }, `cli-m${index}`);
                // 結合後は先頭の文書の場所で画像を解決するため、ここで文書の場所を基準に埋め込む。
                const html = await embedLocalImages(rendered, input, {
                    onWarning,
                    restrictRoot: args.restrictLocalFiles ? args.workspaceRoot ?? path.dirname(input) : undefined,
                    networkDirectoryCache,
                    directoryListingCache
                });
                const references = await page.evaluate(collectMergedDocumentLinks, html);
                documents.push({
                    html,
                    links: resolveMergedLinks(references, input, inputs, args.workspaceRoot ?? path.dirname(input))
                });
            } catch (error) {
                if (args.signal?.aborted) throw error;
                throw new MergeDocumentError(input, error);
            }
        }
        args.signal?.throwIfAborted();
        const merged = await page.evaluate(mergeRenderedDocuments, {
            documents, pageBreakLabel: getMessages(args.language).renderer.pageBreak
        });
        const replacementOptions = pdfOptions ?? DEFAULT_PDF_OPTIONS;
        const explicitTitle = args.title ?? frontMatterTitle;
        const title = chooseDocumentTitle(explicitTitle,
            explicitTitle === undefined ? await readFirstHeading(page, merged) : undefined, inputs[0]);
        // {file}は先頭の文書の名前にする。標準出力では出力ファイル名がなく、入力の名前なら常に決まるため。
        const placeholders = { title, file: path.basename(inputs[0]), date: formatLocalDate(new Date()) };
        const replaced = await replaceOutput(page, merged, {
            ...replacementOptions,
            header: expandHeaderFooterPlaceholders(replacementOptions.header, placeholders),
            footer: expandHeaderFooterPlaceholders(replacementOptions.footer, placeholders)
        }, args.format, title);
        const fontFamily = args.fontFamily ?? DEFAULT_FONT_FAMILY_STACK;
        const css = printContentCss(fontFamily) + '\n' + await fs.readFile(path.join(assetDir, 'print-assets.css'), 'utf8');
        /** 結合後の処理の警告は特定の文書に結び付けない。 */
        const onWarning = (message: string): void => warn(undefined, message);
        // ローカル画像は文書ごとに埋め込み済みで、残りは再解決しない印を付けてある。基準と方針は念のため単独の変換と同じにする。
        const imagePolicy: LocalImagePolicy = {
            onWarning,
            restrictRoot: args.restrictLocalFiles ? args.workspaceRoot ?? path.dirname(inputs[0]) : undefined,
            networkDirectoryCache,
            directoryListingCache
        };
        const common = {
            html: replaced.html, css, title: replaced.title, documentPath: inputs[0], browserPath: args.browserPath,
            options: replaced.options, editorTheme: args.theme, language: args.language, signal: args.signal,
            customCss: args.customCss, imagePolicy, browserTimeoutMs: args.browserTimeoutMs, renderTimeoutMs: args.renderTimeoutMs
        };
        let bytes: Buffer;
        if (args.format === 'docx') {
            const result = await renderDocx({
                ...common, extractScriptPath: path.join(assetDir, 'docx-extract.js'), drawioShapes: args.docxDrawioShapes === true
            });
            for (const warning of result.warnings) onWarning(warning);
            bytes = result.docx;
        } else if (args.format === 'epub') {
            bytes = await renderEpub({
                page, html: replaced.html, css, customCss: args.customCss, editorTheme: args.theme, title: replaced.title, language: args.language,
                authors: firstMetadata?.authors, description: firstMetadata?.description, keywords: firstMetadata?.keywords,
                documentPath: inputs[0], imagePolicy, onWarning, signal: args.signal, renderTimeoutMs: args.renderTimeoutMs
            });
        } else {
            bytes = await renderPdf({ ...common, info: pdfInfoOf(firstMetadata ?? {}) });
        }
        args.signal?.throwIfAborted();
        if (args.stdout || !output) {
            await (args.emit ?? writeStdout)(bytes);
            return [];
        }
        await fs.mkdir(path.dirname(output), { recursive: true });
        await fs.writeFile(output, bytes, { flag: args.force ? 'w' : 'wx', signal: args.signal });
        args.signal?.throwIfAborted();
        return [output];
    } finally {
        args.signal?.removeEventListener('abort', abortContext);
        await context?.close().catch(() => undefined);
        if (!args.keepResources) await closeConversionResources();
    }
}

/** 変換で共有する図（Mermaid・PlantUML）の描画ページとブラウザーを閉じる。未起動の場合は何もしない。 */
export async function closeConversionResources(): Promise<void> {
    await closePeleRenderer();
    await closePlantUmlRenderer();
    await closePdfBrowser();
}

/**
 * Edge と Chrome を自動検出できなかったときの CLI 向け案内。
 * 共通の汎用文言は VS Code の設定画面を前提にしているため、CLI では指定方法を示す文言へ置き換える。
 */
const CLI_BROWSER_UNAVAILABLE_MESSAGE = 'Could not start Microsoft Edge or Google Chrome. '
    + 'Install one of them, or pass a Chromium-based browser executable with --browser '
    + '(or browserPath in the configuration file). Causes:';

/**
 * 起動失敗の原因を 1 行に縮める。Playwright の例外は 2 行目以降に長い起動ログを含むため先頭行だけを使う。
 * 依存ライブラリ不足では先頭行が `Browser closed.` などの一般的な文言になり、ライブラリ名は起動ログ側に出るため、
 * 共有ライブラリの読み込み失敗を示す行があれば先頭行に添える。
 * @param error - 各ブラウザーチャンネルの起動で発生した例外。
 * @returns 先頭行 (必要なら共有ライブラリの失敗行を ` — ` で連結した文言)。空の場合は `unknown error`。
 */
function firstErrorLine(error: unknown): string {
    const lines = (error instanceof Error ? error.message : String(error)).split(/\r?\n/).map((line) => line.trim());
    const first = lines[0] || 'unknown error';
    const library = lines.find((line) => /error while loading shared libraries|cannot open shared object/i.test(line));
    return library && library !== first ? `${first} — ${library}` : first;
}

/**
 * 変換で発生した例外を、CLI の標準エラーへ書く文言にする。
 * ブラウザー自動検出の失敗では、インストール済みでも起動できない場合 (Linux の依存ライブラリ不足など) を
 * 利用者が判別できるよう、案内に続けて Edge / Chrome それぞれの失敗理由を 1 行ずつ添える。
 * @param error - convert などから伝わった例外。
 * @param browserMessage - ブラウザーの自動検出に失敗したときの案内。省略時は CLI のオプションの案内。
 * @returns ブラウザー自動検出の失敗は CLI 向けの案内と原因、それ以外は例外の message (Error 以外は文字列化した値)。
 */
export function formatCliError(error: unknown, browserMessage = CLI_BROWSER_UNAVAILABLE_MESSAGE): string {
    if (error instanceof PdfBrowserUnavailableError) {
        return `${browserMessage}\n  Edge: ${firstErrorLine(error.edgeError)}`
            + `\n  Chrome: ${firstErrorLine(error.chromeError)}`;
    }
    return error instanceof Error ? error.message : String(error);
}

/** 中断時に表示する文言。ブラウザーを閉じたことによる内部の例外の文言を利用者へ見せないために統一する。 */
const INTERRUPTED_MESSAGE = 'Conversion was interrupted.';

/**
 * 中断後に資源の解放を待つ時間の上限（ミリ秒）。
 * Ctrl+Cはブラウザーにも届くため、起動中や終了処理の途中で強制終了されると、Playwrightの処理が完了しないことがある。
 * その場合でもCLIが止まり続けないよう、この時間を過ぎたら解放を待たずに終了する。
 */
const INTERRUPT_GRACE_MS = 5_000;

/**
 * 標準出力と標準エラーへ書いた内容が受け渡されるまで待つ。読み手が閉じていても待ち続けない。
 * パイプへの書き込みは非同期のため、`process.exit`の前に呼ばないと結果が失われる。
 */
async function flushStandardStreams(): Promise<void> {
    await Promise.all([process.stdout, process.stderr].map((stream) =>
        new Promise<void>((resolve) => { stream.write('', () => resolve()); })));
}

/** 1件の入力の変換結果。`--json`の出力形式であり、キーの削除や改名は互換性を壊す。 */
interface ConversionRecord {
    /** 入力ファイルの絶対パス。 */
    input: string;
    /** 書き込んだ出力ファイルの絶対パス。 */
    outputs: readonly string[];
    /** この入力で報告された警告。 */
    warnings: string[];
    /** 変換に失敗した場合のエラー文言。 */
    error?: string;
}

/**
 * 例外を終了コードへ変換する。
 * @param error - 発生した例外。
 * @param aborted - 中断の通知を受けている場合にtrue。
 * @returns 中断は130、引数・設定エラーは2、変換エラーは1。`--merge`の文書の失敗は元の例外で判定する。
 */
function exitCodeFor(error: unknown, aborted: boolean): number {
    if (aborted) return 130;
    // 文言の先頭に入力のパスを付けているため、元の例外の文言で引数・設定の誤り（front matterの誤記など）を判定する。
    if (error instanceof MergeDocumentError) return exitCodeFor(error.cause, aborted);
    return error instanceof Error && /^(Unknown argument|Missing value|Invalid |Input Markdown path|--format|--html-|Only one input|Configuration |rendering |pdf must|html must|browserPath must|workspaceRoot must|Unknown configuration|Unknown rendering)/.test(error.message)
        ? 2 : 1;
}

/**
 * 標準入力をすべてUTF-8文字列として読み込む。
 * @param signal - 読み込みを中断する通知。
 * @returns 読み込んだ本文。
 * @throws 標準入力が端末の場合（入力待ちで止まって見えることを防ぐ）、または中断された場合。
 */
async function readStdin(signal: AbortSignal): Promise<string> {
    if (process.stdin.isTTY) throw new Error('Invalid input: standard input is a terminal; pipe a document or pass a file.');
    /** 中断時は入力待ちを解除する。 */
    const onAbort = (): void => { process.stdin.destroy(); };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
        const chunks: Buffer[] = [];
        for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
        signal.throwIfAborted();
        return Buffer.concat(chunks).toString('utf8');
    } catch (error) {
        // ストリームを閉じたことによる内部の例外（Premature close）ではなく、中断として報告する。
        signal.throwIfAborted();
        throw error;
    } finally {
        signal.removeEventListener('abort', onAbort);
    }
}

/**
 * 利用者のCSSファイルを指定順に連結する。
 * 変換の開始前に読むことで、ファイルの誤指定を出力の書き込み前に報告する。
 * @param cssPaths - CSSファイルの絶対パス。
 * @returns 連結したCSS。指定がなければundefined。
 * @throws ファイルを読めない場合はファイルシステムのエラーを伝播する。
 */
export async function readCustomCss(cssPaths: readonly string[] | undefined): Promise<string | undefined> {
    if (!cssPaths?.length) return undefined;
    const sheets = await Promise.all(cssPaths.map(async (file) => stripUtf8Bom(await fs.readFile(file, 'utf8'))));
    return sheets.join('\n');
}

/**
 * 変換対象の入力一覧と出力指定の組み合わせを検証する。
 * @param args - 設定を反映した変換要求。リンク先変換は設定ファイルでも有効になるため、設定の読み込み後に呼ぶ。
 * @param inputs - 展開済みの入力一覧。
 * @throws 複数入力と組み合わせられない指定の場合。先頭の`Invalid`により終了コード2になる。
 */
function assertInputCombination(args: Arguments, inputs: readonly string[]): void {
    if (args.stdout && args.linked) throw new Error('Invalid output: --html-linked cannot be combined with standard output.');
    // 結合は全入力から1つの出力を作るため、-o・--title・標準出力を複数入力でも使える（--html-linkedはHTML専用で併用不可）。
    if (inputs.length <= 1 || args.merge) return;
    if (args.stdout) throw new Error('Invalid output: multiple inputs cannot be written to standard output.');
    if (args.output) throw new Error('Invalid output: use --out-dir with multiple inputs.');
    if (args.title) throw new Error('Invalid title: --title applies to a single input.');
    // リンク先が別の入力と重なると、同じ出力を2回書くか既存ファイルのエラーになるため受け付けない。
    if (args.linked) throw new Error('Invalid input: --html-linked supports a single input.');
}

/**
 * 同じ文書を指す入力を、最初の指定だけにする。
 * @param inputs - 入力の絶対パス。
 * @returns 重複を除いた入力（元の順）。
 */
export function uniqueInputs(inputs: readonly string[]): string[] {
    const seen = new Set<string>();
    return inputs.filter((input) => !seen.has(watchKey(input)) && Boolean(seen.add(watchKey(input))));
}

/**
 * 全入力を順に変換する。1件が失敗しても残りを続け、結果を入力ごとに記録する。
 * ブラウザーの起動は変換より桁違いに遅いため、全件で再利用する。
 * 失敗後は、壊れた状態のブラウザーを次の入力へ持ち越さないよう作り直す。
 * @param args - 設定を反映した変換要求。
 * @param inputs - 展開済みの入力一覧。
 * @param bases - `--out-dir`内の相対位置の基準にする、入力指定ごとのディレクトリ。
 * @param signal - 中断の通知。中断後は残りの入力を処理しない。
 * @param records - 処理した入力の結果を追加する配列。例外時も途中までの結果を残すため呼び出し側が所有する。
 * @param watch - `--watch`の状態。指定時は失敗しても例外を伝播せず次の入力へ進み、ブラウザーを閉じずに残す
 *   （監視の終了時に呼び出し側が閉じる）。
 * @throws 監視なしの単一入力の失敗と中断は例外を伝播し、従来の文言と終了コードを保つ。
 */
async function convertAll(
    args: Arguments, inputs: readonly string[], bases: readonly string[], signal: AbortSignal, records: ConversionRecord[],
    watch?: WatchState
): Promise<void> {
    // 監視中の再変換は変わった入力だけを渡すため、表示の形式と重複検査は監視対象の全入力で決める。
    const allInputs = watch?.inputs ?? inputs;
    // 結合では変わった入力だけでなく全入力から作り直す（1件だけでは結合結果を作れないため）。
    // Windowsでは大文字と小文字だけが違う指定（A.md と a.md）も同じ文書のため、最初の指定だけを結合する。
    if (args.merge) return convertMergedAll(args, uniqueInputs(allInputs), signal, records, watch);
    const batch = allInputs.length > 1;
    const extension = '.' + args.format;
    const base = args.outDir ? commonDirectory(bases) : undefined;
    /** 入力ごとの明示的な出力先を返す。未指定なら入力の隣へ出力する既定の動作に任せる。 */
    const outputFor = (input: string): string | undefined =>
        args.outDir && base ? outputPathInDirectory(base, input, args.outDir, extension) : args.output;
    // 出力の重複（a.mdとa.textileなど）は1件も書き込む前に拒否する。監視中の再変換では初回に検査済み。
    if (batch && !watch?.started) {
        await assertDistinctFiles(allInputs, allInputs.map((input) => plannedOutput({ ...args, input, output: outputFor(input) })));
    }
    try {
        for (const input of inputs) {
            const record: ConversionRecord = { input, outputs: [], warnings: [] };
            records.push(record);
            const label = batch ? `${input}: ` : '';
            try {
                record.outputs = await convert({
                    ...args, input, output: outputFor(input), signal, keepResources: true,
                    // 監視中は、この実行で書き込んだ出力だけを上書きする。実行前からあった出力は--forceがなければ守る。
                    force: args.force || watch?.written.has(input) === true,
                    /** 警告を入力ごとに記録し、複数入力ではどの文書の警告かを付けて表示する。 */
                    onWarning: (message) => {
                        record.warnings.push(message);
                        console.warn(label + message);
                    }
                });
                signal.throwIfAborted();
                // 標準出力へ書いた変換（outputsが空）は、上書きの対象となる出力ファイルがない。
                if (record.outputs.length) watch?.written.add(input);
                if (!args.json) for (const file of record.outputs) process.stdout.write(file + '\n');
            } catch (error) {
                record.error = signal.aborted ? INTERRUPTED_MESSAGE : formatCliError(error);
                if ((!batch && !watch) || signal.aborted) throw error;
                process.stderr.write(label + record.error + '\n');
                await closeConversionResources();
            }
        }
    } finally {
        if (!watch) await closeConversionResources();
    }
}

/**
 * `--merge`の全入力を1つの出力へまとめ、結果を入力ごとに記録する。
 * 記録は`--json`の形式（入力ごとの`input`・`outputs`・`warnings`・`error`）を保ち、全入力の`outputs`に同じ結合先を入れる。
 * 文書に結び付く警告はその入力へ、結合後の処理の警告は先頭の入力へ記録する（`--strict`は全件を数える）。
 * 失敗時は何も書き込まず、全入力に同じエラーを記録する。
 * @param args - 設定を反映した変換要求。
 * @param inputs - 結合する入力（展開済み、結合する順）。
 * @param signal - 中断の通知。
 * @param records - 入力ごとの結果を追加する配列。
 * @param watch - `--watch`の状態。指定時は失敗しても例外を伝播せず、ブラウザーを閉じずに残す。
 * @throws 監視なしの失敗と中断は例外を伝播し、終了コードを`exitCodeFor`で決める。
 */
async function convertMergedAll(
    args: Arguments, inputs: readonly string[], signal: AbortSignal, records: ConversionRecord[], watch?: WatchState
): Promise<void> {
    const entries = inputs.map((input): ConversionRecord => ({ input, outputs: [], warnings: [] }));
    records.push(...entries);
    const byInput = new Map(inputs.map((input, index) => [input, entries[index]]));
    try {
        const outputs = await convertMerged({
            ...args, signal, keepResources: true,
            // 監視中は、この実行で書き込んだ結合先だけを上書きする。実行前からあった出力は--forceがなければ守る。
            force: args.force || watch?.written.has(inputs[0]) === true
        }, inputs, (input, message) => {
            (input !== undefined && byInput.get(input) || entries[0]).warnings.push(message);
            console.warn((input !== undefined && inputs.length > 1 ? `${input}: ` : '') + message);
        });
        signal.throwIfAborted();
        for (const entry of entries) entry.outputs = outputs;
        if (outputs.length) for (const input of inputs) watch?.written.add(input);
        if (!args.json) for (const file of outputs) process.stdout.write(file + '\n');
    } catch (error) {
        const message = signal.aborted ? INTERRUPTED_MESSAGE : formatCliError(error);
        for (const entry of entries) entry.error = message;
        if (!watch || signal.aborted) throw error;
        process.stderr.write(message + '\n');
        await closeConversionResources();
    } finally {
        if (!watch) await closeConversionResources();
    }
}

/** `--watch`の実行全体で共有する状態。 */
interface WatchState {
    /** 監視対象の全入力（展開済みの絶対パス）。 */
    inputs: readonly string[];
    /**
     * この実行で出力を書き込んだ入力。再変換ではこれらの出力だけを`--force`なしでも上書きする。
     * 実行前からあった出力を、監視を理由に黙って上書きしないため。
     */
    written: Set<string>;
    /** 初回の変換を終えたらtrue。再変換では出力先の重複検査を繰り返さない。 */
    started: boolean;
}

/** 保存の直後に続けて届く変更通知（エディターの一時ファイル経由の保存など）を1回の変換にまとめる待ち時間（ミリ秒）。 */
const WATCH_DEBOUNCE_MS = 200;

/**
 * Windowsでは大文字と小文字を区別せずにパスを比べる。監視の通知と入力のパスで表記が違っても同じ入力とみなすため。
 * @param value - 絶対パス。
 * @returns 比較用のキー。
 */
function watchKey(value: string): string {
    return process.platform === 'win32' ? value.toLowerCase() : value;
}

/**
 * 入力ファイルの変更を監視し、変わった入力だけを変換し直す。中断（Ctrl+C）まで戻らない。
 * ファイルではなく親ディレクトリを監視するのは、保存時にファイルを置き換えるエディター（一時ファイルからの名前変更）でも
 * 監視が外れないようにするため。通知はファイル名で入力と照合し、出力ファイルなど入力以外の変更は無視する。
 * 変換中に届いた変更は、その変換の後にまとめて変換し直す（同じ入力を並行して変換しない）。
 * 監視するのは展開済みの入力だけで、リンク先の文書・画像・CSS・設定ファイル、新しく作られたファイルは対象外。
 * @param args - 初回の変換と同じ変換要求。
 * @param bases - `--out-dir`内の相対位置の基準。初回と同じ値を使い、出力先を変えない。
 * @param signal - 中断の通知。中断されたら監視を外し、実行中の変換の終了を待ってから戻る。
 * @param state - 初回の変換と共有する状態。
 */
async function watchInputs(
    args: Arguments, bases: readonly string[], signal: AbortSignal, state: WatchState
): Promise<void> {
    const byKey = new Map(state.inputs.map((input) => [watchKey(input), input]));
    const directories = [...new Set(state.inputs.map((input) => path.dirname(input)))];
    const pending = new Set<string>();
    let timer: NodeJS.Timeout | undefined;
    let running: Promise<void> | undefined;
    /** 待っている入力をまとめて変換する。実行中なら終了後にもう一度呼ばれる。 */
    const flush = (): void => {
        timer = undefined;
        if (running || !pending.size || signal.aborted) return;
        const inputs = state.inputs.filter((input) => pending.has(input));
        pending.clear();
        running = convertAll(args, inputs, bases, signal, [], state)
            // 中断で伝播した例外は監視の終了として扱う。それ以外の失敗はconvertAllが入力ごとに報告済み。
            .catch(() => undefined)
            .finally(() => {
                running = undefined;
                if (pending.size) schedule();
            });
    };
    /** 連続した通知を待ち時間でまとめてから変換する。 */
    const schedule = (): void => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(flush, WATCH_DEBOUNCE_MS);
    };
    const watchers = directories.map((directory) => {
        const watcher = watchDirectory(directory, { persistent: true }, (_event, filename) => {
            if (filename === null) {
                // ファイル名を通知しない環境では、このディレクトリの入力をすべて変換し直す。
                for (const input of state.inputs) if (path.dirname(input) === directory) pending.add(input);
            } else {
                const input = byKey.get(watchKey(path.join(directory, filename.toString())));
                if (!input) return;
                pending.add(input);
            }
            schedule();
        });
        // ディレクトリの削除などで監視できなくなっても、他のディレクトリの監視は続ける。
        watcher.on('error', (error) => {
            process.stderr.write(`Stopped watching ${directory}: ${formatCliError(error)}\n`);
            watcher.close();
        });
        return watcher;
    });
    process.stderr.write(`Watching ${state.inputs.length} file(s) for changes. Press Ctrl+C to stop.\n`);
    try {
        await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener('abort', () => resolve(), { once: true });
        });
    } finally {
        if (timer) clearTimeout(timer);
        for (const watcher of watchers) watcher.close();
        await running;
        await closeConversionResources();
    }
}

/**
 * CLIを実行し、引数・設定エラーを2、変換エラーと--strictの警告を1、中断を130の終了コードへ変換する。
 * `--watch`では初回の変換の失敗で終了せず監視を続け、Ctrl+Cで終えたときに130で終了する。
 */
async function main(): Promise<void> {
    const controller = new AbortController();
    const argv = process.argv.slice(2);
    const records: ConversionRecord[] = [];
    let jsonReported = false;
    /** `--json`の結果を1度だけ出力する。通常の終了経路と猶予切れの経路が重なっても二重に書かない。 */
    const reportJson = (ok: boolean, error?: string): void => {
        if (jsonReported || !argv.includes('--json')) return;
        jsonReported = true;
        writeJsonResult(records, ok, error);
    };
    /**
     * 猶予時間内に資源を解放できなかった場合に、解放を待たず結果だけを出力して終了する。
     * 処理中だった入力は完了していないので中断として記録する。ブラウザーはPlaywrightの終了処理とCtrl+C自体で終了する。
     */
    const forceExit = async (): Promise<void> => {
        process.stderr.write(INTERRUPTED_MESSAGE + '\n');
        for (const record of records) {
            if (!record.outputs.length && !record.error) record.error = INTERRUPTED_MESSAGE;
        }
        reportJson(false, records.length ? undefined : INTERRUPTED_MESSAGE);
        await flushStandardStreams();
        process.exit(130);
    };
    /**
     * Node の既定の即時終了を抑え、変換の資源解放と結果の出力を待ってから 130 で終える。
     * 中断後も図の描画タイマーなどがイベントループに残るため、最後に明示的に終了する。
     * 解放が止まっても終了できるよう猶予時間を設け、2回目の中断では待たずに終了する。
     */
    const onInterrupt = () => {
        if (controller.signal.aborted) process.exit(130);
        controller.abort();
        setTimeout(() => { void forceExit(); }, INTERRUPT_GRACE_MS);
    };
    process.on('SIGINT', onInterrupt);
    // 読み手が先に閉じた場合（`| head`のEPIPE）の'error'イベントは、書き込みのコールバックより後にも発火する。
    // 未処理例外で一括変換が止まらないよう、すべての書き込みの間、監視を外さず残す。
    // EPIPEは無視する（変換結果のファイルには影響しないため）。`-o -`の失敗はwriteStdoutが報告する。
    // 容量不足など他の失敗では結果が欠けているため、成功として終わらせない。
    for (const stream of [process.stdout, process.stderr]) {
        stream.on('error', (error: NodeJS.ErrnoException) => {
            if (error.code !== 'EPIPE') process.exitCode = 1;
        });
    }
    try {
        if (argv.includes('--version')) { process.stdout.write((await readPackageVersion()) + '\n'); return; }
        const parsed = parseArguments(argv);
        const args = parsed && await loadConfig(parsed, argv);
        if (!args) {
            process.stdout.write(usage);
            return;
        }
        const { files: inputs, bases } = args.inputPatterns
            ? await expandInputPatterns(args.inputPatterns, process.cwd())
            : { files: [args.input], bases: [path.dirname(args.input)] };
        assertInputCombination(args, inputs);
        const customCss = await readCustomCss(args.cssPaths);
        const markdown = args.stdin ? await readStdin(controller.signal) : undefined;
        const watch: WatchState | undefined = args.watch ? { inputs, written: new Set(), started: false } : undefined;
        await convertAll({ ...args, customCss, markdown }, inputs, bases, controller.signal, records, watch);
        if (watch) {
            watch.started = true;
            // 監視はCtrl+Cで終えるため、ここから戻るのは中断時だけ（終了コード130）。
            await watchInputs({ ...args, customCss }, bases, controller.signal, watch);
        }
        const warnings = records.reduce((count, record) => count + record.warnings.length, 0);
        if (records.some((record) => record.error)) process.exitCode = 1;
        if (args.strict && warnings > 0) {
            process.stderr.write(`${warnings} warning(s) treated as errors by --strict.\n`);
            process.exitCode = 1;
        }
        if (args.json) reportJson(process.exitCode !== 1 && !controller.signal.aborted);
    } catch (error) {
        const message = controller.signal.aborted ? INTERRUPTED_MESSAGE : formatCliError(error);
        process.stderr.write(message + '\n');
        process.exitCode = exitCodeFor(error, controller.signal.aborted);
        // 入力の処理を始めていれば各入力のerrorに記録済み。全体のerrorは変換が始まらなかった場合だけ使う。
        reportJson(false, records.length ? undefined : message);
    } finally {
        process.removeListener('SIGINT', onInterrupt);
    }
    if (controller.signal.aborted) {
        await flushStandardStreams();
        process.exit(130);
    }
}

/**
 * `--json`の結果を標準出力へ1行で書く。警告とエラーの文言は標準エラーにも出力済み。
 * @param results - 入力ごとの結果。
 * @param ok - 終了コードが0になる場合にtrue。
 * @param error - 入力に結び付かない全体のエラー（引数の誤りなど）。
 */
function writeJsonResult(results: readonly ConversionRecord[], ok: boolean, error?: string): void {
    process.stdout.write(JSON.stringify({ ok, results, ...(error === undefined ? {} : { error }) }) + '\n');
}

/**
 * 配布物に必ず含まれるpackage.jsonから、CLIが表示するバージョンを取得する。
 * @returns 公開パッケージのversion文字列。
 * @throws package.jsonを読めない場合、JSONが壊れている場合、versionが文字列でない場合に失敗する。
 */
async function readPackageVersion(): Promise<string> {
    const packagePath = path.resolve(assetDir, '..', 'package.json');
    const metadata = JSON.parse(await fs.readFile(packagePath, 'utf8')) as { version?: unknown };
    if (typeof metadata.version !== 'string' || metadata.version.length === 0) {
        throw new Error('Package version is missing.');
    }
    return metadata.version;
}

if (require.main === module) void main();
