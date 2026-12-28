# Markdown Easy Convert

`mve-convert` converts Markdown and Textile to HTML, PDF, editable Word (DOCX), an Excel grid sheet (XLSX), or EPUB.\
It also rewrites Markdown and Textile syntax.\
Use it from the command line or as a [Node.js library](#library).\
Input files are never modified.

- Rich content: tables, footnotes, highlighted code, KaTeX math, and Mermaid diagrams.
- HTML with an optional outline and linked documents. PDF with configurable page layout, bookmarks, and Marp slides.\
  Editable DOCX with the PDF page settings. Excel grid sheets (XLSX). EPUB 3 e-books.
- Batch conversion, merged PDF/DOCX/EPUB, and watch mode. Settings from JSON or document front matter.

## Requirements

- Node.js 22, 24, or 26
- Microsoft Edge, Google Chrome, or another Chromium-based browser

The browser is not installed with the package.\
By default, `mve-convert` looks for Edge, then Chrome.\
Use `--browser` to choose another executable.

## Install

```sh
npm install --global @metrosoft/markdown-easy-converter
mve-convert --help
```

## Quick start

```sh
mve-convert document.md --format html
mve-convert document.md --format pdf
mve-convert document.md --format docx
mve-convert document.md --format xlsx
mve-convert document.md --format epub
```

Each command writes next to the input file.\
Use `-o` to choose another path. Use `--force` to replace an existing file.

## Output examples

HTML with the heading outline, from [examples/sample.md](examples/sample.md):

![HTML output of the sample document](examples/images/sample-html.png)

PDF from the same sample:

![PDF output of the sample document](examples/images/sample-pdf.png)

DOCX with editable headings, lists, and tables, from [examples/docx-sample.md](examples/docx-sample.md):

![DOCX page with a table of contents, a list, and a table](examples/images/docx-sample.png)

XLSX grid sheet with indentation as columns, tables, and images, from [examples/xlsx-grid-sample.md](examples/xlsx-grid-sample.md).\
The picture shows LibreOffice Calc pages printed with the grid and the row and column headings:

![XLSX pages: indented lists, tables, and an image in a cell](examples/images/xlsx-grid-sample.png)

EPUB from [examples/sample.md](examples/sample.md), shown in calibre:

![EPUB pages of the sample document](examples/images/epub-sample.png)

## Options

| Option | Description | Default |
| --- | --- | --- |
| `--format html\|pdf\|docx\|xlsx\|epub\|md\|textile` | Output format.<br>`xlsx`: an Excel grid sheet. See [Excel grid sheet output](#excel-grid-sheet-output).<br>`md`, `textile`: rewrite the source syntax. See [Source syntax conversion](#source-syntax-conversion).<br>Required unless `-o` ends in `.html`, `.htm`, `.pdf`, `.docx`, `.xlsx`, `.epub`, `.md`, `.markdown`, or `.textile`. | — |
| `-o, --output PATH` | Output file path. Missing directories are created.<br>`-` writes to standard output. | Input path with `.html`, `.pdf`, `.docx`, `.xlsx`, `.epub`, `.md`, or `.textile` |
| `--watch` | Reconvert inputs when they change.<br>See [Watch mode](#watch-mode). | Off |
| `--merge` | Combine inputs in one PDF, DOCX, or EPUB.<br>See [Merge into one file](#merge-into-one-file). | Off |
| `--out-dir PATH` | Output directory.<br>Inputs keep their locations relative to their common parent directory.<br>Cannot be combined with `-o`. | — |
| `--base-dir PATH` | Base directory for relative links when reading standard input. | Current directory |
| `--title TEXT` | Document title.<br>Applies to a single input, or to the merged output with `--merge`. | See [Document title and front matter](#document-title-and-front-matter) |
| `--css PATH` | CSS file added after the built-in styles, for HTML, PDF, DOCX, XLSX, and EPUB.<br>Can be repeated. Replaces `rendering.css`.<br>The file is inlined, so relative `url()` references are not resolved from its location.<br>Use `data:` or absolute `https:` URLs. | — |
| `--strict` | Exit with code 1 when any warning is reported.<br>Output files are still written. | Off |
| `--json` | Write the result to standard output as JSON.<br>See [Scripting](#scripting). | Off |
| `--restrict-local-files` | Do not read images or linked documents outside the workspace root. | Off |
| `--front-matter auto\|render` | `auto`: remove YAML front matter from the output.<br>`render`: keep it in the document. | `auto` |
| `--browser-timeout SEC` | Browser startup timeout in seconds, up to 3600. | `5` |
| `--render-timeout SEC` | PDF, DOCX, and XLSX generation timeout in seconds, up to 3600.<br>For EPUB, the time limit for downloading remote images. | `60` |
| `--config PATH` | JSON configuration file.<br>See [Configuration file](#configuration-file). | Nearest `mve-convert.json` |
| `--no-config` | Do not look for `mve-convert.json`.<br>Cannot be combined with `--config`. | Off |
| `--force` | Overwrite existing output files. | Off |
| `--browser PATH` | Browser executable used for rendering. | Edge, then Chrome |
| `--language CODE` | Language of generated labels and the HTML `lang` attribute: `ja`, `en`, `zh-cn`, `ko`, `fr`, `de`, or `es`.<br>Labels: outline, table of contents, and copy button.<br>Document text is not translated. | `en` |
| `--theme light\|dark` | Heading color.<br>`light`: a brighter blue. `dark`: a deeper blue. | `dark` |
| `--mermaid-theme NAME` | Mermaid theme: `auto`, `default`, `dark`, or `neutral`. | `auto` |
| `--workspace-root PATH` | Base directory for links that start with `/`. | Input directory |
| `--html-embed-images` | Embed local images in the HTML file. | Off |
| `--html-no-embed-images` | Keep relative image paths in the HTML file. | On |
| `--html-outline` | Add a heading outline sidebar to the HTML file. | Off |
| `--html-linked` | Also convert linked Markdown and Textile documents. | Off |
| `--xlsx-drawio-shapes` | Write draw.io diagrams as editable Excel shapes instead of pictures.<br>See [Excel grid sheet output](#excel-grid-sheet-output). | Off |
| `-h, --help` | Show usage. | — |
| `--version` | Show the package version. | — |

Options that start with `--html-` apply only to HTML output.\
Combining them with another `--format`, such as `pdf`, `docx`, or `xlsx`, is an error.\
Likewise, `--xlsx-drawio-shapes` applies only to `--format xlsx`.\
Command-line options take precedence over the configuration file.

## Multiple-document workflows

### Convert each input

```sh
mve-convert "docs/**/*.md" --format pdf --out-dir dist
```

Pass several files or quoted wildcard patterns.\
`*` and `?` match within one path segment. `**` matches any number of directories.\
Patterns select only `.md`, `.markdown`, and `.textile` files.\
Wildcards skip hidden files, hidden directories, and `node_modules`.\
A file that exists under the exact name given is never treated as a pattern.\
A pattern that matches nothing is an error with exit code 1.

With `--out-dir`, locations are relative to the part of each pattern before the first wildcard.\
For a file, they are relative to its parent directory.\
`docs/**/*.md` writes `docs/sub/a.md` to `sub/a.pdf` inside the output directory.

- All documents share one browser, so converting many files is much faster than running `mve-convert` once per file.
- If one document fails, the others are still converted. The exit code is 1.
- If two inputs would write the same output file, nothing is written.
- `-o`, `--title`, and standard output require one input unless `--merge` is used.\
  `--html-linked` requires one input.

### Follow linked HTML documents

`--html-linked` starts from one input. It converts linked Markdown and Textile documents to HTML.\
Linked files keep their relative paths. Files outside the input directory go under `_linked/`.\
Existing outputs require `--force`. Two inputs cannot share one output path.

```sh
mve-convert document.md --format html --html-linked --out-dir dist
```

### Merge into one file

`--merge` combines files in command-line order into one PDF, DOCX, or EPUB.\
Repeated inputs are used once. A `[toc]` covers all chapters.\
Links to existing headings in included files work across chapters.

```sh
mve-convert examples/merge/01-overview.md examples/merge/02-verification.md --merge -o guide.pdf
```

Use `-o guide.docx` for Word output, or `-o guide.epub` for an e-book.\
`--merge` requires `-o`. It does not accept standard input or `--out-dir`.\
Relative images resolve from each source file.\
The first file controls page settings. In EPUB, it also controls the title and front matter metadata.\
A failed input does not write or replace the output.\
Marp slides become regular documents.

The merged PDF, pages 1 and 2:

![Merged PDF page 1: table of contents spanning both files](examples/images/merge-pdf-1.png)

![Merged PDF page 2: the verification chapter](examples/images/merge-pdf-2.png)

## Source syntax conversion

`--format md` rewrites a Textile document in Markdown. `--format textile` rewrites a Markdown document in Textile.\
The result is source text, not rendered output, so no browser is started.\
The document is rendered with `mve-convert`'s own renderer before and after conversion.\
Each block is rewritten so that the result renders the same.\
Large documents take longer to convert than documents with few blocks.

```sh
mve-convert document.textile --format md
```

- The input syntax follows `rendering.renderFormat`.\
  `.textile` files are Textile. Other files and standard input are Markdown.\
  Converting a document to the syntax it already uses is an error (exit code 2).
- Line endings, the final newline, and a UTF-8 BOM are kept as in the input.\
  Code blocks and inline code are not rewritten.\
  Raw HTML is kept, unless keeping it would change the rendered result.
- Each element is written with the syntax of the same meaning, for example a Mermaid fence and `bc(mermaid).`.\
  Where the target syntax has no equivalent, such as a nested quote, the closest form is written.\
  A warning then lists the line numbers that may render differently (exit code 0, or 1 with `--strict`).\
  If a document cannot be rendered for the check, it is still converted, and a warning says so.
- Rendering options such as `--css`, `--theme`, and the `pdf` settings do not apply.

## Watch mode

With `--watch`, `mve-convert` converts the inputs and keeps running.\
It converts an input again each time it is saved. Press Ctrl+C to stop (exit code 130).\
The browser stays open, so conversions after the first one are faster.

```sh
mve-convert document.md --format pdf --watch
```

- Only the inputs given on the command line are watched.\
  Linked documents, images, CSS, the configuration file, and files created later are not.\
  Wildcards are expanded once, at the start.
- A failed conversion is reported on stderr, and watching continues.
- Output files written in this run are overwritten on the next change.\
  An output that already existed before the run is overwritten only with `--force`.
- `--watch` cannot be combined with standard input, standard output, or `--json`.
- With `--merge`, a change to any input rebuilds the merged file from all inputs.

## Document title and front matter

A YAML front matter block at the start of a Markdown document is not written to the output.\
A leading block between `---` lines is front matter only when it parses as a YAML mapping (`key: value`).\
Anything else stays in the document.\
In `.textile` files, only a block with `marp: true` is removed.\
To keep the block in the output as in earlier versions, set `rendering.frontMatter` to `render`.

The HTML `<title>` and the PDF, DOCX, XLSX, and EPUB document titles come from the first available source:\
`--title`, the front matter `title`, the first level-1 heading, then the file name.\
`textReplacements` also apply to the title.\
In XLSX, the title is also the worksheet name. Characters that Excel does not allow are removed, and the name is cut to 31 characters.

The front matter `author`, `description`, and `keywords` are written to the PDF document information and the EPUB metadata.\
`author` and `keywords` can be lists. A `keywords` string is split at commas.\
`textReplacements` do not apply to these values.

### Per-document settings

The `mve-convert` key in the front matter of a Markdown document changes the [`pdf` settings](#pdf) for that document only.\
It accepts the same keys and values as the configuration file:

```yaml
---
title: Wide tables
mve-convert:
  pdf:
    orientation: landscape
    margins: { left: 10, right: 10 }
---
```

- Front matter settings take precedence over the configuration file.\
  Keys inside `margins` and `headingFontSizes` are merged one by one.\
  Other values, including `textReplacements`, replace the configured value.
- Invalid keys or values are reported as errors, and the document is not converted (exit code 2 for a single input).
- They apply to PDF, DOCX, and XLSX output. `textReplacements` also apply to HTML output.\
  Linked documents converted with `--html-linked` use the settings of the main document.

## Local images

`--html-embed-images`, PDF output, DOCX output, XLSX output, and EPUB output embed a local file only when its content is an image, whatever its name.\
Images are PNG, JPEG, GIF, WebP, BMP, ICO, or AVIF. A file named `.svg` counts when its first element is `svg`.\
Other files are not embedded, and a warning is written to stderr (exit code 0).

In DOCX and XLSX, SVG, WebP, AVIF, and ICO images are rendered as PNGs.\
The exception is a draw.io diagram in XLSX with `--xlsx-drawio-shapes`. See [Excel grid sheet output](#excel-grid-sheet-output).\
In EPUB, BMP, ICO, and AVIF images are converted to PNGs.

Directories are not restricted by default.\
Use `--restrict-local-files` when converting untrusted documents.\
It limits images and `--html-linked` documents to `--workspace-root` (the input directory by default).\
On Windows, it refuses network paths without connecting to them.\
Without `--html-embed-images`, HTML output only references images.\
It checks that a local image exists so that a missing one can be reported. It does not read the image or check network paths.

## Excel grid sheet output

`--format xlsx` writes one worksheet laid out on a grid of small square cells, as used for design documents in Excel.\
[examples/xlsx-sample.md](examples/xlsx-sample.md) shows every supported pattern in one document.\
It includes patterns that report warnings, so it fails with `--strict`.

- Lines are not wrapped. Each paragraph is one row, and long text runs over the empty cells to its right.\
  A line break (`<br>`) or a code line starts a new row.\
  Text beyond the printed width is not printed.
- Indentation is shown by columns.\
  A level-n heading starts in column n. Body text starts one column to the right of the preceding heading.\
  A list item puts its bullet or number in the column of the surrounding text, and its text one column further right.\
  Each nested list and quote moves one more column.\
  Spaces at the start of code lines stay in the text. The code background spans the printed width.
- Each table row is one row.\
  Columns are merged cells sized to their longest text, with borders, header style, and alignment.\
  A line break in a cell stays inside the cell and makes the row taller.\
  Cells are always text, so values such as `001` or `1/2` are kept as written.
- Images, SVG, Mermaid diagrams, and all math are placed as pictures at their rendered size.\
  They go below the text of their paragraph, or inside their table cell.
- With `--xlsx-drawio-shapes`, an SVG image that holds a draw.io diagram, such as a local `*.drawio.svg` file or a `data:` URL, becomes Excel shapes instead of a picture.\
  The shapes and lines are placed on the sheet one by one, not grouped, so connectors stay attached without ungrouping.\
  Remote SVG images stay pictures.\
  Shapes, text, and lines stay editable, in the area of the picture.\
  They are placed at fixed positions on the sheet, so their layout does not depend on column widths.\
  They do not move with the cells, so inserting or deleting rows or columns above them shifts the text but not the diagram.\
  Common shapes map to Excel shapes. Custom shapes from the diagram file, such as those converted from Mermaid, become freeforms.\
  Straight lines become connectors. So do S-shaped curves, and Z-shaped bent lines with the middle part halfway, that leave and enter sideways and are wider than tall.\
  A connector end is attached to an unrotated rectangle or diamond only when it is at the middle of a side or at a corner of a diamond.\
  Ends elsewhere stay unattached, because Excel would move them to those points when a shape is moved.\
  The ends of bent and curved connectors are attached only at the left or right side.\
  Other bent and curved lines, and those with no attachable end, become freeforms without attachments, so that LibreOffice Calc draws them as in the diagram.\
  Automatic routes are approximated.\
  LibreOffice Calc does not read the attachments, and saving the file in Calc removes them.\
  HTML labels keep their text, line breaks, bold, italic, and text colors.\
  Shapes and arrowheads with no Excel equivalent become rectangles or plain line ends, with a warning.\
  For example, the cardinality marks of ER diagrams are lost.\
  Hollow arrowheads are drawn filled, with a warning.\
  Text and images inside custom shapes are omitted, with a warning.\
  A diagram that cannot be read stays a picture, with a warning.\
  For a file with several pages, the page that matches the SVG size is used.
- A cell holds one hyperlink, so a line with links gets the first link of that line, and a table cell the first link in the cell.\
  Other links are dropped with a warning.\
  Table of contents entries link to the heading cells. Footnotes are listed at the end.
- The `pdf` settings set the paper size, orientation, margins, and header and footer.\
  A0 and A1 have no Excel paper number and are written as paper dimensions.\
  Fonts are referenced by name, as in DOCX.
- Content beyond the last Excel column (XFD) or row (1048576) is not written, with a warning.\
  A table wider than that has its columns narrowed.

## EPUB output

`--format epub` writes an EPUB 3 book with one content document.\
The table of contents lists level-1 to level-3 headings.\
Images are stored in the book.\
Remote images are downloaded, up to 5 seconds and 20 MB each, and within `--render-timeout` in total.\
An image that cannot be included is replaced by its alternative text, with a warning.\
Links to other local files are removed, with a warning.\
Only the math fonts are embedded.\
PDF page settings, headers, and footers do not apply, and Marp slides become regular documents.\
The book language comes from `--language`.

## Configuration file

Pass a JSON file with `--config`.\
Without `--config`, `mve-convert` uses `mve-convert.json` in the current directory or the nearest parent directory, if there is one.\
`--no-config` turns this off.\
All keys are optional. Unknown keys or invalid values are reported as errors.\
Relative `browserPath` and `workspaceRoot` values are resolved from the configuration file's directory.

```json
{
  "rendering": {
    "remoteImagesEnabled": false
  },
  "html": {
    "embedImages": true,
    "showOutlineSidebar": true
  },
  "pdf": {
    "format": "A4",
    "orientation": "portrait",
    "margins": { "top": 15, "right": 15, "bottom": 15, "left": 15 },
    "header": "Project report",
    "footer": "{page}/{pages}"
  }
}
```

```sh
mve-convert document.md --format pdf --config export.json
```

### Top level

| Key | Description |
| --- | --- |
| `browserPath` | Same as `--browser`. |
| `workspaceRoot` | Same as `--workspace-root`. |

### `rendering`

| Key | Values | Default |
| --- | --- | --- |
| `renderFormat` | `auto`, `markdown`, `mixed`, or `textile`.<br>`auto`: `.textile` files are Textile. Other files are Markdown with Textile syntax allowed (`mixed`). | `auto` |
| `remoteImagesEnabled` | `false` hides remote images written with Markdown or Textile image syntax.<br>It does not block other network requests. | `true` |
| `language` | Same as `--language`. | `en` |
| `editorTheme` | Same as `--theme`. | `dark` |
| `mermaidTheme` | Same as `--mermaid-theme`. | `auto` |
| `mermaidFontSize` | Mermaid diagram font size, 8–48. | Mermaid default |
| `previewFontFamily` | CSS font stack for HTML text and Mermaid diagrams. | Noto Sans JP stack |
| `frontMatter` | `auto`: remove YAML front matter from the output.<br>`render`: keep it in the document. | `auto` |
| `restrictLocalFiles` | Same as `--restrict-local-files`. | `false` |
| `css` | Path or array of paths, relative to the configuration file.<br>Same as `--css`. | — |
| `browserTimeout` | Same as `--browser-timeout`. | `5` |
| `renderTimeout` | Same as `--render-timeout`. | `60` |

### `html`

| Key | Description | Default |
| --- | --- | --- |
| `embedImages` | Same as `--html-embed-images`. | `false` |
| `showOutlineSidebar` | Same as `--html-outline`. | `false` |
| `convertLinkedMarkdown` | Same as `--html-linked`. | `false` |

### `pdf`

These settings also apply to DOCX and XLSX output.\
XLSX ignores `lineHeight`, `paragraphSpacing`, and `headerFooterPadding` because rows have a fixed height.\
Out-of-range numbers are clamped to the listed range.\
In DOCX, `{page}` and `{pages}` become Word fields. In XLSX, they become Excel header and footer page numbers.

| Key | Description | Default |
| --- | --- | --- |
| `format` | `A0`, `A1`, `A2`, `A3`, `A4`, `A5`, `A6`, `B4`, or `B5`. | `A4` |
| `orientation` | `portrait` or `landscape`. | `portrait` |
| `margins` | `top`, `right`, `bottom`, and `left` in millimeters, 0–50.<br>Rounded to whole millimeters. | 15 each |
| `header` | Text at the top of each page.<br>`{page}`: page number. `{pages}`: page count.<br>`{title}`: document title. `{file}`: input file name.<br>`{date}`: local date as `YYYY-MM-DD`. | Empty |
| `footer` | Text at the bottom of each page, with the same placeholders. | `{page}/{pages}` |
| `headerAlign` | `left`, `center`, or `right`. | `left` |
| `footerAlign` | `left`, `center`, or `right`. | `center` |
| `headerFooterFontSize` | Header and footer text size in points, 4–24. | `6` |
| `headerFooterPadding` | Header and footer left and right padding in millimeters, 0–50. | `15` |
| `fontFamily` | CSS font stack for body text.<br>DOCX and XLSX reference fonts by name rather than embedding them.<br>Install them on the target computer to preserve the appearance. | Noto Sans JP stack |
| `bodyFontSize` | Body text size in points, 6–48. | `11` |
| `headingFontSizes` | `h1`–`h6` sizes in points, 6–72. | 24, 20, 16, 14, 12, 11 |
| `codeFontSize` | Code size in points, 6–36. | `9` |
| `lineHeight` | Line height multiplier, 0.8–3. | `1.6` |
| `paragraphSpacing` | Space after paragraphs in points, 0–48. | `6` |
| `textReplacements` | Array of `{ "pattern": "...", "replacement": "..." }`.<br>Each `pattern` is a regular expression applied to every match in the output text.<br>`replacement` is inserted literally.<br>Also applies to HTML output and the document title.<br>This does not guarantee redaction: the HTML outline sidebar, heading anchors, and Mermaid source attributes keep the original text. | `[]` |

## Scripting

Use `-` to read standard input or write standard output:

```sh
cat document.md | mve-convert - --format html --base-dir . > document.html
```

| Exit code | Meaning |
| --- | --- |
| `0` | Success. Warnings may have been written to stderr. |
| `1` | A conversion failed, or `--strict` found warnings.<br>Also used when the configuration has an unknown key inside `pdf` or `html`. |
| `2` | Invalid arguments or other invalid configuration. |
| `130` | Interrupted. |

Without `--json`, standard output lists the written files, one per line.\
With `--json`, it contains one JSON object:

```json
{
  "ok": true,
  "results": [
    { "input": "/docs/a.md", "outputs": ["/docs/a.pdf"], "warnings": [] }
  ]
}
```

A failed or interrupted input also has an `error` string.\
If no conversion started, for example because of invalid arguments, the object has a top-level `error` string instead.\
Warnings are written to stderr in both modes.

## Library

The package can also be used from Node.js, with `import` or `require`.\
Type definitions are included and require TypeScript 5.7 or later.

```sh
npm install @metrosoft/markdown-easy-converter
```

```js
import { writeFile } from 'node:fs/promises';
import { convert, convertFile, mergeFiles } from '@metrosoft/markdown-easy-converter';

// String in, data out
const { data, warnings } = await convert('# Hello', { format: 'pdf' });
await writeFile('hello.pdf', data);

// File in, file out
await convertFile('document.md', { format: 'docx', output: 'dist/document.docx', force: true });

// Several files in, one file out
await mergeFiles(['01.md', '02.md'], { format: 'epub', output: 'guide.epub' });
```

| Function | Result |
| --- | --- |
| `convert(source, options)` | `{ data, warnings }`.<br>`data` is a string for `html`, `md`, and `textile`, and a `Uint8Array` for the other formats. |
| `convertFile(input, options)` | `{ outputs, warnings }`.<br>`outputs` lists the written files. |
| `mergeFiles(inputs, options)` | `{ outputs, warnings }`. |
| `closeBrowser()` | Closes the browser left open by `keepBrowserOpen`. |

| Option | Description |
| --- | --- |
| `format` | Required. Same values as `--format`. `mergeFiles` accepts `pdf`, `docx`, and `epub`. |
| `output`, `force` | `convertFile` and `mergeFiles` only. Same as `-o` and `--force`. `output` is required for `mergeFiles`. |
| `baseDir` | `convert` only. Directory for relative links and images. Default: the current directory. |
| `title` | Same as `--title`. |
| `xlsxDrawioShapes` | `convert` and `convertFile` only. Same as `--xlsx-drawio-shapes`. |
| `rendering`, `html`, `pdf`, `browserPath`, `workspaceRoot` | Same keys and values as the [configuration file](#configuration-file). |
| `signal` | `AbortSignal` that cancels the conversion. The promise rejects with its reason. |
| `keepBrowserOpen` | Keep the browser open for the next call. Default: `false`. |

- Relative paths are resolved from the current directory. `mve-convert.json` is not read, and wildcards are not expanded.
- `convert` reads the source as Markdown.\
  For Textile source, including `format: 'md'`, set `rendering: { renderFormat: 'textile' }`.
- Invalid options reject the promise with a `TypeError`, and failed conversions with another `Error`. Warnings are returned, not printed.
- Conversions run one at a time, in the order they were called.
- For many conversions, set `keepBrowserOpen: true` and call `closeBrowser()` at the end. Otherwise the process does not exit.\
  The open browser is reused even if a later call has a different `browserPath`.
- While a browser is open, SIGTERM and SIGHUP close it but do not end the process. Handle these signals in a server.
- For untrusted documents, set `rendering: { restrictLocalFiles: true }` and point `workspaceRoot` to a directory without private files.\
  Its default is the input directory, or `baseDir` for `convert`.\
  Network requests are not blocked: a document can load images from any address that the machine can reach.
- When bundling your application, keep this package external. It loads files from its own directory.

## Troubleshooting

**No browser is found or it fails to start.** The error message lists the reason reported for Edge and for Chrome.\
If neither is installed, install one of them, or pass the path of a Chromium-based browser:

```sh
# Windows
mve-convert document.md --format pdf --browser "C:\Program Files\Google\Chrome\Application\chrome.exe"
# macOS
mve-convert document.md --format pdf --browser "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
# Linux
mve-convert document.md --format pdf --browser /usr/bin/chromium
```

On Linux, an installed browser can also fail to start because of missing system libraries.\
See the [Playwright browser requirements](https://playwright.dev/docs/browsers).

**The DOCX table of contents has no page numbers.** Update the table of contents field in Word.

**A DOCX equation is an image.** Equations that cannot be converted to Word equations are embedded as images, with a warning.

## License

[MIT](LICENSE.md). License texts of bundled third-party packages are included in `dist/third-party-licenses/`.
