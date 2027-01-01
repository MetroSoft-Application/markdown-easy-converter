# Changelog

## 0.1.0

- Initial release.

## 0.1.1

- Mermaid diagrams that fail to render no longer abort the export.

## 0.1.2

- Markdown and configuration files with a UTF-8 BOM are now read correctly.

## 0.1.3

- Adds batch conversion, stdin/stdout, custom CSS, `--strict`, and `--json`.
- Fixes document titles, rendered front matter, and embedding of non-image files.

## 0.2.0

- Adds `--format docx` for editable Word documents with native equations.
- Fixes `--force` reruns wrongly refused on ReFS volumes.

## 0.3.0

- Adds `--watch` and `--format md|textile` to convert between Markdown and Textile.
- Adds `mve-convert.json` auto-detection and per-document PDF settings in front matter.

## 0.3.2

- Adds `--merge` to combine several documents into one PDF or DOCX.

## 0.3.3

- `--format md|textile` now converts like the editor, checking that the rendering is kept.
- Adds `--format epub`, and PDF and EPUB metadata from front matter author and keywords.

## 0.3.5

- Adds `--format xlsx` for Excel grid sheets that show indentation as columns.

## 0.3.6

- Adds `--xlsx-drawio-shapes` to write draw.io diagrams in XLSX as editable Excel shapes.

## 1.0.0

- Adds a Node.js API with type definitions: `convert`, `convertFile`, and `mergeFiles`.

## 1.0.1

- Adds `--docx-drawio-shapes` to write draw.io diagrams in DOCX as editable Word shapes.

## 1.0.2

- Draws PlantUML code blocks as diagrams in every output format.
