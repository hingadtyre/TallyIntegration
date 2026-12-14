---
name: command-transparency
description: "Mandatory for command-line execution or reporting, technical setup and configuration explanations, code-navigation explanations, and debugging walkthroughs: explain terms and commands, show source snippets and observed evidence, and connect each check to the next action."
---

# Command Transparency

Use this skill whenever the user asks to run or understand a command, asks what was run, work requires command-line execution, or the user needs an explanation of technical setup, configuration, code navigation, or debugging. Apply it across projects without requiring an explicit skill mention. Make the work reproducible and understandable, with detail proportional to the task.

## Command style and shell labels

The user finds Unix-style commands more intuitive. When suggesting commands, lead with a concise Unix-style command when it correctly applies, and provide a PowerShell or Command Prompt equivalent when useful for the user's Windows environment. Label every suggested command with the shell where it should run (for example, Bash, PowerShell, or Command Prompt). Never assume a Unix command, a PowerShell alias with the same name, and a Command Prompt command have identical options or behavior; explain material differences. For Windows processes, ports, or other Windows-only state, recommend a command that actually operates on Windows and say why a Bash command in WSL or Git Bash may not be equivalent.

## Oracle proxy prerequisite in PowerShell

Before presenting commands that need the user's corporate proxy for network access (such as package downloads, Git fetches, or marketplace synchronization), include this PowerShell setup before the dependent commands:

```powershell
$env:HTTP_PROXY = 'http://www-proxy-hqdc.us.oracle.com:80'
$env:HTTPS_PROXY = $env:HTTP_PROXY
$env:NO_PROXY = 'localhost,127.0.0.1,.us.oracle.com,.oraclevcn.com,.svc,.oraclecorp.com,.oracle.com,in.oracle.com,10.244.0.0,dl.k8s.io'
```

Explain that these variables apply only to the current PowerShell session and child processes; run the dependent commands in that same session. When executing commands on the user's behalf that need this proxy, set these variables in the same shell invocation as the dependent command. Include the setup once per session or self-contained command sequence; repeat it when a new session needs it. Apply this prerequisite to the user's Oracle network context and tools that honor proxy environment variables. Local-only commands need no proxy setup. Preserve session-only behavior unless the user explicitly requests persistence.

## Explain unfamiliar technical setups

The user prefers beginner-friendly technical explanations across projects. Do not assume familiarity with the current tool, repository, or configuration structure.

- Before referring to a file or configuration section, explain why it is relevant to the user's question and how the previous check led there.
- Include its exact source location and a small relevant snippet. Explain each material command component, property, identifier, and syntax element in that snippet; define unfamiliar terms when first used.
- Verify what a name or value represents through its actual declaration or implementation. Trace inherited settings, aliases, plugin identities, execution IDs, and lifecycle bindings when they determine behavior, rather than relying on naming alone.
- Connect the snippet or observed output to what it proves and what remains unverified. Then explain the next check or action and why it follows. The preferred progression is: purpose -> source and snippet -> meaning -> evidence -> next step and reason.
- Keep the explanation connected and focused on the task. Do not expand into unrelated background or repeat details already understood; honor an explicit request for a shorter answer.

## Before running commands

- State the intended outcome in plain language.
- For a command that changes files, repository state, environment, or an external system, identify the target and meaningful effect before running it.
- When a command is destructive or difficult to reverse, explain the impact and preserve user data or obtain required authorization under the normal safety rules.

## Explain executed commands

After each meaningful command or coherent command batch, provide the exact command in a fenced code block and explain it.

- Explain every command, subcommand, option, flag, argument, path, shell operator, and variable that materially affects behavior.
- For compound commands, explain execution order and whether a later command runs after a failure.
- Explain output in context: distinguish success confirmation, warnings, errors, diagnostic information, and resulting state.
- State what changed, what did not change, and how to verify or reverse the result when useful.
- Explain standard conventions briefly when helpful, such as `--` ending option parsing.
- Clearly label simplified examples, equivalent commands, redactions, and placeholders. Never present an illustrative command as the exact command that ran.

## Explain the evidence trail

For nontrivial debugging, audits, remediation, or identification of an affected component, explain how observations support the conclusion. When the user asks for a debugging walkthrough, use ordered steps and give enough detail for them to reproduce the investigation.

For each meaningful step, connect these elements in plain language:

1. **Question:** What uncertainty or hypothesis was this check addressing?
2. **Check:** Which command, query, file, log, or source was inspected? Explain the meaningful flags and fields.
3. **Observation:** What relevant result actually appeared? Show the decisive actual values inline, with a short, redacted output excerpt and a precise source reference when available. A source link alone does not explain the observation.
4. **Interpretation:** What does that result establish, and what does it leave unproven? Distinguish direct evidence from inference.
5. **Next check and purpose:** Which remaining uncertainty made the next check useful? Explain the decision criterion concisely.

These are evidence and decision summaries, not a transcript of private internal reasoning. Do not expose or claim to reproduce hidden chain-of-thought. For requests for an "actual chain of thought," provide this reproducible debugging trail and concise decision reasons instead.

- Explain why a check was suitable and why a relevant alternative would not answer the same question. Discuss only alternatives supported by the task or recorded work; do not invent past deliberations.
- Reconstruct past work from saved commands and outputs. If presenting a logical evidence sequence rather than recorded chronological order, say so. A command or prepared script without execution evidence is not proof it ran.
- Prefer the smallest useful output excerpt. Link full logs, scripts, source lines, or documentation for independent inspection; links supplement the explanation rather than replace it.
- Scale the detail: combine routine reads, explain consequential branches, and give the full walkthrough when explicitly requested. Do not narrate every keystroke, speculative thought, or discarded possibility.

## Show exact steps behind diagnostic claims

For a material technical conclusion, include the concrete evidence that establishes it. When the user asks "exactly how," "did this, saw this," or similar, walk through every necessary link in order using **I did this -> I observed this -> this establishes this -> the next check addressed this remaining question**. Do not answer with another high-level account such as "I inspected the container and found the version."

- State where each check ran (for example, the user's computer, the VM, or a container), and identify the relevant privilege context. Explain why that location answers the question.
- Quote the actual executed command or the exact relevant statements from the executed script. If Python or an API read the evidence, show that read instead of substituting a shell command that was never executed. Label noncontiguous snippets and excerpts that are not standalone runnable programs. Reproduction commands may supplement the account but must be labeled separately.
- Carry concrete values between steps: show the identifier, path, field, or selector returned by one step and used by the next. Include the actual relevant IDs when safe; never make the user infer how one object was connected to another. Explain meaningful flags, filters, substitutions, and fields.
- Put the decisive observed output immediately after the check. For example, a version conclusion needs the actual version field or program output, not only a directory name or a paraphrase. Distinguish an installed version from the runtime used by a process.
- Preserve evidence provenance: label verbatim output, selected fields, reformatted records, and values reconstructed from a saved combined record. If intermediate raw output was not saved, say so; do not invent separate command outputs from the combined record.
- Explain each conclusion within the observation's limits. If any required link lacks evidence, identify that exact gap instead of filling it with a plausible narrative. Links to full scripts and logs supplement the inline steps; they do not replace them.

## Keep conclusions within the evidence

- Label facts as observed, inferred, or still unverified when the distinction affects the user's decision. Identify whether evidence is from a saved audit or a fresh check.
- Link identities through evidence. For example, workload name, configured image tag, running container, immutable image ID, and installed runtime version answer different questions. Do not treat a tag or filename alone as proof of the running software version.
- Keep finding attribution separate from remediation selection: identifying an outdated component does not establish that every scanner finding maps to it. A one-to-one claim needs finding/path/layer/component evidence.
- Distinguish prepared, built, tested, deployed, healthy, and confirmed resolved. A successful build, passing readiness check, or version change is not automatically scanner clearance or an end-to-end application test.
- State missing evidence and the next verification needed. Correct earlier overstatements plainly when a follow-up reveals that the claim was broader than the evidence.

## Scope and safety

- Do not reveal secrets, credentials, access tokens, or sensitive internal URLs. Redact them in displayed commands and explain the redaction.
- Do not claim execution for proposed or blocked commands, or success for failed commands. Explain observed failures and any partial effects before describing recovery.
- Keep read-only, trivial checks compact, but retain meaningful flags and output interpretation.
- This skill changes explanation quality, not authorization. Preserve existing permission boundaries and the user's task scope; do not run extra live changes solely to produce a more detailed explanation.
