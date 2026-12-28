# agent-relay

## 0.1.0

### Minor Changes

- Introduce versioned releases.
  
  - Install and upgrade agent-relay by release tag (`bun add -g github:35iter-cn/agent-relay#v0.1.0`) instead of a commit sha.
  - Every release has a GitHub Release page with its changelog, and `CHANGELOG.md` records all versions.
  - Pull requests that change agent-relay include a changeset fragment; merging to `main` publishes the next version automatically.
