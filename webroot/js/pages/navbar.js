import { loadPage, allMainPages, allMiniPages } from './pageLoader.js'
import { kitHaptic, kitNavSync } from '../../kit/kit.js'

/* INFO: The page currently shown, mini pages included. The navbar highlight stays on the
           parent page while a mini page (sheet) is open. */
let currentPage = null

export function loadNavbar() {
  kitNavSync(document.getElementById('navbar'), false)
}

export function setNavbar(page) {
  currentPage = page

  /* INFO: Page loader may return false if the page is mini */
  if (allMiniPages.includes(page)) return

  allMainPages.forEach((main) => {
    const button = document.getElementById(`n_${main}`)
    if (main === page) button.setAttribute('aria-current', 'page')
    else button.removeAttribute('aria-current')
  })

  kitNavSync(document.getElementById('navbar'))
}

export function whichCurrentPage() {
  return currentPage
}

document.querySelectorAll('#navbar [data-page]').forEach((element) => {
  element.addEventListener('click', async () => {
    kitHaptic()

    /* INFO: Wait for page loader so fast clicks cannot race navbar state updates. */
    await loadPage(element.getAttribute('data-page'))
  })
})
