# Markdown Easy Convert

`mve-convert` turns Markdown and Textile into HTML, PDF, Word, Excel, and EPUB. It renders tables, footnotes, highlighted code, KaTeX math, and Mermaid and PlantUML diagrams. Your source files stay untouched.

- Convert one document or a whole folder, or merge several documents into one file.
- Edit the text, tables, and [draw.io diagrams](#drawio-diagrams) in Word and Excel.
- Turn [Marp](https://marp.app/) slides into PDF.
- Rewrite [Markdown as Textile, or Textile as Markdown](#convert-between-markdown-and-textile).
- Run it from the command line, in CI, or as a [Node.js library](#library).

**Contents:** [Quick start](#quick-start) · [Output examples](#output-examples) · [Convert documents](#convert-documents) · [Output formats](#output-formats) · [Document features](#document-features) · [Untrusted documents](#untrusted-documents) · [Options](#options) · [Configuration file](#configuration-file) · [Scripting](#scripting) · [Library](#library) · [Troubleshooting](#troubleshooting)

## Requirements

- Node.js 22, 24, or 26
- Microsoft Edge, Google Chrome, or another Chromium-based browser, installed separately

## Install

```sh
npm install --global @metrosoft/markdown-easy-converter
```

## Quick start

```sh
mve-convert document.md --format pdf
```

This command writes `document.pdf` beside `document.md`. For another format, replace `pdf` with `html`, `docx`, `xlsx`, or `epub`. To choose the output path, add `-o`; to replace an existing file, add `--force`.

## Output examples

HTML, from [sample.md](examples/sample.md) with `--html-outline`:

![Web page with an outline sidebar, equations, and Mermaid diagrams](examples/images/sample-html.png)

PDF, from [sample.md](examples/sample.md):

![Three PDF pages with a table of contents, a table, code, equations, and diagrams](examples/images/sample-pdf.png)

Word, from [docx-sample.md](examples/docx-sample.md), printed from LibreOffice Writer:

![Word page with a table of contents, a list, and a table](examples/images/docx-sample.png)

Excel, from [xlsx-grid-sample.md](examples/xlsx-grid-sample.md), printed from LibreOffice Calc with grid lines and row and column headings turned on:

![Two sheet pages with indented lists, tables, and an image in a cell](examples/images/xlsx-grid-sample.png)

EPUB, from [sample.md](examples/sample.md), open in calibre:

![Three book pages with a table of contents, code, lists, and a quote](examples/images/epub-sample.png)

<a id="multiple-document-workflows"></a>

## Convert documents

<a id="convert-each-input"></a>

### Convert a folder

```sh
mve-convert "docs/**/*.md" --format pdf --out-dir dist --force
```

This command converts every `.md` file under `docs` and keeps the folder structure: `docs/sub/a.md` becomes `dist/sub/a.pdf`. Because of `--force`, it replaces output files that already exist.

In a pattern, `*` and `?` match within one name, and `**` matches any number of folders. Patterns skip hidden files and `node_modules`. For Textile files, add a second pattern, `"docs/**/*.textile"`.

If one document fails, `mve-convert` still converts the rest. If two documents would produce the same output file, it writes nothing.

<a id="merge-into-one-file"></a>

### Merge documents

```sh
mve-convert 01-overview.md 02-verification.md --merge -o guide.pdf
```

This command merges the documents in the order given. A `[toc]` lists the headings of every document, and links between the documents keep working. The first document sets the metadata and the page layout. The title comes from `--title`, the front matter of the first document, the first level-1 heading in the merged file, or the name of the first file, in that order. If any document fails, `mve-convert` writes nothing. For Word or EPUB, name the output `guide.docx` or `guide.epub`.

Two pages of another merged guide:

| Table of contents for both documents | Start of the second document |
| --- | --- |
| ![Merged PDF, page 1: links to the headings of both documents](examples/images/merge-pdf-1.png) | ![Merged PDF, page 2: the verification chapter](examples/images/merge-pdf-2.png) |

<a id="follow-linked-html-documents"></a>

### Convert linked documents

```sh
mve-convert document.md --format html --html-linked --out-dir dist
```

This command converts `document.md` and every Markdown or Textile document it links to, directly or through other documents. The links then open the HTML files. Documents outside the input directory go to `_linked/`.

<a id="watch-mode"></a>

### Watch for changes

```sh
mve-convert document.md --format pdf --watch --force
```

This command converts `document.md` at once and again each time you save it, until you press Ctrl+C. Each conversion overwrites `document.pdf`.

`mve-convert` watches only the inputs. After changing an image or a linked document, save an input; after changing a CSS or configuration file, restart the command.

<a id="source-syntax-conversion"></a>

### Convert between Markdown and Textile

```sh
mve-convert notes.textile --format md
mve-convert document.md --format textile
```

Each command writes a new file and checks that it renders like the original. Where the new syntax has no equivalent, `mve-convert` writes the closest form and warns you, usually with the line number.

`mve-convert` reads `.textile` files as Textile and all others as Markdown. To change this, set [`rendering.renderFormat`](#rendering).

## Output formats

| Format | Images | Links to other files | Page settings |
| --- | --- | --- | --- |
| HTML | Linked; embedded with `--html-embed-images` | Kept; they still point to `.md` files unless you add `--html-linked` | None |
| PDF | Embedded | Removed | [`pdf`](#pdf) |
| Word | Embedded | Removed | [`pdf`](#pdf) |
| Excel | Embedded | Removed | [`pdf`](#pdf) |
| EPUB | Embedded | Removed, with a warning | Set in the reading app |

A removed link leaves its text. Links to websites and headings work in every format, but [Excel](#word-and-excel-output) keeps only one in each row or table cell.

### HTML output

To add an outline sidebar, use `--html-outline`. To send the page as one file, embed its local images with `--html-embed-images`.

### PDF output

Headings become bookmarks. Marp documents become slides, with the page size and margins that Marp sets; in other formats, and in merged PDFs, they become ordinary documents.

<a id="excel-grid-sheet-output"></a>

### Word and Excel output

An Excel file is one sheet of small square cells. The table shows what each element becomes.

| Element | Word | Excel |
| --- | --- | --- |
| Paragraph | Word paragraph | One row, unwrapped; a line break, such as `<br>`, starts a new row, and text past the page edge does not print |
| Heading, list, or quote | Word heading, list, or quote style | One column further right for each level |
| Code block | Shaded paragraphs | One shaded row for each line |
| Table | Word table | One row for each table row; `001` stays `001` |
| Table of contents | Word table of contents; to add page numbers, click it and press F9 | Links to the headings |
| Image, Mermaid diagram, or PlantUML diagram | Picture in the text | Picture below the text or in the table cell |
| Equation | Word equation; if `mve-convert` cannot convert it, a picture, with a warning | Picture |
| Link | Word link | First link of each row or table cell; the others are dropped, with a warning |
| Footnote in Markdown | Word footnote | List at the end |

[xlsx-sample.md](examples/xlsx-sample.md) contains every element in this table; its text is in Japanese.

### EPUB output

The book's own table of contents lists headings of levels 1 to 3. Remote images are stored in the book.

### draw.io diagrams

By default, `mve-convert` embeds a draw.io diagram (`*.drawio.svg`) as a picture. To edit its boxes, labels, and lines in Word or Excel, convert it to shapes:

```sh
mve-convert design.md --format docx --docx-drawio-shapes
mve-convert design.md --format xlsx --xlsx-drawio-shapes
```

This is [drawio-sample.md](examples/drawio-sample.md) in LibreOffice Writer: on the left, as converted; on the right, after moving **Done**. The thin boxes mark text areas and do not print.

![A flowchart in Writer, before and after moving one shape; the connected line follows](examples/images/docx-drawio-shapes.png)

| | Word | Excel |
| --- | --- | --- |
| Position | In its own paragraph | At a fixed place on the sheet; it stays there when you insert rows |
| Long label | In a separate text box over the shape | In the shape |
| Editing in LibreOffice | Select the diagram and choose **Format > Group > Enter Group** first | Select any shape |
| Line to a moved shape in LibreOffice | Follows the shape until you save as DOCX | Stays where it is |
| Slanted label in LibreOffice | Level | Slanted |

When you move a rectangle or diamond, a straight line follows it if the line meets the middle of a side or a corner of the diamond. Some bent and curved lines follow too. Lines do not follow rotated shapes or shapes of other kinds, such as circles. In LibreOffice Calc, no line follows a moved shape.

`mve-convert` replaces what Word and Excel cannot draw, and warns you: unknown shapes become rectangles, hollow arrowheads become solid, and special arrowheads, such as those of ER diagrams, disappear. It drops gradients, shadows, and some border styles without a warning.

These diagrams stay pictures:

- Remote diagrams.
- SVG files saved without the diagram data. No warning appears; export the file from draw.io again with a copy of the diagram included.
- Diagrams that `mve-convert` cannot read, with a warning.
- In Word, diagrams still taller than 55.8 cm after they are shrunk to fit the page, with a warning. This happens only on paper larger than A3.

## Document features

### Table of contents

To insert a table of contents, write `[toc]` on a line of its own.

### Footnotes

Write each Markdown footnote on one line, in plain text: a link or bold text inside it appears as typed, and any further lines move into the body. In Word and Excel, Textile footnotes become ordinary paragraphs where you write them.

<a id="document-title-and-front-matter"></a>

### Title and front matter

`mve-convert` takes the title from `--title`, the front matter, the first level-1 heading, or the file name, in that order. It copies the front matter's `author`, `description`, and `keywords` into the PDF and EPUB metadata.

<a id="per-document-settings"></a>

To change the [page settings](#pdf) of one document, add `mve-convert` to its front matter. Page settings in the front matter override the configuration file.

```yaml
---
title: "Report: wide tables"
author: Jane Doe
mve-convert:
  pdf:
    orientation: landscape
    margins: { left: 10, right: 10 }
---
```

Put quotation marks around any value that contains a colon and a space. If the YAML is invalid, `mve-convert` prints the front matter as text and ignores its settings.

### PlantUML diagrams

Code blocks marked `plantuml` or `puml` become diagrams. You need neither Java nor a PlantUML server, and nothing is sent over the network. `@startuml` and `@enduml` are optional.

````markdown
```plantuml
Alice -> Bob : Hello
```
````

- `--mermaid-theme` also sets the colors of PlantUML diagrams. A diagram that contains `skinparam`, `<style>`, or `!theme` keeps its own colors. In the `dark` theme, so does a diagram with colored elements or text, such as `class A #pink`, or with a formula.
- `!theme` accepts the themes that come with PlantUML, except `sunlust`. Themes made for dark pages, such as `cyborg`, need a background: put `!$BGCOLOR = "black"` before `!theme`.
- Put one diagram in each code block.
- `!include`, including the C4 library, is not supported. Some diagram types, such as `ditaa`, `dot`, and `latex`, are not supported either. Write `nwdiag` between `@startnwdiag` and `@endnwdiag`.
- Images (`<img:...>`) are left out, with a warning. Formulas (`<latex>` and `<math>`) appear as plain text.
- If a diagram cannot be drawn, an error message takes its place and the conversion continues.

<a id="local-images"></a>

### Images

`mve-convert` accepts PNG, JPEG, GIF, WebP, BMP, ICO, AVIF, and SVG images. In PDF, Word, Excel, and EPUB, alternative text replaces an image that cannot be loaded, and a warning reports it, except for remote images in PDF. In HTML, a warning reports a missing local image and, with `--html-embed-images`, an unsupported file.

## Untrusted documents

A document can make `mve-convert` read local images and load remote content. Before converting one that you do not trust:

- Add `--restrict-local-files`. `mve-convert` then reads local images and linked documents only inside `--workspace-root`.
- Block network access. Neither `--restrict-local-files` nor `remoteImagesEnabled: false` stops every request: raw HTML, CSS, and inline SVG can still load remote content.

## Options

Command-line options override the [configuration file](#configuration-file).

### Input and output

| Option | Description | Default |
| --- | --- | --- |
| `--format FORMAT` | Output format: `html`, `pdf`, `docx`, `xlsx`, `epub`, `md`, or `textile`. | The extension of `-o` |
| `-o, --output PATH` | Write one file to this path, or to standard output if `PATH` is `-`. | Beside the input |
| `--out-dir PATH` | Write to this directory. | — |
| `--force` | Replace existing files. | Off |
| `--merge` | [Merge](#merge-documents) the inputs into one PDF, Word, or EPUB file. Requires `-o`. | Off |
| `--watch` | [Convert again](#watch-for-changes) each time you save an input. | Off |
| `--base-dir PATH` | When reading standard input, resolve relative links from this directory. | Current directory |
| `--workspace-root PATH` | Resolve links that start with `/` from this directory. | Input directory |
| `--restrict-local-files` | Read images and linked documents only inside the workspace root. | Off |

### Appearance

| Option | Description | Default |
| --- | --- | --- |
| `--title TEXT` | Set the title of a single input or a merged file. | [From the document](#title-and-front-matter) |
| `--css PATH` | Add a CSS file. Repeatable. In `url()`, use `https:` or `data:` URLs; to restyle headings, add `!important`. | — |
| `--theme light\|dark` | Color headings bright blue (`light`) or deep blue (`dark`). | `dark` |
| `--mermaid-theme NAME` | Draw Mermaid and PlantUML diagrams in the `auto`, `default`, `dark`, or `neutral` theme. | `auto` |
| `--language CODE` | Language of generated labels, such as the outline heading: `ja`, `en`, `zh-cn`, `ko`, `fr`, `de`, or `es`. The document text is not translated. | `en` |
| `--front-matter auto\|render` | Hide YAML front matter (`auto`) or show it (`render`). | `auto` |

### Format-specific options

Using one of these options with another format is an error.

| Option | Description | Default |
| --- | --- | --- |
| `--html-outline` | Add an outline sidebar. | Off |
| `--html-embed-images` | Embed local images. | Off |
| `--html-no-embed-images` | Link to local images, even if the configuration file embeds them. | — |
| `--html-linked` | [Convert linked documents](#convert-linked-documents) too. Requires a single input. | Off |
| `--docx-drawio-shapes` | Convert [draw.io diagrams](#drawio-diagrams) to Word shapes. | Off |
| `--xlsx-drawio-shapes` | Convert [draw.io diagrams](#drawio-diagrams) to Excel shapes. | Off |

### Running and reporting

| Option | Description | Default |
| --- | --- | --- |
| `--config PATH` | Read this [configuration file](#configuration-file). | Nearest `mve-convert.json` |
| `--no-config` | Ignore configuration files. | Off |
| `--browser PATH` | Render with this browser. | Edge, then Chrome |
| `--browser-timeout SEC` | Stop if the browser takes more than `SEC` seconds to start. | `5` |
| `--render-timeout SEC` | Stop if a PDF, Word, or Excel file takes more than `SEC` seconds. For EPUB, limit the download of remote images. | `60` |
| `--strict` | Exit with code 1 on any warning. | Off |
| `--json` | Report the [result as JSON](#scripting). | Off |
| `-h, --help` | Show the usage. | — |
| `--version` | Show the version. | — |

## Configuration file

`mve-convert` reads `mve-convert.json` from the current directory or its nearest parent that has one. Every key is optional.

```json
{
  "html": {
    "embedImages": true,
    "showOutlineSidebar": true
  },
  "pdf": {
    "format": "A4",
    "margins": { "top": 15, "right": 15, "bottom": 15, "left": 15 },
    "header": "Project report",
    "footer": "{page}/{pages}"
  }
}
```

<a id="top-level"></a>
<a id="html"></a>

### Keys with a matching option

| Key | Option |
| --- | --- |
| `browserPath` | `--browser` |
| `workspaceRoot` | `--workspace-root` |
| `rendering.language` | `--language` |
| `rendering.editorTheme` | `--theme` |
| `rendering.mermaidTheme` | `--mermaid-theme` |
| `rendering.frontMatter` | `--front-matter` |
| `rendering.restrictLocalFiles` | `--restrict-local-files` |
| `rendering.css` | `--css`, as one path or an array |
| `rendering.browserTimeout` | `--browser-timeout` |
| `rendering.renderTimeout` | `--render-timeout` |
| `html.embedImages` | `--html-embed-images` |
| `html.showOutlineSidebar` | `--html-outline` |
| `html.convertLinkedMarkdown` | `--html-linked` |

Relative paths start from the directory of the configuration file.

### `rendering`

| Key | Description | Default |
| --- | --- | --- |
| `renderFormat` | Read documents as `markdown`, `textile`, or `mixed` (Markdown that may contain Textile).<br>`auto` reads `.textile` files as `textile` and others as `mixed`. | `auto` |
| `remoteImagesEnabled` | Show remote images written in Markdown or Textile syntax. | `true` |
| `mermaidFontSize` | Size of Mermaid text, 8–48. | Mermaid default |
| `previewFontFamily` | CSS fonts for HTML, EPUB, Mermaid, and PlantUML text. | Noto Sans JP, then Yu Gothic UI |

### `pdf`

These settings control PDF, Word, and Excel pages. Excel ignores `lineHeight`, `paragraphSpacing`, and `headerFooterPadding`. A number outside its range becomes the nearest limit.

| Key | Description | Default |
| --- | --- | --- |
| `format` | Paper size: `A0` to `A6`, `B4`, or `B5`. | `A4` |
| `orientation` | Page orientation: `portrait` or `landscape`. | `portrait` |
| `margins` | `top`, `right`, `bottom`, and `left` in whole millimeters, 0–50. | 15 each |
| `header` | Text at the top of each page. | Empty |
| `footer` | Text at the bottom of each page. | `{page}/{pages}` |
| `headerAlign` | Header alignment: `left`, `center`, or `right`. | `left` |
| `footerAlign` | Footer alignment: `left`, `center`, or `right`. | `center` |
| `headerFooterFontSize` | Size in points, 4–24. | `6` |
| `headerFooterPadding` | Left and right padding in millimeters, 0–50. | `15` |
| `fontFamily` | CSS fonts for body text. Word and Excel files need the fonts installed on the reader's computer. | Noto Sans JP, then Yu Gothic UI |
| `bodyFontSize` | Size in points, 6–48. | `11` |
| `headingFontSizes` | Sizes of `h1` to `h6` in points, 6–72. | 24, 20, 16, 14, 12, 11 |
| `codeFontSize` | Size in points, 6–36. | `9` |
| `lineHeight` | Multiple of the text size, 0.8–3. | `1.6` |
| `paragraphSpacing` | Space after each paragraph in points, 0–48. | `6` |
| `textReplacements` | Array of `{ "pattern": "...", "replacement": "..." }`, where each `pattern` is a regular expression. Applies to HTML and EPUB too. | `[]` |

Headers and footers can contain `{page}`, `{pages}`, `{title}`, `{file}`, and `{date}`.

Do not use `textReplacements` to hide secrets: the original text can remain in places such as the HTML outline, links, metadata, equations, and diagrams.

## Scripting

To read standard input or write standard output, use `-`:

```sh
cat document.md | mve-convert - --format html > document.html
```

In Windows PowerShell 5.1, pipes can garble text; use file paths and `-o` instead.

On standard error, `mve-convert` prints warnings and errors. On standard output, it lists the files it writes. With `--json`, it prints one JSON object instead of this list:

```json
{
  "ok": true,
  "results": [
    { "input": "/docs/a.md", "outputs": ["/docs/a.pdf"], "warnings": [] }
  ]
}
```

If a document fails, its result has an `error` string. If no conversion starts, `error` is at the top level.

| Exit code | Meaning |
| --- | --- |
| `0` | Every document converted, perhaps with warnings. |
| `1` | A document failed, no file matched, or a file could not be read or written. In the configuration file, an unknown key in `html` or `pdf`, or a value inside `pdf` that must be an object but is not, such as `"margins": 5`, also gives this code. So does any warning with `--strict`, but the files are still written. |
| `2` | An option or another setting is invalid. |
| `130` | You stopped `mve-convert`. |

## Library

```sh
npm install @metrosoft/markdown-easy-converter
```

Save this example as `example.mjs`:

```js
import { writeFile } from 'node:fs/promises';
import { convert, convertFile, mergeFiles } from '@metrosoft/markdown-easy-converter';

// String in, data out
const { data, warnings } = await convert('# Hello', { format: 'pdf' });
await writeFile('hello.pdf', data);

// File in, file out
await convertFile('document.md', { format: 'docx', output: 'dist/document.docx', force: true });

// Several files in, one file out
await mergeFiles(['01.md', '02.md'], { format: 'epub', output: 'guide.epub', force: true });
```

CommonJS code can load the package with `require`. The type definitions need TypeScript 5.7 or later.

| Function | Result |
| --- | --- |
| `convert(source, options)` | `{ data, warnings }`, where `data` is a string for HTML, Markdown, and Textile, and a `Uint8Array` for other formats. |
| `convertFile(input, options)` | `{ outputs, warnings }`, where `outputs` lists the files written. |
| `mergeFiles(inputs, options)` | `{ outputs, warnings }`. |
| `closeBrowser()` | Nothing; it closes the browser that `keepBrowserOpen` left open. |

| Option | Description |
| --- | --- |
| `format` | Same as `--format`, and required. `mergeFiles` accepts `pdf`, `docx`, and `epub`. |
| `output`, `force` | Same as `-o` and `--force`, for `convertFile` and `mergeFiles`. `mergeFiles` requires `output`. |
| `baseDir` | Same as `--base-dir`, for `convert`. |
| `title` | Same as `--title`. |
| `docxDrawioShapes` | Same as `--docx-drawio-shapes`. |
| `xlsxDrawioShapes` | Same as `--xlsx-drawio-shapes`, for `convert` and `convertFile`. |
| `rendering`, `html`, `pdf`, `browserPath`, `workspaceRoot` | Same as in the [configuration file](#configuration-file), but relative paths start from the current directory. `html.convertLinkedMarkdown` works only with `convertFile`. |
| `signal` | Cancel the conversion with this `AbortSignal`. |
| `keepBrowserOpen` | Keep the browser open for the next call. Default: `false`. |

The library ignores `mve-convert.json`. It reads the source given to `convert` as Markdown; for Textile, set `rendering: { renderFormat: 'textile' }`. A call rejects with a `TypeError` if an option is invalid, and with another `Error` if the conversion fails.

The library runs one conversion at a time. To speed up a series, set `keepBrowserOpen: true` and call `closeBrowser()` after the last one; until then, the process stays alive.

On a server:

- Set `rendering: { restrictLocalFiles: true }`, point `workspaceRoot` to a directory free of private files, and [block network access](#untrusted-documents).
- Exclude this package from your bundle, because it loads files from its own directory.
- End the process yourself on SIGTERM and SIGHUP. While a browser is open, these signals close it but do not end the process:

  ```js
  import { closeBrowser } from '@metrosoft/markdown-easy-converter';

  for (const signal of ['SIGTERM', 'SIGHUP']) {
    process.on(signal, async () => {
      await closeBrowser();
      process.exit(0);
    });
  }
  ```

## Troubleshooting

### Could not start Microsoft Edge or Google Chrome

Install Edge or Chrome, or give the path of a Chromium-based browser:

```sh
# Windows
mve-convert document.md --format pdf --browser "C:\Program Files\Google\Chrome\Application\chrome.exe"
# macOS
mve-convert document.md --format pdf --browser "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
# Linux
mve-convert document.md --format pdf --browser /usr/bin/chromium
```

If the browser starts slowly, as in CI, add `--browser-timeout 30`. On Linux, the browser may also need [system libraries](https://playwright.dev/docs/browsers#install-system-dependencies).

### Output already exists

Add `--force` to replace the file, or choose another path with `-o` or `--out-dir`.

### Unknown key or invalid value

Compare the setting named in the message with the [configuration tables](#configuration-file).

## License

[MIT](LICENSE.md). The licenses of bundled packages are in `dist/third-party-licenses/`.
