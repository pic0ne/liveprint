# Font licences

Libertinus Serif, New Computer Modern and DejaVu Sans Mono are copied unmodified from [typst-assets](https://github.com/typst/typst-assets) v0.13.1. IBM Plex Sans and IBM Plex Mono are copied unmodified from the `otf` folders of IBM's releases [`@ibm/plex-sans@1.1.0`](https://github.com/IBM/plex/releases/tag/%40ibm%2Fplex-sans%401.1.0) and [`@ibm/plex-mono@2.5.0`](https://github.com/IBM/plex/releases/tag/%40ibm%2Fplex-mono%402.5.0). The compiler embeds them in every PDF, and the page uses the same Libertinus Serif file for the wordmark.

| Files | Family | Licence |
|---|---|---|
| `LibertinusSerif-Regular.otf`, `LibertinusSerif-Bold.otf`, `LibertinusSerif-Italic.otf`, `LibertinusSerif-BoldItalic.otf` | Libertinus Serif | SIL Open Font License 1.1 |
| `NewCMMath-Regular.otf` | New Computer Modern Math | GUST Font License |
| `DejaVuSansMono.ttf`, `DejaVuSansMono-Bold.ttf`, `DejaVuSansMono-Oblique.ttf` | DejaVu Sans Mono | Bitstream Vera Fonts licence, with DejaVu changes in the public domain |
| `NewCM10-Regular.otf`, `NewCM10-Italic.otf`, `NewCM10-Bold.otf`, `NewCM10-BoldItalic.otf` | New Computer Modern | GUST Font License |
| `IBMPlexSans-Regular.otf`, `IBMPlexSans-Italic.otf`, `IBMPlexSans-Bold.otf`, `IBMPlexSans-BoldItalic.otf`, `IBMPlexSans-SemiBold.otf` | IBM Plex Sans | SIL Open Font License 1.1, full text in `IBMPlex-LICENSE.txt` |
| `IBMPlexMono-Regular.otf`, `IBMPlexMono-Italic.otf` | IBM Plex Mono | SIL Open Font License 1.1, full text in `IBMPlex-LICENSE.txt` |
| `NotoNaskhArabic-Regular.ttf`, `NotoSansDevanagari-Regular.ttf`, `NotoSansBengali-Regular.ttf`, `NotoSansThai-Regular.ttf` | Noto | SIL Open Font License 1.1, full text in `Noto-LICENSE.txt` |
| `NotoSansJP-Regular.otf`, `NotoSansKR-Regular.otf`, `NotoSansSC-Regular.otf`, `NotoSansTC-Regular.otf` | Noto Sans CJK | SIL Open Font License 1.1, full text in `NotoCJK-LICENSE.txt` |

[Typst's original notice](Typst-assets-NOTICE.txt) includes the complete terms for Libertinus Serif, New Computer Modern and DejaVu Sans Mono. The notice and these fonts come from [typst-assets 0.13.1](https://crates.io/crates/typst-assets/0.13.1). The IBM Plex Sans and IBM Plex Mono files carry IBM Corp. copyright notices dated 2018 and 2017 respectively.

The additional script fonts load on first use. The TrueType files are unmodified [hinted Noto releases](https://github.com/notofonts/noto-fonts/tree/ffebf8c1ee449e544955a7e813c54f9b73848eac/hinted/ttf). The build copies the four OpenType files and their licence from `@betteroffice/fonts-cjk@0.4.0`.

The [interface fonts](../ui-fonts/LICENSES.md) have separate notices. When an HTML or EPUB export includes STIX Two Math from `@fontsource/stix-two-math`, the export also carries its SIL Open Font License.
