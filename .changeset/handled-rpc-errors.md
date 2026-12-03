---
"@bedrock-core/sync": patch
---

Await request handlers inside their error boundary so immediate asynchronous rejections
are returned to callers without uncaught script-error logs.
