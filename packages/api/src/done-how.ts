// How a watch became done (DoneHow), in the order of the arms: a merge, the end of its ops or check run (done_reason
// run-end: a later write to the run does not change it), the end of an issue that left its team, a
// close of Watch Tower with no work left (done_by watchtower), else Mark done of done_by or a null done_by. The
// watch-done event of the feed and the doneHow of the Done list read it. w: the name or the alias of the watches table.
export const doneHowSql = (w: string) => `CASE
    WHEN ${w}.merge_done_at = ${w}.done_at THEN 'merge'
    WHEN ${w}.done_reason = 'run-end' THEN 'run'
    WHEN ${w}.done_reason = 'left-team' THEN 'left-team'
    WHEN ${w}.done_by = 'watchtower' THEN 'no-work'
    ELSE 'user' END`;
