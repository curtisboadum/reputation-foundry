# scripts — contract

## Inputs

- Markdown and HTML files in the repository.
- The public repository tree.

## Process

`check-docs.mjs` walks the tree, extracts relative Markdown and HTML links, resolves each against its source file and reports missing targets. It intentionally does not fetch external URLs: CI must remain deterministic and must not depend on a third-party site being available.

## Outputs

A line count of files and links checked, plus a non-zero exit status when a local link does not resolve.

## Check

```bash
npm run docs:check
```

Run this after moving a document, changing a heading anchor or adding a new page. The checker covers local paths, not external availability.
