/**
 * Public API of @metrosoft/markdown-easy-converter.
 *
 * Conversions run one at a time in the order they were called, and share one browser.
 * Every function rejects with a `TypeError` when an option is invalid, and with another `Error` when a conversion fails.
 * Warnings are returned, never printed.
 * Requires TypeScript 5.7 or later.
 */

/** Formats returned as text. `md` converts Textile to Markdown and `textile` the reverse, without starting a browser. */
export type TextFormat = 'html' | 'md' | 'textile';
/** Formats returned as bytes. */
export type BinaryFormat = 'pdf' | 'docx' | 'xlsx' | 'epub';
/** Any output format. */
export type OutputFormat = TextFormat | BinaryFormat;
/** Formats that several documents can be merged into. */
export type MergeFormat = 'pdf' | 'docx' | 'epub';

/** Same keys as `rendering` in `mve-convert.json`. */
export interface RenderingSettings {
    /** Syntax of the source. `auto` treats `.textile` files as Textile and everything else as `mixed`, Markdown with Textile syntax allowed. Default: `auto`. */
    renderFormat?: 'auto' | 'markdown' | 'mixed' | 'textile';
    /** `false` hides remote images. Default: `true`. */
    remoteImagesEnabled?: boolean;
    /** Language of generated labels. The document text is not translated. Default: `en`. */
    language?: 'ja' | 'en' | 'zh-cn' | 'ko' | 'fr' | 'de' | 'es';
    /** Heading color. Default: `dark`. */
    editorTheme?: 'light' | 'dark';
    /** Theme of Mermaid and PlantUML diagrams. Default: `auto`. */
    mermaidTheme?: 'auto' | 'default' | 'dark' | 'neutral';
    /** Mermaid font size, 8-48. */
    mermaidFontSize?: number;
    /** CSS font stack for HTML text and Mermaid and PlantUML diagrams. */
    previewFontFamily?: string;
    /** `auto` removes YAML front matter, `render` keeps it in the document. Default: `auto`. */
    frontMatter?: 'auto' | 'render';
    /** `true` refuses to read local files outside `workspaceRoot`. It does not block network requests. Default: `false`. */
    restrictLocalFiles?: boolean;
    /** CSS file or files added after the built-in styles. */
    css?: string | string[];
    /** Browser startup timeout in seconds. Default: 5. */
    browserTimeout?: number;
    /** Generation timeout in seconds. Default: 60. */
    renderTimeout?: number;
}

/** Same keys as `html` in `mve-convert.json`. Applies to HTML output only. */
export interface HtmlSettings {
    /** Embed local images. Default: `false`. */
    embedImages?: boolean;
    /** Add a heading outline sidebar. Default: `false`. */
    showOutlineSidebar?: boolean;
    /** Also convert linked documents. Supported by `convertFile` only. Default: `false`. */
    convertLinkedMarkdown?: boolean;
}

/** Same keys as `pdf` in `mve-convert.json`. Applies to PDF, DOCX, and XLSX. `textReplacements` also applies to HTML and EPUB. */
export interface PdfSettings {
    /** Paper size. Default: `A4`. */
    format?: 'A0' | 'A1' | 'A2' | 'A3' | 'A4' | 'A5' | 'A6' | 'B4' | 'B5';
    /** Default: `portrait`. */
    orientation?: 'portrait' | 'landscape';
    /** Millimeters, 0-50. Default: 15 each. */
    margins?: { top?: number; right?: number; bottom?: number; left?: number };
    /** Accepts `{page}`, `{pages}`, `{title}`, `{file}`, and `{date}`. Default: empty. */
    header?: string;
    /** Same placeholders as `header`. Default: `{page}/{pages}`. */
    footer?: string;
    /** Default: `left`. */
    headerAlign?: 'left' | 'center' | 'right';
    /** Default: `center`. */
    footerAlign?: 'left' | 'center' | 'right';
    /** Points, 4-24. Default: 6. */
    headerFooterFontSize?: number;
    /** Millimeters, 0-50. Default: 15. */
    headerFooterPadding?: number;
    /** CSS font stack for body text. */
    fontFamily?: string;
    /** Points, 6-48. Default: 11. */
    bodyFontSize?: number;
    /** Points, 6-72. Default: 24, 20, 16, 14, 12, 11. */
    headingFontSizes?: { h1?: number; h2?: number; h3?: number; h4?: number; h5?: number; h6?: number };
    /** Points, 6-36. Default: 9. */
    codeFontSize?: number;
    /** Multiplier, 0.8-3. Default: 1.6. */
    lineHeight?: number;
    /** Points, 0-48. Default: 6. */
    paragraphSpacing?: number;
    /** Regular expressions applied to the output text. Replacements are inserted literally. */
    textReplacements?: { pattern: string; replacement: string }[];
}

/** Options shared by every function. Relative paths are resolved from the current directory. */
export interface CommonOptions {
    rendering?: RenderingSettings;
    html?: HtmlSettings;
    pdf?: PdfSettings;
    /** Chromium-based browser executable. Default: Edge, then Chrome. */
    browserPath?: string;
    /** Base directory for links that start with `/`. Default: the directory of the document, or `baseDir` for `convert`. */
    workspaceRoot?: string;
    /** Document title. Takes precedence over the front matter and the first heading. */
    title?: string;
    /** Cancels the conversion. The promise rejects with the signal's reason. */
    signal?: AbortSignal;
    /**
     * Leave the browser open for the next call instead of closing it. Default: `false`.
     * Call `closeBrowser()` when done, or the process does not exit.
     */
    keepBrowserOpen?: boolean;
}

/** Options of `convert`. */
export interface ConvertOptions<F extends OutputFormat = OutputFormat> extends CommonOptions {
    format: F;
    /** Directory for relative links and images. Default: the current directory. */
    baseDir?: string;
    /** Write draw.io diagrams as editable Word shapes. DOCX only. Default: `false`. */
    docxDrawioShapes?: boolean;
    /** Write draw.io diagrams as editable Excel shapes. XLSX only. Default: `false`. */
    xlsxDrawioShapes?: boolean;
}

/** Options of `convertFile`. */
export interface ConvertFileOptions extends CommonOptions {
    format: OutputFormat;
    /** Output path. Missing directories are created. Default: the input path with the extension of the format. */
    output?: string;
    /** Overwrite existing output files. Default: `false`. */
    force?: boolean;
    /** Write draw.io diagrams as editable Word shapes. DOCX only. Default: `false`. */
    docxDrawioShapes?: boolean;
    /** Write draw.io diagrams as editable Excel shapes. XLSX only. Default: `false`. */
    xlsxDrawioShapes?: boolean;
}

/** Options of `mergeFiles`. */
export interface MergeFilesOptions extends CommonOptions {
    format: MergeFormat;
    /** Output path. Missing directories are created. */
    output: string;
    /** Overwrite an existing output file. Default: `false`. */
    force?: boolean;
    /** Write draw.io diagrams as editable Word shapes. DOCX only. Default: `false`. */
    docxDrawioShapes?: boolean;
}

/** Result of `convert`. */
export interface ConvertResult<F extends OutputFormat = OutputFormat> {
    /** The converted document: a string for text formats, bytes for the others. */
    data: F extends TextFormat ? string : Uint8Array<ArrayBuffer>;
    warnings: string[];
}

/** Result of `convertFile` and `mergeFiles`. */
export interface FileResult {
    /** Absolute paths of the written files. */
    outputs: string[];
    warnings: string[];
}

/** Convert a document held in a string and return the result without writing a file. */
export function convert<F extends OutputFormat>(source: string, options: ConvertOptions<F>): Promise<ConvertResult<F>>;

/** Convert a file and write the result to a file. The input is not modified. */
export function convertFile(input: string, options: ConvertFileOptions): Promise<FileResult>;

/** Merge files, in order, into one document. Repeated inputs are used once. */
export function mergeFiles(inputs: readonly string[], options: MergeFilesOptions): Promise<FileResult>;

/** Close the browser left open by `keepBrowserOpen`, after the conversions already requested have finished. */
export function closeBrowser(): Promise<void>;
