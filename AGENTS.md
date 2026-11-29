# Project model routing

- Apply the explicit routing below across conversations. Verify actual model tool-call availability; catalog presence alone is insufficient. The user's explicit routing request overrides the default mapping.
- All project roles use the GPT-6 family. Delegate bounded read-only exploration, searches and logs to `explorer`; reviews to the risk-appropriate reviewer.
- Delegate normal implementation and tests to `implementer`, complex non-high-risk cross-file functionality or refactoring to `complex_implementer`, and high-risk work to `high_risk_implementer`.
- Database, concurrency, authentication, authorization, secrets, recovery, migrations, security boundaries and complex algorithms always use the high-risk route, followed by independent read-only `core_reviewer` review.
- Every completed change requires independent read-only `release_reviewer` review as its final gate. Reviewers must not review their own changes.
- Assign non-overlapping write ownership; never let multiple writers concurrently edit the same files or shared state. Wait for required reviews and integrate their findings.

## Role mapping

| Role | Model | Reasoning | Boundary |
| --- | --- | --- | --- |
| explorer | gpt-6-luna | low | Read-only bounded lookup and logs |
| implementer | gpt-6.1-sol | medium | Normal implementation and tests |
| complex_implementer | gpt-6.1-sol | high | Complex non-high-risk cross-file implementation and tests |
| high_risk_implementer | gpt-6-astra | high | High-risk implementation and tests |
| core_reviewer | gpt-6-astra | high | Independent read-only high-risk review |
| release_reviewer | gpt-6-astra | max | Independent read-only final release gate |

Risk takes precedence over file count or complexity. Choose effort using task risk and verification evidence, not task length alone.

## Model availability and escalation

- If a configured model or effort is unavailable, report the actual failure and ask before substituting. Do not silently change model families or claim a review that did not occur.
- If the same issue is unresolved or fails verification in two consecutive GPT-6 rounds, record both rounds and escalate to `astra_escalation_implementer` (gpt-6-astra max), the sole writer for that issue.
- A different `astra_escalation_reviewer` instance (gpt-6-astra high or max) must independently review the root cause, minimum repair scope and regression evidence. Full delivery still requires a separate global `release_reviewer` gate.
- For high-risk work lacking sufficient local runtime evidence, obtain read-only core review confirming root cause, minimum scope and verification path before further implementation.
- Every escalation or fallback reports previous role/model/effort, new role/model/effort, trigger, active GPT-6 family and validation scope.
- Preserve existing project deployment and delivery contracts when applying this template; stage completion reports include the next step.
