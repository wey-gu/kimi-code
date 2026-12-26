---
"@moonshot-ai/kimi-code-account": patch
---

Retry replacing the login credentials file for up to about one second on Windows while another program holds it open, instead of losing the refreshed login.
