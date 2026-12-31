"""What the sidecar ends with when it can't start. The app has the same list (desktop-app/src/engine/contract.ts
EXIT_CODES). None is from 64 to 78: the sidecar is launched through sandbox-exec, which ends with codes of its
own from there, 71 when it can't start the program and 65 for a profile it can't read."""
BAD_LAUNCH = 40
VERSION = 41  # launched as another version than it is
SCHEMA_TOO_NEW = 42  # engine.sqlite is from a newer engine
REMOVAL = 43  # the data of a removed account can't be deleted (removals.py)
STARTUP = 44
LOCKED = 45  # another sidecar holds the data folder
