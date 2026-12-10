/* INFO: Everything NextZygisk specific the shared design kit (kit/) needs. The kit files
           themselves are identical in NextZygisk, NextWheel and NextSUSFS. */
export default {
  id: 'nextzygisk',
  name: 'NextZygisk',
  /* INFO: Hero and brand sticker, a file in kit/stickers/ (spray can Ghosty). */
  sticker: 's1-05',
  stickerAlt: { ar: 'غوستي، شبح NextZygisk', en: 'Ghosty, mascot of NextZygisk' },
  /* INFO: The mode key is the one the old theme picker used, so a saved choice survives. */
  storage: { mode: '/ReZygisk/theme', theme: '/ReZygisk/palette' },
  defaultTheme: 'forest',
  defaultMode: 'system'
}
