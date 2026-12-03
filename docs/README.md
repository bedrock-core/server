# Design notes

What is built is documented on the [docs site](https://bedrock-core.drav.dev/docs/server). This
folder holds runtime contracts, proposed extensions and native measurements.

| Page | What it is |
| --- | --- |
| [07-capabilities](./07-capabilities.md) | Shared service declarations, compatible coordinator election, optional workers, cooperative transfer, explicit recovery and bounded execution. |
| [spikes/](./spikes/) | Findings pages — every measured number a comment in `packages/*/src` relies on. |

Native tests share the [multipack fixture project](../packages/test-fixtures/config.json).
Each profile exports the packs used by its suite. Measurement pages state their tested
runtime, workload and limits. Runtime capability acceptance uses `test:mc:capabilities`;
the separate feasibility probes use `test:mc:capability-spikes`.
The separate [watchdog comparisons](spikes/S10-watchdog-budgets.md) run through `test:mc:watchdog`
and include expected BDS shutdowns in an isolated disposable world.
