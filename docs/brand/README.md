# Brand

The Changelog Alert logo and colours, used by the server's own pages (home page, dashboard, sign-in, operator console). The widget doesn't use them: each project picks its own colours.

The name and logo aren't covered by the code's licences. You may use them unchanged on a copy you run for yourself or your organisation; for anything else, see [TRADEMARKS.md](../../TRADEMARKS.md).

| File | Use |
|---|---|
| `logo-light.svg`, `logo-dark.svg` | The logo with the wordmark, for light and dark backgrounds |
| `mark-light.svg`, `mark-dark.svg` | The mark alone, for 48 px and up |
| `icon.svg` | The mark cropped tight, switching to the dark colours when the browser or system is in dark mode: the favicon and the mark next to page titles. The same file as `public/favicon.svg` |
| `icon-tile.svg` | The mark simplified on a navy tile, for square avatars and app icons, and anywhere it must read at 16 px |

The wordmark is text in Inter (weight 750), falling back to the system font where Inter isn't installed. For print or anywhere the font must match exactly, convert the text to outlines first.

## Colours

| Name | Hex | Use |
|---|---|---|
| Navy | `#14213D` | Text in the logo, the icon's tile |
| Blue | `#1769FF` | "Alert" in the logo, buttons on dark backgrounds |
| Blue for text | `#155EEF` | Links and buttons on light backgrounds (meets WCAG AA contrast on white and on the page background) |
| Light blue | `#4D8BFF` | "Alert" and links on dark backgrounds |
| Amber | `#FFB000` | The bell, unread counts. A fill only: never text on white |
| Off-white | `#F4F7FC` | Light backgrounds, text on navy |

`public/og-image.png` (the image shown when a link is shared) and `public/apple-touch-icon.png` are drawn from the same files.
