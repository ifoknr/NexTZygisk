import { kitEnter, kitPageSwap, kitSheetEnter, kitSheetLeave } from '../../kit/kit.js'

/* INFO: Main pages: the old page slides a little and fades out, the new one comes in from
           the side of the tab that was pressed (mirrored in RTL), then its lists rise in. */
export async function runMainPageTransition(currentPageContent, nextPageContent, direction = 1) {
  await kitPageSwap(currentPageContent, nextPageContent, direction)
}

export function runPageEnter(pageSpecificContent) {
  pageSpecificContent.style.display = 'block'
  kitEnter(pageSpecificContent)
}

/* INFO: Mini pages open as a bottom sheet over a scrim. Tapping the scrim closes it like
           the close button does. */
export async function runMiniPageEnter(pageSpecificContent) {
  await kitSheetEnter(pageSpecificContent, () => pageSpecificContent.querySelector('.back_icon')?.click())
}

export async function runMiniPageLeave(pageSpecificContent) {
  await kitSheetLeave(pageSpecificContent)
}
