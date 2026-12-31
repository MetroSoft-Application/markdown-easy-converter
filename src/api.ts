/**
 * @fileoverview npmパッケージの公開 API（`import { convert } from '@metrosoft/markdown-easy-converter'`）。
 * CLIと同じ変換処理（src/main.ts）を、文字列またはファイルを入力にして呼び出す。
 * 公開する型と説明は src/api.d.cts に書き、`typeof Api.*`で実装と一致することを型検査で確かめる。
 * 実行境界: Node。dist/api.cjs へビルドし、CLI本体（dist/mve-convert.cjs）は取り込まずに実行時に読み込む。
 * 不変条件: 標準出力・標準エラー・終了コードに触れない。`mve-convert.json`は探さない。
 */
import path from 'node:path';
import type * as Api from './api.cjs';
import {
    applyConfig, closeConversionResources, convertExclusive, convertMergedExclusive, formatCliError, normalizeTitle,
    PdfBrowserUnavailableError, readCustomCss, runExclusive, uniqueInputs, validateFields, type Arguments
} from './main';

/** 受け付ける出力形式。 */
const FORMATS: readonly unknown[] = ['html', 'pdf', 'docx', 'xlsx', 'epub', 'md', 'textile'] satisfies Api.OutputFormat[];
/** 結合できる出力形式。 */
const MERGE_FORMATS: readonly unknown[] = ['pdf', 'docx', 'epub'] satisfies Api.MergeFormat[];
/** ブラウザーを自動検出できなかったときの案内。CLIの文言は`--browser`を案内するため、オプション名に置き換える。 */
const BROWSER_UNAVAILABLE_MESSAGE = 'Could not start Microsoft Edge or Google Chrome. '
    + 'Install one of them, or set browserPath to a Chromium-based browser executable. Causes:';

/** 文字列か。 */
const isString = (value: unknown): boolean => typeof value === 'string';
/** 空でない文字列か。空のパスはカレントディレクトリと解釈されるため受け付けない。 */
const isPath = (value: unknown): boolean => typeof value === 'string' && value.length > 0;
/** 真偽値か。 */
const isBoolean = (value: unknown): boolean => typeof value === 'boolean';
/** 全関数に共通するオプションの検証。 */
const COMMON_FIELDS = {
    title: (value: unknown): boolean => isString(value) && normalizeTitle(value) !== undefined,
    signal: (value: unknown): boolean => value instanceof AbortSignal,
    keepBrowserOpen: isBoolean
};
/** 設定ファイルと同じキー。`applyConfig`が中身を検証する。 */
const CONFIG_KEYS = ['rendering', 'html', 'pdf', 'browserPath', 'workspaceRoot'];

/** 検証済みの、設定ファイルにないオプション。 */
interface OwnOptions extends Pick<Api.CommonOptions, 'title' | 'signal' | 'keepBrowserOpen'> {
    format: Api.OutputFormat;
    baseDir?: string;
    output?: string;
    force?: boolean;
    xlsxDrawioShapes?: boolean;
    docxDrawioShapes?: boolean;
}

/**
 * 呼び出し側のオプションを検証し、変換要求と警告の受け取り先を作る。
 * 呼び出し順に変換するため同期で行う。設定は受け付けた時点の値を写し取り、順番を待つ間の書き換えに影響されないようにする。
 * 値がundefinedのキーは省略と同じに扱う。
 * @param options - 検証前のオプション。
 * @param fields - 関数ごとに受け付けるオプションとその検証。
 * @param inputOf - 検証済みのオプションから入力の絶対パスを決める関数。
 * @returns 変換要求と、変換中に警告が追加される配列。
 * @throws TypeError - 未知のキーや無効な値がある場合。変換の失敗と区別できるよう、設定ファイルと共用の検証の例外も置き換える。
 */
function prepare(
    options: unknown, fields: Record<string, (value: unknown) => boolean>, inputOf: (own: OwnOptions) => string
): { args: Arguments; warnings: string[] } {
    try {
        if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('options must be an object.');
        const entries = Object.entries(options).filter(([, value]) => value !== undefined);
        const own = validateFields('options', Object.fromEntries(entries.filter(([key]) => !CONFIG_KEYS.includes(key))),
            { ...COMMON_FIELDS, ...fields }) as unknown as OwnOptions;
        if (own.format === undefined) throw new Error('options.format is required.');
        if (own.xlsxDrawioShapes && own.format !== 'xlsx') throw new Error('Invalid options.xlsxDrawioShapes: it supports format xlsx only.');
        if (own.docxDrawioShapes && own.format !== 'docx') throw new Error('Invalid options.docxDrawioShapes: it supports format docx only.');
        const config: unknown = JSON.parse(JSON.stringify(Object.fromEntries(entries.filter(([key]) => CONFIG_KEYS.includes(key)))));
        const warnings: string[] = [];
        const args = applyConfig({
            input: inputOf(own), format: own.format, title: normalizeTitle(own.title),
            output: own.output === undefined ? undefined : path.resolve(own.output),
            force: own.force, signal: own.signal, keepResources: own.keepBrowserOpen, xlsxDrawioShapes: own.xlsxDrawioShapes, docxDrawioShapes: own.docxDrawioShapes,
            language: 'en', theme: 'dark', mermaidTheme: 'auto', linked: false, embedImages: false, outline: false,
            onWarning: (message) => { warnings.push(message); }
        }, config, process.cwd(), []);
        return { args, warnings };
    } catch (error) {
        throw new TypeError((error as Error).message, { cause: error });
    }
}

/**
 * 変換の例外の文言を、ライブラリの利用者向けにする。中断の理由は利用者の値で、文言が読み取り専用のこともあるため渡さない。
 * @param error - 変換の例外。
 * @returns 文言を書き換えた同じ例外。
 */
function describeFailure(error: unknown): unknown {
    if (!(error instanceof Error)) return error;
    const message = error instanceof PdfBrowserUnavailableError ? formatCliError(error, BROWSER_UNAVAILABLE_MESSAGE) : error.message;
    // Playwrightは呼び出し元の関数名を文言に付けるため、利用者に意味のない内部の名前を除く。
    const cleaned = message.replace(/(?:async )?convert(?:Merged)?Exclusive: /g, '');
    if (cleaned !== error.message) error.message = cleaned;
    return error;
}

/**
 * 変換を呼び出し順に実行し、失敗をライブラリの利用者向けの例外にする。
 * 順番を待つ間に中断された場合は、先に並ぶ変換の終了を待たずに失敗させる。
 * @param args - 変換要求。
 * @param run - 利用者のCSSを読み込んだ変換要求を受け取る変換の処理。
 * @returns `run`の結果。
 * @throws 中断された場合は`signal.reason`（ブラウザーを閉じたことによる内部の例外を見せない）。それ以外は元の例外。
 */
function execute<T>(args: Arguments, run: (args: Arguments) => Promise<T>): Promise<T> {
    const { signal } = args;
    let started = false;
    const task = runExclusive(async () => {
        signal?.throwIfAborted();
        started = true;
        const customCss = await readCustomCss(args.cssPaths);
        try {
            return await run({ ...args, customCss });
        } catch (error) {
            // 後始末を待つ間の中断で、本来の失敗の原因を置き換えない。
            const failure = signal?.aborted ? signal.reason as unknown : describeFailure(error);
            // 壊れた状態のブラウザーを次の変換へ持ち越さない（CLIの一括変換と同じ）。開いたままにしない場合は変換側が閉じている。
            if (args.keepResources) await closeConversionResources().catch(() => undefined);
            throw failure;
        }
    });
    if (!signal) return task;
    return new Promise<T>((resolve, reject) => {
        const onAbort = (): void => { if (!started) reject(signal.reason); };
        // 呼び出しの時点で中断済みのsignalでは、abortイベントは発生しない。
        if (signal.aborted) onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
        void task.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
}

/** 文字列の文書を変換し、結果をファイルに書かずに返す。 */
export const convert: typeof Api.convert = async <F extends Api.OutputFormat>(source: string, options: Api.ConvertOptions<F>) => {
    if (typeof source !== 'string') throw new TypeError('Invalid source: expected a string.');
    const { args, warnings } = prepare(options, {
        format: (value) => FORMATS.includes(value), baseDir: isPath, xlsxDrawioShapes: isBoolean, docxDrawioShapes: isBoolean
    // 実在しない仮のパス。相対リンクの基準と、見出しがない文書のタイトル・{file}に使われる。
    }, (own) => path.join(path.resolve(own.baseDir ?? '.'), 'document.md'));
    if (args.linked && args.format === 'html') throw new TypeError('Invalid html.convertLinkedMarkdown: use convertFile to convert linked documents.');
    // CLIの文言は仮のパスと--formatを示すため、変換の前に止める。
    const textile = args.renderFormat === 'textile';
    if (args.format === 'md' && !textile) {
        throw new TypeError("Invalid options.format: the source is already Markdown. For Textile source, set rendering.renderFormat to 'textile'.");
    }
    if (args.format === 'textile' && textile) throw new TypeError('Invalid options.format: the source is already Textile.');
    let data: string | Uint8Array | undefined;
    await execute(args, (request) => convertExclusive({
        ...request, markdown: source, stdout: true,
        // Bufferは共有の領域の一部を指すことがあり、`data.buffer`に無関係なデータが見えるため、専用の領域へ写す。
        emit: async (output) => { data = typeof output === 'string' ? output : new Uint8Array(output); }
    }));
    return { data: data as Api.ConvertResult<F>['data'], warnings };
};

/** ファイルを変換し、結果をファイルに書く。 */
export const convertFile: typeof Api.convertFile = async (input, options) => {
    if (!isPath(input)) throw new TypeError('Invalid input: expected a file path.');
    const { args, warnings } = prepare(options, {
        format: (value) => FORMATS.includes(value), output: isPath, force: isBoolean, xlsxDrawioShapes: isBoolean, docxDrawioShapes: isBoolean
    }, () => path.resolve(input));
    return { outputs: [...await execute(args, convertExclusive)], warnings };
};

/** 複数のファイルを1つの文書にまとめて書く。特定の入力の警告には、先頭にそのパスを付ける。 */
export const mergeFiles: typeof Api.mergeFiles = async (inputs, options) => {
    if (!Array.isArray(inputs) || !inputs.length || !inputs.every(isPath)) {
        throw new TypeError('Invalid inputs: expected a non-empty array of file paths.');
    }
    const files = uniqueInputs(inputs.map((input) => path.resolve(input)));
    const { args, warnings } = prepare(options, {
        format: (value) => MERGE_FORMATS.includes(value), output: isPath, force: isBoolean, docxDrawioShapes: isBoolean
    }, () => files[0]);
    if (!args.output) throw new TypeError('options.output is required.');
    const outputs = await execute(args, (request) => convertMergedExclusive(request, files, (input, message) => {
        warnings.push(input === undefined ? message : `${input}: ${message}`);
    }));
    return { outputs: [...outputs], warnings };
};

/** 開いたままのブラウザーを、受け付け済みの変換が終わってから閉じる。 */
export const closeBrowser: typeof Api.closeBrowser = () => runExclusive(closeConversionResources);
