# Exports and visibility

`run:export <run-id>` creates a manifest, JSONL trace, public transcript,
run summary, research banks, and notebooks. Files use UTF-8, LF endings, and
stable record ordering. A repeated export of unchanged state has identical
content.

Public View reads only `/transcript`. Omniscient Debug reads the complete event
and delegate-debug APIs. Private records never enter the public transcript.

The first build ends after one moderated caucus. It does not support drafting,
amendments, substantive votes, private diplomacy, remote hosting, or scoring.
