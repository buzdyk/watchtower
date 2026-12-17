## 5. Record the proof

1. Call `/proof-pr {{pr}} output`. In a `skim` review, run the skill yourself. In another review, start one subagent that runs it.
2. The proof is the commands that show each claim of the PR, and what they printed. Take no screenshot and no video.
3. When the proof shows a defect, repair it with a test and commit. Call `push_branch`.
4. Add the defect to the round: `post_finding`, `answer_finding`, then `resolve_finding` from the seat of the reviewer.
5. Record the proof of the repaired claim again.
6. Count the defects that the proof showed. Step 6 needs the number.
