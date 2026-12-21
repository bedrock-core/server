---
"@bedrock-core/server": minor
"@bedrock-core/server-runtime": minor
"@bedrock-core/server-plugin": minor
---

Support native loot table paths in scripted loot entries. Resolve pools from the active Bedrock loot table registry and evaluate supported conditions and functions with the original event context, including player kills, tool filters and Looting. Nested table references use the same context and the compiled rolls are cached. Unsupported reflected loot nodes report an error. Publish contextual table references as compatible owned table IDs and advertise a newer shared loot worker so mixed runtime versions elect the implementation that supports them.
