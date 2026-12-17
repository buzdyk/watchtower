One pass of step 2 and step 3 is one fix round. This run has a cap of {{rounds}} fix rounds.

At the cap, start no new fix round by yourself:

- Call `ask_question` for each blocking finding that is not accepted. Give two options: one more fix round, or file the finding.
- For one more fix round, do step 2 and step 3 one time for that finding, then ask again if it stays open.
- To file a finding, call `record_extraction`. Then call `answer_finding` with `file` and the ID of the extraction.
- A filed blocking finding also needs a verdict: `close_review` refuses a blocking finding that is not accepted. Call `resolve_finding` with `accepted` for it from the seat of the reviewer, as step 3 gives the verdicts.
- Give each open non-blocking finding an answer of the type `answer` or `file`.
