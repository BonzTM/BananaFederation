# BananaFederation source and notices

BananaFederation is an independent, self-hosted project. It includes and modifies Bifröst by KartoffelChips and its contributors. It has no affiliation with the hosted Bifröst service. Historical names and links here identify the source.

| Source | Revision |
| --- | --- |
| [Original project](https://github.com/KartoffelChipss/bifrost) | [55a2f02cf6ad16fb3bb17ff1d995db39e7d89eec](https://github.com/KartoffelChipss/bifrost/tree/55a2f02cf6ad16fb3bb17ff1d995db39e7d89eec) |
| [Self-hosted fork](https://github.com/BonzTM/bifrost) | [Published base](https://github.com/BonzTM/bifrost/tree/8e0a6a955dbad2815afaea4b652ffca47d4552a4) plus local stabilization commit `61cad908bb7e185d4c3d55757652a299e27f80be` |
| [Independent root](https://github.com/BonzTM/BananaFederation/tree/cd8d1466389801212cc5d7aaadb8101b8d5ddc65) | `cd8d1466389801212cc5d7aaadb8101b8d5ddc65`, no parents |
| Identical import tree | `dadb002c41acf402820713658452b118b1414906`, 594 files |

The original Git history stays in the fork. Contributor names recorded there include KartoffelChips, 4g0tt3n Sou1, 4g0tt3nSou1, Jan Straßburger, Josh and Joshua Wells. All existing copyright notices and licenses remain in effect.

## Modification notice

On 15 December 2026, BonzTM imported the stabilized tree and began maintaining BananaFederation separately. Changes include recovery and archive checks, scoped database access, application and package names, new storage and session identifiers, dashboard branding, packaging and an independent verification pipeline. See [the changelog](CHANGELOG.md) and the Git history after the root for details.

## License

The [upstream license statement](https://github.com/KartoffelChipss/bifrost/blob/55a2f02cf6ad16fb3bb17ff1d995db39e7d89eec/README.md#license) says “This project is licensed under the GPL-3.0 License.” The [license text](LICENSE) is unchanged. This project uses [GPL-3.0-only](https://spdx.org/licenses/GPL-3.0-only.html) for its software. The package metadata follows the explicit version 3 grant. The inherited manifest said ISC. No additional permission for later versions is assumed.

This software comes without any warranty, including merchantability or fitness for a particular purpose, to the extent permitted by law. See [LICENSE](LICENSE) for redistribution terms and the full warranty disclaimer. Third-party dependencies, fonts and platform marks remain subject to their respective terms.

The project owner supplied the [original artwork](docs/brand/banana-federation-original.png) with SHA-256 `cf4a4d16120aec2e9e58db0d8b25598700abfe9b9a6093a8203a3415b2e6c158`. The dashboard uses a separate vector rendering and icons. Review artwork and platform mark permissions before public distribution.

## Reproducing the source

For an image, read `org.opencontainers.image.source` and `org.opencontainers.image.revision`. Check out that revision and follow the [verified build instructions](README.md#verification). Provide the matching source, dependency manifests, license, build instructions and build scripts to every recipient with the image. A link inaccessible to the recipient is insufficient. Never include installation secrets or data in a source bundle.
