# Squash contracts and counterexamples

Baseline: `21f468e`. Scope: the session squash path in this package. The statements
below are mathematical arguments about an abstract branch and bounded tests of
the implementation, not a proof of all Pi extensions or of model behavior.

## User index: induction on branch length

Let E be a finite branch. U(i) means a user message at position i, and M(i)
means a message of any role or a custom_message (not a custom entry). U implies M.
The specification for every i with U(i) is exactly one output row with

- index = |{ j < i : U(j) }|, ID = E[i].id, text = the existing content projection;
- complete iff there exists j with i < j < |E| and M(j).

For the empty prefix the output is empty. Assume the specification holds for the
first n entries. If not M(n), nothing changes. Otherwise the new entry witnesses
completion for every earlier user. Every user except the last already has a
witness (the next user), so updating only the last row suffices. If U(n), the
new row has index equal to the old row count, its own ID and text, and no witness.
This proves the induction step, including adjacent user messages. A user anchor
followed by a summary is therefore reusable, even without a new user turn.
The pass takes O(|E| + total user content processed), with no copied suffixes.

**Not implied:** complete does not mean "answered by an assistant". Two
consecutive user messages, or a user followed by a system patch, disprove that
stronger interpretation. Changing this would be a separate contract change.

## Other laws and limits

- The reverse stop scan has skipped only non-assistant entries when it finds the
  first assistant. Its result depends solely on that last assistant's stop reason;
  reaching the beginning returns false.
- A branch has a squash iff at least one entry is a custom_message with the
  squash tag and valid details. Existential search and testing whether the
  filtered list is nonempty are equivalent for these plain session records.
- A forced turn admits exactly the two controls **provided both are registered**.
  Successful restoration of all prior names requires them to still be available.
  Excluding caller_ping on restart is a counterexample to unconditional equality;
  the missing name must be reported. A checkpoint cannot repair pre-checkpoint data.
- One live extension instance cannot consume another's pending summary: each
  registration now closes over a distinct variable. Before this change, queueing
  A then B before A settled incorrectly returned "pending" to B.
- Display is not serialization. Previously 1001 tokens became 1.0k (1000), and
  parsing 1.001k could floor 1000.9999999999999 to 1000. A partial parse also
  accepted 1foo. The configuration parser now requires a complete token,
  a positive safe integer after flooring, or a percentage in (0,100]. This is
  not an arbitrary-precision decimal parser.
- The gate cannot guarantee no context overflow: a single response or tool
  result can exceed the remaining budget before turn_end. Likewise, retries
  do not prove the model will eventually supply a valid summary.

## Regression map

Non-merge fix commits touching src through the baseline, grouped by surviving
behavior. These laws supplement, rather than remove, the original examples.

| Commits | Executable checks |
| --- | --- |
| 743ac5a, 2aff695 | squash-properties: all 3,906 stop traces through length 5; percentage labels and rounding |
| ac66fc0, 2e87d10 | squash-properties: 97,656 branches through length 7 over user, assistant, metadata, custom message, system patch; every index checked |
| ac22144, 21f468e | squash-state-properties: below/at/above 85%, retries and restart; force-resume: disk, disabled mode, missing tools and branch navigation |
| e5b1bb8, 34a59fb, 43ad7ed, 2c99c6a | squash-state-properties: termination, required continuation, trigger and completion event across 16 tool sets × two restart choices × two continuations × two persistence outcomes |
| 11c141c, 193bb3c, b17ca07 | squash-state-properties: summary role and ordered system declarations in both hooks; session-tail-compaction: fallback when declarations disappear |
| 14362f2, 489ae8f, d38bd4d | squash-properties: free text, heading combinations, idempotence, no tool calls, length boundaries |
| fcf36bd | squash-message-renderer: collapsed vs expanded, both instruction markers, three body lengths |

The matrix models host delivery; it does not simulate arbitrary crashes or verify
the meaning of generated prose. Packaging, dependencies and skill discovery are
outside this runtime history. Run `npm run check -w pi-session-tools` from the
repository root. To benchmark from the same root with both worktrees installed:

```sh
node_modules/.bin/tsx packages/pi-session-tools/bench/anchors.ts /path/to/baseline/packages/pi-session-tools
```

The benchmark checks equality before timing, uses one user per ten entries,
alternates order, discards two warmups, and prints median milliseconds over seven
runs. The log row includes the registered tool and JSON serialization with an
in-memory branch, not disk reads, terminal rendering, or an LLM request.
