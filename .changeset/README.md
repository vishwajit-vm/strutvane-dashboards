# Changesets

Every change to the published package adds a changeset: `npx changeset`, pick the bump, describe
the change for the CHANGELOG. `changeset version` (run before merging to `main`) turns them into a
version bump and CHANGELOG entries. Releases are plain 0.x on `latest` (no pre-release mode).
