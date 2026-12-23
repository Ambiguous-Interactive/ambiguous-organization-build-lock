# Session 154 — Identify the failed inspection check

23 December 2026. Follow-up to #450 and #425.

[First inspection](https://github.com/Ambiguous-Interactive/ambiguous-organization-build-lock/actions/runs/51425906003)
and [second inspection](https://github.com/Ambiguous-Interactive/ambiguous-organization-build-lock/actions/runs/51426042363)
stopped in the hosted runner check. Neither run reached a Windows runner.
The same generic message covered authentication, list completeness,
group identity, member identity and label selection. The runs do not
identify the failed check or the cause of the completion timeout.

Keep the eligibility rules. Report one fixed reason for each check.
The error text must never come from a response, input or dependency.
The private reader still requests runner read access only. Let the
inventory client obtain the token and refresh it after a 401 response.
Keep retry warnings off.

The original five tests passed. Three new checks failed before the change.
The revised fixtures cover denied access, a rejected token, an incomplete
page, duplicate identities, a mixed group and unsafe label selection.
They require an empty output file after rejection. A local comparison
against `40cff9b1` checked 50,680 synthetic target and inventory pairs.
Both versions accepted the same 182 pairs with identical labels.
The comparison covers label selection only. It cannot verify the live group.

Independent review found that a failed token refresh looked like a failed
inventory read. Four tests reproduced this after a successful first token
request. The group or member request returned 401. The next token request
returned 403 or 500. The client can wrap this error. Track each failed
token request at its source, including refreshes. All four tests now
report the fixed reader access error. They check the request sequence,
unchanged read permissions, empty output and absence of retry warnings.

Further review found three misleading messages. A 403 with a retry
instruction or exhausted quota looked like an access denial. The tests
now distinguish those responses and 429 from a plain 403 or final 401.
Report where GitHub limited requests. Keep the same single attempt.

A Linux member with a Windows label looked like another Windows
registration. Report inconsistent platform labels instead. The selection
message also implied that the intended runner matched. It now covers
both a different runner alone and a match on both machines. Tests
reproduced all three problems before the fix. Another comparison with
`40cff9b1` used 30,720 synthetic platform, label and target combinations.
Both versions accepted the same 976 cases and returned identical labels.

No new agent rule is needed. The lifecycle reference already requires
useful diagnostics without secrets. Keep this temporary procedure in
the operations runbook. Remove the inspection tooling after use.
