# Repository agent guidance

Public runner for DigiDaws encrypted database and media backups, owned by the `digidaws` GitHub organization. Encrypted output goes to the private store repository named by the `BACKUP_REPO` secret; nothing is written to this repository. Application source lives in `digidaws/digidaws-e-learning`.

- Keep environment identifiers (project URLs and refs, the store repository, database URLs, tokens, emails) in secrets or masked. Never hardcode them: run logs are public.
- Commit identity for every `digidaws/*` repository (mandatory): author and committer `DigiDaws <noreply@digidaws.web.id>` (set `GIT_AUTHOR_NAME=DigiDaws`, `GIT_AUTHOR_EMAIL=noreply@digidaws.web.id`, `GIT_COMMITTER_NAME=DigiDaws`, `GIT_COMMITTER_EMAIL=noreply@digidaws.web.id`). Never commit with a personal email address.
- Never add `Co-authored-by:` or other AI attribution.
