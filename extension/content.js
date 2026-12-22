// content.js injects Airlock into the AI chat page.
//
// What it does, all locally:
//   1) watches your draft and shows a live count of sensitive spans
//   2) one click locks the draft IN PLACE (and remembers the real values)
//   3) when the assistant replies, restores your real values in the displayed
//      text so the answer reads naturally the model only ever saw placeholders
//
// FREE build: rules (emails, secrets, cards, IDs) + your own sensitive terms.
// It makes NO network requests of its own and asks for no network permission.
// PRO (Phase 2) flips the PRO flag below once a valid offline license is present;
// it then loads the on-device names model and lights up the warming states.

;(function () {
  const { redact, rehydrate, sniffProspects } = window.AirlockEngine
  const License = window.AirlockLicense
  let proActive = false // flipped true once a verified offline Pro license is present
  // The on-device NER model is a future precision upgrade. Until its offscreen host
  // is wired into the manifest, Pro locks names/orgs with the heuristic sniffer, so
  // the paywall is real and works today with zero network and zero model.
  const USE_MODEL = true
  const PRICING_URL = 'https://madebyac.gumroad.com/l/airlock' // straight to checkout

  // Summarize suspected (but unlocked) names/orgs for the upsell, e.g. "2 names, 1 org".
  function exposedLabel(pros) {
    const names = pros.filter((p) => p.type === 'NAME').length
    const orgs = pros.filter((p) => p.type === 'ORG').length
    const parts = []
    if (names) parts.push(names + (names > 1 ? ' names' : ' name'))
    if (orgs) parts.push(orgs + (orgs > 1 ? ' orgs' : ' org'))
    return parts.join(', ')
  }
  let termList = []
  let activeMap = {} // placeholder -> original, for rehydrating the reply
  let ner = { text: null, spans: [] } // model result, valid ONLY for exactly this text
  let lastScanned = null // null so the first (even empty) scan warms the model
  let nerFailed = false // model could not load / errored -> fall back to the sniffer

  chrome.storage?.sync?.get(['terms'], (r) => {
    termList = (r.terms || '').split(',').map((t) => t.trim()).filter(Boolean)
  })
  // The key map lives in memory-only session storage, so it survives a reload and
  // is gone when the browser closes.
  try {
    chrome.storage.session.get(['airlock_map'], (r) => {
      if (chrome.runtime.lastError || !r?.airlock_map) return
      activeMap = Object.assign({}, r.airlock_map, activeMap)
      rehydrateNode(document.body)
    })
  } catch (_e) {}

  // Ask the offscreen model (via the service worker) to find names/places in
  // exactly this text. Resolves to null when the model could not check it.
  function scan(text) {
    if (ner.text === text) return Promise.resolve(ner.spans)
    return new Promise((resolve) => {
      let done = false
      const finish = (spans) => {
        if (done) return
        done = true
        clearTimeout(timer)
        nerFailed = !spans
        if (spans) ner = { text, spans }
        resolve(spans)
      }
      const timer = setTimeout(() => finish(null), 30000)
      try {
        chrome.runtime.sendMessage({ type: 'airlock-ner', text }, (resp) => {
          if (chrome.runtime.lastError || !resp || !resp.ok) return finish(null)
          finish(resp.spans || [])
        })
      } catch (_e) {
        finish(null)
      }
    })
  }
  function requestNer(text) {
    if (!proActive || !USE_MODEL || text === lastScanned) return
    lastScanned = text
    scan(text).then(refresh)
  }
  // Model positions are only used for the text they were computed from.
  function lockable(text, base) {
    if (!proActive) return []
    return (ner.text === text ? ner.spans : []).concat(sniffProspects(text, base.spans))
  }

  // --- find the compose box across the major chat UIs ---------------------
  const BOX_SELECTORS = [
    '#prompt-textarea', // ChatGPT (a contenteditable div with this id)
    'rich-textarea .ql-editor[contenteditable="true"]', // Gemini (Quill editor)
    '.ql-editor[contenteditable="true"]', // Gemini fallback
    'div.ProseMirror[contenteditable="true"]', // ChatGPT/Claude (tiptap = ProseMirror)
    'div[contenteditable="true"][translate="no"]', // Claude fallback
    'div[contenteditable="true"]',
    'textarea[data-testid="chat-input"]',
    'textarea[placeholder]',
  ]
  function visible(el) {
    if (!el) return false
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  }
  function findBox() {
    for (const sel of BOX_SELECTORS) {
      for (const el of document.querySelectorAll(sel)) {
        if (visible(el)) return el
      }
    }
    return null
  }
  function boxText(el) {
    if (el.tagName === 'TEXTAREA') return el.value
    // contenteditable: innerText follows the rendered <p> structure; fall back to textContent
    // Rich editors keep one <p> per line; innerText would double every break.
    const lines = [...el.children]
    if (lines.length && lines.every((c) => c.tagName === 'P')) {
      return lines.map((c) => c.innerText.replace(/\n$/, '')).join('\n').replace(/\u00a0/g, ' ')
    }
    return (el.innerText || el.textContent || '').replace(/ /g, ' ')
  }
  // Copy text reliably under a click gesture (no clipboard permission needed).
  function copyText(text) {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.cssText = 'position:fixed;top:-1000px;opacity:0'
    document.documentElement.appendChild(ta)
    ta.select()
    let ok = false
    try { ok = document.execCommand('copy') } catch (_e) {}
    ta.remove()
    return ok
  }

  // Put the redacted draft into the compose box. Resolves to 'inplace' (done) or
  // 'failed' (couldn't replace here) so the pill can tell the user what happened.
  //  - plain textarea: write it directly (sticks, React-safe), in our world.
  //  - rich editor (tiptap/ProseMirror on ChatGPT+Claude, Quill on Gemini): these
  //    REVERT edits made from the content script's isolated world, so we tag the
  //    box and hand the replace to inject-main.js, which runs in the page's own
  //    world where the editor honors execCommand. A redaction always introduces a
  //    placeholder like [EMAIL_1]; the helper confirms one landed before we trust it.
  let fillSeq = 0
  function applyRedaction(el, text) {
    if (el.tagName === 'TEXTAREA') {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(el, text)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      return Promise.resolve('inplace')
    }
    const marker = (text.match(/\[[A-Z][A-Z_]*_\d+\]/) || [])[0]
    const id = ++fillSeq
    el.setAttribute('data-airlock-fill', '1')
    el.focus()
    return new Promise((resolve) => {
      let settled = false
      const finish = (how) => {
        if (settled) return
        settled = true
        window.removeEventListener('message', onMsg)
        el.removeAttribute('data-airlock-fill')
        resolve(how)
      }
      const onMsg = (e) => {
        if (e.source !== window || !e.data || e.data.__airlock !== 'filled' || e.data.id !== id) return
        finish(e.data.ok ? 'inplace' : 'failed')
      }
      window.addEventListener('message', onMsg)
      window.postMessage({ __airlock: 'fill', id, text }, '*')
      // helper missing/slow: read the box directly, else report honest failure
      setTimeout(() => {
        if (settled) return
        finish(marker && boxText(el).includes(marker) ? 'inplace' : 'failed')
      }, 700)
    })
  }

  // --- the floating Airlock pill ------------------------------------------
  const pill = document.createElement('div')
  pill.id = 'airlock-pill'
  pill.innerHTML =
    `<span class="airlock-mark">airlock<span class="airlock-pt">.</span></span>` +
    `<span class="airlock-div"></span>` +
    `<span class="airlock-count">starting…</span>` +
    `<button class="airlock-pro" type="button" hidden></button>` +
    `<button class="airlock-btn" type="button">Lock it</button>`
  document.documentElement.appendChild(pill)
  const countEl = pill.querySelector('.airlock-count')
  const btn = pill.querySelector('.airlock-btn')
  const proBtn = pill.querySelector('.airlock-pro')
  proBtn.addEventListener('click', (e) => { e.stopPropagation(); window.open(PRICING_URL, '_blank') })

  function updatePro(pros, lockableCount) {
    if (pros.length && lockableCount > 0) {
      proBtn.hidden = false
      proBtn.textContent = `${exposedLabel(pros)} exposed · Pro`
    } else {
      proBtn.hidden = true
    }
  }

  let nerTimer = null
  let holdUntil = 0 // pause status updates briefly after a Redact so the hint stays visible
  let locking = false
  function refresh() {
    if (locking || Date.now() < holdUntil) return
    const box = findBox()
    if (!box) {
      pill.classList.remove('airlock-armed')
      pill.dataset.mode = 'lock'
      proBtn.hidden = true
      btn.textContent = 'Lock it'
      countEl.textContent = 'ready'
      return
    }
    const text = boxText(box)
    if (proActive && USE_MODEL) {
      // debounce the on-device names scan; rule/term redaction is instant below
      clearTimeout(nerTimer)
      nerTimer = setTimeout(() => requestNer(text), 350)
    }
    const base = redact(text, termList, [], activeMap)
    const { spans } = proActive ? redact(text, termList, lockable(text, base), activeMap) : base
    // PRO + model: never claim "clean" for text the model has not checked yet.
    if (proActive && USE_MODEL && text.trim() && ner.text !== text && !nerFailed) {
      pill.classList.add('airlock-warming')
      proBtn.hidden = true
      pill.classList.toggle('airlock-armed', spans.length > 0)
      countEl.textContent = spans.length ? `${spans.length} found, checking names…` : 'checking names…'
      return
    }
    pill.classList.remove('airlock-warming')
    // FREE only: cheaply suspect names/orgs we cannot lock, and surface them.
    const pros = proActive ? [] : sniffProspects(text, base.spans)
    updatePro(pros, spans.length)
    if (spans.length) {
      pill.dataset.mode = 'lock'
      btn.textContent = 'Lock it'
      pill.classList.add('airlock-armed')
      countEl.textContent = `${spans.length} to lock`
    } else if (pros.length) {
      // nothing free can lock, but names/orgs are exposed: make the CTA the upsell
      pill.dataset.mode = 'pro'
      btn.textContent = 'Get Pro'
      pill.classList.remove('airlock-armed')
      proBtn.hidden = true
      countEl.textContent = `${exposedLabel(pros)} exposed`
    } else {
      pill.dataset.mode = 'lock'
      btn.textContent = 'Lock it'
      pill.classList.remove('airlock-armed')
      countEl.textContent = 'clean'
    }
  }

  function flash(message, ms) {
    holdUntil = Date.now() + ms
    countEl.textContent = message
    pill.classList.add('airlock-flash')
    setTimeout(() => pill.classList.remove('airlock-flash'), 600)
  }

  async function lock() {
    let box = findBox()
    if (!box) return
    let text = boxText(box)
    let checked = true
    if (proActive && USE_MODEL) {
      countEl.textContent = 'checking names…'
      // Wait for the model to read exactly what is in the box right now.
      for (let tries = 0; ; tries++) {
        const spans = await scan(text)
        box = findBox()
        if (!box) return
        if (boxText(box) === text) {
          checked = !!spans
          break
        }
        if (tries === 2) return flash('Still typing. Click Lock again', 2500)
        text = boxText(box)
      }
    }
    const base = redact(text, termList, [], activeMap)
    const { redacted, map, spans } = proActive ? redact(text, termList, lockable(text, base), activeMap) : base
    if (!spans.length) {
      // nothing to lock: give a reassuring beat instead of a dead click
      return flash(checked ? 'All clean ✓' : 'Names not checked. Read before sending', checked ? 1600 : 5000)
    }
    const how = await applyRedaction(box, redacted)
    pill.classList.remove('airlock-armed')
    if (how !== 'inplace') return flash('Could not lock here, use the popup', 4000)
    activeMap = Object.assign(activeMap, map) // remember so we can restore the reply
    try { chrome.storage.session.set({ airlock_map: activeMap }, () => void chrome.runtime.lastError) } catch (_e) {}
    // keep the upsell visible: free locked the rules, but names may still be exposed
    updatePro(proActive ? [] : sniffProspects(text, spans), 1)
    flash(checked ? 'Locked ✓' : 'Locked, but names not checked', checked ? 4000 : 6000)
  }

  btn.addEventListener('click', async () => {
    if (pill.dataset.mode === 'pro') { window.open(PRICING_URL, '_blank'); return }
    if (locking) return
    locking = true
    try { await lock() } finally { locking = false }
  })

  // --- restore real values in the assistant's reply -----------------------
  // Only ever rewrite what is displayed. Anything the user can edit is what gets
  // sent, so real values must never be written back into it.
  const EDITABLE = 'textarea, input, [contenteditable]:not([contenteditable="false"]), #airlock-pill'
  function rehydrateNode(node) {
    if (!Object.keys(activeMap).length) return
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
    const placeholders = Object.keys(activeMap)
    let n
    while ((n = walker.nextNode())) {
      if (n.parentElement?.closest(EDITABLE)) continue
      if (placeholders.some((p) => n.nodeValue.includes(p))) {
        n.nodeValue = rehydrate(n.nodeValue, activeMap)
      }
    }
  }

  const obs = new MutationObserver((muts) => {
    for (const m of muts) {
      for (const node of m.addedNodes) {
        if (node.nodeType === 1) rehydrateNode(node)
      }
      if (m.type === 'characterData' && m.target.parentNode) rehydrateNode(m.target.parentNode)
    }
  })
  obs.observe(document.body, { childList: true, subtree: true, characterData: true })

  for (const ev of ['input', 'keyup', 'paste', 'click']) {
    document.addEventListener(ev, () => setTimeout(refresh, 0), true)
  }
  setInterval(refresh, 600) // SPA-proof: re-find the box and rescan on a steady tick

  // --- Pro state, resolved offline from the stored license ----------------
  async function refreshPro() {
    if (License) {
      try { proActive = (await License.state()).pro } catch (_e) { proActive = false }
    }
    refresh()
  }
  // Reflect activation/removal done in the popup without a page reload.
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes.airlock_license) refreshPro()
    if (area === 'sync' && changes.terms) {
      termList = (changes.terms.newValue || '').split(',').map((t) => t.trim()).filter(Boolean)
      refresh()
    }
  })
  refreshPro()
})()
