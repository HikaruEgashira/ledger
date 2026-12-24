---
name: jira
description: Jira issues assigned to me (review) or requested by me (respond). The system of record for a request.
mcp: atlassian
hosts: [atlassian.net]
record: true
id: '{scope}-{key}'
urls:
  - match: '/browse/(?<scope>[A-Z][A-Z0-9]+)-(?<key>\d+)(?:$|[?#/])'
---

# Jira

## Collect

Call `getAccessibleAtlassianResources` first and pass the returned `cloudId` to every call; a guessed cloud id is rejected. Resolve me with `atlassianUserInfo`. A person's `id` is their Jira accountId (`assignee = "<id>"`).

- `review`: issues assigned to me that are not Done.
- `respond`: issues I reported that are not Done. Skip issues created by automation without my request; when unsure, skip.

Both searches drop an issue once it is Done, so ask for those by key: split the prompt's `open` keys into groups of 100 and search `key in (<keys>) AND statusCategory = Done` for each, following every page. Request the `status` field only. When Jira rejects a key (deleted or hidden), drop that key and search the rest again. Pass the keys returned to `upsert` as `--ended jira='["PROJ-1"]'`; they need no item line. Leave the flag out when nothing came back or a search failed.

`url` = the issue URL, `counterpart` = the assignee's display name (`""` when unassigned; never a placeholder), `activity` = the issue's `updated`, `ball`: `mine` while my action is owed, `theirs` while waiting on the assignee, `done` when Done.

## Act

- Answer or report in an issue comment. Create or update issues when that is the request and within my role.
- Moving an issue to Done is the counterpart's call unless I own the issue.
- An issue I am assignee or reporter of and that is not Done is an owned ticket: its `ball` is `mine` or `theirs` (with a follow-up) until the work is verified done, never `done` because nobody asked me anything. Follow "Drive an owned ticket" in `respond-tasks`. Keep the plan as a checklist in the description and update it as steps finish. When the description reads back with masked values (`<PERSON>`, `<ORGANIZATION>`), leave it as is and keep the checklist in one issue comment that you edit as steps finish; the connector works, so go on with the first open step.
