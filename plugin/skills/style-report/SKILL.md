---
name: style-report
description: "Compare the output styles: how well does my style hold? Use real replies from recent local transcripts, 1 table row per style and model."
---

# Style Report

Count, from the local transcripts, how often each output style keeps its writing rules, per
model. The script reads local files only; no reply text leaves the machine.

## 1. Run the report

`<N>` is the number of days the operator names, default 14 (1 to 365). One Bash call:

```
python3 "${CLAUDE_SKILL_DIR}/style_report.py" --days <N>
```

It prints 1 Markdown table, or the line `no replies in the last <N> days`. A non-zero exit:
print its stderr and stop.

## 2. Show the table

Show the table exactly as printed. A `-` cell means the row has fewer than 10 replies over 15
words, too few for a % or a per-100 value.

## 3. Name the largest differences

Add 2 or 3 sentences on the largest differences between rows of the same model, each with its
numbers. Give no advice beyond the data.
