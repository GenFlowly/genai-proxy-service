# Pause and answer fixtures

The contract for every way a run asks the person (`awaiting_input`) and every answer (the body of `POST /runs/{id}/resume`). `graph/approvals.py` builds the requests and reads the answers; `tests/test_approvals.py` checks both against these files.

Copies, byte-identical, live in `genai-proxy-server/src/test/resources/hitl/` and `IOS App/AI WrapperTests/HitlFixtures/` (checked by `test_approvals`), and in the component library's `ConversationWidget/hitl/fixtures/` (copied by hand, like the activity fixtures). Change them only for a deliberate contract change, then copy them everywhere.

Names are unique across folders because the iOS test bundle flattens them.

## Requests

Every request carries `request_id`, the id an answer must name, and `run_id`, added when the run publishes it.

| file | what it is |
|---|---|
| `request_approval_round1.json` | An Approval step, round 1 of 3. `content` is the shown step's response exactly as it wrote it; `can_change` true. |
| `request_approval_round2.json` | The same step after one round of changes: round 2, the new draft. |
| `request_approval_last_round.json` | Round 3 of 3: `can_change` false, so only Approve and Reject are offered. |
| `request_tool_approval_call1_of2.json` | A Web search call flagged "Ask before using", the first of two in its round. `args` are the model's, exactly; the apps label each field. |
| `request_ask_user.json` | The model's `ask_user` question. Answered with a typed `reply`. |
| `request_human_input.json` | An old Human check step. Answered with a typed `reply`. |

## Answers

`hitl_cases.json` lists, for each Approval and tool answer, the request it's sent to and the decision it must come to. Anything that isn't a valid answer to the open request counts as `reject`.

| file | comes to |
|---|---|
| `answer_approve.json`, `answer_tool_approve.json` | approve |
| `answer_changes.json`, `answer_tool_changes.json` | changes, with the note |
| `answer_reject.json`, `answer_tool_reject.json` | reject |
| `answer_changes_without_note.json` | reject: Ask for changes needs a note |
| `answer_changes_not_offered.json` | reject: the last round offers no changes |
| `answer_unknown_decision.json` | reject |
| `answer_stale_request_id.json` | reject: round 1's id sent to round 2 |
| `answer_note_too_long.json` | reject: the note is over 2,000 characters |
| `answer_tool_other_call.json` | reject: it names another call |
| `answer_ask_user_reply.json`, `answer_human_input_reply.json` | the typed reply (`hitl_cases.json` `replies`) |
