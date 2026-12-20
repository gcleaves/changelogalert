import { trustedHtml, type SafeHtml } from "./html.js";

/** The `<link>` tags for the site's icons (served by routes/seo.ts), for any page's head. */
export const ICON_LINKS = `<link rel="icon" href="/favicon.ico" sizes="48x48">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">`;

export const iconLinks: SafeHtml = trustedHtml(ICON_LINKS);

/** The image shown when a link to the site is shared (1200×630). */
export const OG_IMAGE_PATH = "/og-image.png";
