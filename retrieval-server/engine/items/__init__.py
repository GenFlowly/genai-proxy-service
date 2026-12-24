"""The item layer: the proxy's CRUD for conversations, projects, agents,
instructions, parts, connectors and settings, in the proxy's shapes, written
against the storage port (ports.storage) so the Mac sidecar serves it now and
the cloud engine can later.

One module per feature. Each function takes the storage port and the
partition (account id) first and returns what the proxy's route answers; a
refusal is `common.Refused` with the proxy's status, code and params. Hosts
map a refusal to `{"code", "params"?}`.
"""
