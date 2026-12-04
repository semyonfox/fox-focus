---
name: delete-comment
description: Use when asked to audit, delete or review code comments in Fox Focus. Keep local decisions readable and update the per-file comment baseline.
---

# Audit code comments

1. Run `node scripts/check-comments.mjs --list` from the repository root. Read each comment with the code around it. Generated files, vendored code and fixtures are outside the audit.
2. Delete tautologies and stale comments. Delete comments that excuse a workaround and file a GitHub issue for each underlying fix when the task authorises filing issues. Group repeated instances of the same problem.
3. Keep a decision inline if it takes one or two lines and applies at that spot. If it is longer or spans files, record the reason in an appropriate ADR. Use an existing ADR where it fits and create the directory only when several decisions warrant it. Leave at most one short `ADR-NNNN` pointer at each place that needs the reasoning.
4. Run `node scripts/check-comments.mjs --print-baseline` and review the counts against `scripts/comment-baseline.json`. Lower the baseline after deletions and remove zero entries. New files start at zero. An added comment line must have its baseline increase in the same PR, with a reason visible to the reviewer. Remove any spare allowance.
5. Run `pnpm lint:comments` and the repo checks for the files edited. Report the four category counts, source lines removed and the remaining inline decisions.

Preserve licence headers, shebangs and real tool directives. They and standalone ADR pointers are exempt. The check covers JavaScript and TypeScript, CSS, HTML and SVG, Python, shell and the repo's comment-bearing config formats. Python docstrings are strings and fall outside this rule.
