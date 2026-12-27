---
"@bedrock-core/server-plugin": patch
"@bedrock-core/server": patch
---

Fixed addons with several packs in one package: importing another pack's public API by the package name now gives a client for that pack. Before, its source was bundled into the importing pack, which then never heard its events or shared its state.
