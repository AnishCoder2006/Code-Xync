# ADR 0004: The AI fixes a copy, tests it, and only a person's Accept changes the document

**Status:** accepted (Phase 5, November 2026)

## Context

An AI fix can be wrong, and a shared document is being edited by people while the fix is
generated. The AI must not change what others are working on, and a person must be able to trust
what "verified" means.

## Decision

The AI service (`services/ai/app/agent/graph.py`) works on a copy of the file: build context,
generate a fix, apply it to the copy, run it in the sandbox through the API, and let a critic judge
the result, retrying with the error at most twice. It returns a diff and a status:

- `verified` only when a test command ran and passed;
- `unverified_no_test` when the fix applied but there was nothing to test (since `652296a`);
- a failure status otherwise.

The live Yjs document changes only when a person clicks Accept. The API then checks that the exact
lines the fix replaces are still there (a whole-line range match, `services/api/src/lib/rangeMatch.ts`,
with the same logic in the sync service), and asks the sync service to apply the patch. If someone
changed those lines, Accept is refused as stale.

## Alternatives considered

- **Apply the fix directly and let people undo it.** Changes the document under other editors, and
  untested.
- **Call any passing fix "verified".** The earlier behaviour: a fix with no test to run was also
  "verified". It was changed so the label means a test actually ran.
- **A substring match for the stale check.** The UI test suite found that it accepted a patch over
  an edit appended to the function's last line; it was replaced with the whole-line range match.

## Consequences

- A safety benchmark found 0 of 200 randomized trials in which the document changed without a
  human Accept.
- Fixes for code without tests are clearly labelled as unverified.
- The AI service needs the sandbox, so a fix is only as good as the tests it runs.
