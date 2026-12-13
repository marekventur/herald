# Reporting a vulnerability

Please report security problems privately through GitHub's private vulnerability reporting: the "Report a
vulnerability" button under this repository's Security tab. Please don't open a public issue.

Include what you found, how to reproduce it, and what it lets an attacker do. You'll get an answer within a week.

What matters most here is anything that breaks the end-to-end encryption: a way for the server, its operator, or
anyone in between to read content, forge an item or an answer, or pass off an answer to one key as an answer to
another. The threat model is in [docs/security.md](docs/security.md).

Please don't test against the hosted instance, which is a private one. Run your own server instead
([docs/self-hosting.md](docs/self-hosting.md)).
