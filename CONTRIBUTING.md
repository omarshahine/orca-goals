# Contributing

Keep personal data out of code, fixtures, commit messages, PR titles and bodies, and comments. Use synthetic examples and reserved example domains.

Run `node scripts/test.mjs` for the full test suite. CI uses the same command. It runs tests in an isolated temporary directory and fails if any `orca-goals-*` entry remains afterward, without touching directories from earlier runs. On SIGINT or SIGTERM, it interrupts the tests, waits for the child process to exit, removes its own directory, and exits with an interrupted status. Node versions that support it use a 120-second test timeout; Node 20 can run without that flag. Use `testTempDir` from `plugin/test/temp.mjs` for test fixtures; it registers a test-runner teardown hook so cleanup runs even when an assertion fails. Pass test paths to the command for a focused run.

Run `node scripts/check-personal-data.mjs` before publishing. For private terms, set `PERSONAL_DATA_DENYLIST` to newline-separated words or put them in the gitignored `.personal-data-denylist` file at the repository root. Never commit that list. The check matches whole words or tokens without regard to case and omits matching values from logs.

The repository owner can add the Actions secret `PERSONAL_DATA_DENYLIST` for CI. Without it, CI runs pattern checks only. Fork PRs do not receive repository secrets. The scanner permits example.com, example.org, example.net, GitHub noreply addresses, generic noreply and no-reply mailboxes, and the synthetic 10.0.0.0/24 subnet. LICENSE and the approved public repository identifiers are exempt.
