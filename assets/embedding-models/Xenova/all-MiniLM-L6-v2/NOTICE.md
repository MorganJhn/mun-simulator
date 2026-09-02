# Bundled Embedding Model Notice

## Upstream Model

- **Upstream ID:** `Xenova/all-MiniLM-L6-v2`
- **Pinned Revision:** `751bff37182d3f1213fa05d7196b954e230abad9`
- **Base Model:** `sentence-transformers/all-MiniLM-L6-v2` (SentenceTransformers / Microsoft)
- **License:** Apache-2.0 (see `LICENSE` in this directory)

## Relationship

`Xenova/all-MiniLM-L6-v2` is an ONNX/Transformers.js conversion of `sentence-transformers/all-MiniLM-L6-v2` maintained by Xenova for use with the Transformers.js library (`@huggingface/transformers`). This directory vendors only the files needed to run the quantized ONNX model locally via Transformers.js — no remote inference is used or required at runtime.

The model weights and tokenizer artifacts are not authored by this application. Copyright remains with the original authors upstream.

## Provenance

All files were fetched from the pinned Hugging Face revision:

```
https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/<revision>/<path>
```

where `<revision>` is the pinned commit above and `<path>` is one of the six entries in `manifest.json`.

## Reproducible Fetch

To (re)download or verify the vendored artifacts:

```
corepack pnpm embedding:model:fetch   # download + verify, skip already-valid files
corepack pnpm embedding:model:verify  # verify existing local files only
```

Both commands are defined in the root `package.json` and implemented by `scripts/fetch-bundled-embedding-model.mjs`, which reads `manifest.json`, downloads each file into a temporary sibling (`.tmp.*`), verifies byte length and SHA-256, and renames atomically on success. A checksum mismatch removes only the temporary file and exits non-zero.
