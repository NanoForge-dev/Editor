<div align="center">
    <br />
    <p>
        <a href="https://github.com/NanoForge-dev"><img src="https://github.com/NanoForge-dev/Editor/blob/main/.github/logo.png" width="546" alt="NanoForge" /></a>
    </p>
    <br />
    <p>
        <a href="https://github.com/NanoForge-dev/Editor/actions/workflows/tests.yml"><img src="https://github.com/NanoForge-dev/Editor/actions/workflows/tests.yml/badge.svg" alt="Tests status" /></a>
        <a href="https://github.com/NanoForge-dev/Editor/commits/main/packages/project"><img src="https://img.shields.io/github/last-commit/NanoForge-dev/Editor.svg?logo=github&logoColor=ffffff&path=packages%2Fproject" alt="Last commit" /></a>
        <a href="https://github.com/NanoForge-dev/Editor/graphs/contributors"><img src="https://img.shields.io/github/contributors/NanoForge-dev/Editor.svg?maxAge=3600&logo=github&logoColor=fff&color=00c7be" alt="Contributors" /></a>
    </p>
</div>

## About

`@nanoforge-dev/editor-project` is an internal package of the NanoForge Editor.

Workspace discovery and project file system.

Presence (who is on a project and what they edit, over Yjs awareness, ADR 0008): the `presence` export of the main entry holds the types and `PresenceToken`. `PresenceService`, which needs Yjs, is imported on demand from `@nanoforge-dev/editor-project/presence-service`.

## Links

- [GitHub][source]

## Contributing

Before creating an issue, please ensure that it hasn't already been reported/suggested, and double-check the
[documentation][documentation].
See [the contribution guide][contributing] if you'd like to submit a PR.

## Help

If you don't understand something in the documentation, you are experiencing problems, or you just need a gentle nudge in the right direction, please don't hesitate to ask questions in [discussions][discussions].

[documentation]: https://github.com/NanoForge-dev/Editor
[discussions]: https://github.com/NanoForge-dev/Editor/discussions
[source]: https://github.com/NanoForge-dev/Editor/tree/main/packages/project
[contributing]: https://github.com/NanoForge-dev/Editor/blob/main/.github/CONTRIBUTING.md
