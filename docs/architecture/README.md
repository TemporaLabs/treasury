# Architecture

The whole picture first: what the layers are, what the package joins to, which file owns which decision, and one
deposit traced from command to chain, with how a withdrawal differs. Read this topic before any other.

It does not cover the security argument (that is [`../security-model.md`](../security-model.md))
or each command's inputs and outputs ([`../tools.md`](../tools.md)).

| guide | read it when |
|---|---|
| [`01-overview.md`](01-overview.md) | you need the layer map, the edges to the API, the signer and the browser page, and the module ownership table |
| [`02-a-deposit-traced.md`](02-a-deposit-traced.md) | you want to see how the layers hand off to each other on one real flow |
